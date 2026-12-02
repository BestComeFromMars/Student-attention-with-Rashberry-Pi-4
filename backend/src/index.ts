import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { createApp } from './app.js';
import { createClassroomRuntime } from './inference.js';
import { PiSource } from './pi-source.js';
import { PiController } from './pi-controller.js';
import { PiDemoController } from './pi-demo.js';
import { Sessions } from './sessions.js';
import { log } from './logger.js';
import {HistoryStore} from './history-store.js';

const execFileAsync = promisify(execFile);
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
async function listListeningPids(port: number): Promise<number[]> {
  const pids = new Set<number>();
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('netstat.exe', ['-ano', '-p', 'tcp'], { windowsHide: true, timeout: 4000 });
      for (const raw of stdout.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || !/\bLISTENING\b/i.test(line)) continue;
        const parts = line.split(/\s+/);
        if (parts.length < 5) continue;
        const local = parts[1] ?? '';
        const pid = Number(parts[parts.length - 1]);
        if (local.endsWith(':' + port) && Number.isInteger(pid) && pid > 4 && pid !== process.pid && pid !== process.ppid) {
          pids.add(pid);
        }
      }
    } catch { /* Ignore netstat errors and fall back. */ }
  } else {
    try {
      const { stdout } = await execFileAsync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], { timeout: 4000 });
      for (const line of stdout.split(/\r?\n/)) {
        const pid = Number(line.trim());
        if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid) pids.add(pid);
      }
    } catch { /* Ignore lsof errors. */ }
  }
  return [...pids];
}
async function reclaimPort(port: number): Promise<boolean> {
  if (await portFreeOnLoopback(port)) return true;
  const pids = await listListeningPids(port);
  if (!pids.length) return false;
  log('HỆ THỐNG', `Cổng ${port} đang bị tiến trình khác chiếm (PID ${pids.join(', ')}); tự động dừng tiến trình chiếm cổng để frontend kết nối đúng backend.`, 'warn');
  await Promise.all(pids.map(async pid => {
    try {
      if (process.platform === 'win32') {
        await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 4000 });
      } else {
        process.kill(pid, 'SIGKILL');
      }
    } catch { /* Process may have exited or require elevated rights. */ }
  }));
  for (let attempt = 0; attempt < 25; attempt++) {
    if (await portFreeOnLoopback(port)) return true;
    await new Promise(resolveWait => setTimeout(resolveWait, 100));
  }
  return false;
}
async function selectListenPort(preferred: number): Promise<number> {
  if (await reclaimPort(preferred)) return preferred;
  for (let offset = 1; offset < 10; offset++) {
    const candidate = preferred + offset;
    if (candidate <= 65535 && await portFreeOnLoopback(candidate)) {
      log('HỆ THỐNG', `Không thể giải phóng cổng ${preferred}; chuyển Backend sang cổng ${candidate}.`, 'warn');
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
// Keep HTTP/1.1 sockets alive longer than Vite's proxy pool to prevent 5s ECONNRESET mid-session.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 120_000;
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
