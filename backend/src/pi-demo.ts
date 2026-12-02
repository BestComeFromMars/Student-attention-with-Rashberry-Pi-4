import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from './errors.js';
import { log } from './logger.js';
import type { PiDeviceStatus } from './pi-controller.js';
import type { PiSource } from './pi-source.js';

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mkv', '.avi', '.mov', '.webm']);

export interface PiDemoStatus extends PiDeviceStatus {
  demo: boolean;
  demoLabel?: string;
}

export interface StartPiDemoOptions {
  videoPath: string;
  loop?: boolean;
  fps?: number;
  label?: string;
  autoStart?: boolean;
}

interface Options {
  ready: () => boolean;
  python?: string;
  onActivate?: () => void;
  onDeactivate?: () => void;
}

/** Feeds a local video at 1x realtime (1280x720 @ 15 FPS JPEG) through the exact
 * same PiSource + pi_stream.py protocol used by the physical Raspberry Pi 4.
 */
export class PiDemoController {
  private videoPath: string | null = null;
  private label = '';
  private loop = false;
  private fps = 25;
  private child?: ChildProcessWithoutNullStreams;
  private workerEpoch = 0;
  private generation = 0;
  private desired = false;
  private streaming = false;
  private error: string | null = null;
  private closed = false;
  private readers = new Set<Promise<void>>();
  private firstFrameWaiters = new Set<() => void>();
  private readonly bootId = 'pi-demo-local';

  constructor(private source: PiSource, private options: Options) {}

  get active(): boolean {
    return !this.closed && this.videoPath !== null;
  }

  status(): PiDemoStatus {
    if (this.active && this.desired && this.options.ready() && !this.child && !this.error) {
      this.startReader();
    }
    const running = this.child !== undefined;
    const state: PiDeviceStatus['state'] = !this.active
      ? 'offline'
      : !this.desired
        ? 'off'
        : !this.options.ready()
          ? 'waiting_backend'
          : running && this.streaming
            ? 'streaming'
            : 'starting';
    return {
      deviceOnline: this.active,
      state,
      desired: this.desired,
      cameraReleased: !running,
      bootId: this.bootId,
      generation: this.generation,
      error: this.error,
      demo: this.active,
      ...(this.label ? { demoLabel: this.label } : {}),
    };
  }

  async startVideo(options: StartPiDemoOptions): Promise<PiDemoStatus> {
    if (this.closed) throw new HttpError(503, 'Backend đang dừng.');
    const raw = typeof options.videoPath === 'string' ? options.videoPath.trim() : '';
    if (!raw) throw new HttpError(400, 'Thiếu đường dẫn video demo.');
    const resolved = resolve(raw);
    if (!VIDEO_EXTENSIONS.has(extname(resolved).toLowerCase())) {
      throw new HttpError(400, 'Định dạng video demo không được hỗ trợ.');
    }
    const info = await stat(resolved).catch(() => null);
    if (!info?.isFile()) throw new HttpError(404, 'Không tìm thấy tệp video demo.');

    const fps = Number.isFinite(options.fps) ? Math.max(5, Math.min(30, Number(options.fps))) : 25;
    this.stopReader();
    this.options.onActivate?.();
    this.videoPath = resolved;
    this.label = (options.label?.trim() || basename(resolved)).slice(0, 120);
    this.loop = Boolean(options.loop);
    this.fps = fps;
    this.error = null;
    this.desired = options.autoStart !== false;
    log('PI DEMO', `Đã gắn video demo "${this.label}" (${this.fps} FPS${this.loop ? ', lặp' : ''}) vào luồng Raspberry Pi 4.`);
    if (this.desired && this.options.ready()) {
      this.startReader();
      await this.waitForFirstFrame(3000);
    }
    return this.status();
  }

  async stopVideo(): Promise<PiDemoStatus> {
    const wasActive = this.videoPath !== null;
    this.desired = false;
    this.videoPath = null;
    this.label = '';
    this.error = null;
    this.stopReader();
    await Promise.all([...this.readers]);
    if (wasActive) {
      log('PI DEMO', 'Đã ngắt video demo; trả luồng Pi về chế độ thiết bị thật.');
      this.options.onDeactivate?.();
    }
    return this.status();
  }

  async command(command: 'start' | 'stop' | 'shutdown'): Promise<PiDemoStatus> {
    if (this.closed) throw new HttpError(503, 'Backend đang dừng.');
    if (!this.active) throw new HttpError(503, 'Chưa gắn video demo vào luồng Pi.');
    if (command === 'shutdown') {
      throw new HttpError(409, 'Đang chạy video demo qua luồng Pi; không gửi lệnh tắt nguồn Raspberry Pi.');
    }
    if (command === 'stop') {
      log('ĐIỀU KHIỂN', `Yêu cầu tắt video demo Pi (${this.label}).`);
      this.desired = false;
      this.error = null;
      this.stopReader();
      return this.status();
    }
    log('ĐIỀU KHIỂN', `Yêu cầu bật video demo Pi (${this.label}).`);
    this.desired = true;
    this.error = null;
    if (this.options.ready() && !this.child) {
      this.startReader();
      await this.waitForFirstFrame(3000);
    }
    return this.status();
  }

  private waitForFirstFrame(timeoutMs: number): Promise<void> {
    if (this.streaming || !this.child) return Promise.resolve();
    return new Promise(resolveWait => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.firstFrameWaiters.delete(finish);
        resolveWait();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.firstFrameWaiters.add(finish);
      if (this.streaming || !this.child) finish();
    });
  }

  private wakeFirstFrameWaiters() {
    if (!this.firstFrameWaiters.size) return;
    for (const wake of [...this.firstFrameWaiters]) wake();
  }

  private startReader() {
    if (!this.videoPath || this.closed) return;
    const backend = fileURLToPath(new URL('../', import.meta.url));
    const python = this.options.python ?? process.env.AI_PYTHON ?? resolve(backend, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    const epoch = ++this.workerEpoch;
    this.generation += 1;
    this.streaming = false;
    const child = spawn(python, ['-u', resolve(backend, 'ai/pi_stream.py')], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1' },
    });
    this.child = child;
    let buffer = Buffer.alloc(0);
    let latest: { frame: Buffer; track?: Buffer } | null = null;
    let updating = false;
    let firstFrame = true;

    const drain = async () => {
      updating = true;
      try {
        while (latest && epoch === this.workerEpoch) {
          const item = latest;
          latest = null;
          await this.source.update(item.frame, true, item.track);
          if (firstFrame && epoch === this.workerEpoch) {
            firstFrame = false;
            this.streaming = true;
            const size = this.source.status();
            log('VIDEO', `Đã nhận hình demo Pi ${size.width}×${size.height} (${this.label}); sẵn sàng cho web và AI.`);
            this.wakeFirstFrameWaiters();
          }
        }
      } catch {
        this.stopReader();
      } finally {
        updating = false;
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      if (epoch !== this.workerEpoch) return;
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 8) {
        const length = buffer.readUInt32BE(0);
        const trackLength = buffer.readUInt32BE(4);
        if (length < 4 || length > 4 * 1024 * 1024 || trackLength > 1024 * 1024) {
          this.stopReader();
          return;
        }
        const total = 8 + length + trackLength;
        if (buffer.length < total) break;
        const frame = Buffer.from(buffer.subarray(8, 8 + length));
        const track = trackLength >= 4 ? Buffer.from(buffer.subarray(8 + length, total)) : undefined;
        latest = { frame, track };
        buffer = buffer.subarray(total);
      }
      if (latest && !updating) void drain();
    });

    const failed = () => {
      if (epoch === this.workerEpoch) {
        this.error = 'Không đọc được video demo qua luồng Pi.';
        this.stopReader();
      }
    };
    child.on('error', failed);
    child.stdin.on('error', failed);
    child.stderr.on('data', () => {});
    child.on('close', code => {
      if (epoch === this.workerEpoch) {
        this.child = undefined;
        this.streaming = false;
        ++this.workerEpoch;
        if (code === 0 && !this.loop) {
          // Natural EOF: mark camera off without tearing down PiSource's final
          // buffered frames so any in-flight /track/pi or /detect/pi completes
          // cleanly with 200 OK instead of throwing a false 503 disconnect.
          this.desired = false;
          log('PI DEMO', `Video demo "${this.label}" đã phát xong.`);
        } else {
          this.source.close();
          if (code !== 0) {
            this.error = 'Luồng phát video demo Pi bị ngắt.';
          }
        }
        this.wakeFirstFrameWaiters();
      }
    });

    child.stdin.write(JSON.stringify({
      video: this.videoPath,
      fps: this.fps,
      loop: this.loop,
      max_width: 1280,
      max_height: 720,
      dual: true,
    }) + '\n');
  }

  private stopReader() {
    ++this.workerEpoch;
    this.streaming = false;
    this.source.close();
    const child = this.child;
    this.child = undefined;
    this.wakeFirstFrameWaiters();
    if (!child) return;
    const stopped = new Promise<void>(resolveStopped => {
      const force = setTimeout(() => child.kill('SIGKILL'), 1000);
      child.once('close', () => { clearTimeout(force); resolveStopped(); });
      child.stdin.end();
    });
    this.readers.add(stopped);
    void stopped.finally(() => this.readers.delete(stopped));
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.stopVideo();
  }
}
