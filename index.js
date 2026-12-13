/**
 * dsh-stall-monitor — a three-level stall judge for long shell jobs.
 *
 * It watches every `pwsh`/`bash` background job in the process, without
 * changing DSH's job producers:
 *
 *   1. long      — past the expected duration but still writing output:
 *                  an in-session notice; never kills.
 *   2. suspect   — no output and no progress for `silentThresholdMs`:
 *                  writes a diagnostic snapshot and asks for confirmation;
 *                  never kills.
 *   3. confirmed — level 2 sustained for `hardThresholdMs`, with CPU/IO
 *                  attestation: requests `job_kill`; if the job does not
 *                  settle, escalates to `taskkill /F /T`; if even that fails,
 *                  writes a manual-termination report with the pid/cmdline so
 *                  the user can finish it in Task Manager.
 *
 * A kill never happens on silence alone: it requires the sustained silence,
 * the elapsed hard threshold, a live job, and either fresh telemetry or an
 * explicit `requireTelemetryForKill: false` override.
 */

import { execFile } from 'node:child_process'
import { judge, createState, firstLine, formatDuration } from './lib/judge.js'
import { normalizeConfig } from './lib/config.js'
import { findJobProcess, sampleProcesses } from './lib/telemetry.js'
import { writeReport } from './lib/report.js'
import * as notice from './lib/notify.js'

export const name = 'stall-monitor'
export const inject = ['jobs', 'tools']

const CALL_TTL_MS = 4 * 60 * 60 * 1000
const MAX_CALLS = 200

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled) return

  /** @type {Map<string, object>} */
  const states = new Map()
  /** Tool calls whose explicit timeout is the expected duration. */
  const pendingCalls = []
  let lastSampleAt = 0
  let ticking = false
  let disposed = false

  const jobs = ctx.jobs
  const monitoredKinds = new Set(
    Array.isArray(config.kinds) && config.kinds.length > 0 ? config.kinds : ['pwsh', 'bash'],
  )

  function loggerError(error) {
    try {
      ctx.logger?.('stall-monitor')?.error?.(error)
    } catch {
      // Logging must never break the monitor.
    }
  }

  /** Remember a shell call's explicit `timeoutMs` so L1 can use it as expected duration. */
  function rememberCall(exec) {
    if (!exec || (exec.name !== 'pwsh' && exec.name !== 'bash')) return
    const args = exec.arguments || {}
    if (typeof args.command !== 'string' || args.command.length === 0) return
    const timeoutMs = typeof args.timeoutMs === 'number' && args.timeoutMs > 0 ? args.timeoutMs : undefined
    pendingCalls.push({ name: exec.name, command: args.command, timeoutMs, at: Date.now() })
    const cutoff = Date.now() - CALL_TTL_MS
    while (pendingCalls.length > MAX_CALLS || (pendingCalls[0] && pendingCalls[0].at < cutoff)) {
      pendingCalls.shift()
    }
  }

  /** Consume the expected duration recorded for this exact command. */
  function takeExpectedMs(label) {
    const wanted = firstLine(label, 400).trim()
    for (let index = pendingCalls.length - 1; index >= 0; index -= 1) {
      const call = pendingCalls[index]
      if (call.timeoutMs && firstLine(call.command, 400).trim() === wanted) {
        pendingCalls.splice(index, 1)
        return call.timeoutMs
      }
    }
    return 0
  }

  function ownerAgent(owner) {
    if (!owner) return undefined
    try {
      return ctx.get('agents')?.get(owner)
    } catch {
      return undefined
    }
  }

  function notify(state, text, summary, options = {}) {
    const agent = ownerAgent(state.owner)
    if (!agent) return false
    const message = notice.noticeMessage(text, summary)
    const wake = options.wake && config.wakeOnSuspect && agent.status === 'idle'
      && typeof agent.send === 'function'
    try {
      if (wake) agent.send(message, 'next-turn', true)
      else agent.inject(message)
      return true
    } catch (error) {
      loggerError(error)
      return false
    }
  }

  function readTail(state, view) {
    const total = view.output?.total ?? 0
    const from = Math.max(0, total - 48 * 1024)
    try {
      const read = jobs.readAt(state.id, from, state.owner)
      return read.chunks.map((chunk) => chunk.text).join('')
    } catch {
      return ''
    }
  }

  function snapshot(state, view, telemetry, reason) {
    try {
      return writeReport({
        now: Date.now(),
        config,
        job: view,
        state,
        telemetry: telemetry ?? state.lastTelemetry,
        tail: readTail(state, view),
        reason,
      })
    } catch (error) {
      loggerError(error)
      return { jsonPath: '(报告写入失败)', mdPath: '', base: '' }
    }
  }

  async function forceKill(pid) {
    return new Promise((resolve) => {
      const command = process.platform === 'win32' ? 'taskkill' : 'kill'
      const args = process.platform === 'win32'
        ? ['/PID', String(pid), '/T', '/F']
        : ['-9', String(pid)]
      execFile(command, args, { windowsHide: true, timeout: 15000 }, (error, stdout, stderr) => {
        resolve({ ok: !error, output: String(stdout ?? '') + String(stderr ?? '') })
      })
    })
  }

  async function handle(state, view, decision, telemetry) {
    switch (decision.type) {
      case 'long-running':
        notify(
          state,
          notice.textLongRunning(state, decision.expected, decision.elapsed, decision.silentFor),
          notice.summaryLongRunning(state, decision.elapsed),
        )
        break
      case 'suspect': {
        const report = snapshot(state, view, telemetry, 'level-2-suspect')
        notify(
          state,
          notice.textSuspect(state, decision.silentFor, report.jsonPath),
          notice.summarySuspect(state, decision.silentFor),
          { wake: true },
        )
        break
      }
      case 'recovered':
        notify(state, notice.textRecovered(state), notice.summaryRecovered(state))
        break
      case 'telemetry-unavailable': {
        const report = snapshot(state, view, telemetry, 'level-3-telemetry-unavailable')
        notify(
          state,
          notice.textTelemetryUnavailable(state, decision.silentFor) + ` 诊断报告：${report.jsonPath}`,
          notice.summaryTelemetryUnavailable(state),
          { wake: true },
        )
        break
      }
      case 'auto-kill': {
        const reason = `stall-monitor: 静默 ${formatDuration(decision.silentFor)}，超过硬阈值`
        let result = ''
        try {
          result = jobs.kill(state.id, state.owner, reason)
        } catch (error) {
          loggerError(error)
          result = 'threw'
        }
        notify(state, notice.textAutoKill(state, decision.silentFor), notice.summaryAutoKill(state), { wake: true })
        if (result === 'threw') {
          state.killAt = 0
          state.reportedAt = Date.now()
          const report = snapshot(state, view, telemetry, 'job-kill-request-failed')
          notify(
            state,
            notice.textManualReport(state, report.jsonPath, telemetry),
            notice.summaryManualReport(state),
            { wake: true },
          )
        }
        break
      }
      case 'force-kill': {
        const outcome = await forceKill(decision.pid)
        state.forceKillOutcome = outcome.output.slice(0, 2000)
        if (outcome.ok) {
          notify(state, notice.textForceKill(state, decision.pid), notice.summaryForceKill(state), { wake: true })
        } else {
          state.reportedAt = Date.now()
          const report = snapshot(state, view, telemetry, 'force-kill-command-failed')
          notify(
            state,
            notice.textManualReport(state, report.jsonPath, telemetry),
            notice.summaryManualReport(state),
            { wake: true },
          )
        }
        break
      }
      case 'manual-report': {
        const report = snapshot(state, view, telemetry, decision.reason)
        notify(
          state,
          notice.textManualReport(state, report.jsonPath, telemetry),
          notice.summaryManualReport(state),
          { wake: true },
        )
        break
      }
      default:
        break
    }
  }

  /**
   * `taskkill` reports success for an already-dead pid; the registry view is
   * the authority, so the settled event clears the state.
   */
  async function tick() {
    if (ticking || disposed) return
    ticking = true
    try {
      const now = Date.now()
      const active = [...states.values()].filter((state) => {
        const view = state.lastView
        return view && (view.status === 'running' || view.status === 'stopping')
      })
      if (active.length === 0) return

      let processes = []
      let sampledAt = 0
      const wantsTelemetry = active.some((state) => state.level >= 1 || now - state.startedAt >= 10000)
      if (wantsTelemetry && now - lastSampleAt >= config.telemetryIntervalMs) {
        processes = await sampleProcesses()
        sampledAt = Date.now()
        lastSampleAt = sampledAt
      }

      for (const state of active) {
        let view
        try {
          view = jobs.get(state.id, state.owner)
        } catch {
          continue
        }
        if (!view || (view.status !== 'running' && view.status !== 'stopping')) {
          states.delete(state.id)
          continue
        }
        let telemetry
        if (sampledAt > 0 && processes.length > 0) {
          const proc = findJobProcess(view, state, processes, config)
          if (proc) {
            telemetry = {
              pid: proc.pid,
              ppid: proc.ppid,
              created: proc.created,
              cpuMs: proc.cpuMs,
              ioBytes: proc.ioBytes,
              threads: proc.threads,
              mem: proc.mem,
              state: proc.state,
              at: sampledAt,
            }
            state.lastTelemetry = telemetry
          }
        }
        const decisions = judge(state, { now, view, config, telemetry })
        for (const decision of decisions) {
          try {
            await handle(state, view, decision, telemetry)
          } catch (error) {
            loggerError(error)
          }
        }
      }
    } catch (error) {
      loggerError(error)
    } finally {
      ticking = false
    }
  }

  function onRegistered(job) {
    if (!job || states.has(job.id)) return
    if (!monitoredKinds.has(job.kind)) return
    const state = createState(job, { expectedMs: takeExpectedMs(job.label) })
    states.set(job.id, state)
    if (process.env.DSH_STALL_GUARD_DEBUG) {
      console.error(`[stall-monitor] monitoring ${job.id} (${job.kind}) expected=${state.expectedMs}ms`)
    }
  }

  function onSettled(job) {
    states.delete(job.id)
  }

  const stopEvents = (() => {
    try {
      return jobs.events.subscribe({ owners: 'all' }, (event) => {
        try {
          if (event.type === 'registered') onRegistered(event.job)
          else if (event.type === 'settled') onSettled(event.job)
          else if (event.type === 'removed') states.delete(event.job.id)
        } catch (error) {
          loggerError(error)
        }
      })
    } catch (error) {
      loggerError(error)
      return undefined
    }
  })()

  ctx.on('tools/execute', (exec, next) => {
    try {
      rememberCall(exec)
    } catch (error) {
      loggerError(error)
    }
    return next()
  })

  // Jobs that were already live when this plugin composed.
  try {
    for (const job of jobs.list()) onRegistered(job)
  } catch {
    // No caller identity outside a session; event subscription still covers new jobs.
  }

  const timer = setInterval(() => { void tick() }, config.pollIntervalMs)
  timer.unref?.()

  ctx.on('dispose', () => {
    disposed = true
    clearInterval(timer)
    if (typeof stopEvents === 'function') stopEvents()
    states.clear()
    pendingCalls.length = 0
  })
}
