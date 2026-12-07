use quick_xml::{events::Event, Reader};
use serde::Serialize;
use std::{
    fs::{self, File},
    io::Read,
    path::Path,
};

const MAX_COMIC_INFO_BYTES: u64 = 1024 * 1024;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComicInfoMeta {
    pub title: Option<String>,
    pub series: Option<String>,
    pub number: Option<String>,
    pub writer: Option<String>,
    pub penciller: Option<String>,
    pub summary: Option<String>,
    pub genre: Option<String>,
    pub tags: Option<String>,
    pub manga: Option<String>,
    pub language_iso: Option<String>,
    pub year: Option<u32>,
    pub page_count: Option<u32>,
}

fn is_comic_info_name(name: &str) -> bool {
    let normalized = name.replace('\\', "/");
    let base = normalized.rsplit('/').next().unwrap_or(&normalized);
    base.eq_ignore_ascii_case("comicinfo.xml")
}

pub fn parse_comic_info_xml(xml: &str) -> Option<ComicInfoMeta> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut meta = ComicInfoMeta::default();
    let mut buf = Vec::new();
    let mut depth = 0usize;
    let mut current_tag = String::new();
    let mut text_buf = String::new();
    let mut has_root = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_ascii_lowercase();
                if depth == 0 && name == "comicinfo" {
                    has_root = true;
                } else if depth == 1 && has_root {
                    current_tag = name;
                    text_buf.clear();
                }
                depth += 1;
            }
            Ok(Event::End(_)) => {
                depth = depth.saturating_sub(1);
                if depth == 1 && has_root && !current_tag.is_empty() {
                    let val = text_buf.trim().to_string();
                    if !val.is_empty() {
                        match current_tag.as_str() {
                            "title" => meta.title = Some(val),
                            "series" => meta.series = Some(val),
                            "number" => meta.number = Some(val),
                            "writer" => meta.writer = Some(val),
                            "penciller" => meta.penciller = Some(val),
                            "summary" => meta.summary = Some(val),
                            "genre" => meta.genre = Some(val),
                            "tags" => meta.tags = Some(val),
                            "manga" => meta.manga = Some(val),
                            "languageiso" => meta.language_iso = Some(val),
                            "year" => meta.year = val.parse::<u32>().ok(),
                            "pagecount" => meta.page_count = val.parse::<u32>().ok(),
                            _ => {}
                        }
                    }
                    text_buf.clear();
                    current_tag.clear();
                } else if depth == 0 {
                    current_tag.clear();
                    text_buf.clear();
                }
            }
            Ok(Event::Text(e)) if depth == 2 && has_root && !current_tag.is_empty() => {
                if let Ok(raw) = e.unescape() {
                    text_buf.push_str(&raw);
                }
            }
            Ok(Event::CData(e)) if depth == 2 && has_root && !current_tag.is_empty() => {
                text_buf.push_str(&String::from_utf8_lossy(e.as_ref()));
            }
            Ok(Event::Eof) => break,
            Err(_) => return None,
            _ => {}
        }
        buf.clear();
    }

    has_root.then_some(meta)
}

fn read_comic_info_bytes(path: &Path) -> Result<Option<Vec<u8>>, String> {
    let meta = fs::metadata(path).map_err(|error| error.to_string())?;
    if meta.is_dir() {
        let Ok(entries) = fs::read_dir(path) else {
            return Ok(None);
        };
        for entry in entries.flatten() {
            let candidate = entry.path();
            if candidate.is_file()
                && candidate
                    .file_name()
                    .and_then(|v| v.to_str())
                    .is_some_and(|n| n.eq_ignore_ascii_case("comicinfo.xml"))
            {
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                if size == 0 || size > MAX_COMIC_INFO_BYTES {
                    return Ok(None);
                }
                return fs::read(&candidate).map(Some).map_err(|e| e.to_string());
            }
        }
        return Ok(None);
    }

    let ext = path
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();

    match ext.as_str() {
        "cbz" | "zip" => {
            let file = File::open(path).map_err(|e| e.to_string())?;
            let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
            for index in 0..archive.len() {
                let mut entry = archive.by_index(index).map_err(|e| e.to_string())?;
                if !entry.is_file() || !is_comic_info_name(entry.name()) || entry.size() > MAX_COMIC_INFO_BYTES {
                    continue;
                }
                let mut data = Vec::with_capacity(entry.size() as usize);
                entry
                    .by_ref()
                    .take(MAX_COMIC_INFO_BYTES + 1)
                    .read_to_end(&mut data)
                    .map_err(|e| e.to_string())?;
                if data.len() as u64 <= MAX_COMIC_INFO_BYTES {
                    return Ok(Some(data));
                }
            }
            Ok(None)
        }
        "cbr" | "rar" => {
            let mut archive = unrar::Archive::new(path)
                .open_for_processing()
                .map_err(|e| e.to_string())?;
            while let Some(header) = archive.read_header().map_err(|e| e.to_string())? {
                let name = header.entry().filename.to_string_lossy().to_string();
                if header.entry().is_file()
                    && is_comic_info_name(&name)
                    && header.entry().unpacked_size <= MAX_COMIC_INFO_BYTES
                {
                    let (data, _) = header.read().map_err(|e| e.to_string())?;
                    if data.len() as u64 <= MAX_COMIC_INFO_BYTES {
                        return Ok(Some(data));
                    }
                    return Ok(None);
                }
                archive = header.skip().map_err(|e| e.to_string())?;
            }
            Ok(None)
        }
        "cb7" | "7z" => {
            let mut reader = sevenz_rust::SevenZReader::open(path, sevenz_rust::Password::empty())
                .map_err(|e| e.to_string())?;
            let mut found: Option<Vec<u8>> = None;
            reader
                .for_each_entries(|entry, r| {
                    if !entry.is_directory()
                        && is_comic_info_name(entry.name())
                        && entry.size() <= MAX_COMIC_INFO_BYTES
                    {
                        let mut data = Vec::with_capacity(entry.size() as usize);
                        if r.take(MAX_COMIC_INFO_BYTES + 1).read_to_end(&mut data).is_ok()
                            && data.len() as u64 <= MAX_COMIC_INFO_BYTES
                        {
                            found = Some(data);
                        }
                        return Ok(false);
                    }
                    Ok(true)
                })
                .map_err(|e| e.to_string())?;
            Ok(found)
        }
        _ => Ok(None),
    }
}

#[tauri::command]
pub fn read_comic_info(path: String) -> Result<Option<ComicInfoMeta>, String> {
    let Some(bytes) = read_comic_info_bytes(Path::new(&path))? else {
        return Ok(None);
    };
    let text = String::from_utf8_lossy(&bytes);
    Ok(parse_comic_info_xml(&text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_xml_entities_and_cdata_without_truncation() {
        let xml = r#"<ComicInfo><Title>Tom &amp; Jerry</Title><Summary><![CDATA[First & Second]]></Summary><Year>2026</Year></ComicInfo>"#;
        let meta = parse_comic_info_xml(xml).unwrap();
        assert_eq!(meta.title.as_deref(), Some("Tom & Jerry"));
        assert_eq!(meta.summary.as_deref(), Some("First & Second"));
        assert_eq!(meta.year, Some(2026));
    }
}
