@echo off
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo Run setup-ocr.cmd first to create ocr\.venv.
  exit /b 1
)
echo Installing onnxruntime-directml for Windows GPU acceleration...
".venv\Scripts\python.exe" -m pip uninstall -y onnxruntime >nul 2>&1
".venv\Scripts\python.exe" -m pip install --upgrade "onnxruntime-directml>=1.20,<2"
if errorlevel 1 (
  echo Failed to install onnxruntime-directml. Restoring CPU onnxruntime...
  ".venv\Scripts\python.exe" -m pip install "onnxruntime>=1.20,<2"
  exit /b 1
)
".venv\Scripts\python.exe" -c "import onnxruntime as ort; print('Available providers:', ort.get_available_providers())"
echo DirectML setup finished. Restart Manga Reader or start-ocr.cmd to use GPU acceleration.
