/** Notice message construction and text templates for dsh-stall-monitor. */

import { randomUUID } from 'node:crypto'
import { firstLine, formatDuration } from './judge.js'

const SUMMARY_MAX = 120

/** Bound a notice summary to the context vocabulary limit. */
export function boundSummary(text, max = SUMMARY_MAX) {
  const oneLine = String(text ?? '').replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine
}

/** A user-role, notice-form message the Host can inject or wake with. */
export function noticeMessage(text, summary) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'stall-monitor', form: 'notice', summary: boundSummary(summary) },
  }
}

export function jobName(state) {
  return `job ${state.id}（${firstLine(state.label, 60) || state.kind}）`
}

export function textLongRunning(state, expected, elapsed, silentFor) {
  const recent = silentFor <= 2000
    ? '输出持续增长'
    : `最近 ${formatDuration(silentFor)} 无新增输出/进度`
  return `[Stall Monitor] 任务耗时较长，仍在监控：${jobName(state)} 已运行 ${formatDuration(elapsed)}`
    + `（预期 ${formatDuration(expected)}），${recent}；尚未达到静默阈值。`
    + ' 继续监控，不会结束进程。'
}

export function summaryLongRunning(state, elapsed) {
  return `stall-monitor: ${jobName(state)} 已运行 ${formatDuration(elapsed)}，继续监控`
}

export function textSuspect(state, silentFor, reportPath) {
  return `[Stall Monitor] 疑似卡死：${jobName(state)} 已连续 ${formatDuration(silentFor)} 无任何输出/进度。`
    + ` 诊断快照：${reportPath}`
    + ` 如确认卡死，请回复“强制结束 ${state.id}”让助手调用 job_kill；也可在后台任务列表手动结束。`
    + ' 在确认前不会自动杀进程。'
}

export function summarySuspect(state, silentFor) {
  return `stall-monitor: ${jobName(state)} 疑似卡死，已静默 ${formatDuration(silentFor)}`
}

export function textAutoKill(state, silentFor) {
  return `[Stall Monitor] 已确认卡死：${jobName(state)} 静默 ${formatDuration(silentFor)} 且超过硬阈值，`
    + ` 满足多条件，正在请求结束（job_kill）。`
}

export function summaryAutoKill(state) {
  return `stall-monitor: 结束卡死任务 ${state.id}`
}

export function textForceKill(state, pid) {
  return `[Stall Monitor] ${jobName(state)} 未响应温和结束，已执行 taskkill /F /T /PID ${pid} 强制终止进程树。`
}

export function summaryForceKill(state) {
  return `stall-monitor: 强制终止 ${state.id}`
}

export function textTelemetryUnavailable(state, silentFor) {
  return `[Stall Monitor] ${jobName(state)} 已静默 ${formatDuration(silentFor)}，但当前无法确认其 CPU/IO 是否停滞`
    + '（未匹配到进程或采样不可用），因此不会自动击杀。'
    + ` 请确认后在任务管理器中处理，或回复“强制结束 ${state.id}”。`
}

export function summaryTelemetryUnavailable(state) {
  return `stall-monitor: ${jobName(state)} 疑似卡死，缺少 CPU/IO 证据`
}

export function textRecovered(state) {
  return `[Stall Monitor] ${jobName(state)} 已恢复输出，取消卡死判定，继续监控。`
}

export function summaryRecovered(state) {
  return `stall-monitor: ${jobName(state)} 已恢复输出`
}

/** Manual-termination guidance shared by the report and the final notice. */
export function manualHint(state, telemetry) {
  if (telemetry?.pid) {
    return `Windows: taskkill /PID ${telemetry.pid} /T /F；`
      + `或任务管理器 → 详细信息 → 找到 PID ${telemetry.pid}（${firstLine(state.label, 80)}）→ 结束任务树。`
  }
  return `未能匹配到确切 PID。请在任务管理器 → 详细信息中查找命令行包含以下片段的 pwsh.exe/powershell.exe：`
    + ` ${firstLine(state.label, 100) || state.kind}（job ${state.id}）。`
}

export function textManualReport(state, reportPath, telemetry) {
  return `[Stall Monitor] DSH 未能确认/强制结束 ${jobName(state)}。`
    + ` ${manualHint(state, telemetry)}`
    + ` 诊断报告：${reportPath}`
}

export function summaryManualReport(state) {
  return `stall-monitor: 需人工结束 ${state.id}`
}
