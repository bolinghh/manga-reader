import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const windows = process.platform === 'win32'
const steps = [
  ['Frontend tests', process.execPath, ['node_modules/vitest/vitest.mjs', 'run']],
  ['Production build and type check', windows ? 'npm.cmd' : 'npm', ['run', 'build']],
]
if (process.argv.includes('--all')) {
  const python = path.join(root, 'ocr', '.venv', windows ? 'Scripts/python.exe' : 'bin/python')
  steps.push(['Desktop tests', 'cargo', ['test', '--manifest-path', 'src-tauri/Cargo.toml', '--offline', '--lib']])
  steps.push(['OCR tests', existsSync(python) ? python : windows ? 'python' : 'python3', ['-m', 'unittest', 'discover', '-s', 'ocr', '-p', 'test_*.py']])
}
for (const [label, executable, args] of steps) {
  console.log(`\n${label}`)
  const result = spawnSync(executable, args, { cwd: root, stdio: 'inherit', shell: windows && executable.endsWith('.cmd') })
  if (result.error) console.error(result.error.message)
  if (result.error || result.status !== 0) process.exit(result.status || 1)
}
console.log('\nVerification passed.')
