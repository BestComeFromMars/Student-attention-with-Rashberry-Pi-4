import { createServer, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { loadEnvFile } from 'node:process';
import { parseEnv } from 'node:util';
import { localAIEnv } from '../backend/local-ai-env.mjs';
import { findFreePort, reclaimPort } from './runtime.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const backend = resolve(root, 'backend');

function usage() {
  console.log('Cach dung:');
  console.log('  .\\model run <file-video> [so-RAM-GB] [--ram 8GB] [--fps 15] [--loop] [--objects] [--width 1280] [--standalone] [--no-browser] [--desktop]');
  console.log('');
  console.log('Mac dinh chay video 1x realtime qua DUNG luong Raspberry Pi 4 (PiSource -> /track/pi -> /detect/pi):');
  console.log('  - Neu web backend (npm start) dang chay: tu dong noi thang vao backend dang chay.');
  console.log('  - Neu chua chay npm start: tu khoi dong backend + web dung luong Pi 4 realtime.');
  console.log('');
  console.log('Vi du:');
  console.log('  .\\model run class100.mp4');
  console.log('  .\\model run class100.mp4 --loop');
  console.log('  .\\model run class100.mp4 8GB --standalone');
  console.log('  .\\model run "backend\\tests\\video real class\\class101.mp4" --objects');
}

function parseRamMb(raw) {
  const match = /^(\d+(?:\.\d+)?)\s*(gb|g|mb|m)?$/i.exec(String(raw ?? '').trim());
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = (match[2] ?? '').toLowerCase();
  if (unit === 'mb' || unit === 'm' || (!unit && amount >= 512)) {
    return Math.round(amount);
  }
  return Math.round(amount * 1024);
}

const rawArgs = process.argv.slice(2);
const args = rawArgs[0] === 'run' ? rawArgs.slice(1) : rawArgs;
if (!args.length || args.includes('--help') || args.includes('-h')) {
  usage();
  process.exit(args.length ? 0 : 1);
}

const flags = [];
const positionals = [];
let ramArg = null;
for (let i = 0; i < args.length; i++) {
  const token = args[i];
  if (token === '--ram' && i + 1 < args.length) {
    ramArg = args[++i];
  } else if (token.startsWith('--ram=')) {
    ramArg = token.slice('--ram='.length);
  } else if (token.startsWith('--')) {
    flags.push(token);
    if (['--width', '--headless-smoke', '--fps'].includes(token) && i + 1 < args.length) {
      flags.push(args[++i]);
    }
  } else {
    positionals.push(token);
  }
}

if (ramArg === null && positionals.length >= 2 && parseRamMb(positionals.at(-1)) !== null) {
  ramArg = positionals.pop();
}
const videoArg = positionals.length ? positionals.join(' ') : null;

let ramMb = null;
if (ramArg !== null) {
  ramMb = parseRamMb(ramArg);
  if (ramMb === null) {
    console.error(`MODEL: Gia tri RAM khong hop le: "${ramArg}". Vi du hop le: 8, 8GB, 16, 16GB, 8192MB.`);
    process.exit(1);
  }
}

if (!videoArg) {
  usage();
  process.exit(1);
}

const option = (key, fallback) => {
  const idx = flags.indexOf(key);
  if (idx === -1 || idx + 1 >= flags.length) return fallback;
  const value = Number(flags[idx + 1]);
  return Number.isFinite(value) ? value : fallback;
};

const fps = Math.max(5, Math.min(30, option('--fps', 25)));
const loop = flags.includes('--loop');
const objects = flags.includes('--objects');
const standalone = flags.includes('--standalone');
const noBrowser = flags.includes('--no-browser');
const desktop = flags.includes('--desktop') || flags.includes('--no-pixel-track');
const smoke = option('--headless-smoke', 0);
const width = option('--width', 1280);

async function resolveVideo(input) {
  const withExt = input.toLowerCase().endsWith('.mp4') ? input : `${input}.mp4`;
  const candidates = [
    resolve(process.cwd(), input),
    resolve(root, input),
    resolve(backend, 'tests/video real class', withExt),
    resolve(backend, 'tests/videos', withExt),
    resolve(backend, 'tests/test_results', withExt),
  ];
  for (const candidate of candidates) {
    if ((await stat(candidate).catch(() => null))?.isFile()) return candidate;
  }
  throw new Error(`Khong tim thay video: ${input}`);
}

const remote = /^https?:\/\//i.test(videoArg);
const videoPath = remote ? new URL(videoArg).href : await resolveVideo(videoArg);
if (videoPath.toLowerCase().includes(`${resolve(backend, 'tests/test_results').toLowerCase()}`)) {
  console.warn('CANH BAO: Video nay nam trong backend\\tests\\test_results (da in san khung tu lan xuat truoc).');
  console.warn('          Nen dung video goc trong "backend\\tests\\video real class" hoac "backend\\tests\\videos" de khong bi ve de 2 lop khung.');
}

async function resolveBrowserExecutable() {
  const executablePath = process.env.CHROME_PATH || (process.platform === 'win32' &&
    [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean)
      .flatMap(dir => ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe'].map(file => resolve(dir, file))));
  let executable = typeof executablePath === 'string' ? executablePath : undefined;
  if (Array.isArray(executablePath)) {
    for (const candidate of executablePath) {
      if ((await stat(candidate).catch(() => null))?.isFile()) {
        executable = candidate;
        break;
      }
    }
  }
  return executable;
}

let activeBrowser = null;
async function openBrowserPage(targetUrl, { requirePiRoute = true } = {}) {
  const requireFrontend = createRequire(resolve(root, 'frontend/package.json'));
  const { chromium } = requireFrontend('playwright-core');
  const executable = await resolveBrowserExecutable();
  const browser = await chromium.launch({
    executablePath: executable,
    headless: smoke > 0,
    args: ['--autoplay-policy=no-user-gesture-required'],
  });
  activeBrowser = browser;
  try {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    const ended = new Promise(done => {
      page.once('close', done);
      browser.once('disconnected', done);
    });
    console.log('MODEL: ' + targetUrl);
    if (smoke > 0) {
      const detectPath = requirePiRoute ? '/detect/pi' : '/detect';
      const trackPath = requirePiRoute ? '/track/pi' : '/track';
      let trackOk = 0, detectOk = 0, sumMs = 0, maxPeople = 0, maxFaces = 0, lastMemMb = 0;
      const alerts = new Set();
      page.on('response', async res => {
        const u = res.url();
        if (u.endsWith(trackPath) && res.ok()) {
          trackOk++;
        } else if (u.endsWith(detectPath) && res.ok()) {
          detectOk++;
          try {
            const data = await res.json();
            sumMs += data.processingMs || 0;
            if (data.memory?.availableMB !== undefined) lastMemMb = data.memory.availableMB;
            const vis = (data.tracks || []).filter(t => t.status === 'visible');
            if (vis.length > maxPeople) maxPeople = vis.length;
            const faces = vis.filter(t => t.faceVisibility === 'visible').length;
            if (faces > maxFaces) maxFaces = faces;
            for (const t of vis) {
              for (const a of (t.alerts || [])) alerts.add(`${t.id}:${a.type}`);
            }
          } catch {}
        }
      });
      await Promise.all([
        page.waitForResponse(r => r.url().endsWith(trackPath) && r.ok(), { timeout: 60000 }),
        page.waitForResponse(r => r.url().endsWith(detectPath) && r.ok(), { timeout: 120000 }),
        page.goto(targetUrl, { waitUntil: 'domcontentloaded' }),
      ]);
      await page.locator('.pixel-preview[data-frame-id]').waitFor({ timeout: 30000 });
      await page.waitForTimeout(smoke * 1000);
      console.log(`MODEL: web ${trackPath} + ${detectPath} + pixel preview OK`);
      console.log('MODEL_SUMMARY: ' + JSON.stringify({
        video: basename(remote ? new URL(videoPath).pathname : videoPath),
        trackFrames: trackOk,
        aiFrames: detectOk,
        avgAiMs: detectOk ? Math.round(sumMs / detectOk) : 0,
        maxPeople,
        maxFaces,
        availableRamMB: lastMemMb,
        alerts: [...alerts],
      }));
    } else {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
      await ended;
    }
  } finally {
    activeBrowser = null;
    await browser.close().catch(() => {});
  }
}

async function probeBackendOrigin(backendOrigin) {
  try {
    const health = await fetch(`${backendOrigin}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (!health.ok) return null;
    const data = await health.json().catch(() => null);
    if (!data || data.detector !== 'classroom' || typeof data.modelReady !== 'boolean') return null;
    return data;
  } catch {
    return null;
  }
}

async function detectRunningBackend() {
  let config = {};
  try { config = parseEnv(await readFile(resolve(backend, '.env'), 'utf8')); } catch {}
  const preferredPort = Number(process.env.PORT || config.PORT || 3001);
  const candidates = [];
  try {
    const saved = JSON.parse(await readFile(resolve(root, '.runtime/backend.json'), 'utf8'));
    if (typeof saved?.origin === 'string') candidates.push(saved.origin);
  } catch {}
  for (let offset = 0; offset < 10; offset++) {
    const origin = `http://127.0.0.1:${preferredPort + offset}`;
    if (!candidates.includes(origin)) candidates.push(origin);
  }
  for (const backendOrigin of candidates) {
    const data = await probeBackendOrigin(backendOrigin);
    if (!data) continue;
    const webOrigin = 'http://localhost:3000';
    let webAvailable = false;
    try {
      const webCheck = await fetch(`${webOrigin}/api/health`, { signal: AbortSignal.timeout(1200) });
      const webHealth = webCheck.ok ? await webCheck.json().catch(() => null) : null;
      webAvailable = Boolean(webHealth && webHealth.detector === 'classroom');
    } catch {}
    return { backendOrigin, webOrigin: webAvailable ? webOrigin : null, health: data };
  }
  return null;
}

async function createFrontendBridgeServer(backendOrigin) {
  await buildWorkspace('frontend');
  const requireBackend = createRequire(resolve(backend, 'package.json'));
  const express = requireBackend('express');
  const bridgeApp = express();
  const target = new URL(backendOrigin);
  bridgeApp.use('/api', (req, res) => {
    const upstream = httpRequest({
      hostname: target.hostname,
      port: target.port,
      path: req.originalUrl,
      method: req.method,
      headers: { ...req.headers, host: target.host },
    }, upRes => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.status(502).json({ error: 'Mất kết nối tới backend đang chạy.' });
      else res.destroy();
    });
    req.once('close', () => { if (!req.complete) upstream.destroy(); });
    req.pipe(upstream);
  });
  bridgeApp.use(express.static(resolve(root, 'frontend/dist')));
  const bridgeServer = createServer(bridgeApp);
  bridgeServer.keepAliveTimeout = 65_000;
  bridgeServer.headersTimeout = 66_000;
  await new Promise((ok, fail) => { bridgeServer.once('error', fail); bridgeServer.listen(0, '127.0.0.1', ok); });
  return bridgeServer;
}

async function attachToRunningBackend(running) {
  const startRes = await fetch(`${running.backendOrigin}/api/pi/demo/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Pi-Control': '1' },
    body: JSON.stringify({
      videoPath,
      loop,
      fps,
      label: basename(videoPath),
      autoStart: noBrowser,
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (startRes.status === 404) return false;
  if (!startRes.ok) {
    const body = await startRes.json().catch(() => ({}));
    throw new Error(body.error || `Khong gan duoc video vao backend dang chay (${startRes.status}).`);
  }
  const status = await startRes.json();
  console.log(`MODEL: Da noi TRUC TIEP video "${basename(videoPath)}" (${fps} FPS${loop ? ', lap' : ''}) vao luong Raspberry Pi 4 cua backend dang chay (${running.backendOrigin}).`);
  if (!running.health.modelReady) {
    console.log('MODEL: Backend dang nap AI; luong Pi demo se tu phat ngay khi AI san sang.');
  } else {
    console.log(`MODEL: Trang thai luong Pi = ${status.state}.`);
  }

  let released = false;
  let bridgeServer = null;
  const detach = async () => {
    if (released) return;
    released = true;
    if (bridgeServer) {
      bridgeServer.closeAllConnections();
      await new Promise(done => bridgeServer.close(done));
      bridgeServer = null;
    }
    await fetch(`${running.backendOrigin}/api/pi/demo/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Pi-Control': '1' },
      body: '{}',
      signal: AbortSignal.timeout(4000),
    }).catch(() => {});
    console.log('MODEL: Da ngat video demo va tra luong Pi ve che do thiet bi that.');
  };

  let stopWait;
  const waitUntilSignal = new Promise(resolveWait => { stopWait = resolveWait; });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      void activeBrowser?.close().catch(() => {});
      stopWait?.();
    });
  }

  try {
    if (!noBrowser) {
      let uiOrigin = running.webOrigin;
      if (!uiOrigin) {
        bridgeServer = await createFrontendBridgeServer(running.backendOrigin);
        uiOrigin = 'http://127.0.0.1:' + bridgeServer.address().port;
      }
      const url = new URL(uiOrigin);
      url.searchParams.set('piDemo', '1');
      if (objects) url.searchParams.set('objects', '1');
      await openBrowserPage(url.href, { requirePiRoute: true });
    } else {
      console.log(`MODEL: Dang phat video qua luong Pi 4 (${running.webOrigin ?? running.backendOrigin}). Nhan Ctrl+C de dung.`);
      await waitUntilSignal;
    }
  } finally {
    await detach();
  }
  return true;
}

async function buildWorkspace(name) {
  await new Promise((ok, fail) => {
    const child = spawn(process.execPath, [resolve(root, 'scripts/build.mjs'), name], {
      cwd: root, stdio: 'inherit', windowsHide: true,
    });
    child.once('error', fail);
    child.once('exit', code => code === 0 ? ok() : fail(new Error('Build ' + name + ' failed (' + code + ')')));
  });
}

// Always attach directly into an already-running backend (`npm start` or `cd backend && npm start`)
// so `./model run`, Web Frontend, and Raspberry Pi 4 always share ONE single backend process.
if (!desktop && !standalone && !remote) {
  const running = await detectRunningBackend();
  if (running) {
    if (ramMb !== null) {
      console.log(`MODEL: Dang noi vao 1 backend duy nhat dang chay (${running.backendOrigin}); them --standalone neu muon thu profile RAM rieng.`);
    }
    const attached = await attachToRunningBackend(running);
    if (attached) process.exit(0);
    console.warn('MODEL: Backend dang chay la phien ban cu (chua co /api/pi/demo/start); chuyen sang che do khoi dong backend moi.');
  }
}

await buildWorkspace('backend');

try { loadEnvFile(resolve(backend, '.env')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
delete process.env.AI_EXPORT_SERIAL_NATIVE;
delete process.env.AI_EXPORT_VIDEO_TIMELINE;
if (ramMb !== null) {
  process.env.AI_PROFILE = 'auto';
  process.env.AI_PROFILE_RAM_MB = String(ramMb);
}
const env = await localAIEnv(backend);
for (const key of ['TEMP', 'TMP', 'TMPDIR']) process.env[key] = env.TEMP;

const [{ createClassroomRuntime }, { createApp }, { PiSource }, { PiController }, { PiDemoController }] = await Promise.all([
  import('../backend/dist/inference.js'),
  import('../backend/dist/app.js'),
  import('../backend/dist/pi-source.js'),
  import('../backend/dist/pi-controller.js'),
  import('../backend/dist/pi-demo.js'),
]);

console.log('MODEL: Dang nap model AI...');
const engine = createClassroomRuntime();
await engine.start();
if (!engine.ready) {
  console.error('MODEL: Khong nap duoc AI runtime:', engine.startupError ?? 'Unknown error');
  await engine.close();
  process.exit(1);
}
if (engine.capabilities) {
  console.log(`MODEL: AI san sang (profile=${engine.capabilities.profile ?? 'auto'}, people=${engine.capabilities.people}, faces=${engine.capabilities.faces})`);
}

const requireBackend = createRequire(resolve(backend, 'package.json'));
const express = requireBackend('express');
const { HistoryStore } = await import('../backend/dist/history-store.js');
const { Sessions } = await import('../backend/dist/sessions.js');
const isolated = standalone || smoke > 0;
const runtimeStateFile = resolve(root, '.runtime/backend.json');
const history = new HistoryStore(isolated ? resolve(root, '.runtime/model-history') : resolve(root, 'uploads/detection-history'));
const sessions = new Sessions();
const pi = new PiSource();
const piController = !isolated && process.env.PI_CONTROL_URL ? new PiController(pi, {
  url: process.env.PI_CONTROL_URL, token: process.env.PI_TOKEN ?? '',
  rtspUrl: process.env.PI_RTSP_URL ?? '', ready: () => engine.ready,
}) : undefined;
const piDemo = new PiDemoController(pi, {
  ready: () => engine.ready,
  onActivate: () => piController?.suspend(),
  onDeactivate: () => piController?.resume(),
});
const app = express();
const server = createServer(app);
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 120_000;
let preview, closing = false, wroteRuntimeState = false;
async function cleanup() {
  if (closing) return;
  closing = true;
  await activeBrowser?.close().catch(() => {});
  preview?.kill();
  if (wroteRuntimeState) await rm(runtimeStateFile, { force: true }).catch(() => {});
  sessions.close(engine);
  pi.close();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  await Promise.all([piDemo.close(), piController?.close(), engine.close(), history.close()]);
}
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void cleanup(); });

try {
  if (!desktop) {
    await buildWorkspace('frontend');
    if (remote) {
      app.get('/__model/video', async (req, res, next) => {
        const abort = new AbortController();
        res.once('close', () => abort.abort());
        try {
          const upstream = await fetch(videoPath, { headers: req.headers.range ? { Range: req.headers.range } : {}, signal: abort.signal });
          res.status(upstream.status);
          for (const key of ['content-type', 'accept-ranges', 'content-range']) {
            if (upstream.headers.has(key)) res.set(key, upstream.headers.get(key));
          }
          if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
          else res.end();
        } catch (error) { if (!abort.signal.aborted) next(error); }
      });
    }
    app.use(express.static(resolve(root, 'frontend/dist')));
  }
  app.use(createApp({ engine, pi, sessions, piToken: isolated ? undefined : process.env.PI_TOKEN, piController, piDemo, history }));
  let listenPort = 0;
  let listenHost = '127.0.0.1';
  if (!isolated) {
    const preferredPort = Number(process.env.PORT || 3001);
    listenHost = process.env.HOST || '0.0.0.0';
    await reclaimPort(preferredPort, listenHost);
    listenPort = await findFreePort(preferredPort, listenHost);
  }
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(listenPort, listenHost, ok); });
  const boundPort = server.address().port;
  if (!isolated) {
    await mkdir(dirname(runtimeStateFile), { recursive: true });
    await writeFile(runtimeStateFile, JSON.stringify({
      pid: process.pid,
      port: boundPort,
      origin: `http://127.0.0.1:${boundPort}`,
      startedAt: Date.now(),
    }));
    wroteRuntimeState = true;
    piController?.start();
    console.log(`MODEL: Khoi chay 1 backend duy nhat tai http://localhost:${boundPort} (dung chung cho Web, ./model run va Raspberry Pi 4).`);
  }
  const origin = 'http://127.0.0.1:' + boundPort;
  let uiOrigin = origin;
  if (!isolated && !desktop) {
    try {
      const webCheck = await fetch('http://localhost:3000/api/health', { signal: AbortSignal.timeout(1200) });
      const webHealth = webCheck.ok ? await webCheck.json().catch(() => null) : null;
      if (webHealth?.detector === 'classroom') uiOrigin = 'http://localhost:3000';
    } catch {}
  }
  if (desktop) {
    if (remote) throw new Error('Desktop preview requires a local video file.');
    preview = spawn(resolve(backend, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'), [
      resolve(root, 'scripts/live_video_preview.py'), '--video', videoPath, '--api', origin + '/api', ...flags.filter(f => f !== '--desktop' && f !== '--standalone' && f !== '--no-browser')
    ], { cwd: root, env, stdio: 'inherit' });
    process.exitCode = await new Promise((ok, fail) => { preview.once('error', fail); preview.once('exit', code => ok(code ?? 1)); });
  } else if (remote) {
    const url = new URL(origin);
    url.searchParams.set('modelVideo', basename(new URL(videoPath).pathname));
    if (loop) url.searchParams.set('loop', '1');
    if (objects) url.searchParams.set('objects', '1');
    await openBrowserPage(url.href, { requirePiRoute: false });
  } else {
    // Route local demo video through the EXACT Raspberry Pi 4 realtime backend pipeline.
    await piDemo.startVideo({
      videoPath,
      loop,
      fps,
      label: basename(videoPath),
      autoStart: noBrowser,
    });
    const url = new URL(uiOrigin);
    url.searchParams.set('piDemo', '1');
    if (objects) url.searchParams.set('objects', '1');
    if (noBrowser) {
      console.log(`MODEL: Dang phat video qua luong Pi 4 tai ${url.href}. Nhan Ctrl+C de dung.`);
      await new Promise(resolveWait => {
        for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, resolveWait);
      });
    } else {
      await openBrowserPage(url.href, { requirePiRoute: true });
    }
  }
} finally { await cleanup(); }
