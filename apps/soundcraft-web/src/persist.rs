//! Browser-local autosave.
//!
//! The desktop app writes crash recovery folders. A browser cannot do that, so this module keeps
//! the session document and its decoded audio in IndexedDB instead. The small document is written
//! repeatedly while editing; audio is encoded to float WAV once per source and reused on later
//! snapshots. Opening the page restores the newest snapshot before the app is shown.
//!
//! A full `.scraftz` is still what Save/export downloads. The same snapshot format is also used as
//! a fallback when incremental storage is not safe (for example a source at another sample rate).

use craft_audio::{BitDepth, EncodeFormat, EncodeOptions};
use serde::{Deserialize, Serialize};
use soundcraft_engine::{Engine, io};
use soundcraft_model::{FileFormat, Session, SourceAudio};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{JsFuture, spawn_local};

const VERSION: u32 = 1;
const DEBOUNCE_MS: f64 = 350.0;
const MIN_INTERVAL_MS: f64 = 450.0;
const RETRY_AFTER_ERROR_MS: f64 = 5_000.0;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = soundcraftStore, js_name = loadSnapshotPayload)]
    fn js_load_snapshot_payload() -> js_sys::Promise;

    #[wasm_bindgen(js_namespace = soundcraftStore, js_name = saveIncremental)]
    fn js_save_incremental(meta_json: &str, uploads: js_sys::Array) -> js_sys::Promise;

    #[wasm_bindgen(js_namespace = soundcraftStore, js_name = saveBundleSnapshot)]
    fn js_save_bundle_snapshot(name: &str, bytes: JsValue, session_name: &str) -> js_sys::Promise;

    #[wasm_bindgen(js_namespace = soundcraftStore, js_name = setStatus)]
    fn js_set_status(kind: &str, detail: &str);
}

#[derive(Clone)]
struct CachedSource {
    audio: Arc<SourceAudio>,
    key: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssetRef {
    key: String,
    source_id: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotMeta {
    version: u32,
    #[allow(dead_code)]
    mode: String,
    name: String,
    saved_at: f64,
    session_name: String,
    document: String,
    assets: Vec<AssetRef>,
}

struct AssetUpload {
    key: String,
    source_id: u64,
    bytes: Vec<u8>,
}

enum Snapshot {
    Incremental { meta_json: String, uploads: Vec<AssetUpload> },
    Bundle { name: String, session_name: String, bytes: Vec<u8> },
}

struct State {
    cache: HashMap<u64, CachedSource>,
    saved_key: Option<(u64, u64)>,
    due_ms: Option<f64>,
    last_write_ms: f64,
    in_flight: bool,
}

/// A snapshot restored before the UI is created, and the audio cache it already decoded.
pub struct Restored {
    engine: Engine,
    cache: Vec<(u64, CachedSource)>,
    saved_at: f64,
    name: String,
    missing: usize,
}

/// What the page should announce after restoring a snapshot.
pub struct RestoreNotice {
    pub saved_at: f64,
    pub name: String,
}

impl Restored {
    pub fn into_parts(self) -> (Engine, Persist, RestoreNotice) {
        if self.missing > 0 {
            log::warn!("local autosave restored with {} missing audio source(s)", self.missing);
        }
        let shared = State {
            cache: self.cache.into_iter().collect(),
            saved_key: Some((self.engine.session_serial(), self.engine.revision)),
            due_ms: None,
            last_write_ms: 0.0,
            in_flight: false,
        };
        let notice = RestoreNotice { saved_at: self.saved_at, name: self.name };
        (self.engine, Persist { enabled: true, shared: Rc::new(RefCell::new(shared)) }, notice)
    }
}

/// Owns the IndexedDB snapshot timer. It only runs in the browser; the native stub is inert.
pub struct Persist {
    enabled: bool,
    shared: Rc<RefCell<State>>,
}

impl Persist {
    pub fn new() -> Self {
        Self {
            enabled: true,
            shared: Rc::new(RefCell::new(State { cache: HashMap::new(), saved_key: None, due_ms: None, last_write_ms: 0.0, in_flight: false })),
        }
    }

    /// Called after the app's own logic each frame. Writes when editing pauses for a moment and at
    /// most once per short interval while a drag keeps changing the document.
    pub fn tick(&mut self, engine: &Engine, ctx: &egui::Context) {
        if !self.enabled {
            return;
        }
        if self.shared.borrow().in_flight {
            ctx.request_repaint_after(Duration::from_millis(100));
            return;
        }
        if !engine.is_dirty() {
            self.shared.borrow_mut().due_ms = None;
            return;
        }
        let key = (engine.session_serial(), engine.revision);
        let now = js_sys::Date::now();
        let (due, wait) = {
            let mut state = self.shared.borrow_mut();
            if state.saved_key == Some(key) {
                state.due_ms = None;
                return;
            }
            let due = *state.due_ms.get_or_insert(now + DEBOUNCE_MS);
            (due, state.last_write_ms + MIN_INTERVAL_MS - now)
        };
        if now < due || wait > 0.0 {
            let next = if now < due { due - now } else { wait };
            ctx.request_repaint_after(Duration::from_millis(next.max(16.0) as u64));
            return;
        }
        let snapshot = {
            let mut state = self.shared.borrow_mut();
            build_snapshot(&mut state, engine, now)
        };
        match snapshot {
            Ok(snapshot) => self.start_save(snapshot, key, now, ctx),
            Err(error) => {
                let mut state = self.shared.borrow_mut();
                state.due_ms = Some(now + RETRY_AFTER_ERROR_MS);
                js_set_status("error", &error);
                ctx.request_repaint_after(Duration::from_millis(RETRY_AFTER_ERROR_MS as u64));
            }
        }
    }

    fn start_save(&mut self, snapshot: Snapshot, key: (u64, u64), now: f64, ctx: &egui::Context) {
        let promise = match snapshot {
            Snapshot::Incremental { meta_json, uploads } => match uploads_array(uploads) {
                Ok(array) => js_save_incremental(&meta_json, array),
                Err(error) => {
                    let mut state = self.shared.borrow_mut();
                    state.due_ms = Some(now + RETRY_AFTER_ERROR_MS);
                    js_set_status("error", &error);
                    return;
                }
            },
            Snapshot::Bundle { name, session_name, bytes } => {
                let bytes = js_sys::Uint8Array::from(bytes.as_slice());
                js_save_bundle_snapshot(&name, bytes.into(), &session_name)
            }
        };
        {
            let mut state = self.shared.borrow_mut();
            state.in_flight = true;
            state.due_ms = None;
            state.last_write_ms = now;
            js_set_status("saving", "");
        }
        let shared = Rc::clone(&self.shared);
        let ctx = ctx.clone();
        spawn_local(async move {
            let result = JsFuture::from(promise).await.map(|_| ()).map_err(js_error);
            let mut state = shared.borrow_mut();
            state.in_flight = false;
            match result {
                Ok(()) => {
                    state.saved_key = Some(key);
                    js_set_status("saved", "");
                }
                Err(error) => {
                    state.due_ms = Some(js_sys::Date::now() + RETRY_AFTER_ERROR_MS);
                    js_set_status("error", &error);
                }
            }
            drop(state);
            ctx.request_repaint();
        });
    }
}

impl Default for Persist {
    fn default() -> Self {
        Self::new()
    }
}

/// Saves a `.scraftz` bundle just made by the Save command. The download still goes to the user's
/// Downloads folder; this copy is what the next visit restores even if they never open that file.
pub fn remember_bundle(name: &str, bytes: &[u8]) {
    if !name.to_ascii_lowercase().ends_with(".scraftz") {
        return;
    }
    let session_name = name.strip_suffix(".scraftz").or_else(|| name.strip_suffix(".SCRAFTZ")).unwrap_or(name);
    let bytes_js = js_sys::Uint8Array::from(bytes);
    let promise = js_save_bundle_snapshot(name, bytes_js.into(), session_name);
    js_set_status("saving", "");
    spawn_local(async move {
        match JsFuture::from(promise).await {
            Ok(_) => js_set_status("saved", ""),
            Err(error) => js_set_status("error", &js_error(error)),
        }
    });
}

pub fn set_restored_status(notice: &RestoreNotice) {
    let detail = format!("{}|{}", notice.name, notice.saved_at);
    js_set_status("restored", &detail);
}

pub fn set_restore_error(error: &str) {
    js_set_status("restore-error", error);
}

/// Read the newest browser snapshot, if any. A bundle snapshot uses the same reader as the file
/// picker; an incremental snapshot is rebuilt directly from its document and cached audio.
pub async fn restore() -> Result<Option<Restored>, String> {
    let value = JsFuture::from(js_load_snapshot_payload()).await.map_err(js_error)?;
    if value.is_null() || value.is_undefined() {
        return Ok(None);
    }
    let mode = string_prop(&value, "mode")?;
    match mode.as_str() {
        "bundle" => restore_bundle(&value).map(Some),
        "incremental" => restore_incremental(&value).map(Some),
        other => Err(format!("unknown local snapshot mode {other:?}")),
    }
}

fn restore_bundle(value: &JsValue) -> Result<Restored, String> {
    let name = string_prop(value, "name")?;
    let saved_at = number_prop(value, "savedAt")?;
    let bytes = bytes_prop(value, "bytes")?;
    let mut engine = Engine::default();
    let missing = io::open_session_bytes(&mut engine, &name, &bytes).map_err(|e| e.to_string())?;
    engine.path = Some(name.clone());
    Ok(Restored { engine, cache: Vec::new(), saved_at, name, missing: missing.len() })
}

fn restore_incremental(value: &JsValue) -> Result<Restored, String> {
    let meta_json = string_prop(value, "metaJson")?;
    if meta_json.len() as u64 > io::MAX_SESSION_BYTES {
        return Err("the local session document is too large to restore".into());
    }
    let meta: SnapshotMeta = serde_json::from_str(&meta_json).map_err(|e| format!("local snapshot metadata: {e}"))?;
    if meta.version != VERSION {
        return Err(format!("unsupported local snapshot version {}", meta.version));
    }
    if meta.document.len() as u64 > io::MAX_SESSION_BYTES {
        return Err("the local session document is too large to restore".into());
    }
    let mut session = Session::from_json(&meta.document).map_err(|e| format!("{}: {e}", meta.session_name))?;
    let mut audio = HashMap::new();
    let array = js_sys::Array::from(&prop(value, "assets")?);
    for i in 0..array.length() {
        let item = array.get(i);
        let key = string_prop(&item, "key")?;
        audio.insert(key, bytes_prop(&item, "bytes")?);
    }
    let mut cache = Vec::new();
    let mut missing = 0usize;
    for asset in &meta.assets {
        let Some(source) = session.sources.iter().find(|s| s.id.0 == asset.source_id) else { continue };
        let Some(bytes) = audio.get(&asset.key) else {
            missing += 1;
            continue;
        };
        let (_, buffer) = craft_audio::decode(bytes, Some("wav")).map_err(|e| format!("{}: {e}", source.name))?;
        if buffer.sample_rate != session.sample_rate.hz() {
            return Err(format!("{} cannot be restored incrementally because its sample rate differs from the session's", source.name));
        }
        let audio = Arc::new(SourceAudio::new(buffer));
        session.pool.insert(source.id, Arc::clone(&audio));
        cache.push((source.id.0, CachedSource { audio, key: asset.key.clone() }));
    }
    let mut engine = Engine::new(session);
    engine.path = Some(meta.name.clone());
    Ok(Restored { engine, cache, saved_at: meta.saved_at, name: meta.name, missing })
}

fn build_snapshot(state: &mut State, engine: &Engine, now: f64) -> Result<Snapshot, String> {
    match incremental(state, engine, now)? {
        Some(snapshot) => Ok(snapshot),
        None => {
            let (bytes, fresh) = io::session_bundle(engine.session()).map_err(|e| e.to_string())?;
            let name = format!("{}.{}", io::sanitize_name(&fresh.name), io::BUNDLE_EXTENSION);
            Ok(Snapshot::Bundle { name, session_name: fresh.name.clone(), bytes })
        }
    }
}

/// Builds the small document + the audio blobs not yet encoded for this page. `None` means the
/// source layout needs the full-bundle fallback for this snapshot.
fn incremental(state: &mut State, engine: &Engine, now: f64) -> Result<Option<Snapshot>, String> {
    let session = engine.session();
    let mut fresh = session.clone();
    let mut refs = Vec::new();
    let mut uploads = Vec::new();
    let mut used_ids = HashSet::new();
    let mut used_paths = HashSet::new();
    for source in &mut fresh.sources {
        let Some(audio) = session.pool.get(source.id) else {
            if session.pool.media(source.id).is_some() {
                return Ok(None);
            }
            continue;
        };
        if audio.buffer.sample_rate != session.sample_rate.hz() {
            return Ok(None);
        }
        let id = source.id.0;
        let cached = state.cache.get(&id).filter(|c| Arc::ptr_eq(&c.audio, audio)).cloned();
        let key = if let Some(cached) = cached {
            cached.key
        } else {
            let bytes = craft_audio::encode(&audio.buffer, &EncodeOptions::new(EncodeFormat::Wav).with_bit_depth(BitDepth::Float32))
                .map_err(|e| format!("{}: {e}", source.name))?;
            let key = format!("source-{id}-{:016x}", fnv1a(&bytes));
            uploads.push(AssetUpload { key: key.clone(), source_id: id, bytes });
            state.cache.insert(id, CachedSource { audio: Arc::clone(audio), key: key.clone() });
            key
        };
        used_ids.insert(id);
        let target = unique_path(&mut used_paths, &source.name);
        source.reference = Default::default();
        let input_identity = source.media_identity.take();
        if source.original_media_identity.is_none() {
            source.original_media_identity = input_identity;
        }
        source.path = target;
        source.unsaved = false;
        source.format = FileFormat::Wav;
        refs.push(AssetRef { key, source_id: id });
    }
    state.cache.retain(|id, _| used_ids.contains(id));
    let document = fresh.to_json().map_err(|e| e.to_string())?;
    let meta = serde_json::json!({
        "version": VERSION,
        "mode": "incremental",
        "name": format!("{}.{}", io::sanitize_name(&fresh.name), io::BUNDLE_EXTENSION),
        "sessionName": fresh.name,
        "savedAt": now.round() as i64,
        "revision": engine.revision,
        "document": document,
        "assets": refs,
    });
    let meta_json = serde_json::to_string(&meta).map_err(|e| e.to_string())?;
    Ok(Some(Snapshot::Incremental { meta_json, uploads }))
}

fn unique_path(used: &mut HashSet<String>, name: &str) -> String {
    let base = io::sanitize_name(name);
    let mut target = format!("Audio Files/{base}.wav");
    let mut suffix = 1usize;
    while !used.insert(target.clone()) && suffix <= 9_999 {
        target = format!("Audio Files/{base}_{suffix:02}.wav");
        suffix += 1;
    }
    target
}

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn uploads_array(uploads: Vec<AssetUpload>) -> Result<js_sys::Array, String> {
    let array = js_sys::Array::new();
    for upload in uploads {
        let object = js_sys::Object::new();
        reflect_set(&object, "key", &JsValue::from_str(&upload.key))?;
        reflect_set(&object, "sourceId", &JsValue::from_f64(upload.source_id as f64))?;
        let bytes = js_sys::Uint8Array::from(upload.bytes.as_slice());
        reflect_set(&object, "bytes", &bytes)?;
        array.push(&object);
    }
    Ok(array)
}

fn reflect_set(target: &js_sys::Object, key: &str, value: &JsValue) -> Result<(), String> {
    js_sys::Reflect::set(target, &JsValue::from_str(key), value).map(|_| ()).map_err(js_error)
}

fn prop(value: &JsValue, key: &str) -> Result<JsValue, String> {
    js_sys::Reflect::get(value, &JsValue::from_str(key)).map_err(js_error)
}

fn string_prop(value: &JsValue, key: &str) -> Result<String, String> {
    prop(value, key)?.as_string().ok_or_else(|| format!("local snapshot is missing `{key}`"))
}

fn number_prop(value: &JsValue, key: &str) -> Result<f64, String> {
    prop(value, key)?.as_f64().ok_or_else(|| format!("local snapshot is missing `{key}`"))
}

fn bytes_prop(value: &JsValue, key: &str) -> Result<Vec<u8>, String> {
    let value = prop(value, key)?;
    if !value.is_instance_of::<js_sys::Uint8Array>() {
        return Err(format!("local snapshot `{key}` is not a byte array"));
    }
    Ok(js_sys::Uint8Array::new(&value).to_vec())
}

fn js_error(value: JsValue) -> String {
    if let Ok(message) = js_sys::Reflect::get(&value, &JsValue::from_str("message"))
        && let Some(message) = message.as_string()
    {
        return message;
    }
    format!("{value:?}")
}
