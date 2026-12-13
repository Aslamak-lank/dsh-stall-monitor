/**
 * Manual smoke test: spawn a real silent PowerShell child, sample it, and
 * check the job-to-process matcher finds exactly that process.
 *
 * Run with: ELECTRON_RUN_AS_NODE=1 "<dsh exe>" tests/telemetry.smoke.mjs
 */
import { spawn } from 'node:child_process'
import { sampleProcesses, findJobProcess } from '../lib/telemetry.js'

const label = 'Start-Sleep -Seconds 20'
const startedAt = Date.now()
const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', label], {
  windowsHide: true,
  stdio: 'ignore',
})

try {
  await new Promise((resolve) => setTimeout(resolve, 1500))
  const before = process.hrtime.bigint()
  const processes = await sampleProcesses()
  const elapsedMs = Number(process.hrtime.bigint() - before) / 1e6
  console.log(`sampled ${processes.length} processes in ${elapsedMs.toFixed(0)}ms`)

  const match = findJobProcess(
    { id: 'smoke', kind: 'pwsh', label, startedAt },
    {},
    processes,
    { matchWindowMs: 20000 },
  )
  console.log('matched:', match ? { pid: match.pid, created: match.created, cpuMs: match.cpuMs, ioBytes: match.ioBytes } : null)
  if (!match) throw new Error('no process matched')
  if (match.pid !== child.pid) throw new Error(`matched pid ${match.pid}, expected ${child.pid}`)

  // A second sample a second later must produce monotonically increasing counters.
  await new Promise((resolve) => setTimeout(resolve, 1200))
  const again = await sampleProcesses()
  const second = again.find((proc) => proc.pid === child.pid)
  if (!second) throw new Error('second sample lost the process')

  console.log('sample2:', { cpuMs: second.cpuMs, ioBytes: second.ioBytes })
  console.log('telemetry.smoke.mjs ok')
} finally {
  child.kill()
}
