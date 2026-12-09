import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { loadEnvFile } from 'node:process'
import { fileURLToPath } from 'node:url'

const rootEnvPath = fileURLToPath(new URL('../.env', import.meta.url))
const [command, ...args] = process.argv.slice(2)

if (!command) {
  console.error('Usage: run-with-root-env <command> [...args]')
  process.exit(2)
}

if (existsSync(rootEnvPath)) loadEnvFile(rootEnvPath)

// Windows exposes package-manager shims as `.cmd` files; POSIX exposes
// executable files without an extension.
function resolveExecutable() {
  if (process.platform !== 'win32') return command
  if (command === 'node') return 'node.exe'
  const result = spawnSync('where.exe', [command], { encoding: 'utf8' })
  const match = result.status === 0 ? result.stdout.split(/\r?\n/)[0] : null
  return match || command
}

const child = spawn(resolveExecutable(), args, {
  env: process.env,
  stdio: 'inherit',
})

child.on('error', (cause) => {
  console.error(`Failed to start ${command}:`, cause)
  process.exit(1)
})

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 1)
})
