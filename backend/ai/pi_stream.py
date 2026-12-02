"""Read RTSP or a 1x realtime local demo video using bundled OpenCV/FFmpeg.
Emits length-prefixed binary JPEG frames on stdout, matching the Pi camera pipeline.
"""
import json
import os
import struct
import sys
import threading
import time
import socket
from urllib.parse import urlsplit, urlunsplit

os.environ['OPENCV_FFMPEG_LOGLEVEL'] = '-8'
os.environ['OPENCV_FFMPEG_CAPTURE_OPTIONS'] = 'rtsp_transport;tcp|fflags;nobuffer|flags;low_delay'
import cv2

JPEG_QUALITY = 78
TRACK_JPEG_QUALITY = 70
TRACK_MAX_EDGE = 480


def emit_frame(frame, max_width=0, max_height=0, dual=False):
    if max_width > 0 and max_height > 0:
        h, w = frame.shape[:2]
        if w > max_width or h > max_height:
            scale = min(max_width / float(w), max_height / float(h))
            frame = cv2.resize(
                frame,
                (max(1, round(w * scale)), max(1, round(h * scale))),
                interpolation=cv2.INTER_AREA,
            )
    ok, jpeg = cv2.imencode('.jpg', frame, [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY])
    if not ok or jpeg.nbytes > 4 * 1024 * 1024:
        return
    if not dual:
        sys.stdout.buffer.write(struct.pack('>I', jpeg.nbytes))
        sys.stdout.buffer.write(jpeg.tobytes())
        sys.stdout.buffer.flush()
        return
    h, w = frame.shape[:2]
    if max(w, h) > TRACK_MAX_EDGE:
        scale = TRACK_MAX_EDGE / float(max(w, h))
        small = cv2.resize(
            frame,
            (max(1, round(w * scale)), max(1, round(h * scale))),
            interpolation=cv2.INTER_LINEAR,
        )
    else:
        small = frame
    ok_t, track_jpeg = cv2.imencode('.jpg', small, [cv2.IMWRITE_JPEG_QUALITY, TRACK_JPEG_QUALITY])
    track_bytes = track_jpeg.tobytes() if (ok_t and track_jpeg.nbytes <= 1024 * 1024) else b''
    sys.stdout.buffer.write(struct.pack('>II', jpeg.nbytes, len(track_bytes)))
    sys.stdout.buffer.write(jpeg.tobytes())
    if track_bytes:
        sys.stdout.buffer.write(track_bytes)
    sys.stdout.buffer.flush()


def run_video(config, stopped):
    video_path = str(config['video'])
    target_fps = max(5.0, min(30.0, float(config.get('fps', 25))))
    loop_enabled = bool(config.get('loop', False))
    max_width = int(config.get('max_width', 1280))
    max_height = int(config.get('max_height', 720))
    dual = bool(config.get('dual', False))

    capture = cv2.VideoCapture(video_path)
    if not capture.isOpened():
        raise RuntimeError('Demo video unavailable')
    raw_fps = float(capture.get(cv2.CAP_PROP_FPS) or 25.0)
    fallback_fps = raw_fps if 5.0 <= raw_fps <= 60.0 else 25.0
    throttle_output = target_fps < (fallback_fps - 0.5)
    min_emit_interval = 1.0 / target_fps

    start_wall = time.monotonic()
    last_emit_wall = -1.0
    frame_index = 0
    try:
        while not stopped.is_set():
            ok, grabbed = capture.read()
            if not ok:
                if loop_enabled:
                    capture.set(cv2.CAP_PROP_POS_FRAMES, 0)
                    start_wall = time.monotonic()
                    last_emit_wall = -1.0
                    frame_index = 0
                    continue
                break
            pts_ms = float(capture.get(cv2.CAP_PROP_POS_MSEC) or 0.0)
            target_sec = (pts_ms / 1000.0) if (pts_ms > 0.0 and frame_index > 0) else (frame_index / fallback_fps)
            frame_index += 1

            # Pace strictly to 1.0x real wall-clock presentation timestamp (handles VFR & CFR).
            while not stopped.is_set():
                due_in = (start_wall + target_sec) - time.monotonic()
                if due_in <= 0.002:
                    break
                stopped.wait(min(due_in, 0.02))
            if stopped.is_set():
                break

            now = time.monotonic()
            if throttle_output and last_emit_wall >= 0.0 and (now - last_emit_wall) < (min_emit_interval * 0.88):
                continue
            emit_frame(grabbed, max_width=max_width, max_height=max_height, dual=dual)
            last_emit_wall = now
    finally:
        capture.release()


def run_rtsp(config, stopped):
    url = urlsplit(config['url'])
    if url.hostname and url.hostname.endswith('.local'):
        credentials = url.netloc.rsplit('@', 1)[0] + '@' if '@' in url.netloc else ''
        config['url'] = urlunsplit(url._replace(netloc=credentials + socket.gethostbyname(url.hostname) + ':' + str(url.port or 8554)))
    capture = cv2.VideoCapture(config['url'], cv2.CAP_FFMPEG, [
        cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, 4000, cv2.CAP_PROP_READ_TIMEOUT_MSEC, 6000,
        # H264 has no B frames. FFmpeg's automatic frame threading can otherwise
        # hold up to 16 decoded frames (~0.5 s at 30 FPS) before returning them.
        cv2.CAP_PROP_N_THREADS, 1])
    if not capture.isOpened():
        raise RuntimeError('RTSP unavailable')
    condition = threading.Condition()
    latest = [None]

    def read():
        try:
            while not stopped.is_set():
                ok, frame = capture.read()
                if not ok:
                    break
                with condition:
                    latest[0] = (time.monotonic(), frame)
                    condition.notify()
        finally:
            stopped.set()
            with condition:
                condition.notify()

    def watch_stop():
        stopped.wait()
        with condition:
            condition.notify()

    threading.Thread(target=read, daemon=True).start()
    threading.Thread(target=watch_stop, daemon=True).start()
    dual = bool(config.get('dual', False))
    try:
        while not stopped.is_set():
            with condition:
                condition.wait_for(lambda: latest[0] is not None or stopped.is_set(), timeout=6)
                item, latest[0] = latest[0], None
            if stopped.is_set() or item is None:
                break
            captured, frame = item
            if time.monotonic() - captured > 1.0:
                continue
            emit_frame(frame, dual=dual)
    finally:
        stopped.set()
        # read() owns capture; process termination bounds a blocked native read.


def main():
    # URL / video config is sent over stdin, never exposed in process arguments or logs.
    config = json.loads(sys.stdin.buffer.readline(8192))
    cv2.setLogLevel(0)
    cv2.setNumThreads(1)
    stopped = threading.Event()

    def parent():
        # Parent closing stdin also stops this worker, including on Windows.
        sys.stdin.buffer.read()
        stopped.set()

    threading.Thread(target=parent, daemon=True).start()
    try:
        if config.get('video'):
            run_video(config, stopped)
        else:
            run_rtsp(config, stopped)
    finally:
        stopped.set()


if __name__ == '__main__':
    try:
        main()
    except (Exception, BrokenPipeError):
        print('Pi video reader disconnected.', file=sys.stderr)
        sys.exit(1)
