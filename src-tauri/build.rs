fn main() {
    if std::env::var("PROFILE").as_deref() == Ok("release") {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../dist-desktop/ocr-runtime");
        for name in ["mangareader-ocr.exe", "runtime-manifest.json", "models/manifest.json"] {
            assert!(root.join(name).is_file(), "Missing bundled OCR component: {name}. Run npm run build:ocr.");
        }
    }
    tauri_build::build()
}
