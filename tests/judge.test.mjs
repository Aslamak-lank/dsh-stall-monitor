import assert from 'node:assert/strict'
import { createState, judge, formatDuration, firstLine } from '../lib/judge.js'
import { normalizeConfig } from '../lib/config.js'

function view(overrides = {}) {
  const base = {
    id: 'pwsh-0123456789abcdef',
    kind: 'pwsh',
    label: 'Start-Sleep -Seconds 300',
    owner: 'session-1',
    status: 'running',
    startedAt: 0,
    output: { total: 0 },
    progress: undefined,
  }
  return {
    ...base,
    ...overrides,
    output: { total: 0, ...(base.output ?? {}), ...(overrides.output ?? {}) },
  }
}

const baseConfig = normalizeConfig({
  silentThresholdMs: 10000,
  hardThresholdMs: 20000,
  killGraceMs: 5000,
  forceKillGraceMs: 5000,
  telemetryMinWindowMs: 2000,
  softWarnMs: 600000,
})

function sample(cpuMs, ioBytes, at, pid = 4242) {
  return { pid, cpuMs, ioBytes, at }
}

{
  const config = normalizeConfig(baseConfig)
  const state = createState(view(), { expectedMs: 10000, now: 1000 })
  const decisions = judge(state, { now: 12000, view: view({ output: { total: 100 } }), config })
  assert.equal(decisions[0]?.type, 'long-running')
  assert.equal(state.level, 1)
  assert.equal(state.killAt, 0)
}

{
  const config = normalizeConfig(baseConfig)
  const state = createState(view(), { expectedMs: 10000, now: 1000 })
  const decisions = judge(state, { now: 130000, view: view(), config })
  assert.ok(!decisions.some((d) => d.type === 'long-running'))
  assert.equal(decisions[0]?.type, 'suspect')
  assert.equal(state.level, 2)
  assert.equal(state.killAt, 0)
}

{
  const config = normalizeConfig(baseConfig)
  const state = createState(view(), { expectedMs: 0, now: 1000 })
  judge(state, { now: 12000, view: view(), config })
  judge(state, { now: 14000, view: view(), config, telemetry: sample(1000, 100, 14000) })
  judge(state, { now: 16000, view: view(), config, telemetry: sample(1010, 120, 16000) })
  assert.equal(state.level, 2)

  const beforeHard = judge(state, { now: 31000, view: view(), config })
  assert.ok(!beforeHard.some((d) => d.type === 'auto-kill'))

  const kill = judge(state, { now: 32000, view: view(), config })
  assert.equal(kill[0]?.type, 'auto-kill')
  assert.equal(state.level, 3)
  assert.ok(state.killAt > 0)
}

{
  const config = normalizeConfig(baseConfig)
  const state = createState(view(), { expectedMs: 0, now: 1000 })
  judge(state, { now: 12000, view: view(), config })
  const decisions = judge(state, { now: 33000, view: view(), config })
  assert.equal(decisions[0]?.type, 'telemetry-unavailable')
  assert.equal(state.level, 2)
  assert.equal(state.killAt, 0)
}

{
  const config = normalizeConfig(baseConfig)
  const state = createState(view(), { expectedMs: 0, now: 1000 })
  judge(state, { now: 12000, view: view(), config })
  const recovered = judge(state, { now: 14000, view: view({ output: { total: 200 } }), config })
  assert.equal(recovered[0]?.type, 'recovered')
  assert.equal(state.level, 1)
  assert.equal(state.l2At, 0)
}

{
  const config = normalizeConfig(baseConfig)
  const state = createState(view(), { expectedMs: 0, now: 0 })
  judge(state, { now: 11000, view: view(), config })
  judge(state, { now: 12000, view: view(), config, telemetry: sample(500, 50, 12000) })
  judge(state, { now: 14000, view: view(), config, telemetry: sample(505, 60, 14000) })
  const kill = judge(state, { now: 32000, view: view(), config })
  assert.equal(kill[0]?.type, 'auto-kill')
  const force = judge(state, { now: 38000, view: view(), config })
  assert.equal(force[0]?.type, 'force-kill')
  assert.equal(force[0]?.pid, 4242)
  const manual = judge(state, { now: 44000, view: view(), config })
  assert.equal(manual[0]?.type, 'manual-report')
}

{
  const config = normalizeConfig(baseConfig)
  const state = createState(view(), { expectedMs: 0, now: 0 })
  judge(state, { now: 11000, view: view(), config })
  judge(state, { now: 12000, view: view(), config, telemetry: sample(500, 50, 12000, 99) })
  judge(state, { now: 14000, view: view(), config, telemetry: sample(505, 60, 14000, 99) })
  judge(state, { now: 32000, view: view(), config })
  const dirs = normalizeConfig({ ...baseConfig, forceKill: false })
  const blocked = judge(state, { now: 38000, view: view(), config: dirs })
  assert.equal(blocked[0]?.type, 'manual-report')
  assert.equal(blocked[0]?.reason, 'cooperative-kill-ineffective')
}

{
  assert.equal(formatDuration(0), '0 秒')
  assert.equal(formatDuration(125000), '2 分 5 秒')
  assert.equal(firstLine('a\r\nb'), 'a')
  assert.equal(firstLine('x'.repeat(100), 10).length, 10)
}

console.log('judge.test.mjs ok')
