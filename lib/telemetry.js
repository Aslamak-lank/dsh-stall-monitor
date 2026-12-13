/**
 * Process sampling and job-to-process matching.
 *
 * DSH's job registry exposes output offsets but not the OS process, so this
 * module samples shell processes and matches one to a job by (a) a distinctive
 * fragment of the job label appearing in the command line and (b) the process
 * creation time being close to the job's `startedAt`.
 *
 * Windows is the full implementation (CPU + IO counters); Linux uses `/proc`;
 * other POSIX hosts give a best-effort ps sample without CPU/IO, so judgement
 * then stays at level 2 and never auto-kills.
 */

import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'

const SAMPLE_TIMEOUT_MS = 12000

/** Normalize a command line for containment matching. */
function normalizeCommand(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** A distinctive prefix of the job label used to find its process. */
export function matchFragment(label, max = 64) {
  const first = String(label ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean) ?? ''
  const cleaned = first.replace(/^[\s&$>#]+/, '').replace(/\s+/g, ' ').trim()
  if (cleaned.length < 4) return ''
  return cleaned.slice(0, max)
}

/**
 * Pick the shell process that runs `job`. A cached pid wins while it still
 * matches; otherwise exactly one fresh candidate (or one clearly closest by
 * creation time) is required.
 */
export function findJobProcess(job, state, processes, config) {
  const fragment = matchFragment(job.label)
  if (!fragment) return undefined
  const normalized = normalizeCommand(fragment)
  const fresh = processes.filter((proc) => {
    if (!proc || !Number.isFinite(proc.pid) || proc.pid === process.pid) return false
    if (!proc.command || !normalizeCommand(proc.command).includes(normalized)) return false
    if (!Number.isFinite(proc.created)) return false
    return Math.abs(proc.created - job.startedAt) <= config.matchWindowMs
  })
  if (fresh.length === 0) return undefined
  if (state.pid) {
    const cached = fresh.find((proc) => proc.pid === state.pid)
    if (cached) return cached
  }
  if (fresh.length === 1) return fresh[0]
  const ranked = [...fresh].sort(
    (a, b) => Math.abs(a.created - job.startedAt) - Math.abs(b.created - job.startedAt),
  )
  const [best, second] = ranked
  if (second && Math.abs(second.created - job.startedAt) - Math.abs(best.created - job.startedAt) > 4000) {
    return best
  }
  return undefined
}

/** Sample candidate shell processes. Resolves to [] rather than rejecting. */
export async function sampleProcesses() {
  try {
    if (process.platform === 'win32') return await sampleWindows()
    if (process.platform === 'linux') return sampleLinux()
    return samplePs()
  } catch {
    return []
  }
}

function powershellPath() {
  const root = process.env.SystemRoot || process.env.windir
  if (!root) return 'powershell.exe'
  return `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
}

const WINDOWS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'SilentlyContinue'
$items = @()
foreach ($p in (Get-CimInstance Win32_Process -Filter "Name='pwsh.exe' OR Name='powershell.exe' OR Name='bash.exe' OR Name='sh.exe'")) {
  $perf = Get-CimInstance Win32_PerfRawData_PerfProc_Process -Filter "IDProcess=$($p.ProcessId)"
  $items += [pscustomobject]@{
    pid     = [int]$p.ProcessId
    ppid    = [int]$p.ParentProcessId
    created = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()
    cpuMs   = [long]([math]::Round(([double]$p.KernelModeTime + [double]$p.UserModeTime) / 10000))
    threads = [int]$p.ThreadCount
    mem     = [long]$p.WorkingSetSize
    ioR     = $(if ($perf) { [long]$perf.IOReadBytesPersec } else { 0 })
    ioW     = $(if ($perf) { [long]$perf.IOWriteBytesPersec } else { 0 })
    cmd     = [string]$p.CommandLine
  }
}
[pscustomobject]@{ processes = @($items) } | ConvertTo-Json -Compress -Depth 4
`

/** Run one helper command, collecting stdout; never rejects on a non-zero exit. */
function runProcess(file, args, { timeoutMs, maxBytes = 8 * 1024 * 1024 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error && stdout.length === 0) reject(error)
      else resolve(stdout)
    }
    child.stdout.on('data', (chunk) => {
      if (stdout.length < maxBytes) stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => finish(error))
    child.on('close', (code) => {
      if (code !== 0 && stdout.length === 0) {
        finish(new Error(`${file} exited ${code}: ${stderr.trim()}`))
      } else {
        finish()
      }
    })
    timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      finish(new Error(`${file} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()
  })
}

async function sampleWindows() {
  const encoded = Buffer.from(WINDOWS_SCRIPT, 'utf16le').toString('base64')
  const stdout = await runProcess(
    powershellPath(),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { timeoutMs: SAMPLE_TIMEOUT_MS },
  )
  const text = String(stdout ?? '').trim()
  if (!text) return []
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  const raw = parsed?.processes
  const list = Array.isArray(raw) ? raw : raw ? [raw] : []
  return list.map((row) => ({
    pid: Number(row.pid),
    ppid: Number(row.ppid),
    created: Number(row.created),
    cpuMs: Number(row.cpuMs),
    ioBytes: Number(row.ioR) + Number(row.ioW),
    threads: Number(row.threads),
    mem: Number(row.mem),
    command: String(row.cmd ?? ''),
    state: '',
  }))
}

function linuxUptimeMs() {
  try {
    return Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000
  } catch {
    return 0
  }
}

function sampleLinux() {
  const list = []
  const uptime = linuxUptimeMs()
  let names = []
  try {
    names = readdirSync('/proc')
  } catch {
    return list
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    try {
      const command = readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ').trim()
      if (!command) continue
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8')
      const close = stat.lastIndexOf(')')
      const fields = stat.slice(close + 2).split(' ')
      const state = fields[0]
      const cpuMs = Math.round((Number(fields[11]) + Number(fields[12])) * 10)
      const startTicks = Number(fields[19])
      const created = uptime > 0 ? Date.now() - (uptime - startTicks * 10) : Date.now()
      let ioBytes = 0
      try {
        const io = readFileSync(`/proc/${name}/io`, 'utf8')
        const read = /read_bytes:\s*(\d+)/.exec(io)
        const write = /write_bytes:\s*(\d+)/.exec(io)
        ioBytes = Number(read?.[1] ?? 0) + Number(write?.[1] ?? 0)
      } catch { /* not readable */ }
      list.push({ pid: Number(name), ppid: 0, created, cpuMs, ioBytes, threads: 0, mem: 0, command, state })
    } catch { /* raced with exit */ }
  }
  return list
}

function samplePs() {
  let stdout = ''
  try {
    stdout = execFileSync('ps', ['-eo', 'pid=,ppid=,stat=,etime=,args='], { encoding: 'utf8', timeout: 8000 })
  } catch {
    return []
  }
  const list = []
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line)
    if (!match) continue
    const [, pid, ppid, stat, etime, command] = match
    list.push({
      pid: Number(pid),
      ppid: Number(ppid),
      created: Date.now() - parseEtime(etime),
      cpuMs: 0,
      ioBytes: 0,
      threads: 0,
      mem: 0,
      command,
      state: stat,
    })
  }
  return list
}

function parseEtime(text) {
  const parts = String(text).split('-')
  const dayPart = parts.length > 1 ? Number(parts[0]) : 0
  const clock = (parts.length > 1 ? parts[1] : parts[0]).split(':').map(Number)
  let seconds = 0
  for (const value of clock) seconds = seconds * 60 + (Number.isFinite(value) ? value : 0)
  return (dayPart * 86400 + seconds) * 1000
}
