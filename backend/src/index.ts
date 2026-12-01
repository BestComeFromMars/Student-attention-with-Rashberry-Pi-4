import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createApp } from './app.js';
import { createClassroomRuntime } from './inference.js';
import { PiSource } from './pi-source.js';
import { PiController } from './pi-controller.js';
import { PiDemoController } from './pi-demo.js';
import { Sessions } from './sessions.js';
import { log } from './logger.js';
import {HistoryStore} from './history-store.js';

const configuredPort = Number(process.env.PORT ?? 3001);
if (!Number.isInteger(configuredPort) || configuredPort < 1 || configuredPort > 65535) throw new Error('PORT phải nằm trong khoảng 1–65535.');
const host = process.env.HOST ?? '0.0.0.0';
const runtimeStateFile = fileURLToPath(new URL('../../.runtime/backend.json', import.meta.url));

function portFreeOnLoopback(candidate: number): Promise<boolean> {
  return new Promise(resolveFree => {
    const probe = createNetServer();
    probe.once('error', () => resolveFree(false));
    probe.listen({ port: candidate, host: '127.0.0.1', exclusive: true }, () => probe.close(() => resolveFree(true)));
  });
}
async function selectListenPort(preferred: number): Promise<number> {
  if (await portFreeOnLoopback(preferred)) return preferred;
  for (let offset = 1; offset < 10; offset++) {
    const candidate = preferred + offset;
    if (candidate <= 65535 && await portFreeOnLoopback(candidate)) {
      log('HỆ THỐNG', `Cổng ${preferred} đang bị ứng dụng khác chiếm trên 127.0.0.1; chuyển Backend sang cổng ${candidate}.`, 'warn');
      return candidate;
    }
  }
  return preferred;
}

const engine = createClassroomRuntime();
const pi = new PiSource();
const sessions = new Sessions();
const piController = process.env.PI_CONTROL_URL ? new PiController(pi, {
  url: process.env.PI_CONTROL_URL, token: process.env.PI_TOKEN ?? '',
  rtspUrl: process.env.PI_RTSP_URL ?? '', ready: () => engine.ready,
}) : undefined;
const piDemo = new PiDemoController(pi, {
  ready: () => engine.ready,
  onActivate: () => piController?.suspend(),
  onDeactivate: () => piController?.resume(),
});
const history=new HistoryStore(process.env.HISTORY_DIR||fileURLToPath(new URL('../../uploads/detection-history/',import.meta.url)));
const playbackDirectory = fileURLToPath(new URL('../storage/demo-video/', import.meta.url));
const server = createServer(createApp({ engine, pi, sessions, piToken: process.env.PI_TOKEN, piController, piDemo, history, playbackDirectory }));
const sweepTimer = setInterval(() => sessions.sweepIdle(Date.now(), engine), 60_000);
sweepTimer.unref();
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(sweepTimer);
  log('HỆ THỐNG', 'Đang dừng backend; đóng kết nối web, video và các tiến trình AI. Pi vẫn được cấp nguồn.');
  await rm(runtimeStateFile, { force: true }).catch(() => {});
  sessions.close(engine);
  pi.close();
  server.close();
  server.closeAllConnections();
  await Promise.all([engine.close(), piDemo.close(), piController?.close(), history.close()]);
  log('HỆ THỐNG', 'Đã dừng backend và thu hồi các tiến trình con.');
}
void (async () => {
  const port = await selectListenPort(configuredPort);
  server.on('error', error => {
    log('HỆ THỐNG', (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
      ? `Cổng ${port} đang được chương trình khác sử dụng. Dừng backend cũ hoặc đổi PORT rồi chạy lại.`
      : 'Không thể mở backend: ' + error.message, 'error');
    process.exitCode = 1;
    void shutdown();
  });
  server.listen(port, host, () => {
    void mkdir(dirname(runtimeStateFile), { recursive: true })
      .then(() => writeFile(runtimeStateFile, JSON.stringify({
        pid: process.pid,
        port,
        origin: `http://127.0.0.1:${port}`,
        startedAt: Date.now(),
      })))
      .catch(() => {});
    piController?.start();
    log('HỆ THỐNG', 'Backend http://localhost:' + port + ' · Web http://localhost:3000 · Ctrl+C để dừng.');
    if (!piController) log('PI', 'Chưa cấu hình Pi; webcam máy tính vẫn hoạt động. Xem backend/.env.example.');
    log('AI', 'Đang nạp mô hình; ứng dụng tự kết nối khi sẵn sàng.');
    void engine.start().then(() => {
      if (closing) return;
      if (engine.ready) log('AI', 'AI đã sẵn sàng. Có thể bật camera và bắt đầu nhận diện.');
      else log('AI', 'Không nạp được AI: ' + engine.startupError + '. Backend giữ /api/health để hiển thị lỗi.', 'error');
    });
  });
})();
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
process.on('message', message => {
  if (message === 'student-attention:stop') void shutdown().finally(() => { if (process.connected) process.disconnect(); });
});
process.on('disconnect', () => { void shutdown(); });
