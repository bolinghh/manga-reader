use image::{codecs::jpeg::JpegEncoder, io::{Limits as ImageLimits, Reader as ImageReader}};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::{
    collections::{hash_map::DefaultHasher, HashMap, VecDeque},
    fs::{self, File},
    hash::{Hash, Hasher},
    io::{Cursor, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::Emitter;
mod translation;
mod ocr;
mod typesetting_export;
mod credentials;
mod comic_info;

const CACHE_LIMIT_BYTES: u64 = 5 * 1024 * 1024 * 1024;
const MEMORY_PAGE_CACHE_BYTES: usize = 64 * 1024 * 1024;
const MAX_PAGE_BYTES: u64 = 128 * 1024 * 1024;
const SESSION_TTL_MS: u128 = 30 * 60 * 1000;

#[derive(Default)]
struct MemoryPageCache {
    entries: HashMap<(String, usize), Vec<u8>>,
    order: VecDeque<(String, usize)>,
    total_bytes: usize,
}

impl MemoryPageCache {
    fn get(&mut self, key: &(String, usize)) -> Option<Vec<u8>> {
        let data = self.entries.get(key)?.clone();
        if let Some(pos) = self.order.iter().position(|item| item == key) {
            self.order.remove(pos);
            self.order.push_back(key.clone());
        }
        Some(data)
    }

    fn insert(&mut self, key: (String, usize), data: Vec<u8>) {
        if data.len() > MEMORY_PAGE_CACHE_BYTES / 2 {
            return;
        }
        if let Some(prev) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.len());
            if let Some(pos) = self.order.iter().position(|item| item == &key) {
                self.order.remove(pos);
            }
        }
        self.total_bytes += data.len();
        self.entries.insert(key.clone(), data);
        self.order.push_back(key);
        while self.total_bytes > MEMORY_PAGE_CACHE_BYTES {
            let Some(oldest) = self.order.pop_front() else { break };
            if let Some(removed) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.len());
            }
        }
    }

    fn invalidate_cache_key(&mut self, cache_key: &str) {
        self.entries.retain(|(k, _), v| {
            if k == cache_key {
                self.total_bytes = self.total_bytes.saturating_sub(v.len());
                false
            } else {
                true
            }
        });
        self.order.retain(|(k, _)| k != cache_key);
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

#[derive(Clone)]
struct NativeState {
    inner: Arc<NativeStateInner>,
}

struct NativeStateInner {
    sessions: Mutex<HashMap<String, ReaderSession>>,
    watchers: Mutex<HashMap<String, RecommendedWatcher>>,
    page_cache: Mutex<MemoryPageCache>,
    next_token: AtomicU64,
    cache_root: PathBuf,
    last_cache_sweep: Mutex<Instant>,
}

#[derive(Clone)]
struct ReaderSession {
    path: PathBuf,
    cache_key: String,
    kind: SessionKind,
    pages: Arc<Vec<PageSource>>,
    zip_archive: Option<Arc<Mutex<zip::ZipArchive<File>>>>,
    read_lock: Arc<Mutex<()>>,
    last_access: u128,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "kebab-case")]
enum SessionKind {
    Images,
    Archive,
    Pdf,
}

#[derive(Clone)]
enum PageSource {
    Direct(PathBuf),
    Zip { entry_index: usize, name: String },
    Rar { name: PathBuf },
    SevenZ { name: String },
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReaderPageMeta {
    index: usize,
    name: String,
    mime: String,
    size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReaderSourceSession {
    token: String,
    kind: SessionKind,
    pages: Vec<ReaderPageMeta>,
    document_url: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CacheStats {
    bytes: u64,
    files: u64,
    limit_bytes: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LibrarySourceChange {
    root: String,
    paths: Vec<String>,
}

impl NativeState {
    fn new() -> Self {
        let cache_root = std::env::temp_dir().join("mangareader-page-cache-v1");
        let _ = fs::create_dir_all(&cache_root);
        Self {
            inner: Arc::new(NativeStateInner {
                sessions: Mutex::new(HashMap::new()),
                watchers: Mutex::new(HashMap::new()),
                page_cache: Mutex::new(MemoryPageCache::default()),
                next_token: AtomicU64::new(1),
                cache_root,
                last_cache_sweep: Mutex::new(Instant::now() - Duration::from_secs(10)),
            }),
        }
    }

    fn token(&self) -> String {
        format!(
            "s{:x}{:x}",
            now_millis(),
            self.inner.next_token.fetch_add(1, Ordering::Relaxed)
        )
    }
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn prune_sessions(sessions: &mut HashMap<String, ReaderSession>) {
    let now = now_millis();
    sessions.retain(|_, session| now.saturating_sub(session.last_access) <= SESSION_TTL_MS);
}

fn active_session(state: &NativeState, token: &str) -> Result<ReaderSession, String> {
    let mut sessions = state
        .inner
        .sessions
        .lock()
        .map_err(|_| "reader source state is unavailable".to_string())?;
    prune_sessions(&mut sessions);
    let session = sessions
        .get_mut(token)
        .ok_or_else(|| "reader source session has expired".to_string())?;
    session.last_access = now_millis();
    Ok(session.clone())
}

fn is_image_name(name: &str) -> bool {
    matches!(
        Path::new(name)
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "jpg" | "jpeg" | "png" | "webp" | "gif" | "avif" | "bmp"
    )
}

fn mime_for(name: &str) -> String {
    match Path::new(name)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "pdf" => "application/pdf",
        _ => "image/jpeg",
    }
    .to_string()
}

fn source_cache_key(path: &Path) -> String {
    let mut hasher = DefaultHasher::new();
    path.to_string_lossy().to_ascii_lowercase().hash(&mut hasher);
    if let Ok(meta) = fs::metadata(path) {
        meta.len().hash(&mut hasher);
        if let Ok(modified) = meta.modified() {
            modified
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
                .hash(&mut hasher);
        }
    }
    format!("{:016x}", hasher.finish())
}

fn sort_page_metadata(pages: &mut Vec<(String, u64, PageSource)>) {
    pages.sort_by(|a, b| natord::compare(&a.0, &b.0));
}

fn safe_archive_path(raw: &str) -> Result<String, String> {
    let normalized = raw.replace('\\', "/");
    let trimmed = normalized.trim_start_matches("./");
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.as_bytes().get(1) == Some(&b':')
        || trimmed.split('/').any(|part| part == "..")
    {
        return Err(format!("archive entry has an unsafe path: {raw}"));
    }
    Ok(trimmed.to_string())
}

fn list_7z(path: &Path) -> Result<Vec<(String, u64, PageSource)>, String> {
    let reader = sevenz_rust::SevenZReader::open(path, sevenz_rust::Password::empty())
        .map_err(|error| error.to_string())?;
    let mut pages = Vec::new();
    for entry in &reader.archive().files {
        if entry.is_directory() {
            continue;
        }
        let name = safe_archive_path(entry.name())?;
        if !is_image_name(&name) {
            continue;
        }
        pages.push((
            name.clone(),
            entry.size(),
            PageSource::SevenZ {
                name: entry.name().to_string(),
            },
        ));
    }
    sort_page_metadata(&mut pages);
    Ok(pages)
}

fn list_zip_with_archive(path: &Path) -> Result<(Vec<(String, u64, PageSource)>, zip::ZipArchive<File>), String> {
    let file = File::open(path).map_err(|error| error.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| error.to_string())?;
    let mut pages = Vec::new();
    for index in 0..archive.len() {
        let entry = archive.by_index(index).map_err(|error| error.to_string())?;
        if !entry.is_file() || !is_image_name(entry.name()) {
            continue;
        }
        let enclosed = entry
            .enclosed_name()
            .ok_or_else(|| format!("archive entry has an unsafe path: {}", entry.name()))?;
        let name = enclosed.to_string_lossy().replace('\\', "/");
        pages.push((name.clone(), entry.size(), PageSource::Zip { entry_index: index, name }));
    }
    sort_page_metadata(&mut pages);
    Ok((pages, archive))
}

#[cfg(test)]
fn list_zip(path: &Path) -> Result<Vec<(String, u64, PageSource)>, String> {
    list_zip_with_archive(path).map(|(pages, _)| pages)
}

fn list_rar(path: &Path) -> Result<Vec<(String, u64, PageSource)>, String> {
    let archive = unrar::Archive::new(path)
        .open_for_listing()
        .map_err(|error| error.to_string())?;
    let mut pages = Vec::new();
    for entry in archive {
        let entry = entry.map_err(|error| error.to_string())?;
        if !entry.is_file() {
            continue;
        }
        let raw_name = entry.filename.to_string_lossy().to_string();
        let name = safe_archive_path(&raw_name)?;
        if !is_image_name(&name) {
            continue;
        }
        pages.push((
            name,
            entry.unpacked_size,
            PageSource::Rar {
                name: entry.filename,
            },
        ));
    }
    sort_page_metadata(&mut pages);
    Ok(pages)
}

#[tauri::command]
fn open_reader_source(
    state: tauri::State<'_, NativeState>,
    path: String,
    page_paths: Option<Vec<String>>,
) -> Result<ReaderSourceSession, String> {
    let source_path = PathBuf::from(&path);
    let meta = fs::metadata(&source_path).map_err(|error| error.to_string())?;
    let extension = source_path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut listed: Vec<(String, u64, PageSource)> = Vec::new();
    let mut zip_archive: Option<Arc<Mutex<zip::ZipArchive<File>>>> = None;
    let kind = if extension == "pdf" {
        SessionKind::Pdf
    } else if meta.is_dir() || page_paths.as_ref().is_some_and(|pages| !pages.is_empty()) {
        let canonical_root = source_path.canonicalize().map_err(|error| error.to_string())?;
        if !canonical_root.is_dir() {
            return Err("native image source root is not a directory".to_string());
        }
        for page in page_paths.unwrap_or_default() {
            let page_path = PathBuf::from(&page);
            let canonical_page = page_path.canonicalize().map_err(|error| error.to_string())?;
            if !canonical_page.starts_with(&canonical_root) || !is_image_name(&canonical_page.to_string_lossy()) {
                return Err("image page is outside the selected source root".to_string());
            }
            let page_meta = fs::metadata(&canonical_page).map_err(|error| error.to_string())?;
            let name = page_path
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or(&page)
                .to_string();
            listed.push((name, page_meta.len(), PageSource::Direct(canonical_page)));
        }
        sort_page_metadata(&mut listed);
        SessionKind::Images
    } else if matches!(extension.as_str(), "cbz" | "zip") {
        let (pages, archive) = list_zip_with_archive(&source_path)?;
        listed = pages;
        zip_archive = Some(Arc::new(Mutex::new(archive)));
        SessionKind::Archive
    } else if matches!(extension.as_str(), "cbr" | "rar") {
        listed = list_rar(&source_path)?;
        SessionKind::Archive
    } else if matches!(extension.as_str(), "cb7" | "7z") {
        listed = list_7z(&source_path)?;
        SessionKind::Archive
    } else {
        return Err("unsupported native reader source".to_string());
    };
    if !matches!(kind, SessionKind::Pdf) && listed.is_empty() {
        return Err("no supported image pages were found".to_string());
    }
    let token = state.token();
    let cache_key = source_cache_key(&source_path);
    let pages = Arc::new(listed.iter().map(|(_, _, source)| source.clone()).collect());
    let page_meta = listed
        .into_iter()
        .enumerate()
        .map(|(index, (name, size, _))| ReaderPageMeta {
            index,
            mime: mime_for(&name),
            name,
            size,
        })
        .collect();
    let mut sessions = state.inner.sessions.lock().map_err(|_| "reader source state is unavailable".to_string())?;
    prune_sessions(&mut sessions);
    let read_lock = sessions.values().find(|session| session.cache_key == cache_key).map(|session| session.read_lock.clone()).unwrap_or_else(|| Arc::new(Mutex::new(())));
    sessions.insert(
            token.clone(),
            ReaderSession {
                path: source_path,
                cache_key,
                kind,
                pages,
                zip_archive,
                read_lock,
                last_access: now_millis(),
            },
        );
    drop(sessions);
    let document_url = matches!(kind, SessionKind::Pdf)
        .then(|| format!("http://manga-resource.localhost/{token}/document"));
    Ok(ReaderSourceSession {
        token,
        kind,
        pages: page_meta,
        document_url,
    })
}

#[tauri::command]
fn close_reader_source(state: tauri::State<'_, NativeState>, token: String) {
    if let Ok(mut sessions) = state.inner.sessions.lock() {
        sessions.remove(&token);
    }
}

fn atomic_write_file(path: &Path, data: &[u8]) -> std::io::Result<()> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(1);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        ".{}.tmp.{}.{}",
        path.file_name().and_then(|v| v.to_str()).unwrap_or("cache"),
        std::process::id(),
        TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    let tmp = path.with_file_name(tmp_name);
    let res = (|| {
        fs::write(&tmp, data)?;
        fs::rename(&tmp, path)
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

fn cache_path(state: &NativeState, session: &ReaderSession, name: &str) -> PathBuf {
    state
        .inner
        .cache_root
        .join(&session.cache_key)
        .join(name)
}

fn read_page(session: &ReaderSession, page: usize) -> Result<Vec<u8>, String> {
    let source = session
        .pages
        .get(page)
        .ok_or_else(|| "page index is out of range".to_string())?;
    let bytes = match source {
        PageSource::Direct(path) => fs::read(path).map_err(|error| error.to_string())?,
        PageSource::Zip { entry_index, .. } => {
            if let Some(archive_handle) = &session.zip_archive {
                let mut archive = archive_handle.lock().map_err(|_| "archive handle unavailable".to_string())?;
                let mut entry = archive.by_index(*entry_index).map_err(|error| error.to_string())?;
                if entry.size() > MAX_PAGE_BYTES {
                    return Err("archive page exceeds the 128 MB safety limit".to_string());
                }
                let mut data = Vec::with_capacity(entry.size() as usize);
                entry.read_to_end(&mut data).map_err(|error| error.to_string())?;
                data
            } else {
                let file = File::open(&session.path).map_err(|error| error.to_string())?;
                let mut archive = zip::ZipArchive::new(file).map_err(|error| error.to_string())?;
                let mut entry = archive.by_index(*entry_index).map_err(|error| error.to_string())?;
                if entry.size() > MAX_PAGE_BYTES {
                    return Err("archive page exceeds the 128 MB safety limit".to_string());
                }
                let mut data = Vec::with_capacity(entry.size() as usize);
                entry.read_to_end(&mut data).map_err(|error| error.to_string())?;
                data
            }
        }
        PageSource::Rar { name } => {
            let mut archive = unrar::Archive::new(&session.path)
                .open_for_processing()
                .map_err(|error| error.to_string())?;
            loop {
                let Some(header) = archive.read_header().map_err(|error| error.to_string())? else {
                    return Err("RAR page entry was not found".to_string());
                };
                if header.entry().filename == *name {
                    if header.entry().unpacked_size > MAX_PAGE_BYTES {
                        return Err("archive page exceeds the 128 MB safety limit".to_string());
                    }
                    let (data, _) = header.read().map_err(|error| error.to_string())?;
                    break data;
                }
                archive = header.skip().map_err(|error| error.to_string())?;
            }
        }
        PageSource::SevenZ { name } => {
            let mut archive = sevenz_rust::SevenZReader::open(&session.path, sevenz_rust::Password::empty())
                .map_err(|error| error.to_string())?;
            let mut found: Option<Vec<u8>> = None;
            archive
                .for_each_entries(|entry, r| {
                    if !entry.is_directory() && entry.name() == name {
                        if entry.size() > MAX_PAGE_BYTES {
                            return Err(sevenz_rust::Error::other("archive page exceeds the 128 MB safety limit"));
                        }
                        let mut data = Vec::with_capacity(entry.size() as usize);
                        r.take(MAX_PAGE_BYTES + 1)
                            .read_to_end(&mut data)
                            .map_err(sevenz_rust::Error::from)?;
                        if data.len() as u64 > MAX_PAGE_BYTES {
                            return Err(sevenz_rust::Error::other("archive page exceeds the 128 MB safety limit"));
                        }
                        found = Some(data);
                        return Ok(false);
                    }
                    Ok(true)
                })
                .map_err(|error| error.to_string())?;
            found.ok_or_else(|| "7z page entry was not found".to_string())?
        }
    };
    if bytes.len() as u64 > MAX_PAGE_BYTES {
        return Err("page exceeds the 128 MB safety limit".to_string());
    }
    Ok(bytes)
}

fn read_rar_through(state: &NativeState, session: &ReaderSession, target: usize) -> Result<Vec<u8>, String> {
    let page_indices: HashMap<_, _> = session.pages.iter().enumerate().filter_map(|(index, source)| match source { PageSource::Rar { name } => Some((name, index)), _ => None }).collect();
    let target_name = match session.pages.get(target) {
        Some(PageSource::Rar { name }) => name.clone(),
        _ => return Err("RAR page index is out of range".to_string()),
    };
    let mut archive = unrar::Archive::new(&session.path)
        .open_for_processing()
        .map_err(|error| error.to_string())?;
    loop {
        let Some(header) = archive.read_header().map_err(|error| error.to_string())? else {
            return Err("RAR page entry was not found".to_string());
        };
        let entry_name = header.entry().filename.clone();
        let page_index = page_indices.get(&entry_name).copied();
        if let Some(index) = page_index {
            if header.entry().unpacked_size > MAX_PAGE_BYTES {
                return Err("archive page exceeds the 128 MB safety limit".to_string());
            }
            let path = cache_path(state, session, &format!("page-{index}.bin"));
            if path.exists() && entry_name != target_name {
                archive = header.skip().map_err(|error| error.to_string())?;
                continue;
            }
            let (data, next) = header.read().map_err(|error| error.to_string())?;
            if data.len() as u64 > MAX_PAGE_BYTES {
                return Err("archive page exceeds the 128 MB safety limit".to_string());
            }
            let _ = atomic_write_file(&path, &data);
            if entry_name == target_name {
                maybe_enforce_cache_limit(state);
                return Ok(data);
            }
            archive = next;
        } else {
            archive = header.skip().map_err(|error| error.to_string())?;
        }
    }
}

fn read_7z_through(state: &NativeState, session: &ReaderSession, target: usize) -> Result<Vec<u8>, String> {
    let page_indices: HashMap<String, usize> = session
        .pages
        .iter()
        .enumerate()
        .filter_map(|(index, source)| match source {
            PageSource::SevenZ { name } => Some((name.clone(), index)),
            _ => None,
        })
        .collect();
    let target_name = match session.pages.get(target) {
        Some(PageSource::SevenZ { name }) => name.clone(),
        _ => return Err("7z page index is out of range".to_string()),
    };
    let mut reader = sevenz_rust::SevenZReader::open(&session.path, sevenz_rust::Password::empty())
        .map_err(|error| error.to_string())?;
    let mut found: Option<Vec<u8>> = None;
    reader
        .for_each_entries(|entry, r| {
            if entry.is_directory() {
                return Ok(true);
            }
            let entry_name = entry.name().to_string();
            let Some(&page_index) = page_indices.get(&entry_name) else {
                return Ok(true);
            };
            if entry.size() > MAX_PAGE_BYTES {
                return Err(sevenz_rust::Error::other("archive page exceeds the 128 MB safety limit"));
            }
            let path = cache_path(state, session, &format!("page-{page_index}.bin"));
            if path.exists() && entry_name != target_name {
                return Ok(true);
            }
            let mut data = Vec::with_capacity(entry.size() as usize);
            r.take(MAX_PAGE_BYTES + 1)
                .read_to_end(&mut data)
                .map_err(sevenz_rust::Error::from)?;
            if data.len() as u64 > MAX_PAGE_BYTES {
                return Err(sevenz_rust::Error::other("archive page exceeds the 128 MB safety limit"));
            }
            let _ = atomic_write_file(&path, &data);
            if entry_name == target_name {
                found = Some(data);
                return Ok(false);
            }
            Ok(true)
        })
        .map_err(|error| error.to_string())?;
    maybe_enforce_cache_limit(state);
    found.ok_or_else(|| "7z page entry was not found".to_string())
}

fn read_cached_page(state: &NativeState, session: &ReaderSession, page: usize) -> Result<Vec<u8>, String> {
    if let Some(PageSource::Direct(path)) = session.pages.get(page) {
        let bytes = fs::read(path).map_err(|error| error.to_string())?;
        if bytes.len() as u64 > MAX_PAGE_BYTES {
            return Err("page exceeds the 128 MB safety limit".to_string());
        }
        return Ok(bytes);
    }
    let mem_key = (session.cache_key.clone(), page);
    if let Ok(mut cache) = state.inner.page_cache.lock() {
        if let Some(hit) = cache.get(&mem_key) {
            return Ok(hit);
        }
    }
    // Solid RAR / 7z archives must be traversed sequentially, even when several pages are requested together.
    let _guard = if matches!(session.pages.first(), Some(PageSource::Rar { .. } | PageSource::SevenZ { .. })) {
        Some(session.read_lock.lock().map_err(|_| "archive is unavailable")?)
    } else {
        None
    };
    if matches!(session.pages.get(page), Some(PageSource::Rar { .. } | PageSource::SevenZ { .. })) {
        let path = cache_path(state, session, &format!("page-{page}.bin"));
        if let Ok(data) = fs::read(&path) {
            if let Ok(file) = File::open(&path) {
                let _ = file.set_modified(SystemTime::now());
            }
            if let Ok(mut cache) = state.inner.page_cache.lock() {
                cache.insert(mem_key, data.clone());
            }
            return Ok(data);
        }
    }
    let data = if matches!(session.pages.get(page), Some(PageSource::Rar { .. })) {
        read_rar_through(state, session, page)?
    } else if matches!(session.pages.get(page), Some(PageSource::SevenZ { .. })) {
        read_7z_through(state, session, page)?
    } else {
        read_page(session, page)?
    };
    if let Ok(mut cache) = state.inner.page_cache.lock() {
        cache.insert(mem_key, data.clone());
    }
    Ok(data)
}

fn thumbnail_bytes(state: &NativeState, session: &ReaderSession, page: usize) -> Result<Vec<u8>, String> {
    let filename = match session.pages.get(page) {
        Some(PageSource::Direct(path)) => format!("thumb-{page}-{}.jpg", source_cache_key(path)),
        _ => format!("thumb-{page}.jpg"),
    };
    let path = cache_path(state, session, &filename);
    if let Ok(data) = fs::read(&path) {
        if let Ok(file) = File::open(&path) {
            let _ = file.set_modified(SystemTime::now());
        }
        return Ok(data);
    }
    let original = read_cached_page(state, session, page)?;
    let mut reader = ImageReader::new(Cursor::new(&original));
    reader = reader.with_guessed_format().map_err(|error| error.to_string())?;
    let mut limits = ImageLimits::default();
    limits.max_image_width = Some(50_000);
    limits.max_image_height = Some(50_000);
    limits.max_alloc = Some(512 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().map_err(|error| error.to_string())?;
    let thumb = image.thumbnail(240, 240).into_rgb8();
    let mut cursor = Cursor::new(Vec::with_capacity(16 * 1024));
    let mut encoder = JpegEncoder::new_with_quality(&mut cursor, 80);
    encoder.encode_image(&thumb).map_err(|error| error.to_string())?;
    let bytes = cursor.into_inner();
    let _ = atomic_write_file(&path, &bytes);
    maybe_enforce_cache_limit(state);
    Ok(bytes)
}

fn directory_stats(root: &Path) -> (u64, u64) {
    let mut bytes = 0;
    let mut files = 0;
    let Ok(entries) = fs::read_dir(root) else { return (0, 0) };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let (nested_bytes, nested_files) = directory_stats(&path);
            bytes += nested_bytes;
            files += nested_files;
        } else if let Ok(meta) = entry.metadata() {
            bytes += meta.len();
            files += 1;
        }
    }
    (bytes, files)
}

fn cache_files(root: &Path, out: &mut Vec<(SystemTime, u64, PathBuf)>) {
    let Ok(entries) = fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            cache_files(&path, out);
        } else if let Ok(meta) = entry.metadata() {
            out.push((meta.modified().unwrap_or(UNIX_EPOCH), meta.len(), path));
        }
    }
}

fn enforce_cache_limit(root: &Path) {
    let mut files = Vec::new();
    cache_files(root, &mut files);
    let mut total: u64 = files.iter().map(|(_, size, _)| *size).sum();
    if total <= CACHE_LIMIT_BYTES {
        return;
    }
    files.sort_by_key(|(modified, _, _)| *modified);
    for (_, size, path) in files {
        let _ = fs::remove_file(path);
        total = total.saturating_sub(size);
        if total <= CACHE_LIMIT_BYTES {
            break;
        }
    }
}
fn maybe_enforce_cache_limit(state: &NativeState) {
    if let Ok(mut last) = state.inner.last_cache_sweep.try_lock() {
        if last.elapsed() >= Duration::from_secs(10) {
            enforce_cache_limit(&state.inner.cache_root);
            *last = Instant::now();
        }
    }
}

#[tauri::command]
fn get_cache_stats(state: tauri::State<'_, NativeState>) -> CacheStats {
    let (bytes, files) = directory_stats(&state.inner.cache_root);
    CacheStats {
        bytes,
        files,
        limit_bytes: CACHE_LIMIT_BYTES,
    }
}

#[tauri::command]
fn clear_reader_cache(state: tauri::State<'_, NativeState>, scope: Option<String>) -> Result<(), String> {
    if let Some(value) = scope.filter(|value| !value.trim().is_empty()) {
        let source = PathBuf::from(&value);
        let mut keys = vec![source_cache_key(&source)];
        if let Ok(sessions) = state.inner.sessions.lock() {
            keys.extend(sessions.values().filter(|session| session.path == source).map(|session| session.cache_key.clone()));
        }
        keys.sort();
        keys.dedup();
        for key in keys {
            if let Ok(mut cache) = state.inner.page_cache.lock() {
                cache.invalidate_cache_key(&key);
            }
            let target = state.inner.cache_root.join(key);
            if target.exists() {
                fs::remove_dir_all(&target).map_err(|error| error.to_string())?;
            }
        }
    } else {
        if let Ok(mut cache) = state.inner.page_cache.lock() {
            cache.clear();
        }
        if state.inner.cache_root.exists() {
            fs::remove_dir_all(&state.inner.cache_root).map_err(|error| error.to_string())?;
        }
    }
    fs::create_dir_all(&state.inner.cache_root).map_err(|error| error.to_string())
}

#[tauri::command]
fn watch_library_root(
    app: tauri::AppHandle,
    state: tauri::State<'_, NativeState>,
    path: String,
) -> Result<(), String> {
    let root = PathBuf::from(&path);
    if !root.is_dir() {
        return Err("watch root is not a directory".to_string());
    }
    let event_root = path.clone();
    let app_handle = app.clone();
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        if let Ok(event) = result {
            let _ = app_handle.emit(
                "library-source-change",
                LibrarySourceChange {
                    root: event_root.clone(),
                    paths: event
                        .paths
                        .into_iter()
                        .map(|value| value.to_string_lossy().to_string())
                        .collect(),
                },
            );
        }
    })
    .map_err(|error| error.to_string())?;
    watcher
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|error| error.to_string())?;
    state
        .inner
        .watchers
        .lock()
        .map_err(|_| "watch state is unavailable".to_string())?
        .insert(path, watcher);
    Ok(())
}

#[tauri::command]
fn unwatch_library_root(state: tauri::State<'_, NativeState>, path: String) {
    if let Ok(mut watchers) = state.inner.watchers.lock() {
        watchers.remove(&path);
    }
}

fn range_response(path: &Path, range: Option<&str>) -> Result<tauri::http::Response<Vec<u8>>, String> {
    let mut file = File::open(path).map_err(|error| error.to_string())?;
    let total = file.metadata().map_err(|error| error.to_string())?.len();
    if total == 0 {
        if range.is_some() {
            return tauri::http::Response::builder()
                .status(416)
                .header("Content-Range", "bytes */0")
                .header("Accept-Ranges", "bytes")
                .header("Access-Control-Allow-Origin", "*")
                .header("Cross-Origin-Resource-Policy", "cross-origin")
                .body(Vec::new())
                .map_err(|error| error.to_string());
        }
        return tauri::http::Response::builder()
            .status(200)
            .header("Content-Type", "application/pdf")
            .header("Accept-Ranges", "bytes")
            .header("Content-Length", "0")
            .header("Access-Control-Allow-Origin", "*")
            .header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length")
            .header("Cross-Origin-Resource-Policy", "cross-origin")
            .body(Vec::new())
            .map_err(|error| error.to_string());
    }
    let (start, end, partial) = if let Some(value) = range.and_then(|value| value.strip_prefix("bytes=")) {
        let (start_s, end_s) = value.split_once('-').unwrap_or((value, ""));
        let (start, end) = if start_s.is_empty() {
            let suffix = end_s.parse::<u64>().map_err(|_| "invalid range suffix".to_string())?;
            if suffix == 0 {
                return tauri::http::Response::builder()
                    .status(416)
                    .header("Content-Range", format!("bytes */{total}"))
                    .header("Accept-Ranges", "bytes")
                    .header("Access-Control-Allow-Origin", "*")
                    .header("Cross-Origin-Resource-Policy", "cross-origin")
                    .body(Vec::new())
                    .map_err(|error| error.to_string());
            }
            let start = total.saturating_sub(suffix);
            (start, total - 1)
        } else {
            let start = start_s.parse::<u64>().map_err(|_| "invalid range start".to_string())?;
            let end = if end_s.is_empty() {
                (start + 1024 * 1024 - 1).min(total - 1)
            } else {
                end_s.parse::<u64>().map_err(|_| "invalid range end".to_string())?.min(total - 1)
            };
            if start >= total || start > end {
                return tauri::http::Response::builder()
                    .status(416)
                    .header("Content-Range", format!("bytes */{total}"))
                    .header("Accept-Ranges", "bytes")
                    .header("Access-Control-Allow-Origin", "*")
                    .header("Cross-Origin-Resource-Policy", "cross-origin")
                    .body(Vec::new())
                    .map_err(|error| error.to_string());
            }
            (start, end)
        };
        (start, end, true)
    } else {
        (0, total - 1, false)
    };
    let length = end - start + 1;
    file.seek(SeekFrom::Start(start)).map_err(|error| error.to_string())?;
    let mut bytes = Vec::with_capacity(length as usize);
    file.take(length).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
    let mut builder = tauri::http::Response::builder()
        .status(if partial { 206 } else { 200 })
        .header("Content-Type", "application/pdf")
        .header("Accept-Ranges", "bytes")
        .header("Content-Length", length.to_string())
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length")
        .header("Cross-Origin-Resource-Policy", "cross-origin");
    if partial {
        builder = builder.header("Content-Range", format!("bytes {start}-{end}/{total}"));
    }
    builder.body(bytes).map_err(|error| error.to_string())
}

fn protocol_response(state: &NativeState, request: tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    let parts: Vec<_> = request.uri().path().trim_start_matches('/').split('/').collect();
    let result = (|| -> Result<tauri::http::Response<Vec<u8>>, String> {
        if parts.len() < 2 {
            return Err("invalid resource URL".to_string());
        }
        let session = active_session(state, parts[0])?;
        if parts[1] == "document" && matches!(session.kind, SessionKind::Pdf) {
            return range_response(
                &session.path,
                request.headers().get("Range").and_then(|value| value.to_str().ok()),
            );
        }
        if parts.len() < 3 {
            return Err("page index is missing".to_string());
        }
        let page = parts[2]
            .parse::<usize>()
            .map_err(|_| "invalid page index".to_string())?;
        let (bytes, content_type) = if parts[1] == "thumb" {
            (thumbnail_bytes(state, &session, page)?, "image/jpeg".to_string())
        } else if parts[1] == "page" {
            let name = match session.pages.get(page) {
                Some(PageSource::Direct(path)) => path.to_string_lossy().to_string(),
                Some(PageSource::Zip { name, .. }) => name.clone(),
                Some(PageSource::Rar { name }) => name.to_string_lossy().to_string(),
                Some(PageSource::SevenZ { name }) => name.clone(),
                None => return Err("page index is out of range".to_string()),
            };
            (read_cached_page(state, &session, page)?, mime_for(&name))
        } else {
            return Err("unknown resource variant".to_string());
        };
        tauri::http::Response::builder()
            .status(200)
            .header("Content-Type", content_type)
            .header("Content-Length", bytes.len().to_string())
            .header("Cache-Control", "private, max-age=3600")
            .header("Access-Control-Allow-Origin", "*")
            .header("Cross-Origin-Resource-Policy", "cross-origin")
            .body(bytes)
            .map_err(|error| error.to_string())
    })();
    result.unwrap_or_else(|message| {
        tauri::http::Response::builder()
            .status(400)
            .header("Content-Type", "text/plain; charset=utf-8")
            .header("Access-Control-Allow-Origin", "*")
            .header("Cross-Origin-Resource-Policy", "cross-origin")
            .body(message.into_bytes())
            .unwrap()
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeBookCandidate {
    root_path: String,
    source_path: String,
    title: String,
    kind: &'static str,
    paths: Vec<String>,
    size: u64,
    modified: u128,
}

fn is_archive_name(name: &str) -> bool {
    matches!(
        Path::new(name)
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "cbz" | "cbr" | "cb7" | "zip" | "rar" | "7z"
    )
}

fn scan_directory_impl(root_path: &str) -> Result<Vec<NativeBookCandidate>, String> {
    let root = Path::new(root_path);
    if !root.is_dir() {
        return Err("scan root is not a directory".to_string());
    }
    let mut stack = vec![root.to_path_buf()];
    let mut image_groups: HashMap<PathBuf, Vec<(String, u64, u128)>> = HashMap::new();
    let mut candidates: Vec<NativeBookCandidate> = Vec::new();
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_dir() {
                stack.push(path);
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|v| v.to_str()) else { continue };
            let lower = name.to_ascii_lowercase();
            let is_pdf = lower.ends_with(".pdf");
            if is_image_name(&lower) {
                let meta = entry.metadata().ok();
                let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                let mtime = meta
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                image_groups
                    .entry(dir.clone())
                    .or_default()
                    .push((path.to_string_lossy().to_string(), size, mtime));
            } else if is_pdf || is_archive_name(&lower) {
                let meta = entry.metadata().ok();
                let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                let mtime = meta
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                let title = Path::new(name)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or(name)
                    .to_string();
                let path_str = path.to_string_lossy().to_string();
                candidates.push(NativeBookCandidate {
                    root_path: root_path.to_string(),
                    source_path: path_str.clone(),
                    title,
                    kind: if is_pdf { "pdf" } else { "archive" },
                    paths: vec![path_str],
                    size,
                    modified: mtime,
                });
            }
        }
    }
    for (parent, mut items) in image_groups {
        items.sort_by(|a, b| natord::compare(&a.0, &b.0));
        let size: u64 = items.iter().map(|i| i.1).sum();
        let modified: u128 = items.iter().map(|i| i.2).max().unwrap_or(0);
        let paths: Vec<String> = items.into_iter().map(|i| i.0).collect();
        let title = parent
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(root_path)
            .to_string();
        candidates.push(NativeBookCandidate {
            root_path: root_path.to_string(),
            source_path: parent.to_string_lossy().to_string(),
            title,
            kind: "images",
            paths,
            size,
            modified,
        });
    }
    candidates.sort_by(|a, b| natord::compare(&a.source_path, &b.source_path));
    Ok(candidates)
}

#[tauri::command]
fn scan_library_directory(root_path: String) -> Result<Vec<NativeBookCandidate>, String> {
    scan_directory_impl(&root_path)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let state = NativeState::new();
    let protocol_state = state.clone();
    let resource_slots = Arc::new(tokio::sync::Semaphore::new(4));
    tauri::Builder::default()
        .manage(state)
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .register_asynchronous_uri_scheme_protocol("manga-resource", move |_ctx, request, responder| {
            let state = protocol_state.clone();
            let slots = resource_slots.clone();
            tauri::async_runtime::spawn(async move {
                if let Ok(permit) = slots.acquire_owned().await {
                    let _ = tauri::async_runtime::spawn_blocking(move || {
                        let _permit = permit;
                        responder.respond(protocol_response(&state, request));
                    }).await;
                }
            });
        })
        .invoke_handler(tauri::generate_handler![
            startup_files,
            scan_library_directory,
            open_reader_source,
            close_reader_source,
            get_cache_stats,
            clear_reader_cache,
            watch_library_root,
            unwatch_library_root,
            translation::translation_request,
            translation::cancel_translation_request,
            translation::translation_service_request,
            translation::local_ocr_health,
            ocr::start_local_ocr,
            typesetting_export::start_typesetting_export,
            typesetting_export::write_typesetting_export,
            typesetting_export::finish_typesetting_export,
            typesetting_export::cancel_typesetting_export,
            credentials::get_stored_credential,
            credentials::set_stored_credential,
            credentials::delete_stored_credential,
            comic_info::read_comic_info,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Manga Reader application")
        .run(|_app, event| { if matches!(event, tauri::RunEvent::Exit) { ocr::stop_owned_ocr(); typesetting_export::cleanup(); } });
}

#[tauri::command]
fn startup_files() -> Vec<String> {
    std::env::args()
        .skip(1)
        .filter(|arg| {
            let lower = arg.to_lowercase();
            [".pdf", ".cbz", ".zip", ".cbr", ".rar", ".cb7", ".7z"]
                .iter()
                .any(|extension| lower.ends_with(extension))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn temp_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("mangareader-test-{}-{name}", now_millis()))
    }

    #[test]
    fn range_response_reads_only_requested_bytes() {
        let path = temp_path("range.pdf");
        fs::write(&path, b"0123456789").unwrap();
        let response = range_response(&path, Some("bytes=2-5")).unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(response.body(), b"2345");
        assert_eq!(response.headers().get("Content-Range").unwrap(), "bytes 2-5/10");
        let _ = fs::remove_file(path);
    }

    #[test]
    fn zip_index_rejects_path_traversal_entries() {
        let path = temp_path("unsafe.zip");
        let file = File::create(&path).unwrap();
        let mut archive = zip::ZipWriter::new(file);
        archive.start_file("../outside.jpg", zip::write::SimpleFileOptions::default()).unwrap();
        archive.write_all(b"not-an-image").unwrap();
        archive.finish().unwrap();
        let result = list_zip(&path);
        assert!(result.is_err());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn page_names_use_natural_order() {
        let mut pages = vec![
            ("10.jpg".to_string(), 0, PageSource::Direct(PathBuf::new())),
            ("2.jpg".to_string(), 0, PageSource::Direct(PathBuf::new())),
            ("1.jpg".to_string(), 0, PageSource::Direct(PathBuf::new())),
        ];
        sort_page_metadata(&mut pages);
        assert_eq!(pages.into_iter().map(|item| item.0).collect::<Vec<_>>(), vec!["1.jpg", "2.jpg", "10.jpg"]);
    }

    #[test]
    fn range_response_handles_empty_and_out_of_bounds_ranges() {
        let empty = temp_path("empty.pdf");
        fs::write(&empty, b"").unwrap();
        assert_eq!(range_response(&empty, None).unwrap().status(), 200);
        assert_eq!(range_response(&empty, Some("bytes=0-10")).unwrap().status(), 416);
        let _ = fs::remove_file(&empty);

        let small = temp_path("small.pdf");
        fs::write(&small, b"0123456789").unwrap();
        assert_eq!(range_response(&small, Some("bytes=10-20")).unwrap().status(), 416);
        assert_eq!(range_response(&small, Some("bytes=5-2")).unwrap().status(), 416);
        let suffix = range_response(&small, Some("bytes=-4")).unwrap();
        assert_eq!(suffix.status(), 206);
        assert_eq!(suffix.body(), b"6789");
        let _ = fs::remove_file(&small);
    }

    #[test]
    #[ignore]
    fn bench_rust_pipeline() {
        let testdata = Path::new(env!("CARGO_MANIFEST_DIR")).join("../testdata/蓝锁 第001话");
        if !testdata.is_dir() {
            println!("BENCH_A skipped: testdata missing");
            return;
        }
        let mut jpgs: Vec<PathBuf> = fs::read_dir(&testdata)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|s| s.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("jpg")))
            .collect();
        jpgs.sort_by(|a, b| natord::compare(&a.to_string_lossy(), &b.to_string_lossy()));

        let cbz_path = temp_path("bench-75.cbz");
        {
            let file = File::create(&cbz_path).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            for p in &jpgs {
                let name = p.file_name().unwrap().to_string_lossy();
                writer.start_file(name, zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored)).unwrap();
                writer.write_all(&fs::read(p).unwrap()).unwrap();
            }
            writer.finish().unwrap();
        }

        let state = NativeState::new();
        let (listed, archive) = list_zip_with_archive(&cbz_path).unwrap();
        let cache_key = format!("bench-{}", now_millis());
        let pages: Arc<Vec<PageSource>> = Arc::new(listed.iter().map(|(_, _, s)| s.clone()).collect());
        let session = ReaderSession {
            path: cbz_path.clone(),
            cache_key: cache_key.clone(),
            kind: SessionKind::Archive,
            pages,
            zip_archive: Some(Arc::new(Mutex::new(archive))),
            read_lock: Arc::new(Mutex::new(())),
            last_access: now_millis(),
        };

        // A1: 75 cold zip reads (reused ZipArchive) + 75 hot reads (MemoryPageCache)
        let mut a1_cold = Vec::with_capacity(session.pages.len());
        let mut a1_hot = Vec::with_capacity(session.pages.len());
        let mut total_bytes = 0usize;
        for i in 0..session.pages.len() {
            let t0 = Instant::now();
            let bytes = read_cached_page(&state, &session, i).unwrap();
            a1_cold.push(t0.elapsed().as_secs_f64() * 1000.0);
            total_bytes += bytes.len();
        }
        for i in 0..session.pages.len() {
            let idx = (i * 17) % session.pages.len();
            let t0 = Instant::now();
            let bytes = read_cached_page(&state, &session, idx).unwrap();
            a1_hot.push(t0.elapsed().as_secs_f64() * 1000.0);
            total_bytes += bytes.len();
        }
        let mut a1_all = Vec::with_capacity(a1_cold.len() + a1_hot.len());
        a1_all.extend_from_slice(&a1_cold);
        a1_all.extend_from_slice(&a1_hot);
        a1_all.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let a1_mean: f64 = a1_all.iter().sum::<f64>() / a1_all.len() as f64;
        let a1_p95 = a1_all[((a1_all.len() - 1) as f64 * 0.95).round() as usize];
        let a1_cold_mean: f64 = a1_cold.iter().sum::<f64>() / a1_cold.len() as f64;
        let a1_hot_mean: f64 = a1_hot.iter().sum::<f64>() / a1_hot.len() as f64;
        println!("BENCH_A1 zip_read (75x2=150 reads, {:.2}MB total): mean={a1_mean:.4}ms (cold={a1_cold_mean:.4}ms hot={a1_hot_mean:.4}ms) p95={a1_p95:.4}ms total={:.2}ms", total_bytes as f64 / (1024.0 * 1024.0), a1_all.iter().sum::<f64>());

        // A2: 20 cold thumbnail generations
        let count = session.pages.len().min(20);
        let mut a2_times = Vec::with_capacity(count);
        let mut thumb_bytes_total = 0usize;
        for i in 0..count {
            let t0 = Instant::now();
            let thumb = thumbnail_bytes(&state, &session, i).unwrap();
            a2_times.push(t0.elapsed().as_secs_f64() * 1000.0);
            thumb_bytes_total += thumb.len();
        }
        a2_times.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let a2_mean: f64 = a2_times.iter().sum::<f64>() / a2_times.len() as f64;
        let a2_p95 = a2_times[((a2_times.len() - 1) as f64 * 0.95).round() as usize];
        println!("BENCH_A2 thumbnails (20 pages cold, out={:.1}KB): mean={a2_mean:.2}ms p95={a2_p95:.2}ms total={:.2}ms", thumb_bytes_total as f64 / 1024.0, a2_times.iter().sum::<f64>());

        // A3: directory walk & metadata on 500 files across 10 chapter dirs
        let scan_dir = temp_path("bench-scan");
        let sample_bytes = fs::read(&jpgs[0]).unwrap();
        for ch in 0..10 {
            let dir = scan_dir.join(format!("ch_{ch:02}"));
            fs::create_dir_all(&dir).unwrap();
            for p in 0..50 {
                fs::write(dir.join(format!("{p:03}.jpg")), &sample_bytes[..1024]).unwrap();
            }
        }
        let t0 = Instant::now();
        let scanned = scan_directory_impl(&scan_dir.to_string_lossy()).unwrap();
        let count_files: usize = scanned.iter().map(|c| c.size as usize).sum();
        let a3_ms = t0.elapsed().as_secs_f64() * 1000.0;
        println!("BENCH_A3 rust_dir_scan_500_files: elapsed={a3_ms:.2}ms books={} bytes={count_files}", scanned.len());

        let _ = fs::remove_dir_all(&scan_dir);
        let _ = fs::remove_dir_all(state.inner.cache_root.join(&cache_key));
        let _ = fs::remove_file(&cbz_path);
    }
}
