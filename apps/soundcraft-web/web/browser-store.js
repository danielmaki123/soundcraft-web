/*
 * SoundCraft browser-local autosave.
 *
 * IndexedDB holds one autosave snapshot and the audio blobs it references. The Rust side writes
 * the small session document on every edit; a source's float WAV is encoded and stored only when
 * that source appears or changes. Nothing in this file is sent over the network.
 */
(function () {
  'use strict';

  var DB_NAME = 'soundcraft-web';
  var DB_VERSION = 1;
  var META_STORE = 'meta';
  var ASSET_STORE = 'assets';
  var SNAPSHOT_KEY = 'autosave';
  var VERSION = 1;
  var dbPromise = null;
  var writes = Promise.resolve();
  var persistentRequested = false;

  function openDb() {
    if (!('indexedDB' in window)) {
      return Promise.reject(new Error('IndexedDB is not available in this browser'));
    }
    if (!dbPromise) {
      dbPromise = new Promise(function (resolve, reject) {
        var request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = function () {
          var db = request.result;
          if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE);
          if (!db.objectStoreNames.contains(ASSET_STORE)) db.createObjectStore(ASSET_STORE);
        };
        request.onsuccess = function () { resolve(request.result); };
        request.onerror = function () { reject(request.error || new Error('could not open IndexedDB')); };
        request.onblocked = function () { reject(new Error('IndexedDB is blocked by another SoundCraft tab')); };
      }).catch(function (error) {
        dbPromise = null;
        throw error;
      });
    }
    return dbPromise;
  }

  function requestDone(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('IndexedDB request failed')); };
    });
  }

  function transactionDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error || new Error('IndexedDB transaction failed')); };
      tx.onabort = function () { reject(tx.error || new Error('IndexedDB transaction was aborted')); };
    });
  }

  function asBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    throw new TypeError('snapshot bytes are not a typed array');
  }

  function enqueueWrite(task) {
    var run = writes.then(task, task);
    writes = run.catch(function () {});
    return run;
  }

  function readMeta(db) {
    return requestDone(db.transaction(META_STORE, 'readonly').objectStore(META_STORE).get(SNAPSHOT_KEY));
  }

  function pruneAssets(db, keep) {
    var tx = db.transaction(ASSET_STORE, 'readwrite');
    var store = tx.objectStore(ASSET_STORE);
    var keysRequest = store.getAllKeys();
    keysRequest.onsuccess = function () {
      for (var key of keysRequest.result) {
        if (!keep.has(key)) store.delete(key);
      }
    };
    return transactionDone(tx);
  }

  function formatTime(when) {
    var date = when instanceof Date && !isNaN(when.getTime()) ? when : new Date();
    try { return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
    catch (_) { return date.toISOString().slice(11, 19); }
  }

  var toastTimer = null;
  function showToast(message, isError, duration) {
    var el = document.getElementById('soundcraft_toast');
    if (!el) return;
    el.textContent = message;
    el.dataset.kind = isError ? 'error' : 'info';
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, duration || (isError ? 8000 : 5000));
  }

  function setStatus(kind, detail) {
    var pill = document.getElementById('soundcraft_autosave');
    var text = '';
    var title = '';
    switch (kind) {
      case 'saving':
        text = 'Saving locally…';
        break;
      case 'saved':
        text = 'Autosaved in this browser · ' + formatTime();
        title = 'Local autosave is stored in this browser only. File > Save Session also downloads a portable .scraftz project.';
        break;
      case 'restored': {
        var parts = String(detail || '').split('|');
        var when = new Date(Number(parts[1]));
        text = 'Restored local autosave · ' + formatTime(when);
        title = 'Restored ' + (parts[0] || 'your project') + ' from this browser. Save downloads a portable .scraftz backup.';
        showToast('Restored your local SoundCraft session from ' + formatTime(when), false);
        break;
      }
      case 'restore-error':
        text = 'Local autosave could not be restored';
        title = String(detail || '');
        showToast('Local autosave could not be restored. Starting a fresh session. ' + (detail || ''), true);
        break;
      case 'error':
        text = 'Autosave unavailable';
        title = String(detail || '');
        showToast('Browser autosave failed: ' + (detail || 'unknown error') + '. Use File > Save Session to download a project.', true);
        break;
      default:
        text = 'Browser autosave ready';
        title = 'Projects are autosaved in this browser. Use File > Save Session to also download a portable .scraftz project.';
    }
    if (pill) {
      pill.textContent = text;
      pill.title = title;
      pill.dataset.state = kind;
    }
    document.documentElement.dataset.soundcraftAutosave = kind;
  }

  function loadSnapshotPayload() {
    // Never read in the middle of a queued write: a reload or a diagnostics call sees a consistent
    // snapshot rather than the previous document paired with newer audio.
    return writes.then(function () {
      return openDb().then(function (db) {
        return readMeta(db).then(function (meta) {
          if (!meta) return null;
          if (meta.mode === 'bundle') {
            // Old incremental audio is not referenced by a bundle snapshot. Prune it lazily here:
            // the Rust audio cache is empty on this fresh page, so the next autosave will upload
            // any source it still needs. Keeping it during the live page avoids invalidating that
            // cache when Save switches the snapshot from incremental to bundle.
            return pruneAssets(db, new Set()).then(function () {
              return { mode: 'bundle', name: meta.name, savedAt: meta.savedAt, bytes: asBytes(meta.bytes) };
            });
          }
          if (meta.mode !== 'incremental' || meta.version !== VERSION) {
            throw new Error('unsupported local snapshot format');
          }
          var keys = meta.assets.map(function (asset) { return asset.key; });
          var tx = db.transaction(ASSET_STORE, 'readonly');
          var store = tx.objectStore(ASSET_STORE);
          return Promise.all(keys.map(function (key) {
            return requestDone(store.get(key)).then(function (record) {
              return record ? { key: key, bytes: asBytes(record.bytes) } : null;
            });
          })).then(function (records) {
            return {
              mode: 'incremental',
              metaJson: JSON.stringify(meta),
              assets: records.filter(function (record) { return record !== null; }),
            };
          });
        });
      });
    });
  }

  function saveIncremental(metaJson, uploads) {
    return enqueueWrite(function () {
      var meta = JSON.parse(metaJson);
      if (meta.version !== VERSION || meta.mode !== 'incremental' || !Array.isArray(meta.assets)) {
        return Promise.reject(new Error('refusing to store an invalid local snapshot'));
      }
      return openDb().then(function (db) {
        return readMeta(db).then(function (old) {
          var oldKeys = new Set(old && old.mode === 'incremental' && Array.isArray(old.assets)
            ? old.assets.map(function (asset) { return asset.key; }) : []);
          meta.savedAt = Date.now();
          var tx = db.transaction([META_STORE, ASSET_STORE], 'readwrite');
          var metaStore = tx.objectStore(META_STORE);
          var assetStore = tx.objectStore(ASSET_STORE);
          var added = 0;
          for (var upload of uploads || []) {
            if (!upload || typeof upload.key !== 'string' || !upload.bytes) continue;
            if (!oldKeys.has(upload.key)) {
              assetStore.put({ key: upload.key, bytes: asBytes(upload.bytes) }, upload.key);
              added++;
            }
          }
          metaStore.put(meta, SNAPSHOT_KEY);
          return transactionDone(tx).then(function () {
            var keep = new Set(meta.assets.map(function (asset) { return asset.key; }));
            return pruneAssets(db, keep).then(function () {
              return { savedAt: meta.savedAt, assetsAdded: added, assetsTotal: keep.size };
            });
          });
        });
      });
    });
  }

  function saveBundleSnapshot(name, bytes, sessionName) {
    var data = asBytes(bytes);
    return enqueueWrite(function () {
      return openDb().then(function (db) {
        var meta = {
          version: VERSION,
          mode: 'bundle',
          name: String(name || 'Untitled.scraftz'),
          sessionName: String(sessionName || name || 'Untitled'),
          savedAt: Date.now(),
          bytes: data,
        };
        var tx = db.transaction([META_STORE, ASSET_STORE], 'readwrite');
        tx.objectStore(META_STORE).put(meta, SNAPSHOT_KEY);
        return transactionDone(tx).then(function () {
          return { savedAt: meta.savedAt, bytes: data.byteLength };
        });
      });
    });
  }

  function clearSnapshot() {
    return enqueueWrite(function () {
      return openDb().then(function (db) {
        var tx = db.transaction([META_STORE, ASSET_STORE], 'readwrite');
        tx.objectStore(META_STORE).delete(SNAPSHOT_KEY);
        tx.objectStore(ASSET_STORE).clear();
        return transactionDone(tx).then(function () {
          setStatus('ready', '');
          return { cleared: true };
        });
      });
    });
  }

  function snapshotSummary() {
    return writes.then(function () {
      return openDb().then(function (db) {
        return readMeta(db).then(function (meta) {
          if (!meta) return null;
          return {
            mode: meta.mode,
            name: meta.name,
            sessionName: meta.sessionName,
            savedAt: meta.savedAt,
            byteLength: meta.mode === 'bundle' ? asBytes(meta.bytes).byteLength : null,
            documentLength: meta.mode === 'incremental' ? (meta.document || '').length : null,
            assets: meta.mode === 'incremental' ? meta.assets.map(function (asset) { return { key: asset.key, sourceId: asset.sourceId }; }) : [],
          };
        });
      });
    });
  }

  function requestPersistence() {
    if (persistentRequested) return Promise.resolve(null);
    persistentRequested = true;
    if (!navigator.storage || typeof navigator.storage.persist !== 'function') return Promise.resolve(null);
    return navigator.storage.persist().catch(function () { return null; });
  }

  function storageInfo() {
    if (!navigator.storage || typeof navigator.storage.estimate !== 'function') return Promise.resolve(null);
    return navigator.storage.estimate().catch(function () { return null; });
  }

  window.soundcraftStore = {
    loadSnapshotPayload: loadSnapshotPayload,
    saveIncremental: saveIncremental,
    saveBundleSnapshot: saveBundleSnapshot,
    clearSnapshot: clearSnapshot,
    snapshotSummary: snapshotSummary,
    setStatus: setStatus,
    requestPersistence: requestPersistence,
    storageInfo: storageInfo,
  };

  // Persistent storage is granted silently in some browsers and denied in others. Ask after the
  // first gesture, when Chromium is most likely to grant it; IndexedDB still works either way.
  window.addEventListener('pointerdown', function () { requestPersistence(); }, { once: true, capture: true });

  // The shared web shell has no capture backend. Say so on the page instead of pretending the
  // Record button and desktop MIDI-input features are available in this build.
  try {
    if (!sessionStorage.getItem('soundcraft-web-limits-notice-shown')) {
      sessionStorage.setItem('soundcraft-web-limits-notice-shown', '1');
      window.addEventListener('load', function () {
        setTimeout(function () {
          showToast('Web build: audio recording and hardware MIDI input are not supported. Playback, editing, mixing and export are available.', false, 8000);
        }, 900);
      });
    }
  } catch (_) {}

  if ('serviceWorker' in navigator &&
      (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(function (error) {
        console.warn('SoundCraft offline cache is unavailable:', error);
      });
    });
  }
})();
