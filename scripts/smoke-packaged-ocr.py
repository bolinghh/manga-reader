"""Verify a built/extracted Windows OCR runtime with no system Python on PATH.
Run using the developer OCR virtual environment; the child uses only its bundled runtime.
Optional first argument: installed/extracted ocr-runtime directory.
"""
from pathlib import Path
import subprocess, os, time, requests, json, base64, io
from PIL import Image,ImageDraw,ImageFont
import sys, hashlib
root=Path(sys.argv[1] if len(sys.argv)>1 else 'dist-desktop/ocr-runtime').resolve()
manifest=json.loads((root/'runtime-manifest.json').read_text(encoding='utf-8'))
for entry in manifest['files']:
 assert hashlib.sha256((root/entry['name']).read_bytes()).hexdigest()==entry['sha256'],entry['name']
env={**os.environ,'PATH':r'C:\Windows\System32','PYTHONHOME':'','PYTHONPATH':'','HTTP_PROXY':'http://127.0.0.1:9','HTTPS_PROXY':'http://127.0.0.1:9','NO_PROXY':'127.0.0.1','MANGAREADER_OCR_BUNDLED_MODELS':str(root/'models'),'MANGAREADER_OCR_MODELS':str(Path('.qa/ocr-empty/models').resolve())}
log=Path('.qa/ocr-pack.log').open('w',encoding='utf-8')
process=subprocess.Popen([str(root/'mangareader-ocr.exe'),'--port','9893'],env=env,cwd=root,stdout=log,stderr=log,creationflags=0x08000000)
session=requests.Session();session.trust_env=False
try:
 for attempt in range(100):
  if process.poll() is not None:raise RuntimeError('Packaged OCR exited; inspect .qa/ocr-pack.log')
  try:
   health=session.get('http://127.0.0.1:9893/health',timeout=1).json()
   if health.get('ok'):break
  except requests.RequestException:pass
  time.sleep(.2)
 else:raise RuntimeError('Packaged OCR did not start')
 assert health['protocolVersion']==2 and health['typesettingGeometry']
 font=ImageFont.truetype('public_root/fonts/NotoSansCJKsc-Regular.otf',40)
 results={}
 for language,text in [('ja','今日はいい天気です'),('en','Hello world'),('zh-Hans','今天是个好日子')]:
  image=Image.new('RGB',(800,400),'gray');draw=ImageDraw.Draw(image);draw.rounded_rectangle((130,100,650,255),radius=50,fill='white',outline='black',width=4);draw.text((180,145),text,font=font,fill='black')
  stream=io.BytesIO();image.save(stream,format='PNG')
  response=session.post('http://127.0.0.1:9893/ocr',json={'image':'data:image/png;base64,'+base64.b64encode(stream.getvalue()).decode(),'language':language,'readingDirection':'rtl'},timeout=60)
  response.raise_for_status();result=response.json();assert result['blocks'],(language,result)
  assert ''.join(block['source'] for block in result['blocks'])==text,(language,result)
  assert all(block.get('typesetting',{}).get('safe') for block in result['blocks']),(language,result)
  results[language]=[{'source':block['source'],'safe':block.get('typesetting',{}).get('safe')} for block in result['blocks']]
 print(json.dumps({'runtime':'self-contained; PATH excludes Python; remote requests blocked by proxy','results':results},ensure_ascii=True,indent=2))
finally:
 process.terminate();process.wait(timeout=10);log.close()

