from PyInstaller.utils.hooks import collect_all, copy_metadata
from pathlib import Path
root = Path(SPECPATH)
datas, binaries, hidden = [], [], []
for package in ('rapidocr', 'onnxruntime'):
    data, binary, imports = collect_all(package)
    datas += data; binaries += binary; hidden += imports
    datas += copy_metadata(package, recursive=True)
a = Analysis([str(root / 'ocr_server.py')], pathex=[str(root)], binaries=binaries, datas=datas,
             hiddenimports=hidden + ['ocr_layout', 'ocr_panels', 'ocr_preprocess', 'ocr_typesetting', 'ocr_models', 'ocr_providers', 'ocr_ctd', 'ocr_inpaint', 'pyclipper', 'shapely', 'tencent_bridge'],
             excludes=['torch', 'tensorflow', 'matplotlib', 'PyQt5', 'PyQt6', 'tkinter'])
pyz = PYZ(a.pure)
exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name='mangareader-ocr', console=True, upx=False)
coll = COLLECT(exe, a.binaries, a.datas, name='mangareader-ocr', upx=False)
