/*
 * SoundCraft offline app shell. The build stamp is replaced by scripts/assemble-web.mjs so every
 * deployment installs a new worker and removes the previous cache.
 */
'use strict';

var BUILD = '__SOUNDCRAFT_BUILD__';
var CACHE_PREFIX = 'soundcraft-web-';
var CACHE = CACHE_PREFIX + BUILD;
var SCOPE = self.registration.scope;
var INDEX = new URL('./index.html', SCOPE).href;
var CORE = [
  './index.html',
  './manifest.webmanifest',
  './browser-store.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

function absolute(path) {
  return new URL(path, SCOPE).href;
}

function assetUrls(html) {
  var found = new Set();
  var pattern = /(?:href|src)="\.\/([^"#?]+)"/g;
  var match;
  while ((match = pattern.exec(html)) !== null) {
    if (!match[1].endsWith('sw.js')) found.add('./' + match[1]);
  }
  return Array.from(found);
}

async function cacheUrls(cache, paths) {
  var urls = Array.from(new Set(paths.map(absolute)));
  await Promise.all(urls.map(async function (url) {
    try {
      var response = await fetch(url, { cache: 'reload' });
      if (response.ok) await cache.put(url, response);
      else console.warn('SoundCraft offline cache skipped', url, response.status);
    } catch (error) {
      console.warn('SoundCraft offline cache could not fetch', url, error);
    }
  }));
}

self.addEventListener('install', function (event) {
  event.waitUntil((async function () {
    var cache = await caches.open(CACHE);
    var response = await fetch(INDEX, { cache: 'reload' });
    if (!response.ok) throw new Error('SoundCraft index could not be cached: ' + response.status);
    var html = await response.text();
    await cache.put(INDEX, new Response(html, { status: response.status, statusText: response.statusText, headers: response.headers }));
    await cacheUrls(cache, CORE.concat(assetUrls(html)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', function (event) {
  event.waitUntil((async function () {
    var names = await caches.keys();
    await Promise.all(names.filter(function (name) {
      return name.indexOf(CACHE_PREFIX) === 0 && name !== CACHE;
    }).map(function (name) { return caches.delete(name); }));
    await self.clients.claim();
  })());
});

async function cacheFirst(request) {
  var cache = await caches.open(CACHE);
  var cached = await cache.match(request, { ignoreSearch: true });
  if (cached) return cached;
  try {
    var response = await fetch(request);
    if (response && response.ok && response.type === 'basic') {
      await cache.put(request, response.clone());
    }
    return response;
  } catch (error) {
    if (cached) return cached;
    return new Response('SoundCraft is offline and this file has not been cached yet.', {
      status: 503,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }
}

async function navigation(request) {
  var cache = await caches.open(CACHE);
  try {
    var response = await fetch(request);
    if (response && response.ok) await cache.put(INDEX, response.clone());
    return response;
  } catch (error) {
    var cached = await cache.match(INDEX);
    if (cached) return cached;
    throw error;
  }
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/sw.js') || url.pathname.endsWith('/version.json')) return;
  if (request.mode === 'navigate') {
    event.respondWith(navigation(request));
    return;
  }
  event.respondWith(cacheFirst(request));
});
