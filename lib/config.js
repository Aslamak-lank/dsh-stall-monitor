/** Configuration defaults and validation for dsh-stall-monitor. */

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  /** Cheap output-offset sampling cadence. */
  pollIntervalMs: 2000,
  /** How often the (more expensive) OS process sample runs while a job is active. */
  telemetryIntervalMs: 5000,
  /** Level 1 fallback when the tool call declared no explicit timeout. */
  softWarnMs: 600000,
  /** Level 2: continuous output silence that makes a job suspect. */
  silentThresholdMs: 120000,
  /** Level 2 must hold this long before level 3 may kill. */
  hardThresholdMs: 300000,
  /** L1 requires the last progress to be at most this old. */
  activityRecentMs: 30000,
  /** Minimum spacing between two telemetry samples used for a delta. */
  telemetryMinWindowMs: 2000,
  /** Wait after job_kill before force escalation. */
  killGraceMs: 10000,
  /** Wait after taskkill /F before writing the manual report. */
  forceKillGraceMs: 12000,
  /** Automatic kill at level 3. */
  autoKill: true,
  /** Without CPU/IO attestation never kill; report instead. */
  requireTelemetryForKill: true,
  /** Use taskkill /F /T when the cooperative cancel did not settle the job. */
  forceKill: true,
  /** Wake an idle agent for L2/L3 notices (costs a model turn). */
  wakeOnSuspect: false,
  /** Process creation-time tolerance for matching a job to a pid. */
  matchWindowMs: 20000,
})

const NUMERIC = [
  'pollIntervalMs', 'telemetryIntervalMs', 'softWarnMs', 'silentThresholdMs',
  'hardThresholdMs', 'activityRecentMs', 'telemetryMinWindowMs', 'killGraceMs',
  'forceKillGraceMs', 'matchWindowMs',
]

const BOOLEAN = ['enabled', 'autoKill', 'requireTelemetryForKill', 'forceKill', 'wakeOnSuspect']

/** Merge user configuration over defaults; unknown keys pass through untouched. */
export function normalizeConfig(raw) {
  const config = { ...DEFAULT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) }
  for (const key of NUMERIC) {
    const value = Number(config[key])
    config[key] = Number.isFinite(value) && value >= 0 ? value : DEFAULT_CONFIG[key]
  }
  for (const key of BOOLEAN) {
    if (typeof config[key] !== 'boolean') config[key] = DEFAULT_CONFIG[key]
  }
  config.silentThresholdMs = Math.max(5000, config.silentThresholdMs)
  config.hardThresholdMs = Math.max(5000, config.hardThresholdMs)
  config.pollIntervalMs = Math.max(500, config.pollIntervalMs)
  return config
}
