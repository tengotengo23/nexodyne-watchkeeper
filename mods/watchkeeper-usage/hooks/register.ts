import type { Register, SessionRateLimit } from 'claude-code'

// Watchkeeper's usage reading, kept equal to what Claude itself reports.
//
// After each turn Claude Code hands its plugins the plan's limit windows: the
// five-hour one and the weekly one. This module copies them into the file
// Watchkeeper already reads (steward/meter.json in Watchkeeper's data folder).
// Nothing is fetched, no model is called and no tokens are spent: the figures
// are pushed to us by the session that is running anyway.
//
// The file keeps the shape the status-line reader in bin/wk-handoff.mjs
// writes, with two additions: "source" is "session", and each window read here
// carries "at", the time it was read.

/** With no change in the figures, renew the reading's time at most this often. */
const REFRESH_MS = 5 * 60 * 1000

const WEEKLY = /^seven_day(_[a-z0-9_]+)?$/

type Window = {
  utilization: number
  resetsAt: number | null
  status: string | null
  at?: string
}

type Reading = {
  fetchedAt: string
  utilization: number | null
  resetsAt: number | null
  status: null
  fiveHour: { utilization: number; resetsAt: number | null } | null
  windows: Record<string, Window>
  source: 'session'
}

/** A percent of 0 to 100 as a share of 0 to 1, or null when it is no figure. */
const share = (percent: unknown): number | null =>
  typeof percent === 'number' && Number.isFinite(percent) && percent >= 0
    ? Math.round(percent * 10) / 1000
    : null

/** An ISO time as whole seconds since the epoch, the unit the file keeps. */
const epochSeconds = (iso: unknown): number | null => {
  const ms = typeof iso === 'string' ? Date.parse(iso) : Number.NaN

  return Number.isFinite(ms) ? Math.round(ms / 1000) : null
}

/**
 * The windows an earlier reading stored, less those whose reset has passed.
 * A headless call can add windows a session does not report, so they stay
 * until their own reset, exactly as the status-line reader keeps them.
 */
function keptWindows(storedText: string, nowMs: number): Record<string, Window> {
  const kept: Record<string, Window> = Object.create(null)
  let stored: unknown

  try {
    stored = JSON.parse(storedText)
  } catch {
    return kept
  }

  const windows =
    stored !== null && typeof stored === 'object'
      ? (stored as { windows?: unknown }).windows
      : null

  if (windows === null || typeof windows !== 'object' || Array.isArray(windows)) {
    return kept
  }

  for (const [kind, value] of Object.entries(windows as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object') continue

    const resetsAt = Number((value as { resetsAt?: unknown }).resetsAt)

    if (Number.isFinite(resetsAt) && resetsAt * 1000 <= nowMs) continue

    kept[kind] = value as Window
  }

  return kept
}

/**
 * The reading to store, or null when the session reported no five-hour and no
 * weekly figure. The weekly figure is the plain seven-day window only; the
 * other weekly windows (one model's own) are stored but never paced on.
 */
function readingFrom(
  limits: readonly SessionRateLimit[],
  nowMs: number,
  storedText: string,
): Reading | null {
  const at = new Date(nowMs).toISOString()
  const windows = keptWindows(storedText, nowMs)
  let week: Window | null = null
  let five: Window | null = null

  for (const limit of limits) {
    if (limit === null || typeof limit !== 'object') continue

    const kind = limit.kind

    if (typeof kind !== 'string') continue
    if (kind !== 'five_hour' && !WEEKLY.test(kind)) continue

    const utilization = share(limit.percentUsed)

    if (utilization === null) continue

    const earlier = windows[kind]
    const read: Window = {
      utilization,
      resetsAt: epochSeconds(limit.resetsAt),
      status: earlier && typeof earlier.status === 'string' ? earlier.status : null,
      at,
    }

    windows[kind] = read

    if (kind === 'five_hour') {
      five = read
    } else if (kind === 'seven_day') {
      week = read
    }
  }

  if (week === null && five === null) return null

  return {
    fetchedAt: at,
    utilization: week === null ? null : week.utilization,
    resetsAt: week === null ? null : week.resetsAt,
    status: null,
    fiveHour: five === null ? null : { utilization: five.utilization, resetsAt: five.resetsAt },
    windows,
    source: 'session',
  }
}

export const register: Register = on => {
  let lastWriteMs = Number.NEGATIVE_INFINITY
  let hasSaidItFailed = false

  on('session.measure', async ($, e, next) => {
    const result = await next(e)

    try {
      if (!Array.isArray(e.rateLimits) || e.rateLimits.length === 0) return result

      const now = await $.clock.now()
      const sinceWrite = now - lastWriteMs
      const hasMoved = Array.isArray(e.changed) && e.changed.includes('rateLimits')

      if (!hasMoved && sinceWrite >= 0 && sinceWrite < REFRESH_MS) return result

      // The same order as bin/wk-handoff.mjs: the file, the folder, Watchkeeper's home.
      const named = await $.env.get('WK_METER')
      const folder = await $.env.get('WK_STEWARD_DIR')
      const wkHome = await $.env.get('WK_HOME')
      // The home folder the way Node's os.homedir() finds it: USERPROFILE on Windows, HOME elsewhere.
      const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
      const file = named
        ? named
        : folder
          ? `${folder}/meter.json`
          : wkHome
            ? `${wkHome}/steward/meter.json`
            : home
              ? `${home}/.wk/steward/meter.json`
              : null

      if (file === null) return result

      let storedText = ''

      try {
        const stored = await $.fs.read(file)

        storedText = typeof stored === 'string' ? stored : ''
      } catch {
        // No reading stored yet.
      }

      const reading = readingFrom(e.rateLimits, now, storedText)

      if (reading === null) return result

      await $.fs.write(file, JSON.stringify(reading))
      lastWriteMs = now
    } catch {
      // A reading that could not be saved must never disturb the session; say so once.
      if (!hasSaidItFailed) {
        hasSaidItFailed = true

        try {
          $.ui.log(`${$.plugin.name}: could not save the usage reading for Watchkeeper.`)
        } catch {
          // Nothing more to do.
        }
      }
    }

    return result
  })
}
