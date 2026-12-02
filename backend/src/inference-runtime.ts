import { HttpError } from './errors.js';
import { log } from './logger.js';
import type { InferenceEngine } from './types.js';

/** Keeps HTTP available while the local models initialize, and auto-restarts if the AI worker crashes. */
export class InferenceRuntime implements InferenceEngine {
  private engine?: InferenceEngine;
  private initialization?: Promise<void>;
  private shutdown?: Promise<void>;
  private failure?: Error;
  private closed = false;
  private abort = new AbortController();
  private restartTimer?: ReturnType<typeof setTimeout>;
  private restarts = 0;

  constructor(private readonly factory: (signal: AbortSignal) => Promise<InferenceEngine>) {}

  private ensureRestart() {
    if (this.closed || this.restartTimer || this.initialization || !this.engine || this.engine.ready) return;
    const delayMs = Math.min(5000, 1500 * (this.restarts + 1));
    this.restarts++;
    log('AI', `Luồng AI dừng bất ngờ; tự động khởi động lại sau ${(delayMs / 1000).toFixed(1)}s…`, 'warn');
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (this.closed) return;
      const stale = this.engine;
      this.engine = undefined;
      this.failure = undefined;
      void stale?.close().catch(() => {});
      void this.start().then(() => {
        if (this.ready) {
          this.restarts = 0;
          log('AI', 'Luồng AI đã tự phục hồi và sẵn sàng tiếp tục nhận diện.');
        }
      });
    }, delayMs);
    this.restartTimer.unref?.();
  }

  get ready() {
    if (!this.closed && this.engine && !this.engine.ready) this.ensureRestart();
    return !this.closed && this.engine?.ready === true;
  }
  get detector() { return this.engine?.detector ?? 'classroom' as const; }
  get capabilities() { return this.engine?.capabilities; }
  get metrics() { return this.engine?.metrics; }
  get startupState(): 'loading' | 'ready' | 'error' {
    return this.ready ? 'ready' : this.initialization ? 'loading' : this.failure || this.engine || this.closed ? 'error' : 'loading';
  }
  get startupError() {
    return this.failure?.message ?? this.engine?.startupError ?? (this.engine && !this.engine.ready
      ? 'Luồng AI đang tự khởi động lại. Vui lòng chờ vài giây.' : undefined);
  }

  start(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.initialization) return this.initialization;
    let run: Promise<void> | undefined;
    run = (async () => {
      try {
        const engine = await this.factory(this.abort.signal);
        if (this.closed) await engine.close();
        else {
          this.engine = engine;
          this.failure = undefined;
        }
      } catch (error) {
        if (!this.closed) this.failure = error instanceof Error ? error : new Error(String(error));
      } finally {
        if (this.initialization === run) this.initialization = undefined;
      }
    })();
    this.initialization = run;
    return run;
  }

  trackFrame(jpeg: Buffer, context: Parameters<NonNullable<InferenceEngine['trackFrame']>>[1]) {
    if (!this.ready) return Promise.reject(new HttpError(503,
      this.startupError ?? 'Backend đang nạp mô hình AI. Vui lòng chờ.'));
    if (!this.engine!.trackFrame) return Promise.reject(new HttpError(503, 'Backend chưa hỗ trợ luồng bám hình ảnh.'));
    return this.engine!.trackFrame(jpeg, context);
  }
  seedGeometry(sessionId: string, seeds: Parameters<NonNullable<InferenceEngine['seedGeometry']>>[1]) {
    if (this.ready) this.engine!.seedGeometry?.(sessionId, seeds);
  }
  detect(jpeg: Buffer, context?: Parameters<InferenceEngine['detect']>[1]) {
    if (!this.ready) return Promise.reject(new HttpError(503,
      this.startupError ?? 'Backend đang nạp mô hình AI. Vui lòng chờ.'));
    return this.engine!.detect(jpeg, context);
  }
  async detectFrame(jpeg: Buffer, context?: Parameters<NonNullable<InferenceEngine['detectFrame']>>[1]) {
    if (!this.ready) throw new HttpError(503, this.startupError ?? 'Backend đang nạp mô hình AI. Vui lòng chờ.');
    return this.engine!.detectFrame ? this.engine!.detectFrame(jpeg,context)
      : {people:await this.engine!.detect(jpeg,context),objects:[]};
  }
  configure(sessionId: string, features: import('./observation-settings.js').ActiveAIFeatures) {
    if (this.ready) this.engine?.configure?.(sessionId, features);
  }
  release(sessionId: string) { this.engine?.release?.(sessionId); }

  close(): Promise<void> {
    return this.shutdown ??= (async () => {
      this.closed = true;
      if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = undefined; }
      this.abort.abort();
      await this.initialization;
      await this.engine?.close();
    })();
  }
}
