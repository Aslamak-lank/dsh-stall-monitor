/**
 * Pure stall-judgement state machine.
 *
 * One state object tracks one running job. `judge(state, sample)` mutates the
 * state and returns the decisions the Host should carry out; it performs no
 * I/O, starts no timers and never throws on a malformed sample.
 *
 * Levels:
 *   0 idle      — nothing noticed yet
 *   1 long      — past the expected duration but still producing progress
 *   2 suspect   — silent for `silentThresholdMs`; ask / snapshot, never kill
 *   3 confirmed — level 2 held for `hardThresholdMs`; kill is allowed
 *
 * A kill is only ever emitted while level 2 is sustained AND the configured
 * telemetry gate is satisfied (or the operator disabled that gate). Silence
 * alone is not enough to kill.
 */

export const LEVELS = Object.freeze({ idle: 0, long: 1, suspect: 2, confirmed: 3 })

/** Human duration, compact Chinese. */
export function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  if (minutes < 60) return rest === 0 ? `${minutes} 分钟` : `${minutes} 分 ${rest} 秒`
  const hours = Math.floor(minutes / 60)
  const mm = minutes % 60
  return mm === 0 ? `${hours} 小时` : `${hours} 小时 ${mm} 分`
}

/** First non-empty line of a label, bounded. */
export function firstLine(label, max = 80) {
  const text = String(label ?? '').replace(/\r/g, '').trim()
  const line = text.split('\n').map((part) => part.trim()).find(Boolean) ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/**
 * Create the tracked state for a freshly registered job.
 * @param {object} job - the JobView (fields used: id, kind, label, owner, startedAt, output.total, progress).
 * @param {{expectedMs?: number, now?: number}} options
 */
export function createState(job, options = {}) {
  const now = options.now ?? Date.now()
  return {
    id: job.id,
    kind: job.kind,
    label: job.label,
    owner: job.owner,
    startedAt: job.startedAt,
    expectedMs: options.expectedMs ?? 0,
    outputTotal: job.output?.total ?? 0,
    progress: job.progress,
    lastActiveAt: now,
    level: 0,
    l1At: 0,
    l2At: 0,
    l3At: 0,
    killAt: 0,
    killOutcome: '',
    forceKillAt: 0,
    forceKillOutcome: '',
    reportedAt: 0,
    blockedAt: 0,
    pid: undefined,
    prevSample: undefined,
    cpuDelta: undefined,
    ioDelta: undefined,
    lastTelemetryAt: 0,
    lastView: job,
  }
}

/**
 * Advance one job by one sample.
 * @param {object} state - mutable state from {@link createState}.
 * @param {{now:number, view:object, config:object, telemetry?:{pid:number, cpuMs:number, ioBytes:number, at:number}}} input
 *   `telemetry` is only supplied on ticks where a fresh process sample exists.
 * @returns {object[]} decisions: long-running | suspect | recovered | auto-kill |
 *   telemetry-unavailable | force-kill | manual-report
 */
export function judge(state, input) {
  const { now, view, config } = input
  const telemetry = input.telemetry
  const decisions = []
  const alive = view.status === 'running' || view.status === 'stopping'
  if (!alive) return decisions
  state.lastView = view

  // Progress evidence: any new output byte or a changed progress line.
  const total = view.output?.total ?? 0
  const progress = view.progress
  if (total !== state.outputTotal || progress !== state.progress) {
    state.lastActiveAt = now
    state.outputTotal = total
    state.progress = progress
  }
  const silentFor = now - state.lastActiveAt
  const elapsed = Math.max(0, now - state.startedAt)

  if (telemetry && Number.isFinite(telemetry.at)) {
    if (state.prevSample && telemetry.at > state.prevSample.at) {
      const window = telemetry.at - state.prevSample.at
      if (window >= config.telemetryMinWindowMs) {
        state.cpuDelta = Math.max(0, telemetry.cpuMs - state.prevSample.cpuMs)
        state.ioDelta = Math.max(0, telemetry.ioBytes - state.prevSample.ioBytes)
        state.lastTelemetryAt = telemetry.at
      }
    }
    if (!state.prevSample || telemetry.at > state.prevSample.at) {
      state.prevSample = { at: telemetry.at, cpuMs: telemetry.cpuMs, ioBytes: telemetry.ioBytes }
    }
    if (telemetry.pid) state.pid = telemetry.pid
  }

  // Recovery: the job spoke again before we killed it.
  if (state.level >= LEVELS.suspect && !state.killAt && silentFor < config.silentThresholdMs) {
    state.level = LEVELS.long
    state.l2At = 0
    state.blockedAt = 0
    decisions.push({ type: 'recovered', silentFor })
  }

  // Level 1: longer than expected, but recent progress.
  const expected = state.expectedMs > 0 ? state.expectedMs : config.softWarnMs
  if (state.level === LEVELS.idle && expected > 0 && elapsed >= expected
      && silentFor < config.silentThresholdMs && silentFor <= config.activityRecentMs) {
    state.level = LEVELS.long
    state.l1At = now
    decisions.push({ type: 'long-running', elapsed, expected, silentFor })
  }

  // Level 2: sustained silence while the job is still alive.
  if (state.level < LEVELS.suspect && silentFor >= config.silentThresholdMs) {
    state.level = LEVELS.suspect
    state.l2At = now
    decisions.push({ type: 'suspect', silentFor, elapsed, cpuDelta: state.cpuDelta, ioDelta: state.ioDelta })
  }

  // Level 3: level 2 sustained past the hard threshold, with telemetry attestation.
  if (state.level === LEVELS.suspect && !state.killAt && config.autoKill
      && now - state.l2At >= config.hardThresholdMs) {
    const telemetryReady = state.lastTelemetryAt > 0 && state.cpuDelta !== undefined
    if (telemetryReady || !config.requireTelemetryForKill) {
      state.level = LEVELS.confirmed
      state.l3At = now
      state.killAt = now
      decisions.push({
        type: 'auto-kill',
        via: telemetryReady ? 'telemetry' : 'policy',
        elapsed,
        silentFor,
        cpuDelta: state.cpuDelta,
        ioDelta: state.ioDelta,
      })
    } else if (!state.blockedAt) {
      state.blockedAt = now
      decisions.push({ type: 'telemetry-unavailable', elapsed, silentFor })
    }
  }

  // Escalation after a requested kill that did not settle the job.
  if (state.killAt) {
    if (!state.forceKillAt && now - state.killAt >= config.killGraceMs) {
      if (state.pid && config.forceKill) {
        state.forceKillAt = now
        decisions.push({ type: 'force-kill', pid: state.pid, silentFor })
      } else if (!state.reportedAt) {
        state.reportedAt = now
        decisions.push({ type: 'manual-report', reason: 'cooperative-kill-ineffective', silentFor })
      }
    } else if (state.forceKillAt && !state.reportedAt
        && now - state.forceKillAt >= config.forceKillGraceMs) {
      state.reportedAt = now
      decisions.push({ type: 'manual-report', reason: 'force-kill-ineffective', silentFor })
    }
  }

  return decisions
}
