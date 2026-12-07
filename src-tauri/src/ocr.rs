use std::{path::PathBuf, process::{Child, Command, Stdio}, sync::{Mutex, OnceLock}};
use tauri::Manager;
fn child() -> &'static Mutex<Option<(Child, u16)>> {
    static CHILD: OnceLock<Mutex<Option<(Child, u16)>>> = OnceLock::new();
    CHILD.get_or_init(|| Mutex::new(None))
}
fn local_port(endpoint: &str) -> Result<u16, String> {
    let url = reqwest::Url::parse(&endpoint).map_err(|_| "OCR 地址无效。")?;
    if url.scheme() != "http" || !matches!(url.host_str(), Some("127.0.0.1" | "localhost")) || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() || !matches!(url.path(), "" | "/" | "/ocr") {
        return Err("自动启动仅支持本机 HTTP OCR 地址。".into());
    }
    let port = url.port_or_known_default().filter(|port| *port > 0).ok_or("OCR 端口无效。")?;
    Ok(port)
}
fn start_process(app: &tauri::AppHandle, port: u16) -> Result<(), String> {
    let mut running = child().lock().map_err(|_| "无法检查 OCR 进程。")?;
    if let Some((process, active_port)) = running.as_mut() {
        if process.try_wait().map_err(|_| "无法检查 OCR 进程。")?.is_none() {
            return if *active_port == port { Ok(()) } else { Err(format!("OCR 已在本机 {active_port} 端口运行，请使用原地址或重新启动应用后更换端口。")) };
        }
    }
    let resource_root = app.path().resource_dir().map_err(|_| "无法定位 OCR 文件。")?;
    let dev_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../ocr");
    let root = resource_root.join("ocr-runtime");
    let data_root = app.path().app_data_dir().map_err(|_| "无法定位 OCR 数据目录。")?.join("ocr");
    let bundled = root.join("mangareader-ocr.exe");
    let mut command = if !cfg!(debug_assertions) || bundled.is_file() {
        if !bundled.is_file() || !root.join("models/manifest.json").is_file() { return Err("内置 OCR 组件缺失，请重新安装 Manga Reader。".into()) }
        let mut command = Command::new(bundled);
        command.current_dir(&root).env("MANGAREADER_OCR_BUNDLED_MODELS", root.join("models"));
        command
    } else {
        let python = dev_root.join(".venv/Scripts/python.exe");
        if !python.is_file() { return Err("开发环境尚未准备 OCR，请运行 ocr/setup-ocr.cmd。".into()) }
        let mut command = Command::new(python);
        command.arg(dev_root.join("ocr_server.py")).current_dir(&dev_root).env("MANGAREADER_OCR_BUNDLED_MODELS", dev_root.join("models"));
        command
    };
    let listener = std::net::TcpListener::bind(("127.0.0.1", port)).map_err(|_| format!("本机 {port} 端口已被其他程序占用，请修改 OCR 地址的端口后重试。"))?;
    drop(listener);
    command.arg("--port").arg(port.to_string()).env("MANGAREADER_OCR_MODELS", data_root.join("models")).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)] {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    *running = Some((command.spawn().map_err(|_| "无法启动 OCR，请检查运行组件或重新安装应用。")?, port));
    Ok(())
}
fn start_gate() -> &'static tokio::sync::Mutex<()> {
    static GATE: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    GATE.get_or_init(|| tokio::sync::Mutex::new(()))
}
#[tauri::command]
pub async fn start_local_ocr(app: tauri::AppHandle, endpoint: String) -> Result<(), String> {
    let port = local_port(&endpoint)?;
    let _gate = start_gate().lock().await;
    let client = reqwest::Client::builder().no_proxy().timeout(std::time::Duration::from_secs(2)).build().map_err(|_| "无法检测 OCR 服务。")?;
    let url = format!("http://127.0.0.1:{port}/health");
    // Reuse a compatible manually started service without taking ownership of it.
    if let Ok(response) = client.get(&url).send().await {
        if let Ok(value) = response.json::<serde_json::Value>().await {
            if value["ok"] == true && value["protocolVersion"].as_u64().unwrap_or(0) >= 2 && value["typesettingGeometry"] == true { return Ok(()) }
        }
    }
    start_process(&app, port)?;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    while tokio::time::Instant::now() < deadline {
        if let Ok(response) = client.get(&url).send().await {
            if let Ok(value) = response.json::<serde_json::Value>().await { if value["ok"] == true && value["protocolVersion"].as_u64().unwrap_or(0) >= 2 && value["typesettingGeometry"] == true { return Ok(()) } }
        }
        {
            let mut running = child().lock().map_err(|_| "无法检查 OCR 进程。")?;
            if let Some((process, _)) = running.as_mut() { if process.try_wait().map_err(|_| "无法检查 OCR 进程。")?.is_some() { return Err("OCR 启动失败，请检查内置组件或重新安装应用。".into()) } }
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    stop_owned_ocr();
    Err("OCR 启动超时，请稍后重试。".into())
}
pub fn stop_owned_ocr() { if let Ok(mut value) = child().lock() { if let Some((mut process, _port)) = value.take() { let _ = process.kill(); let _ = process.wait(); } } }
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn launcher_accepts_only_local_root_addresses_with_a_valid_port() {
        assert_eq!(local_port("http://127.0.0.1:8876").unwrap(), 8876);
        assert_eq!(local_port("http://localhost:8877/ocr").unwrap(), 8877);
        for endpoint in ["http://127.0.0.1:0", "https://example.com", "http://127.0.0.1.attacker.com:8876", "http://user:secret@localhost:8876", "http://localhost:8876/arbitrary-script", "http://localhost:8876?command=run"] { assert!(local_port(endpoint).is_err()); }
    }
}
