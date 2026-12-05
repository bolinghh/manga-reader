import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const root=fileURLToPath(new URL('../',import.meta.url))
const python=fileURLToPath(new URL('../ocr/.venv/Scripts/python.exe',import.meta.url))
const result=spawnSync(python,['ocr/build_ocr.py'],{cwd:root,stdio:'inherit'})
if(result.error)console.error(result.error.message)
process.exit(result.status??1)
