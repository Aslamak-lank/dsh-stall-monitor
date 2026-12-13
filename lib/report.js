/** Diagnostic snapshot writer for dsh-stall-monitor. */

import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { formatDuration } from './judge.js'
import { manualHint } from './notify.js'

const KEEP_CHARS = 48 * 1024

function reportDir() {
  return join(homedir(), '.dsh', 'stall-monitor', 'reports')
}

function stamp(now) {
  return new Date(now).toISOString().replace(/[:.]/g, '-')
}

function safeTail(text) {
  const value = String(text ?? '')
  return value.length > KEEP_CHARS ? `…[earlier output omitted]…\n${value.slice(-KEEP_CHARS)}` : value
}

/**
 * Write one snapshot as JSON plus a human-readable Markdown twin.
 * @returns {{jsonPath:string, mdPath:string, base:string}}
 */
export function writeReport({ now, config, job, state, telemetry, tail, reason }) {
  const dir = reportDir()
  mkdirSync(dir, { recursive: true })
  const base = `${stamp(now)}-${job.id}`
  const jsonPath = join(dir, `${base}.json`)
  const mdPath = join(dir, `${base}.md`)
  const elapsed = Math.max(0, now - job.startedAt)
  const silentFor = Math.max(0, now - state.lastActiveAt)

  const snapshot = {
    schema: 'dsh-stall-monitor/report@1',
    generatedAt: new Date(now).toISOString(),
    host: hostname(),
    reason,
    level: state.level,
    job: {
      id: job.id,
      kind: job.kind,
      label: job.label,
      owner: job.owner ?? null,
      status: job.status,
      progress: job.progress ?? null,
      detail: job.detail ?? null,
      exitCode: job.exitCode ?? null,
      startedAt: new Date(job.startedAt).toISOString(),
      elapsedMs: elapsed,
      outputTotal: job.output?.total ?? 0,
      outputEarliest: job.output?.earliest ?? 0,
      spillPaths: job.output?.spillPaths ?? [],
    },
    monitor: {
      silenceMs: silentFor,
      level2At: state.l2At ? new Date(state.l2At).toISOString() : null,
      killRequestedAt: state.killAt ? new Date(state.killAt).toISOString() : null,
      pid: state.pid ?? null,
      cpuDeltaMs: state.cpuDelta ?? null,
      ioDeltaBytes: state.ioDelta ?? null,
    },
    telemetry: telemetry
      ? {
        pid: telemetry.pid,
        ppid: telemetry.ppid,
        createdAt: new Date(telemetry.created).toISOString(),
        cpuMs: telemetry.cpuMs,
        ioBytes: telemetry.ioBytes,
        threads: telemetry.threads,
        memoryBytes: telemetry.mem,
        osState: telemetry.state || null,
      }
      : null,
    thresholds: {
      silentThresholdMs: config.silentThresholdMs,
      hardThresholdMs: config.hardThresholdMs,
      killGraceMs: config.killGraceMs,
      autoKill: config.autoKill,
      requireTelemetryForKill: config.requireTelemetryForKill,
    },
    manualTermination: manualHint(state, telemetry),
    outputTail: safeTail(tail),
  }

  writeFileSync(jsonPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')

  const lines = [
    '# Stall Monitor report',
    '',
    `- 生成时间: ${snapshot.generatedAt}`,
    `- 原因: ${reason}`,
    `- 级别: ${state.level}`,
    `- Job: ${job.id} (${job.kind})`,
    `- 状态: ${job.status}`,
    `- 归属会话: ${job.owner ?? '无'}`,
    `- 已运行: ${formatDuration(elapsed)}`,
    `- 静默: ${formatDuration(silentFor)}`,
    `- 输出总字节: ${job.output?.total ?? 0}`,
    '',
    '## 命令',
    '',
    '```text',
    String(job.label ?? '').slice(0, 4000),
    '```',
    '',
    '## 进程',
    '',
    telemetry
      ? `- PID: ${telemetry.pid} (父 ${telemetry.ppid})\n- CPU 累计: ${telemetry.cpuMs} ms\n- IO 累计: ${telemetry.ioBytes} bytes\n- 线程: ${telemetry.threads}\n- 内存: ${telemetry.mem} bytes\n- OS 状态: ${telemetry.state || 'n/a'}`
      : '- 未匹配到进程或采样不可用',
    '',
    '## 人工终止',
    '',
    manualHint(state, telemetry),
    '',
    '## 最近输出',
    '',
    '```text',
    safeTail(tail).slice(0, 20000),
    '```',
    '',
  ]
  writeFileSync(mdPath, `${lines.join('\n')}\n`, 'utf8')

  return { jsonPath, mdPath, base }
}
