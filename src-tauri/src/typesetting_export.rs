use std::{collections::HashMap, fs::{self, File, OpenOptions}, io::Write, path::PathBuf, sync::{Mutex, OnceLock, atomic::{AtomicU64, Ordering}}};
use tauri::ipc::{Request, InvokeBody};
use zip::{ZipWriter, write::SimpleFileOptions, CompressionMethod};
enum Output { Png(File), Cbz(ZipWriter<File>) }
struct Session { output: Output, temporary: PathBuf, destination: PathBuf }
fn sessions() -> &'static Mutex<HashMap<String, Session>> { static VALUE: OnceLock<Mutex<HashMap<String,Session>>> = OnceLock::new(); VALUE.get_or_init(|| Mutex::new(HashMap::new())) }
fn normalized(path: &std::path::Path) -> String { path.canonicalize().unwrap_or_else(|_| path.to_path_buf()).to_string_lossy().replace('\\', "/").to_lowercase() }
#[tauri::command]
pub fn start_typesetting_export(state: tauri::State<'_, crate::NativeState>, destination: String, source_token: Option<String>, kind: String) -> Result<String,String> {
    let destination=PathBuf::from(destination);
    if !destination.is_absolute() || destination.extension().and_then(|ext|ext.to_str()).map(|ext|ext.to_lowercase()) != Some(kind.clone()) || !matches!(kind.as_str(),"png"|"cbz") { return Err("请选择 PNG 或 CBZ 导出位置。".into()) }
    if let Some(token)=source_token {
        let sources=state.inner.sessions.lock().map_err(|_|"无法检查原文件。")?;
        let source=sources.get(&token).ok_or("导出来源已关闭，请重新打开漫画。")?;
        let output=normalized(&destination);
        if normalized(&source.path)==output || source.pages.iter().any(|page|matches!(page, crate::PageSource::Direct(path) if normalized(path)==output)) { return Err("请另选导出文件，不能覆盖原漫画。".into()) }
    }
    static NEXT:AtomicU64=AtomicU64::new(1);
    let token=format!("{}-{}",std::process::id(),NEXT.fetch_add(1,Ordering::Relaxed));
    let temporary=destination.with_file_name(format!(".mangareader-{token}.part"));
    let file=OpenOptions::new().write(true).create_new(true).open(&temporary).map_err(|_|"无法创建导出文件，请检查目录权限和磁盘空间。")?;
    let output=if kind=="png" {Output::Png(file)} else {Output::Cbz(ZipWriter::new(file))};
    sessions().lock().map_err(|_|"无法创建导出会话。")?.insert(token.clone(),Session{output,temporary,destination});
    Ok(token)
}
fn valid_entry(name:&str)->bool {name=="unprocessed.json" || (name.len()==9 && name.ends_with(".png") && name[..5].bytes().all(|value|value.is_ascii_digit()))}
#[tauri::command]
pub fn write_typesetting_export(request:Request<'_>)->Result<(),String>{
    let token=request.headers().get("x-export-token").and_then(|value|value.to_str().ok()).ok_or("缺少导出会话。")?;
    let name=request.headers().get("x-entry-name").and_then(|value|value.to_str().ok()).ok_or("缺少导出页名。")?;
    if !valid_entry(name){return Err("导出页名无效。".into())}
    let data=match request.body(){InvokeBody::Raw(bytes)=>bytes, _=>return Err("导出页面数据无效。".into())};
    if data.len()>128*1024*1024 {return Err("单页导出超过 128MB。".into())}
    let mut sessions=sessions().lock().map_err(|_|"无法写入导出文件。")?;
    let session=sessions.get_mut(token).ok_or("导出会话已关闭。")?;
    match &mut session.output {
        Output::Png(file)=>file.write_all(data).map_err(|_|"写入 PNG 失败，请检查磁盘空间。".into()),
        Output::Cbz(writer)=>{writer.start_file(name,SimpleFileOptions::default().compression_method(CompressionMethod::Stored)).map_err(|_|"无法添加导出页面。")?;writer.write_all(data).map_err(|_|"写入 CBZ 失败，请检查磁盘空间。".into())}
    }
}
#[tauri::command]
pub fn finish_typesetting_export(token:String, report:Option<String>)->Result<(),String>{
    let session=sessions().lock().map_err(|_|"无法完成导出。")?.remove(&token).ok_or("导出会话已关闭。")?;
    let result:Result<(), &str>=(||{
        let file=match session.output{Output::Png(file)=>file,Output::Cbz(writer)=>writer.finish().map_err(|_|"无法完成 CBZ 文件。")?};
        file.sync_all().map_err(|_|"无法保存导出文件。")?;drop(file);
        fs::rename(&session.temporary,&session.destination).map_err(|_|"无法完成导出，请检查目标文件是否被占用。")?;
        if let Some(report)=report {
            let report_path=session.destination.with_file_name(format!("{}.unprocessed.json", session.destination.file_name().unwrap().to_string_lossy()));
            fs::write(report_path,report).map_err(|_|"图片已导出，但未处理清单保存失败，请检查磁盘空间。")?;
        }
        Ok(())
    })();
    if result.is_err(){let _=fs::remove_file(&session.temporary);}result.map_err(String::from)
}
#[tauri::command]
pub fn cancel_typesetting_export(token:String){if let Ok(mut sessions)=sessions().lock(){if let Some(session)=sessions.remove(&token){drop(session.output);let _=fs::remove_file(session.temporary);}}}
pub fn cleanup(){if let Ok(mut sessions)=sessions().lock(){for (_,session) in sessions.drain(){drop(session.output);let _=fs::remove_file(session.temporary);}}}
#[cfg(test)]mod tests{use super::*;#[test]fn names_cannot_escape_export(){for name in ["../a.png","/00001.png","éé.png","12345.jpg"]{assert!(!valid_entry(name));}assert!(valid_entry("00001.png"));assert!(valid_entry("unprocessed.json"));}}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    fn fixture() -> (String, PathBuf, PathBuf) {
        static NEXT:AtomicU64=AtomicU64::new(1);
        let token=format!("qa-{}-{}", std::process::id(),NEXT.fetch_add(1,Ordering::Relaxed));
        let temporary=std::env::temp_dir().join(format!("mangareader-{token}.part"));
        let destination=temporary.with_extension("cbz");
        let file=OpenOptions::new().create_new(true).write(true).open(&temporary).unwrap();
        let mut writer=ZipWriter::new(file);
        for name in ["00001.png","00002.png","unprocessed.json"] {
            writer.start_file(name,SimpleFileOptions::default()).unwrap();writer.write_all(name.as_bytes()).unwrap();
        }
        sessions().lock().unwrap().insert(token.clone(),Session{output:Output::Cbz(writer),temporary:temporary.clone(),destination:destination.clone()});
        (token,temporary,destination)
    }
    #[test] fn cancelling_preserves_existing_destination_and_removes_temporary() {
        let (token,temporary,destination)=fixture();fs::write(&destination,b"original").unwrap();
        cancel_typesetting_export(token);
        assert!(!temporary.exists());assert_eq!(fs::read(&destination).unwrap(),b"original");fs::remove_file(destination).unwrap();
    }
    #[test] fn finishing_produces_ordered_reopenable_archive_and_clears_session() {
        let (token,temporary,destination)=fixture();finish_typesetting_export(token.clone(),None).unwrap();
        assert!(!temporary.exists());assert!(!sessions().lock().unwrap().contains_key(&token));
        let mut archive=zip::ZipArchive::new(File::open(&destination).unwrap()).unwrap();
        assert_eq!(archive.len(),3);assert_eq!(archive.by_index(0).unwrap().name(),"00001.png");assert_eq!(archive.by_index(1).unwrap().name(),"00002.png");
        drop(archive);fs::remove_file(destination).unwrap();
    }
}
