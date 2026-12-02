import type { Response } from 'express';
import sharp from 'sharp';
import { HttpError } from './errors.js';
import { log } from './logger.js';

export interface PiFrame {
  frameId: number;
  jpeg: Buffer;
  receivedAt: number;
  trackingJpeg?: Promise<Buffer>;
}

/** Fast zero-copy JPEG SOF0/SOF1/SOF2 dimension parser (~0.01 ms vs sharp ~10 ms). */
function parseJpegSize(jpeg: Buffer): { width: number; height: number } | null {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 3 < jpeg.length) {
    if (jpeg[offset] !== 0xff) return null;
    while (offset < jpeg.length && jpeg[offset] === 0xff) offset++;
    if (offset >= jpeg.length) return null;
    const marker = jpeg[offset++];
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > jpeg.length) return null;
    const length = jpeg.readUInt16BE(offset);
    if (length < 2 || offset + length > jpeg.length) return null;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (length < 7) return null;
      const height = jpeg.readUInt16BE(offset + 3);
      const width = jpeg.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += length;
  }
  return null;
}

export class PiSource {
  private jpeg: Buffer | null = null;
  // Only compressed JPEGs are retained. Geometry and AI refer to the same camera frame.
  private recent = new Map<number, PiFrame>();
  private receivedAt = 0;
  private width = 0;
  private height = 0;
  private viewers = new Map<Response, { blocked: boolean; pending: boolean; onDrain: () => void }>();
  private waiters = new Set<() => void>();
  private revision = 0;
  private updateSequence = 0;
  private publishedSequence = 0;
  constructor(private readonly maxRecent = 90) {}
  status() {
    const fresh = this.jpeg !== null && Date.now() - this.receivedAt < 5000;
    if (!fresh && this.jpeg !== null && Date.now() - this.receivedAt >= 10000 && this.viewers.size === 0) {
      this.recent.clear();
      this.jpeg = null;
    }
    return { online: fresh, width: this.width, height: this.height, receivedAt: this.receivedAt };
  }
  async update(jpeg: Buffer, decoded = false, trackingJpeg?: Buffer) {
    const revision = this.revision;
    const sequence = ++this.updateSequence;
    let width: number;
    let height: number;
    const fast = decoded ? parseJpegSize(jpeg) : null;
    if (fast) {
      width = fast.width;
      height = fast.height;
    } else {
      const image = sharp(jpeg, { limitInputPixels: 12_000_000, failOn: 'error' });
      const metadata = await image.metadata();
      if (metadata.format !== 'jpeg' || !metadata.width || !metadata.height) throw new HttpError(422, 'Ảnh Raspberry Pi phải là JPEG hợp lệ.');
      // The private RTSP reader has just decoded and encoded these pixels. Avoid
      // decoding them a second time here; uploads still undergo full validation.
      if (!decoded) await image.stats();
      width = metadata.width;
      height = metadata.height;
    }
    // Validation runs asynchronously. A slower older upload must never replace
    // a newer camera frame that has already reached the video stream.
    if (revision !== this.revision || sequence <= this.publishedSequence) return;
    this.publishedSequence=sequence;
    this.jpeg = jpeg;
    this.width = width;
    this.height = height;
    // Keep capture timestamps strictly nondecreasing so NTP clock steps never
    // trigger a tracker rejection on the pixel geometry path.
    this.receivedAt = Math.max(this.receivedAt, Date.now());
    this.recent.set(sequence, {
      frameId: sequence,
      jpeg,
      receivedAt: this.receivedAt,
      ...(trackingJpeg && trackingJpeg.length >= 4 ? { trackingJpeg: Promise.resolve(trackingJpeg) } : {}),
    });
    while (this.recent.size > this.maxRecent) this.recent.delete(this.recent.keys().next().value!);
    this.wakeWaiters();
    for (const viewer of this.viewers.keys()) this.writeFrame(viewer);
  }
  frame() {
    if (!this.status().online || !this.jpeg) throw new HttpError(503, 'Raspberry Pi chưa kết nối hoặc đã mất nguồn hình.');
    return this.jpeg;
  }
  snapshot(frameId = this.publishedSequence): PiFrame {
    this.frame();
    const frame = this.recent.get(frameId);
    if (!frame) throw new HttpError(408, 'Khung hình Pi đã hết hạn.');
    return frame;
  }
  trackingImage(frame: PiFrame): Promise<Buffer> {
    if (!frame.trackingJpeg) {
      frame.trackingJpeg = sharp(frame.jpeg).resize({
        width: 480, height: 480, fit: 'inside', withoutEnlargement: true,
      }).jpeg({ quality: 72 }).toBuffer();
      void frame.trackingJpeg.catch(() => { frame.trackingJpeg = undefined; });
    }
    return frame.trackingJpeg;
  }
  async waitForFrame(previousFrameId: number, waitMs: number, signal?: AbortSignal): Promise<PiFrame | null> {
    const current = this.snapshot();
    if (current.frameId !== previousFrameId) return current;
    const bounded = Math.min(1000, Math.max(0, Math.floor(waitMs)));
    if (bounded <= 0 || signal?.aborted) return null;
    const revision = this.revision;
    await new Promise<void>(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.waiters.delete(finish);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, bounded);
      this.waiters.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
      if (this.publishedSequence !== previousFrameId || this.revision !== revision) finish();
    });
    if (signal?.aborted || this.revision !== revision || !this.status().online) return null;
    const next = this.recent.get(this.publishedSequence);
    return next && next.frameId !== previousFrameId ? next : null;
  }
  private wakeWaiters() {
    if (!this.waiters.size) return;
    for (const wake of [...this.waiters]) wake();
  }
  stream(response: Response) {
    this.frame();
    response.status(200);
    response.setHeader('Content-Type', 'multipart/x-mixed-replace; boundary=student-attention');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Accel-Buffering', 'no');
    response.socket?.setNoDelay(true);
    response.flushHeaders();
    const state = { blocked: false, pending: false, onDrain: () => {
      state.blocked = false;
      if (state.pending) { state.pending = false; this.writeFrame(response); }
    } };
    this.viewers.set(response, state);
    log('CAMERA WEB', `Đã mở video Pi trên web (${this.viewers.size} kết nối).`);
    response.on('drain', state.onDrain);
    const disconnect = () => {
      response.off('drain', state.onDrain);
      if (this.viewers.delete(response)) log('CAMERA WEB', `Đã đóng video Pi trên web (${this.viewers.size} kết nối còn lại).`);
    };
    // Network writes finish asynchronously, outside Express's error handler.
    // A failed browser connection must not become an unhandled stream error.
    // Keep the listener through close to absorb an already queued late error.
    response.on('error', disconnect);
    response.once('close', disconnect);
    this.writeFrame(response);
  }
  private writeFrame(response: Response) {
    const state = this.viewers.get(response);
    if (!this.jpeg || response.destroyed || !state) { this.viewers.delete(response); return; }
    // Finish one multipart frame before writing another. A slow viewer gets
    // only the newest frame on drain, never a queue of old movements.
    if (state.blocked) { state.pending = true; return; }
    const header = Buffer.from('--student-attention\r\nContent-Type: image/jpeg\r\nContent-Length: ' + this.jpeg.length + '\r\n\r\n');
    state.blocked = !response.write(Buffer.concat([header, this.jpeg, Buffer.from('\r\n')]));
  }
  close() {
    ++this.revision;
    this.wakeWaiters();
    for (const [viewer, state] of this.viewers) { viewer.off('drain', state.onDrain); viewer.end(); }
    this.viewers.clear();
    this.recent.clear();
    this.jpeg = null;
    this.receivedAt = this.width = this.height = 0;
  }
}
