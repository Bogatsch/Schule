import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { GUIDE_TREE } from '../pages/leitbilder/guide-tree.js';
import { flattenVideos } from '../tools/build-leitbilder.mjs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerSource = await readFile(path.join(root, 'service-worker.js'), 'utf8');
const listeners = new Map();
const workerScope = {
  location: new URL('https://example.test/Sport/tmp_recorder/service-worker.js'),
  addEventListener(type, listener) {
    listeners.set(type, listener);
  },
  skipWaiting() {}
};
const context = vm.createContext({
  Blob,
  Headers,
  Request,
  Response,
  URL,
  caches: {
    open: async () => ({ addAll: async () => {}, match: async () => null }),
    keys: async () => []
  },
  fetch: async () => new Response(),
  self: workerScope
});

vm.runInContext(`${workerSource}\nself.testApi = { createVideoResponse, GUIDE_VIDEOS, loadShellFile };`, context);

test('beim normalen Start reicht ein Abruf pro App-Datei', async (t) => {
  const fetch = t.mock.method(context, 'fetch', async () => new Response('export const ok = true;'));
  const response = await workerScope.testApi.loadShellFile('https://example.test/app.js');
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(await response.text(), 'export const ok = true;');
});

test('eine leere oder abgeschnittene Ersatzantwort darf nicht in den Offline-Cache', async (t) => {
  const url = 'https://example.test/app.js';
  t.mock.method(context, 'fetch', async () => new Response(''));
  await assert.rejects(workerScope.testApi.loadShellFile(url), /Unvollständige App-Datei/);
  context.fetch.mock.mockImplementation(async (_, { headers }) => {
    if (!headers) return new Response('');
    assert.equal(headers.Range, 'bytes=0-');
    return new Response('abc', { status: 206, headers: { 'Content-Range': 'bytes 0-2/10' } });
  });
  await assert.rejects(workerScope.testApi.loadShellFile(url), /Unvollständige App-Datei/);
});

test('eine fehlende Zusatzdatei blockiert die Kamera nicht, ein defektes Hauptmodul verhindert das Update', async (t) => {
  const saved = new Set();
  t.mock.method(context.caches, 'open', async () => ({ put: async (url) => saved.add(url) }));
  const activate = t.mock.method(workerScope, 'skipWaiting');
  let unavailable = '/pages/leitbilder/styles.css';
  t.mock.method(context, 'fetch', async (url) => new Response(url.includes(unavailable) ? '' : 'ok'));
  const install = () => listeners.get('install')({ waitUntil: (promise) => promise });
  await install();
  assert.ok([...saved].some((url) => url.includes('/tmp_recorder/app.js')));
  assert.ok(![...saved].some((url) => url.includes(unavailable)));
  unavailable = '/tmp_recorder/app.js';
  saved.clear();
  await assert.rejects(install(), /Unvollständige App-Datei/);
  assert.equal(activate.mock.callCount(), 1);
  assert.equal(saved.size, 0);
});

const videoBytes = Uint8Array.from({ length: 100 }, (_, index) => index);

function cachedVideoResponse() {
  return new Response(videoBytes, {
    headers: {
      'Content-Length': String(videoBytes.length),
      'Content-Type': 'video/mp4'
    }
  });
}

async function requestRange(range) {
  const request = new Request('https://example.test/Sport/tmp_recorder/video.mp4', {
    headers: range ? { Range: range } : {}
  });
  return workerScope.testApi.createVideoResponse(request, cachedVideoResponse());
}

test('Leitbild-Videos sind vollständig für den Offline-Cache aufgelistet', () => {
  // Die Liste wird aus dem Ordner Videos erzeugt und darf nicht davon abweichen.
  assert.deepEqual(
    Array.from(workerScope.testApi.GUIDE_VIDEOS),
    flattenVideos(GUIDE_TREE).map((video) => `./${video.src}`)
  );
});

test('vollständige Leitbild-Anfragen bleiben normale 200-Antworten', async () => {
  const response = await requestRange();
  assert.equal(response.status, 200);
  assert.equal((await response.arrayBuffer()).byteLength, 100);
});

test('Leitbild-Cache beantwortet einen begrenzten Byte-Bereich', async () => {
  const response = await requestRange('bytes=10-19');
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
  assert.equal(response.headers.get('content-range'), 'bytes 10-19/100');
  assert.equal(response.headers.get('content-length'), '10');
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [...videoBytes.slice(10, 20)]);
});

test('Leitbild-Cache unterstützt offene und rückwärts gerichtete Byte-Bereiche', async () => {
  const openResponse = await requestRange('bytes=90-');
  assert.equal(openResponse.status, 206);
  assert.equal(openResponse.headers.get('content-range'), 'bytes 90-99/100');
  assert.equal((await openResponse.arrayBuffer()).byteLength, 10);

  const suffixResponse = await requestRange('bytes=-8');
  assert.equal(suffixResponse.status, 206);
  assert.equal(suffixResponse.headers.get('content-range'), 'bytes 92-99/100');
  assert.equal((await suffixResponse.arrayBuffer()).byteLength, 8);
});

test('ungültige Leitbild-Bereiche werden mit 416 abgewiesen', async () => {
  const response = await requestRange('bytes=100-110');
  assert.equal(response.status, 416);
  assert.equal(response.headers.get('content-range'), 'bytes */100');
});

test('Service Worker registriert Install-, Aktivierungs- und Fetch-Handler', () => {
  assert.deepEqual([...listeners.keys()].sort(), ['activate', 'fetch', 'install']);
});
