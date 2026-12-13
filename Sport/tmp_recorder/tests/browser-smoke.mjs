import assert from 'node:assert/strict';
import { GUIDE_TREE } from '../pages/leitbilder/guide-tree.js';
import { flattenVideos } from '../tools/build-leitbilder.mjs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { access, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Der Ordner Videos/ darf frei umsortiert werden, deshalb kommt das Leitbild
// für den Offline-Test aus dem erzeugten Index statt aus einem festen Pfad.
const guideVideos = flattenVideos(GUIDE_TREE);
const pritschenGuide = guideVideos.find((video) => video.name === 'Pritschen seitlich') ?? guideVideos[0];
assert.ok(pritschenGuide, 'Im erzeugten Leitbild-Index steht kein Video.');
const pritschenVideoPath = path.join(appRoot, decodeURIComponent(pritschenGuide.src.split('?')[0]));
const pritschenVideoSize = (await stat(pritschenVideoPath)).size;
const guideCacheName = 'sportkamera-guides-store';
// Der Name des Shell-Caches trägt die Version aus service-worker.js. Er wird hier ausgelesen
// statt fest notiert, damit die Prüfung eine Versionsanhebung überlebt.
const workerSource = await readFile(path.join(appRoot, 'service-worker.js'), 'utf8');
const shellCacheName = `sportkamera-shell-${/CACHE_VERSION = '(v\d+)'/u.exec(workerSource)?.[1] ?? ''}`;
assert.match(shellCacheName, /^sportkamera-shell-v\d+$/u, 'Cache-Version aus service-worker.js nicht lesbar');
const tempRoot = await mkdtemp(path.join(tmpdir(), 'sportkamera-browser-'));
const profileDirectory = path.join(tempRoot, 'profile');
await mkdir(profileDirectory);

// Eine kurze, lokal erzeugte Y4M-Schleife macht die simulierte Kamera über
// mehrere aufeinanderfolgende getUserMedia-Aufrufe hinweg reproduzierbar.
const fakeVideoPath = path.join(tempRoot, 'fake-camera.y4m');
const fakeWidth = 320;
const fakeHeight = 240;
const fakeFrames = [Buffer.from(`YUV4MPEG2 W${fakeWidth} H${fakeHeight} F30:1 Ip A1:1 C420jpeg\n`,'ascii')];
for (let frameIndex = 0; frameIndex < 30; frameIndex += 1) {
  const yPlaneSize = fakeWidth * fakeHeight;
  const chromaPlaneSize = yPlaneSize / 4;
  const frame = Buffer.alloc(yPlaneSize + chromaPlaneSize * 2);
  for (let y = 0; y < fakeHeight; y += 1) {
    for (let x = 0; x < fakeWidth; x += 1) {
      frame[y * fakeWidth + x] = 48 + ((x + frameIndex * 5) % 160);
    }
  }
  frame.fill(92 + (frameIndex % 20), yPlaneSize, yPlaneSize + chromaPlaneSize);
  frame.fill(174 - (frameIndex % 20), yPlaneSize + chromaPlaneSize);
  fakeFrames.push(Buffer.from('FRAME\n', 'ascii'), frame);
}
await writeFile(fakeVideoPath, Buffer.concat(fakeFrames));

const chromeCandidates = process.platform === 'win32'
  ? [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ]
  : process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];

let chromePath = process.env.CHROME_PATH;
if (!chromePath) {
  for (const candidate of chromeCandidates) {
    try {
      await access(candidate);
      chromePath = candidate;
      break;
    } catch {
      // Nächsten lokal installierten Browser versuchen.
    }
  }
}
assert.ok(chromePath, 'Kein Chrome-/Edge-Browser für den optionalen Browsertest gefunden.');

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm'
};

// Simuliere die leeren HTTP-200-Antworten des Hosters beim ersten Start.
const emptyModules = new Set(['/app.js', '/media-store.js', '/pages/leitbilder/guide-tree.js']);
const recoveredModules = new Set();
const webServer = createServer(async (request, response) => {
  try {
    const requestUrl = new URL(request.url, 'http://127.0.0.1');
    if (requestUrl.pathname === '/upgrade-test.html') {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end('<!doctype html><link rel="icon" href="data:,">');
      return;
    }
    const pathname = requestUrl.pathname === '/' ? '/index.html' : requestUrl.pathname;
    if (emptyModules.has(pathname)) {
      if (!request.headers.range) {
        response.writeHead(200, { 'Content-Type': 'application/javascript', 'Content-Length': 0 });
        response.end();
        return;
      }
      recoveredModules.add(pathname);
    }
    const normalized = path.posix.normalize(decodeURIComponent(pathname)).replace(/^\.\.\//, '');
    const filePath = path.resolve(appRoot, `.${normalized}`);
    assert.ok(filePath.startsWith(appRoot + path.sep));
    const content = await readFile(filePath);
    const headers = {
      'Content-Type': mimeTypes[path.extname(filePath)] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'bytes'
    };
    const rangeMatch = request.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const requestedEnd = rangeMatch[2] ? Number(rangeMatch[2]) : content.length - 1;
      const end = Math.min(requestedEnd, content.length - 1);
      if (start >= content.length || start > end) {
        response.writeHead(416, { ...headers, 'Content-Range': `bytes */${content.length}` });
        response.end();
        return;
      }
      const partialContent = content.subarray(start, end + 1);
      response.writeHead(206, {
        ...headers,
        'Content-Length': partialContent.length,
        'Content-Range': `bytes ${start}-${end}/${content.length}`
      });
      response.end(partialContent);
      return;
    }
    response.writeHead(200, { ...headers, 'Content-Length': content.length });
    response.end(content);
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Nicht gefunden');
  }
});

await new Promise((resolve, reject) => {
  webServer.once('error', reject);
  webServer.listen(0, '127.0.0.1', resolve);
});
const appPort = webServer.address().port;
const appUrl = `http://127.0.0.1:${appPort}/`;
const testPassword = 'Eigenes Passwort im Browsertest';

const debugPortServer = createServer();
await new Promise((resolve, reject) => {
  debugPortServer.once('error', reject);
  debugPortServer.listen(0, '127.0.0.1', resolve);
});
const debugPort = debugPortServer.address().port;
await new Promise((resolve) => debugPortServer.close(resolve));

const chromeProcess = spawn(chromePath, [
  '--headless=new',
  `--remote-debugging-port=${debugPort}`,
  '--remote-debugging-address=127.0.0.1',
  `--user-data-dir=${profileDirectory}`,
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  `--use-file-for-fake-video-capture=${fakeVideoPath}`,
  '--autoplay-policy=no-user-gesture-required',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-domain-reliability',
  '--disable-features=MediaRouter,OptimizationHints,Translate',
  '--disable-sync',
  '--metrics-recording-only',
  '--no-default-browser-check',
  '--no-first-run',
  '--no-pings',
  '--window-size=1024,1366',
  'about:blank'
], {
  stdio: ['ignore', 'ignore', 'pipe'],
  windowsHide: true
});

let chromeError = '';
chromeProcess.stderr.setEncoding('utf8');
chromeProcess.stderr.on('data', (chunk) => {
  chromeError += chunk;
});

async function poll(callback, timeoutMs = 10_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await callback();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw lastError ?? new Error(`Bedingung nach ${timeoutMs} ms nicht erfüllt.`);
}

const targets = await poll(async () => {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
  if (!response.ok) return null;
  const list = await response.json();
  return list.some((target) => target.type === 'page') ? list : null;
});
const target = targets.find((entry) => entry.type === 'page');

class CdpClient {
  constructor(webSocketUrl) {
    this.socket = new WebSocket(webSocketUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, { once: true });
      this.socket.addEventListener('error', reject, { once: true });
    });
    this.socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) {
          pending.reject(new Error(`${message.error.message} (${message.error.code})`));
        } else {
          pending.resolve(message.result);
        }
        return;
      }
      for (const listener of this.listeners.get(message.method) ?? []) {
        listener(message.params);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP-Zeitüberschreitung bei ${method}`));
      }, 30_000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timeout);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timeout);
          reject(error);
        }
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, listener) {
    const listeners = this.listeners.get(method) ?? [];
    listeners.push(listener);
    this.listeners.set(method, listeners);
  }

  once(method) {
    return new Promise((resolve) => {
      const listener = (params) => {
        const listeners = this.listeners.get(method) ?? [];
        this.listeners.set(method, listeners.filter((entry) => entry !== listener));
        resolve(params);
      };
      this.on(method, listener);
    });
  }

  close() {
    this.socket.close();
  }
}

const client = new CdpClient(target.webSocketDebuggerUrl);
await client.connect();
await Promise.all([
  client.send('Page.enable'),
  client.send('Runtime.enable'),
  client.send('Network.enable'),
  client.send('Log.enable')
]);

const pageErrors = [];
const networkRequests = [];
client.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
  pageErrors.push(exceptionDetails.exception?.description ?? exceptionDetails.text);
});
client.on('Log.entryAdded', ({ entry }) => {
  if (entry.level === 'error') pageErrors.push(entry.text);
});
client.on('Network.requestWillBeSent', ({ request }) => {
  networkRequests.push({ method: request.method, url: request.url });
});

async function evaluate(expression) {
  const response = await client.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true
  });
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
  }
  return response.result.value;
}

async function waitFor(expression, timeoutMs = 10_000) {
  try {
    return await poll(() => evaluate(expression), timeoutMs, 100);
  } catch (error) {
    const diagnostic = await evaluate(`({
      view: document.body && document.body.dataset.view,
      error: document.querySelector('#error-message') && document.querySelector('#error-message').textContent,
      cameraStatus: document.querySelector('#camera-status') && document.querySelector('#camera-status').textContent,
      captureDisabled: document.querySelector('#capture-button') && document.querySelector('#capture-button').disabled,
      readyState: document.querySelector('#live-video') && document.querySelector('#live-video').readyState,
      videoWidth: document.querySelector('#live-video') && document.querySelector('#live-video').videoWidth,
      guideReadyState: document.querySelector('#guide-video') && document.querySelector('#guide-video').readyState,
      guideNetworkState: document.querySelector('#guide-video') && document.querySelector('#guide-video').networkState,
      guideError: document.querySelector('#guide-video') && document.querySelector('#guide-video').error && {
        code: document.querySelector('#guide-video').error.code,
        message: document.querySelector('#guide-video').error.message
      },
      visibility: document.visibilityState
    })`).catch(() => null);
    throw new Error(`${error.message} Zustand: ${JSON.stringify(diagnostic)}`);
  }
}

async function click(selector) {
  const encoded = JSON.stringify(selector);
  assert.equal(await evaluate(`document.querySelectorAll(${encoded}).length`), 1, `Selektor nicht eindeutig: ${selector}`);
  await evaluate(`document.querySelector(${encoded}).click(); true`);
}

async function exerciseAnnotation(triggerSelector, expectedTitle) {
  await click(triggerSelector);
  await waitFor(`document.querySelector('#annotation-dialog').open
    && document.querySelector('#annotation-frame-canvas').width > 0
    && document.querySelector('#annotation-drawing-canvas').width > 0`);
  assert.match(
    await evaluate(`document.querySelector('#annotation-dialog-title').textContent`),
    new RegExp(expectedTitle)
  );
  await click('[data-annotation-color="#ffd166"]');
  assert.equal(
    await evaluate(`document.querySelector('[data-annotation-tool="pen"]').getAttribute('aria-pressed')`),
    'true'
  );
  const drawnAlpha = await evaluate(`(() => {
    const canvas = document.querySelector('#annotation-drawing-canvas');
    const bounds = canvas.getBoundingClientRect();
    const x = bounds.left + bounds.width / 2;
    const y = bounds.top + bounds.height / 2;
    canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 7, pointerType: 'pen', clientX: x, clientY: y }));
    canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 7, pointerType: 'pen', clientX: x + 30, clientY: y + 15 }));
    canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 7, pointerType: 'pen', clientX: x + 30, clientY: y + 15 }));
    const sampleX = Math.floor(canvas.width / 2);
    const sampleY = Math.floor(canvas.height / 2);
    return canvas.getContext('2d').getImageData(sampleX, sampleY, 1, 1).data[3];
  })()`);
  assert.ok(drawnAlpha > 0, 'Der Stift hat keine sichtbare Annotation erzeugt');
  await click('[data-annotation-tool="eraser"]');
  const erasedAlpha = await evaluate(`(() => {
    const canvas = document.querySelector('#annotation-drawing-canvas');
    const bounds = canvas.getBoundingClientRect();
    const x = bounds.left + bounds.width / 2;
    const y = bounds.top + bounds.height / 2;
    canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 8, pointerType: 'touch', clientX: x, clientY: y }));
    canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 8, pointerType: 'touch', clientX: x, clientY: y }));
    const sampleX = Math.floor(canvas.width / 2);
    const sampleY = Math.floor(canvas.height / 2);
    return canvas.getContext('2d').getImageData(sampleX, sampleY, 1, 1).data[3];
  })()`);
  assert.equal(erasedAlpha, 0, 'Der Radierer hat die Annotation nicht entfernt');
  await click('#annotation-close');
  await waitFor(`!document.querySelector('#annotation-dialog').open
    && document.querySelector('#annotation-frame-canvas').width === 0
    && document.querySelector('#annotation-drawing-canvas').width === 0`);
}

async function navigate(url = appUrl) {
  const loaded = client.once('Page.loadEventFired');
  await client.send('Page.navigate', { url });
  await loaded;
  await waitFor(`document.readyState === 'complete'`);
}

async function reload({ keepLoginOpen = false } = {}) {
  const loaded = client.once('Page.loadEventFired');
  await client.send('Page.reload', { ignoreCache: true });
  await loaded;
  await waitFor(`document.readyState === 'complete'`);
  await waitFor(`document.querySelector('#account-dialog').open`);
  if (!keepLoginOpen) await click('#account-close');
}

async function finishAccountLogin() {
  await waitFor(`!document.querySelector('#account-dialog').open
    && !document.querySelector('#gallery-entry').hidden`);
}

async function setViewport(width, height) {
  await client.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width < 700,
    screenWidth: width,
    screenHeight: height
  });
}

async function screenshot(fileName) {
  const { data } = await client.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
    fromSurface: true
  });
  const targetPath = path.join(tempRoot, fileName);
  await writeFile(targetPath, Buffer.from(data, 'base64'));
  return targetPath;
}

const results = [];

try {
  await setViewport(1024, 1366);
  // Simuliere ein Update von Version 2 mit gespeichertem Zugang und lokaler Galerie.
  await navigate(appUrl + 'upgrade-test.html');
  await evaluate(`new Promise((resolve, reject) => {
    const request = indexedDB.open('sportkamera-media-idb-v1', 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('metadata', { keyPath: 'id' });
      db.createObjectStore('media').put(new Blob(['test']), 'probe');
      const settings = db.createObjectStore('settings');
      settings.put('test', 'webdav-settings');
      settings.put('opfs', 'storage-backend');
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => { request.result.close(); resolve(true); };
  })`);
  await navigate();
  await waitFor(`document.querySelector('#legal-notice').open`);
  assert.equal(await evaluate(`document.querySelector('#legal-notice-info a').href`),
    'https://www.datenschutz.sachsen.de/datenschutz-in-der-schule-4059.html');
  assert.deepEqual(recoveredModules, emptyModules);
  emptyModules.clear();
  assert.equal(await evaluate(`document.querySelector('#startup-status') === null`), true);
  results.push('Automatische Wiederherstellung nach leeren Skriptantworten');
  assert.equal(await evaluate(`document.querySelector('#account-dialog').open`), false);
  assert.match(await evaluate(`document.querySelector('#legal-notice').textContent`), /auf eigene Gefahr[\s\S]*DSGVO[\s\S]*keine Haftung/);
  await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 });
  await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 });
  assert.equal(await evaluate(`document.querySelector('#legal-notice').open`), true);
  await click('#legal-notice-confirm');
  await waitFor(`document.querySelector('#account-dialog').open
    && !document.querySelector('#account-setup-step').hidden`);
  await reload({ keepLoginOpen: true });
  assert.equal(await evaluate(`document.querySelector('#legal-notice').open || document.querySelector('.app-shell').inert`), false);
  results.push('Rechtlicher Hinweis vor der Anmeldung und nur bis zur ersten Bestätigung');
  assert.deepEqual(await evaluate(`new Promise((resolve, reject) => {
    const request = indexedDB.open('sportkamera-media-idb-v1');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(['settings', 'media']);
      const settings = tx.objectStore('settings');
      const credential = settings.count('webdav-settings');
      const backend = settings.get('storage-backend');
      const media = tx.objectStore('media').get('probe');
      tx.oncomplete = () => { db.close(); resolve([credential.result, backend.result, media.result.size]); };
      tx.onabort = () => reject(tx.error);
    };
  })`), [0, 'opfs', 4]);
  results.push('Upgrade entfernt den alten Serverzugang und erhält die lokalen Medien');
  await click('#account-close');
  assert.ok(await evaluate(`document.querySelector('.app-shell').getClientRects().length > 0`));
  const point = await evaluate(`(() => {
    const { x, y, width, height } = document.querySelector('#settings-button').getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2 };
  })()`);
  await client.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await waitFor(`document.querySelector('#account-dialog').open`);
  await client.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await click('#account-close');
  results.push('Zahnrad lässt sich per Touch öffnen');

  const initial = await evaluate(`({
    title: document.title,
    view: document.body.dataset.view,
    secure: window.isSecureContext,
    photoButtons: document.querySelectorAll('[data-start-mode="photo"]').length,
    videoButtons: document.querySelectorAll('[data-start-mode="video"]').length,
    delayButtons: document.querySelectorAll('#delay-entry').length,
    guideLinks: document.querySelectorAll('.guide-entry').length,
    externalResources: [...document.querySelectorAll('[src],[href]:not(a)')]
      .map((node) => node.src || node.href)
      .filter((url) => /^https?:/.test(url) && !url.startsWith(location.origin)),
    horizontalOverflow: document.documentElement.scrollWidth > innerWidth
  })`);
  assert.equal(initial.title, 'Sportkamera');
  assert.equal(initial.delayButtons, 1);
  assert.equal(initial.view, 'start');
  assert.equal(initial.secure, true);
  assert.equal(initial.photoButtons, 1);
  assert.equal(initial.videoButtons, 1);
  assert.equal(initial.guideLinks, 1);
  assert.deepEqual(initial.externalResources, []);
  assert.equal(initial.horizontalOverflow, false);
  results.push('Startansicht, HTTPS/localhost-Kontext und lokale Ressourcen');

  const portraitScreenshot = await screenshot('start-portrait.png');

  await click('#legal-notice-open');
  assert.equal(await evaluate(`document.querySelector('#legal-notice').open`), true);
  assert.equal(await evaluate(`document.querySelector('#legal-notice-info a').getClientRects().length > 0`), true);
  assert.equal(await evaluate(`document.querySelector('#legal-notice-confirm').textContent`), 'Schließen');
  await click('#legal-notice-confirm');
  assert.equal(await evaluate(`document.querySelector('dialog[open]') === null`), true);
  results.push('Rechtlichen Hinweis auf der Startseite erneut öffnen und schließen');

  await click('.guide-entry');
  await waitFor(`document.title === 'Leitbilder | Sportkamera'
    && document.querySelectorAll('#guides-list a').length >= 1
    && document.body.dataset.ready === 'true'`);
  await click('a[href="#/Spielsportarten"]');
  await waitFor(`document.title === 'Spielsportarten | Sportkamera'`);
  await click('a[href="#/Spielsportarten/Volleyball"]');
  await waitFor(`document.title === 'Volleyball | Sportkamera'
    && document.querySelectorAll('#guides-list a').length >= 2`);
  await click(`a[href="#/${pritschenGuide.path}"]`);
  await waitFor(`document.title === 'Pritschen seitlich | Sportkamera'
    && !document.querySelector('#guides-player').hidden
    && document.querySelector('#guide-video').readyState >= 1`);
  assert.equal(await evaluate(`document.querySelector('#guide-video').muted`), true);
  assert.equal(await evaluate(`document.querySelector('#guide-play-button').textContent.trim()`), '▶');
  await waitFor(`document.querySelector('#guide-video').readyState >= 2`);
  await waitFor(`document.querySelector('#guide-playback-time').value !== '0:00 / 0:00'`);
  await exerciseAnnotation('#guide-annotation-button', 'Pritschen seitlich');
  results.push('Leitbild-Frame mit Stift und Radierer annotieren und verwerfen');
  await click('[data-guide-speed="0.5"]');
  assert.equal(await evaluate(`document.querySelector('#guide-video').playbackRate`), 0.5);
  // Das Leitbild landet erst durch das Ansehen im Offline-Cache.
  // Die Adresse im Cache ist absolut; von dieser Unterseite aus zeigt ein
  // relativer Pfad ins Leere.
  await waitFor(`caches.open('${guideCacheName}')
    .then((cache) => cache.match('${appUrl}${pritschenGuide.src}'))
    .then(Boolean)`, 30_000);
  results.push('Leitbild wird beim Ansehen für die Offline-Nutzung abgelegt');
  await click('#guides-back');
  await waitFor(`document.title === 'Volleyball | Sportkamera'
    && document.querySelector('#guides-player').hidden`);
  await click('#guides-back');
  await waitFor(`document.title === 'Spielsportarten | Sportkamera'`);
  await click('#guides-back');
  await waitFor(`document.title === 'Leitbilder | Sportkamera'`);
  await click('#guides-back');
  await waitFor(`document.title === 'Sportkamera'
    && document.body.dataset.view === 'start'
    && document.body.dataset.ready === 'true'`);
  results.push('Leitbilder-Seite mit Individual- und Spielsportarten');

  await click('[data-start-mode="photo"]');
  await waitFor(`document.body.dataset.view === 'camera'
    && !document.querySelector('#capture-button').disabled
    && document.querySelector('#live-video').readyState >= 2
    && document.querySelector('#live-video').videoWidth > 0`);
  assert.equal(await evaluate(`document.querySelector('#live-video').srcObject.getAudioTracks().length`), 0);
  assert.equal(await evaluate(`document.querySelector('#live-video').srcObject.getVideoTracks().length`), 1);
  results.push('Kameraberechtigung und Livebild ohne Audiospur');

  await click('#capture-button');
  await waitFor(`document.body.dataset.view === 'preview' && document.querySelector('#photo-preview').src.startsWith('blob:')`);
  assert.equal(await evaluate(`document.querySelector('#photo-preview').hidden`), false);
  assert.equal(await evaluate(`document.querySelector('#photo-save-controls').hidden`), false);
  await click('#photo-save-button');
  await waitFor(`document.querySelector('#photo-save-button').getAttribute('aria-pressed') === 'true'`);
  results.push('Foto aufnehmen und dauerhaft in der lokalen Galerie speichern');

  await click('#discard-button');
  await waitFor(`document.body.dataset.view === 'start'`);
  const discarded = await evaluate(`({
    imageSource: document.querySelector('#photo-preview').getAttribute('src'),
    videoSource: document.querySelector('#video-preview').getAttribute('src'),
    liveStream: document.querySelector('#live-video').srcObject
  })`);
  assert.equal(discarded.imageSource, null);
  assert.equal(discarded.videoSource, null);
  assert.equal(discarded.liveStream, null);
  results.push('Verwerfen entfernt Medienquellen und Kamerastream');

  await click('[data-start-mode="photo"]');
  await waitFor(`!document.querySelector('#capture-button').disabled && document.querySelector('#live-video').videoWidth > 0`);
  await click('#switch-camera');
  await waitFor(`!document.querySelector('#capture-button').disabled && document.querySelector('#live-video').srcObject !== null`);
  assert.equal(await evaluate(`document.querySelector('#camera-facing-label').textContent`), 'Frontkamera');
  await click('[data-camera-mode="video"]');
  await waitFor(`document.querySelector('[data-camera-mode="video"]').getAttribute('aria-pressed') === 'true'
    && !document.querySelector('#capture-button').disabled`);
  results.push('Front-/Rückkamera- und Foto-/Video-Wechsel');

  await click('#capture-button');
  await waitFor(`!document.querySelector('#recording-indicator').hidden`);
  await new Promise((resolve) => setTimeout(resolve, 900));
  await click('#capture-button');
  await waitFor(`document.body.dataset.view === 'preview' && document.querySelector('#video-preview').src.startsWith('blob:')`, 15_000);
  assert.equal(await evaluate(`document.querySelector('#video-preview').hasAttribute('controls')`), false);
  assert.equal(await evaluate(`document.querySelector('#playback-controls').hidden`), false);
  assert.equal(await evaluate(`document.querySelector('#play-button').textContent.trim()`), '▶');
  assert.equal(await evaluate(`document.querySelector('#speed-menu summary').textContent.trim()`), '1×');
  await waitFor(`document.querySelector('#video-preview').readyState >= 2`);
  await exerciseAnnotation('#video-annotation-button', 'Eigene Aufnahme');
  results.push('Frame der eigenen Aufnahme temporär annotieren');
  await click('#video-save-button');
  await waitFor(`document.querySelector('#video-name-dialog').open`);
  await evaluate(`(() => {
    const input = document.querySelector('#video-name');
    input.value = 'Sprungwurf Test';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await click('#video-name-submit');
  await waitFor(`!document.querySelector('#video-name-dialog').open`);
  await waitFor(`document.querySelector('#video-save-button').getAttribute('aria-pressed') === 'true'`);
  results.push('Video manuell stoppen, benennen, lokal speichern und mit eigenen Steuerelementen anzeigen');

  await click('#speed-menu summary');
  await waitFor(`document.querySelector('#speed-menu').open`);
  await click('[data-speed="0.25"]');
  assert.equal(await evaluate(`document.querySelector('#video-preview').playbackRate`), 0.25);
  assert.equal(await evaluate(`document.querySelector('#speed-value').textContent`), '0,25×');
  assert.equal(await evaluate(`document.querySelector('#speed-menu').open`), false);
  await click('#speed-menu summary');
  await click('[data-speed="0.5"]');
  assert.equal(await evaluate(`document.querySelector('#video-preview').playbackRate`), 0.5);
  await click('#speed-menu summary');
  await click('[data-speed="1"]');
  assert.equal(await evaluate(`document.querySelector('#video-preview').playbackRate`), 1);

  assert.equal(await evaluate(`document.querySelector('#comparison-controls').hidden`), false);
  await click('#comparison-button');
  await waitFor(`document.querySelector('#comparison-picker').open
    && document.querySelectorAll('#comparison-list button').length >= 1
    && document.querySelector('#comparison-up').hidden`);
  await click('[data-comparison-path="Spielsportarten"]');
  await waitFor(`!document.querySelector('#comparison-up').hidden
    && document.querySelector('#comparison-breadcrumb').textContent === 'Spielsportarten'`);
  await click('#comparison-up');
  await waitFor(`document.querySelector('#comparison-up').hidden`);
  await click('[data-comparison-path="Spielsportarten"]');
  await click('[data-comparison-path="Spielsportarten/Volleyball"]');
  await waitFor(`document.querySelectorAll('#comparison-list button').length >= 2`);
  await click(`[data-comparison-path="${pritschenGuide.path}"]`);
  await waitFor(`!document.querySelector('#comparison-pane').hidden
    && !document.querySelector('#comparison-playback-controls').hidden
    && !document.querySelector('#comparison-picker').open
    && document.querySelector('#comparison-video').readyState >= 1`);
  assert.equal(await evaluate(`document.querySelector('#comparison-video').muted`), true);
  await waitFor(`document.querySelector('#comparison-video').readyState >= 2`);
  await exerciseAnnotation('#comparison-annotation-button', 'Pritschen seitlich');
  results.push('Frame des daneben geschalteten Leitbilds temporär annotieren');
  assert.equal(await evaluate(`document.querySelector('#preview-stage').classList.contains('comparing')`), true);
  const comparisonPlayerLayout = await evaluate(`(() => {
    const own = document.querySelector('#playback-controls').getBoundingClientRect();
    const guide = document.querySelector('#comparison-playback-controls').getBoundingClientRect();
    return {
      sameRow: Math.abs(own.top - guide.top) < 2,
      ownWidth: own.width,
      guideWidth: guide.width,
      viewportWidth: innerWidth
    };
  })()`);
  assert.equal(comparisonPlayerLayout.sameRow, true);
  assert.ok(comparisonPlayerLayout.ownWidth < comparisonPlayerLayout.viewportWidth * 0.6);
  assert.ok(comparisonPlayerLayout.guideWidth < comparisonPlayerLayout.viewportWidth * 0.6);

  await setViewport(844, 390);
  const compactLandscapeLayout = await evaluate(`(() => {
    const ownControls = document.querySelector('#playback-controls').getBoundingClientRect();
    const guideControls = document.querySelector('#comparison-playback-controls').getBoundingClientRect();
    const timeline = document.querySelector('#comparison-timeline').getBoundingClientRect();
    const speed = document.querySelector('#comparison-speed-menu summary').getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth > innerWidth,
      ownHeight: ownControls.height,
      guideHeight: guideControls.height,
      speedRightOfTimeline: speed.left >= timeline.right - 2
    };
  })()`);
  assert.equal(compactLandscapeLayout.overflow, false);
  assert.ok(compactLandscapeLayout.ownHeight < 155);
  assert.ok(compactLandscapeLayout.guideHeight < 155);
  assert.equal(compactLandscapeLayout.speedRightOfTimeline, true);
  await click('#comparison-annotation-button');
  await waitFor(`document.querySelector('#annotation-dialog').open
    && document.querySelector('#annotation-canvas-stage').clientWidth > 0`);
  const compactAnnotationLayout = await evaluate(`(() => {
    const dialog = document.querySelector('#annotation-dialog').getBoundingClientRect();
    const stage = document.querySelector('#annotation-canvas-stage').getBoundingClientRect();
    return {
      fitsViewport: dialog.left >= 0 && dialog.top >= 0 && dialog.right <= innerWidth && dialog.bottom <= innerHeight,
      usefulCanvas: stage.width > 200 && stage.height > 100,
      overflow: document.documentElement.scrollWidth > innerWidth
    };
  })()`);
  assert.equal(compactAnnotationLayout.fitsViewport, true);
  assert.equal(compactAnnotationLayout.usefulCanvas, true);
  assert.equal(compactAnnotationLayout.overflow, false);
  const compactAnnotationScreenshot = await screenshot('annotation-landscape.png');
  await click('#annotation-close');
  await waitFor(`!document.querySelector('#annotation-dialog').open`);
  results.push('Annotationsfenster passt vollständig ins Handy-Querformat');
  await click('#comparison-speed-menu summary');
  await waitFor(`document.querySelector('#comparison-speed-menu').open`);
  const upwardSpeedMenu = await evaluate(`(() => {
    const summary = document.querySelector('#comparison-speed-menu summary').getBoundingClientRect();
    const options = document.querySelector('#comparison-speed-menu .speed-options').getBoundingClientRect();
    return options.bottom <= summary.top + 2;
  })()`);
  assert.equal(upwardSpeedMenu, true);
  await click('#comparison-speed-menu summary');
  await setViewport(1024, 1366);

  await click('#speed-menu summary');
  await click('[data-speed="0.5"]');
  assert.equal(await evaluate(`document.querySelector('#video-preview').playbackRate`), 0.5);
  assert.equal(await evaluate(`document.querySelector('#comparison-video').playbackRate`), 1);
  await click('#play-button');
  await waitFor(`!document.querySelector('#video-preview').paused
    && document.querySelector('#comparison-video').paused`);
  assert.equal(await evaluate(`document.querySelector('#play-button').textContent.trim()`), 'Ⅱ');
  await click('#play-button');
  await waitFor(`document.querySelector('#video-preview').paused`);
  assert.equal(await evaluate(`document.querySelector('#play-button').textContent.trim()`), '▶');

  const ownSeek = await evaluate(`(() => {
    const timeline = document.querySelector('#timeline');
    timeline.value = '500';
    timeline.dispatchEvent(new Event('input', { bubbles: true }));
    return {
      ownTime: document.querySelector('#video-preview').currentTime,
      guideTime: document.querySelector('#comparison-video').currentTime
    };
  })()`);
  assert.ok(ownSeek.ownTime > 0);
  assert.equal(ownSeek.guideTime, 0);

  const ownTimeBeforeGuideSeek = await evaluate(`document.querySelector('#video-preview').currentTime`);
  await evaluate(`(() => {
    const timeline = document.querySelector('#comparison-timeline');
    timeline.value = '250';
    timeline.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor(`document.querySelector('#comparison-video').currentTime > 0`);
  const guideSeek = await evaluate(`({
    ownTime: document.querySelector('#video-preview').currentTime,
    guideTime: document.querySelector('#comparison-video').currentTime
  })`);
  assert.ok(guideSeek.guideTime > 0);
  assert.ok(Math.abs(guideSeek.ownTime - ownTimeBeforeGuideSeek) < 0.01);

  await click('#comparison-speed-menu summary');
  await waitFor(`document.querySelector('#comparison-speed-menu').open`);
  await click('[data-comparison-speed="0.25"]');
  assert.equal(await evaluate(`document.querySelector('#comparison-video').playbackRate`), 0.25);
  assert.equal(await evaluate(`document.querySelector('#comparison-speed-value').textContent`), '0,25×');
  assert.equal(await evaluate(`document.querySelector('#comparison-speed-menu').open`), false);
  assert.equal(await evaluate(`document.querySelector('#video-preview').playbackRate`), 0.5);
  await click('#comparison-play-button');
  await waitFor(`document.querySelector('#video-preview').paused
    && !document.querySelector('#comparison-video').paused`);
  await click('#comparison-play-button');
  await waitFor(`document.querySelector('#comparison-video').paused`);
  results.push('Eigene Aufnahme und Leitbild unabhängig steuern');

  await click('#comparison-remove');
  await waitFor(`document.querySelector('#comparison-pane').hidden
    && document.querySelector('#comparison-playback-controls').hidden
    && !document.querySelector('#preview-stage').classList.contains('comparing')`);
  await click('#speed-menu summary');
  await click('[data-speed="1"]');
  await click('#play-button');
  await waitFor(`!document.querySelector('#video-preview').paused`);
  await click('#play-button');
  await waitFor(`document.querySelector('#video-preview').paused`);
  results.push('Start/Pause sowie 0,25×, 0,5× und 1×');

  const videoPreviewScreenshot = await screenshot('video-preview-portrait.png');

  await click('#new-recording-button');
  await waitFor(`document.body.dataset.view === 'camera' && !document.querySelector('#capture-button').disabled`);
  await click('#capture-button');
  await waitFor(`!document.querySelector('#recording-indicator').hidden`);
  await waitFor(`document.body.dataset.view === 'preview' && document.querySelector('#video-preview').src.startsWith('blob:')`, 183_000);
  assert.equal(await evaluate(`document.querySelector('#recording-time').textContent`), '03:00.0');
  results.push('Automatisches Aufnahmeende nach 3 Minuten');

  await click('#new-recording-button');
  await waitFor(`document.body.dataset.view === 'camera' && !document.querySelector('#capture-button').disabled`);
  await click('#capture-button');
  await waitFor(`!document.querySelector('#recording-indicator').hidden`);
  const otherTab = await client.send('Target.createTarget', { url: 'about:blank' });
  try {
    await client.send('Target.activateTarget', { targetId: otherTab.targetId });
    await waitFor(`document.hidden && document.body.dataset.view === 'start'
      && document.querySelector('#live-video').srcObject === null`);
  } finally {
    await client.send('Target.activateTarget', { targetId: target.id });
    await client.send('Target.closeTarget', { targetId: otherTab.targetId });
  }
  await waitFor(`document.visibilityState === 'visible'`);
  results.push('Bereinigung beim Wechsel in den Hintergrund');
  await click('[data-start-mode="photo"]');
  await waitFor(`!document.querySelector('#capture-button').disabled && document.querySelector('#live-video').videoWidth > 0`);
  await click('#capture-button');
  await waitFor(`document.body.dataset.view === 'preview'`);
  await reload();
  assert.equal(await evaluate(`document.body.dataset.view`), 'start');
  assert.equal(await evaluate(`document.querySelector('#photo-preview').getAttribute('src')`), null);
  results.push('Neuladen stellt keine frühere Aufnahme wieder her');

  {
    await waitFor(`!document.querySelector('#settings-button').disabled`);
    await click('#settings-button');
    await waitFor(`document.querySelector('#account-dialog').open
      && !document.querySelector('#account-setup-step').hidden`);
    await evaluate(`(() => {
      document.querySelector('#account-new-password').value = ${JSON.stringify(testPassword)};
      document.querySelector('#account-confirm-password').value = 'Abweichende Wiederholung';
    })()`);
    await click('#account-setup-submit');
    await waitFor(`document.querySelector('#account-status').textContent.includes('stimmen nicht überein')`);
    await evaluate(`document.querySelector('#account-confirm-password').value = ${JSON.stringify(testPassword)}`);
    await click('#account-setup-submit');
    await finishAccountLogin();

    await reload({ keepLoginOpen: true });
    assert.equal(await evaluate(`document.querySelector('#account-setup-step').hidden`), true);
    await evaluate(`document.querySelector('#account-password').value = 'Falsches Passwort im Browsertest'`);
    await click('#account-password-submit');
    await waitFor(`document.querySelector('#account-status').textContent === 'Das Passwort ist nicht korrekt.'`);
    await evaluate(`(() => {
      document.querySelector('#account-password').value = ${JSON.stringify(testPassword)};
    })()`);
    await click('#account-password-submit');
    await finishAccountLogin();
    await click('#gallery-entry');
    await waitFor(`document.body.dataset.view === 'gallery'
      && document.querySelectorAll('.gallery-card').length >= 2`);
    const dates = await evaluate(`[...document.querySelectorAll('.gallery-card time')]
      .map((element) => Date.parse(element.dateTime))`);
    assert.deepEqual(dates, [...dates].sort((left, right) => right - left));
    assert.equal(
      await evaluate(`document.querySelector('.gallery-card[data-kind="video"] h2').textContent`),
      'Sprungwurf Test'
    );

    await click('.gallery-card[data-kind="video"] .gallery-card-preview[data-gallery-action="view"]');
    await waitFor(`document.querySelector('#gallery-viewer-dialog').open
      && document.querySelector('#gallery-viewer-video').src.startsWith('blob:')`);
    await click('#gallery-play-button');
    await waitFor(`document.querySelector('#gallery-viewer-video').readyState >= 2`);
    assert.equal(await evaluate(`document.querySelector('#gallery-viewer-title').textContent`), 'Sprungwurf Test');
    await exerciseAnnotation('#gallery-annotation-button', 'Sprungwurf Test');

    await evaluate(`(() => {
      window.__sportkameraOriginalAnchorClick = HTMLAnchorElement.prototype.click;
      window.__sportkameraDownload = null;
      HTMLAnchorElement.prototype.click = function captureDownload() {
        if (this.download) {
          window.__sportkameraDownload = { filename: this.download, href: this.href };
          return;
        }
        return window.__sportkameraOriginalAnchorClick.call(this);
      };
    })()`);
    await click('#gallery-download-button');
    await waitFor(`window.__sportkameraDownload !== null || (
      document.querySelector('#mp4-conversion-dialog').open
      && !document.querySelector('#mp4-conversion-download').hidden
    )`, 60_000);
    if (await evaluate(`document.querySelector('#mp4-conversion-dialog').open`)) {
      assert.equal(
        await evaluate(`document.querySelector('#mp4-conversion-title').textContent`),
        'MP4 ist bereit'
      );
      await click('#mp4-conversion-download');
      await waitFor(`window.__sportkameraDownload !== null`);
    }
    const galleryDownload = await evaluate(`(() => {
      const result = window.__sportkameraDownload;
      HTMLAnchorElement.prototype.click = window.__sportkameraOriginalAnchorClick;
      delete window.__sportkameraOriginalAnchorClick;
      delete window.__sportkameraDownload;
      return result;
    })()`);
    assert.match(galleryDownload.filename, /^Sprungwurf Test\.mp4$/);
    assert.match(galleryDownload.href, /^blob:/);
    await click('#gallery-viewer-close');
    await waitFor(`!document.querySelector('#gallery-viewer-dialog').open`);

    await click('.gallery-card[data-kind="photo"] [data-gallery-action="select"]');
    await waitFor(`document.querySelector('#gallery-selection-count').textContent.startsWith('1 ')
      && !document.querySelector('#gallery-download-selected').disabled`);
    await evaluate(`(() => {
      window.__sportkameraOriginalAnchorClick = HTMLAnchorElement.prototype.click;
      window.__sportkameraDownload = null;
      HTMLAnchorElement.prototype.click = function captureDownload() {
        if (this.download) {
          window.__sportkameraDownload = { filename: this.download, href: this.href };
          return;
        }
        return window.__sportkameraOriginalAnchorClick.call(this);
      };
    })()`);
    await click('#gallery-download-selected');
    await waitFor(`window.__sportkameraDownload !== null`);
    const selectedSingleDownload = await evaluate(`(() => {
      const result = window.__sportkameraDownload;
      HTMLAnchorElement.prototype.click = window.__sportkameraOriginalAnchorClick;
      delete window.__sportkameraOriginalAnchorClick;
      delete window.__sportkameraDownload;
      return result;
    })()`);
    assert.doesNotMatch(selectedSingleDownload.filename, /\.zip$/i);
    assert.match(selectedSingleDownload.href, /^blob:/);
    await click('.gallery-card[data-kind="photo"] [data-gallery-action="select"]');
    await waitFor(`document.querySelector('#gallery-selection-count').textContent === 'Keine Auswahl'`);

    await click('#gallery-select-all');
    await waitFor(`!document.querySelector('#gallery-download-selected').disabled
      && !document.querySelector('#gallery-delete-selected').disabled`);
    await evaluate(`(() => {
      window.__sportkameraOriginalAnchorClick = HTMLAnchorElement.prototype.click;
      window.__sportkameraDownload = null;
      HTMLAnchorElement.prototype.click = function captureDownload() {
        if (this.download) {
          window.__sportkameraDownload = { filename: this.download, href: this.href };
          return;
        }
        return window.__sportkameraOriginalAnchorClick.call(this);
      };
    })()`);
    await click('#gallery-download-selected');
    await waitFor(`window.__sportkameraDownload !== null`);
    const zipDownload = await evaluate(`(() => {
      const result = window.__sportkameraDownload;
      HTMLAnchorElement.prototype.click = window.__sportkameraOriginalAnchorClick;
      delete window.__sportkameraOriginalAnchorClick;
      delete window.__sportkameraDownload;
      return result;
    })()`);
    assert.match(zipDownload.filename, /^Sportkamera-Aufnahmen-\d{4}-\d{2}-\d{2}\.zip$/);
    assert.match(zipDownload.href, /^blob:/);
    await click('#gallery-delete-selected');
    await waitFor(`document.querySelector('#gallery-delete-dialog').open`);
    await click('#gallery-delete-confirm');
    await waitFor(`document.querySelectorAll('.gallery-card').length === 0
      && !document.querySelector('#gallery-empty').hidden`);
    await click('#settings-button');
    await waitFor(`document.querySelector('#account-dialog').open`);
    await click('#account-reset-tab');
    await evaluate(`(() => {
      const confirmation = document.querySelector('#account-reset-confirmation');
      confirmation.value = 'Zurücksetzen';
      confirmation.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor(`!document.querySelector('#account-reset-submit').disabled`);
    await click('#account-reset-submit');
    await waitFor(`!document.querySelector('#account-dialog').open
      && document.querySelector('#gallery-entry').hidden`);
    await click('#settings-button');
    await waitFor(`document.querySelector('#account-dialog').open
      && !document.querySelector('#account-setup-step').hidden`);
    await click('#account-close');
    results.push('Eigenes Passwort, Anmeldung nach Neuladen, geschützte Galerie, Einzel- und ZIP-Download, Annotation, Mehrfachlöschung und Komplett-Reset');
  }

  const workerState = await evaluate(`navigator.serviceWorker.ready.then((registration) => ({
    scope: registration.scope,
    state: registration.active && registration.active.state
  }))`);
  assert.equal(workerState.state, 'activated');
  assert.equal(workerState.scope, appUrl);
  const storageState = await evaluate(`Promise.all([
    caches.keys().then(async (names) => ({
      names,
      requests: (await Promise.all(names.map(async (name) => (await caches.open(name)).keys()))).flat().map((request) => request.url)
    })),
    indexedDB.databases().then((databases) => databases.map((database) => database.name))
  ]).then(([cacheState, databases]) => ({
    cacheState,
    databases,
    localStorageLength: localStorage.length,
    sessionStorageLength: sessionStorage.length
  }))`);
  assert.equal(storageState.localStorageLength, 0);
  assert.equal(storageState.sessionStorageLength, 0);
  assert.ok(storageState.databases.every((name) => [
    'sportkamera-media-idb-v1',
    'sportkamera-teacher-auth-idb-v1'
  ].includes(name)));
  assert.deepEqual(
    [...storageState.cacheState.names].sort(),
    [guideCacheName, shellCacheName].sort()
  );
  assert.ok(storageState.cacheState.requests.every((url) => !url.startsWith('blob:')));
  assert.ok(storageState.cacheState.requests.every((url) => url.startsWith(appUrl)));
  results.push('Web Storage und Service-Worker-Cache enthalten keine Nutzermedien; lokale Galerie bleibt isoliert');

  if (!(await evaluate(`navigator.serviceWorker.controller !== null`))) {
    await navigate(`${appUrl}?installed=1`);
  }
  await waitFor(`navigator.serviceWorker.controller !== null`, 5_000);
  await new Promise((resolve) => webServer.close(resolve));
  try {
    const offlineRange = await evaluate(`fetch('./${pritschenGuide.src}', {
      headers: { Range: 'bytes=0-31' }
    }).then(async (response) => ({
      status: response.status,
      contentRange: response.headers.get('content-range'),
      length: (await response.arrayBuffer()).byteLength
    }))`);
    assert.equal(offlineRange.status, 206);
    assert.equal(offlineRange.contentRange, `bytes 0-31/${pritschenVideoSize}`);
    assert.equal(offlineRange.length, 32);

    await navigate(`${appUrl}pages/leitbilder/index.html#/${pritschenGuide.path}`);
    await waitFor(`document.title === 'Pritschen seitlich | Sportkamera'
      && document.querySelector('#guide-video').readyState >= 1`);
    assert.equal(await evaluate(`document.querySelector('#guide-video').error`), null);

    await navigate(appUrl);
    assert.equal(await evaluate(`document.title`), 'Sportkamera');
    assert.equal(await evaluate(`document.body.dataset.view`), 'start');
    await waitFor(`document.querySelector('#legal-notice').open`);
    await click('#legal-notice-confirm');
    await waitFor(`document.querySelector('#account-dialog').open`);
    results.push('Nach dem Komplett-Reset erscheint der Hinweis auch offline erneut');
  } finally {
    await new Promise((resolve, reject) => {
      webServer.once('error', reject);
      webServer.listen(appPort, '127.0.0.1', resolve);
    });
  }
  results.push('Offline-Start und Leitbild-Wiedergabe mit Byte-Range aus getrennten App-Caches');

  await setViewport(1366, 1024);
  await reload();
  const landscapeLayout = await evaluate(`({
    overflow: document.documentElement.scrollWidth > innerWidth,
    startColumns: getComputedStyle(document.querySelector('#start-view')).gridTemplateColumns,
    modePanelWidth: document.querySelector('.mode-panel').getBoundingClientRect().width
  })`);
  assert.equal(landscapeLayout.overflow, false);
  assert.notEqual(landscapeLayout.startColumns, 'none');
  assert.ok(landscapeLayout.modePanelWidth > 0 && landscapeLayout.modePanelWidth <= 680);
  const landscapeScreenshot = await screenshot('start-landscape.png');
  await click('[data-start-mode="photo"]');
  await waitFor(`document.body.dataset.view === 'camera'
    && !document.querySelector('#capture-button').disabled
    && document.querySelector('#live-video').videoWidth > 0`);
  const landscapeCameraLayout = await evaluate(`({
    overflow: document.documentElement.scrollWidth > innerWidth,
    stageWidth: document.querySelector('#camera-stage').getBoundingClientRect().width,
    captureSize: document.querySelector('#capture-button').getBoundingClientRect().width
  })`);
  assert.equal(landscapeCameraLayout.overflow, false);
  assert.ok(landscapeCameraLayout.stageWidth <= 1366);
  assert.ok(landscapeCameraLayout.captureSize >= 44);
  const landscapeCameraScreenshot = await screenshot('camera-landscape.png');
  await setViewport(1366, 768);
  const shallowLandscape = await evaluate(`(() => {
    const capture = document.querySelector('#capture-button').getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth > innerWidth,
      captureVisible: capture.top >= 0 && capture.bottom <= innerHeight
    };
  })()`);
  assert.equal(shallowLandscape.overflow, false);
  assert.equal(shallowLandscape.captureVisible, true);
  await click('#camera-back');
  await waitFor(`document.body.dataset.view === 'start'`);

  await setViewport(390, 844);
  await reload();
  const mobileLayout = await evaluate(`({
    overflow: document.documentElement.scrollWidth > innerWidth,
    modeButtons: [...document.querySelectorAll('[data-start-mode]')].map((button) => {
      const box = button.getBoundingClientRect();
      return { width: box.width, height: box.height };
    }),
    viewport: [innerWidth, innerHeight]
  })`);
  assert.equal(mobileLayout.overflow, false);
  assert.deepEqual(mobileLayout.viewport, [390, 844]);
  assert.ok(mobileLayout.modeButtons.every(({ width, height }) => width >= 44 && height >= 44));
  const mobileScreenshot = await screenshot('start-mobile.png');
  const noticePosition = await evaluate(`(() => {
    const link = document.querySelector('#legal-notice-open');
    const { left, right, top, bottom } = link.getBoundingClientRect();
    return {
      aligned: innerWidth - right < 40 && left > 0 && bottom <= innerHeight && innerHeight - bottom < 32,
      clear: top >= document.querySelector('.guide-entry').getBoundingClientRect().bottom
    };
  })()`);
  assert.deepEqual(noticePosition, { aligned: true, clear: true });
  await click('[data-start-mode="photo"]');
  await waitFor(`document.body.dataset.view === 'camera'
    && !document.querySelector('#capture-button').disabled
    && document.querySelector('#live-video').videoWidth > 0`);
  assert.equal(await evaluate(`document.documentElement.scrollWidth > innerWidth`), false);
  assert.equal(await evaluate(`document.querySelector('#legal-notice-open').getClientRects().length`), 0);
  const mobileCameraScreenshot = await screenshot('camera-mobile.png');
  await click('#capture-button');
  await waitFor(`document.body.dataset.view === 'preview' && document.querySelector('#photo-preview').src.startsWith('blob:')`);
  assert.equal(await evaluate(`document.documentElement.scrollWidth > innerWidth`), false);
  await click('#preview-back');
  await waitFor(`document.body.dataset.view === 'start' && !document.querySelector('#photo-preview').hasAttribute('src')`);
  results.push('Responsive Hoch-, Quer- und Smartphone-Ansichten ohne horizontales Überlaufen');
  results.push('Interne Zurück-Schaltfläche verwirft die Aufnahme vor dem Ansichtswechsel');

  await evaluate(`Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
    configurable: true,
    value: () => Promise.reject(new DOMException('Kamerazugriff verweigert', 'NotAllowedError'))
  }); true`);
  await click('[data-start-mode="photo"]');
  await waitFor(`document.body.dataset.view === 'error'`);
  assert.match(await evaluate(`document.querySelector('#error-message').textContent`), /abgelehnt/);
  results.push('Verständlicher Fehler bei verweigerter Kameraberechtigung');

  const injection = await client.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `Object.defineProperty(MediaRecorder, 'isTypeSupported', { configurable: true, value: () => false });`
  });
  await reload();
  await click('[data-start-mode="video"]');
  await waitFor(`document.body.dataset.view === 'error'`);
  assert.match(await evaluate(`document.querySelector('#error-message').textContent`), /WebM- oder MP4/);
  await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: injection.identifier });
  results.push('Verständlicher Fehler bei nicht unterstütztem Recorder-Format');

  const transmitted = networkRequests.filter(({ url }) => /^https?:/.test(url));
  assert.ok(transmitted.every(({ url }) => url.startsWith(appUrl)), 'Externer Netzwerkrequest entdeckt');
  assert.ok(transmitted.every(({ method }) => method === 'GET'), 'Nicht lesender Netzwerkrequest entdeckt');
  results.push('Keine externen, schreibenden oder Medien-Netzwerkübertragungen');

  assert.deepEqual(pageErrors, [], `Browserfehler entdeckt:\n${pageErrors.join('\n')}`);

  console.log(`Browser-Abnahme erfolgreich: ${results.length} Prüfpunkte.`);
  results.forEach((result) => console.log(`✓ ${result}`));
  console.log(`SCREENSHOT_PORTRAIT=${portraitScreenshot}`);
  console.log(`SCREENSHOT_PREVIEW=${videoPreviewScreenshot}`);
  console.log(`SCREENSHOT_ANNOTATION=${compactAnnotationScreenshot}`);
  console.log(`SCREENSHOT_LANDSCAPE=${landscapeScreenshot}`);
  console.log(`SCREENSHOT_CAMERA_LANDSCAPE=${landscapeCameraScreenshot}`);
  console.log(`SCREENSHOT_MOBILE=${mobileScreenshot}`);
  console.log(`SCREENSHOT_CAMERA_MOBILE=${mobileCameraScreenshot}`);
} finally {
  try {
    await client.send('Browser.close');
  } catch {
    chromeProcess.kill();
  }
  client.close();
  await new Promise((resolve) => webServer.close(resolve));
  await new Promise((resolve) => {
    if (chromeProcess.exitCode !== null) {
      resolve();
      return;
    }
    const timeout = setTimeout(() => {
      chromeProcess.kill();
      resolve();
    }, 5_000);
    chromeProcess.once('exit', () => {
      clearTimeout(timeout);
      resolve();
    });
  });
  await rm(profileDirectory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
}

if (chromeError && process.env.DEBUG_BROWSER_TEST) {
  console.error(chromeError);
}
