import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../dist-desktop/ocr-runtime/', import.meta.url))
const manifest = path.join(root, 'runtime-manifest.json')
if (!existsSync(manifest)) throw new Error('OCR release runtime missing. Run npm run build:ocr first.')
const value = JSON.parse(readFileSync(manifest, 'utf8'))
if (value.protocolVersion !== 2 || !value.files.length) throw new Error('OCR release manifest is invalid.')
const source=createHash('sha256')
for(const name of ['ocr_server.py','ocr_layout.py','ocr_panels.py','ocr_preprocess.py','ocr_typesetting.py','ocr_models.py','ocr_providers.py','ocr_ctd.py','ocr_inpaint.py','tencent_bridge.py','requirements-build.lock','mangareader-ocr.spec','models-manifest.json','MODEL-LICENSE.txt','build_ocr.py']){
  source.update(name+'\0');source.update(readFileSync(fileURLToPath(new URL('../ocr/'+name,import.meta.url))))
}
if(source.digest('hex')!==value.sourceFingerprint)throw new Error('OCR source changed. Rebuild with npm run build:ocr before packaging.')
for (const item of value.files) {
  const target = path.resolve(root, item.name)
  if (!target.startsWith(root) || createHash('sha256').update(readFileSync(target)).digest('hex') !== item.sha256) throw new Error(`OCR release file missing or changed: ${item.name}`)
}
console.log(`OCR runtime verified: ${value.files.length} files`)

// The shared renderer cannot function without its redistributable font and license.
if(createHash('sha256').update(readFileSync(fileURLToPath(new URL('../public_root/fonts/NotoSansCJKsc-Regular.otf',import.meta.url)))).digest('hex')!=='2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b')throw new Error('Typesetting font or license missing or changed: NotoSansCJKsc-Regular.otf');
if(createHash('sha256').update(readFileSync(fileURLToPath(new URL('../public_root/fonts/OFL.txt',import.meta.url)))).digest('hex')!=='6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2')throw new Error('Typesetting font or license missing or changed: OFL.txt');
