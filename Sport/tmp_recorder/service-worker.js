const CACHE_PREFIX = 'sportkamera-shell-';
const GUIDE_CACHE_PREFIX = 'sportkamera-guides-';
const CACHE_VERSION = 'v66';
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}`;
const GUIDE_CACHE_NAME = `${GUIDE_CACHE_PREFIX}store`;

// Nur diese statischen Dateien dürfen in Cache Storage gelangen.
const APP_SHELL = Object.freeze([
  './',
  './index.html',
  './styles.css?v=48',
  './annotation.js?v=29',
  './media-store.js?v=33',
  './teacher-auth.js?v=32',
  './media-utils.js?v=39',
  './video-converter.js?v=35',
  './zip-utils.js?v=33',
  './app.js?v=57',
  './startup.js?v=1',
  './pages/leitbilder/guide-tree.js?v=e354de49'
]);

// Eine fehlende Zusatzdatei darf die Wiederherstellung der Kamera nicht blockieren.
const EXTRA_FILES = Object.freeze([
  './vendor/mediabunny/mediabunny-1.55.2.min.js?v=1.55.2',
  './manifest.webmanifest',
  './styles.css?v=41',
  './pages/leitbilder/index.html',
  './pages/leitbilder/styles.css?v=39',
  './pages/leitbilder/app.js?v=43',
  './icons/favicon-64.png',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
]);

const GUIDE_VIDEOS = Object.freeze([
  './Videos/Kr%C3%A4ftigung/Sprungkraft/Sprungkrafttraining.mp4?v=8cc902f6',
  './Videos/Spielsportarten/Volleyball/Angriffsschlag.mp4?v=a7ebcfb6',
  './Videos/Spielsportarten/Volleyball/Aufschlag%20von%20Oben.mp4?v=191b9cb1',
  './Videos/Spielsportarten/Volleyball/Aufschlag%20von%20Unten.mp4?v=3594d3a9',
  './Videos/Spielsportarten/Volleyball/Pritschen%20seitlich.mp4?v=c829a942',
  './Videos/Spielsportarten/Volleyball/Unteres%20Zuspiel.mp4?v=b2fd72c4'
]);

const EXTRA_URLS = new Set(EXTRA_FILES.map((path) => new URL(path, self.location.href).href));
const ALLOWED_URLS = new Set([...APP_SHELL.map((path) => new URL(path, self.location.href).href), ...EXTRA_URLS]);
const GUIDE_VIDEO_URLS = new Set(GUIDE_VIDEOS.map((path) => new URL(path, self.location.href).href));
const OFFLINE_DOCUMENT = new URL('./index.html', self.location.href).href;

function rangeNotSatisfiable(size) {
  return new Response(null, {
    status: 416,
    headers: {
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes */${size}`
    }
  });
}

async function createVideoResponse(request, cachedResponse) {
  const rangeHeader = request.headers.get('range');
  if (!rangeHeader) {
    return cachedResponse;
  }

  const videoBlob = await cachedResponse.blob();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match || (!match[1] && !match[2]) || videoBlob.size === 0) {
    return rangeNotSatisfiable(videoBlob.size);
  }

  let start;
  let end;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return rangeNotSatisfiable(videoBlob.size);
    }
    start = Math.max(videoBlob.size - suffixLength, 0);
    end = videoBlob.size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : videoBlob.size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      return rangeNotSatisfiable(videoBlob.size);
    }
    end = Math.min(end, videoBlob.size - 1);
  }

  if (start < 0 || start >= videoBlob.size || start > end) {
    return rangeNotSatisfiable(videoBlob.size);
  }

  const partialBlob = videoBlob.slice(start, end + 1, videoBlob.type || 'video/mp4');
  const headers = new Headers(cachedResponse.headers);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Length', String(partialBlob.size));
  headers.set('Content-Range', `bytes ${start}-${end}/${videoBlob.size}`);

  return new Response(partialBlob, {
    status: 206,
    statusText: 'Partial Content',
    headers
  });
}

const guideDownloads = new Set();

/**
 * Legt ein Leitbild beim ersten Ansehen vollständig im Offline-Cache ab.
 * Das ist die einzige Stelle, an der der Service Worker etwas dynamisch
 * speichert, und sie greift ausschließlich für Adressen aus GUIDE_VIDEO_URLS.
 */
async function cacheGuideVideo(url) {
  if (!GUIDE_VIDEO_URLS.has(url) || guideDownloads.has(url)) {
    return;
  }
  const cache = await caches.open(GUIDE_CACHE_NAME);
  if (await cache.match(url)) {
    return;
  }
  guideDownloads.add(url);
  try {
    const response = await fetch(url);
    if (response.ok && response.status === 200) {
      await cache.put(url, response);
    }
  } catch {
    // Ohne Netz bleibt das Leitbild ungecacht und wird beim nächsten Mal geholt.
  } finally {
    guideDownloads.delete(url);
  }
}

async function serveGuideVideo(request, url) {
  const cache = await caches.open(GUIDE_CACHE_NAME);
  const cachedResponse = await cache.match(url);
  if (cachedResponse) {
    return createVideoResponse(request, cachedResponse);
  }
  return fetch(request);
}

/** Entfernt Leitbilder, die nicht mehr im Index stehen oder ersetzt wurden. */
async function pruneGuideCache() {
  const cache = await caches.open(GUIDE_CACHE_NAME);
  const requests = await cache.keys();
  await Promise.all(
    requests
      .filter((request) => !GUIDE_VIDEO_URLS.has(request.url))
      .map((request) => cache.delete(request))
  );
}

async function loadShellFile(url) {
  const response = await fetch(url, { cache: 'reload' });
  if (response.status === 200 && (await response.clone().arrayBuffer()).byteLength > 0) {
    return response;
  }

  // GitHub Pages lieferte für einzelne Skripte HTTP 200 mit leerem Inhalt.
  // Ein Abruf ab Byte 0 kann die vollständige, unkomprimierte Datei liefern.
  const retry = await fetch(url, { cache: 'no-store', headers: { Range: 'bytes=0-' } });
  const bytes = await retry.arrayBuffer();
  const completeRange = retry.status === 206
    && retry.headers.get('Content-Range') === `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength}`;
  if (!bytes.byteLength || (retry.status !== 200 && !completeRange)) {
    throw new Error(`Unvollständige App-Datei: ${url}`);
  }
  // Cache Storage akzeptiert keine 206-Antworten.
  const headers = new Headers(retry.headers);
  for (const key of ['Content-Range', 'Content-Encoding', 'Content-Length', 'Vary']) headers.delete(key);
  return new Response(bytes, { headers });
}

async function installShell() {
  const files = await Promise.all([...ALLOWED_URLS].map(async (url) => {
    try {
      return [url, await loadShellFile(url)];
    } catch (error) {
      if (!EXTRA_URLS.has(url)) throw error;
      return null;
    }
  }));
  const cache = await caches.open(CACHE_NAME);
  await Promise.all(files.filter(Boolean).map(([url, response]) => cache.put(url, response)));
  await self.skipWaiting();
}

self.addEventListener('install', (event) => event.waitUntil(installShell()));

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(
        names
          .filter((name) => (
            (name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
            || (name.startsWith(GUIDE_CACHE_PREFIX) && name !== GUIDE_CACHE_NAME)
          ))
          .map((name) => caches.delete(name))
      ))
      .then(() => pruneGuideCache())
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') {
    return;
  }

  const requestUrl = new URL(request.url);
  if (requestUrl.origin !== self.location.origin) {
    return;
  }

  // Navigationen werden online geladen; offline folgt die passende gecachte Seite.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).then((response) => {
        if (response.headers.get('Content-Length') === '0') throw new Error('Leere Seite');
        return response;
      }).catch(() => (
        caches.match(request, { ignoreSearch: true })
          .then((cachedResponse) => cachedResponse || caches.match(OFFLINE_DOCUMENT))
      ))
    );
    return;
  }

  if (GUIDE_VIDEO_URLS.has(requestUrl.href)) {
    event.respondWith(serveGuideVideo(request, requestUrl.href));
    event.waitUntil(cacheGuideVideo(requestUrl.href));
    return;
  }

  // Blob-URLs und alle nicht ausdrücklich genannten Requests werden nie gecacht.
  if (!ALLOWED_URLS.has(requestUrl.href)) {
    return;
  }

  event.respondWith(
    caches.match(request).then((cachedResponse) => cachedResponse || loadShellFile(request.url))
  );
});
