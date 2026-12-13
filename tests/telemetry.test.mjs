import assert from 'node:assert/strict'
import { findJobProcess, matchFragment } from '../lib/telemetry.js'
import { normalizeConfig } from '../lib/config.js'

const config = normalizeConfig({ matchWindowMs: 20000 })

const job = {
  id: 'pwsh-x',
  kind: 'pwsh',
  label: 'curl.exe -L -o big.iso https://example.com/big.iso',
  startedAt: 1_000_000,
}

const state = { pid: undefined }

const procs = [
  {
    pid: 111,
    created: 1_001_000,
    command: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -Command "curl.exe -L -o big.iso https://example.com/big.iso"',
  },
  {
    pid: 222,
    created: 1_001_200,
    command: 'pwsh.exe -NoProfile -Command "Start-Sleep -Seconds 5"',
  },
]

assert.equal(matchFragment('curl.exe -L -o big.iso https://example.com/big.iso').startsWith('curl.exe'), true)
assert.equal(matchFragment('x'), '')
assert.equal(findJobProcess(job, state, procs, config)?.pid, 111)

const ambiguous = [
  { pid: 1, created: 1_001_000, command: 'pwsh -Command "curl.exe -L"' },
  { pid: 2, created: 1_001_100, command: 'pwsh -Command "curl.exe -L"' },
]
assert.equal(findJobProcess({ ...job, label: 'curl.exe -L' }, state, ambiguous, config), undefined)

const cached = findJobProcess(job, { pid: 111 }, procs, config)
assert.equal(cached?.pid, 111)

assert.equal(findJobProcess({ ...job, label: 'x' }, state, procs, config), undefined)

console.log('telemetry.test.mjs ok')
