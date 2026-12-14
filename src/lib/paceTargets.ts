import { hasWorkoutSteps, isWorkLap } from '../../shared/laps.ts'
import type { Activity, ActivityLap, Plan } from '../../shared/model.ts'
import { addDays } from '../../shared/model.ts'
import { pace } from './format.ts'

export type PaceKind = 'easy' | 'tempo' | 'tenKm' | 'interval' | 'half'
export interface PaceEstimates {
  ranges: Partial<Record<PaceKind, string>>
  runCount: number
  lapRunCount: number
  usesTempoLaps?: boolean
  latestDate: string
}

type RunTotals = Pick<Activity, 'distanceKm' | 'durationSeconds'>

const range = (fast: number, slow: number) =>
  `${pace(Math.floor(fast / 5) * 5)}–${pace(Math.ceil(slow / 5) * 5)}`
const nearestFive = (seconds: number) => Math.round(seconds / 5) * 5
const recentMedian = (paces: number[]) => paces.slice(0, 3).sort((a, b) => a - b)[1]!
const secondsPerKm = (run: RunTotals) => run.durationSeconds / run.distanceKm
const hasPlausiblePace = (run: RunTotals) => {
  const value = secondsPerKm(run)
  return value >= 150 && value <= 900
}
const tenKmEquivalent = (run: RunTotals) => secondsPerKm(run) * (10 / run.distanceKm) ** 0.07

function sustainedWork(laps: ActivityLap[]): RunTotals | null {
  const intervals: ActivityLap[] = []
  for (const lap of [...laps].sort((a, b) => a.number - b.number)) {
    if (!isWorkLap(lap)) continue
    const previous = intervals.at(-1)
    // Garmin grouped steps can have several consecutive Run laps with no interval number.
    if (previous && previous.interval === lap.interval && previous.number === lap.number - 1) {
      previous.number = lap.number
      previous.distanceKm += lap.distanceKm
      previous.durationSeconds += lap.durationSeconds
    } else {
      intervals.push({ ...lap })
    }
  }
  const totals = { distanceKm: 0, durationSeconds: 0 }
  for (const interval of intervals) {
    // Exclude strides and other short bursts, even within a sustained workout.
    if (interval.durationSeconds < 120 || !hasPlausiblePace(interval)) continue
    totals.distanceKm += interval.distanceKm
    totals.durationSeconds += interval.durationSeconds
  }
  return totals.durationSeconds >= 600 ? totals : null
}

export function estimatePaces(plan: Plan, activities: Activity[]): PaceEstimates | null {
  const sessions = new Map(
    plan.weeks.flatMap((week) => week.sessions.map((s) => [s.id, s] as const)),
  )
  const running = activities.filter(
    (a) => a.type.toLowerCase() === 'running' && a.distanceKm >= 3 && a.durationSeconds >= 1200,
  )
  const latestDate = running
    .map((a) => a.startedAt.slice(0, 10))
    .sort()
    .at(-1)
  if (!latestDate) return null
  const cutoff = addDays(latestDate, -56)
  const recent = running
    .filter((a) => a.startedAt.slice(0, 10) >= cutoff)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  const equivalents: number[] = []
  const tempos: number[] = []
  const intervals: number[] = []
  let benchmark: number | undefined
  const easyPaces: number[] = []
  let lapRunCount = 0
  for (const activity of recent) {
    const session = activity.sessionId ? sessions.get(activity.sessionId) : undefined
    const laps = activity.lapData?.laps
    const title = session?.title ?? activity.title
    const test = /10\s*km.*(?:race|time trial|benchmark)/i.test(title)
    const structured = laps && hasWorkoutSteps(laps)
    const sample = structured ? sustainedWork(laps) : activity
    if (!sample || !hasPlausiblePace(sample)) continue
    if (test) {
      // Ignore full activity averages that include the benchmark warm-up and cool-down.
      if (sample.distanceKm < 9.8 || sample.distanceKm > 10.2) continue
      benchmark ??= tenKmEquivalent(sample)
    } else if (
      !structured &&
      /tempo|[×x]\s*\d|strides|interval|pace\/effort|half-marathon effort/i.test(title)
    ) {
      continue
    }
    equivalents.push(tenKmEquivalent(sample))
    if (structured) {
      lapRunCount++
      if (/\btempo\b/i.test(title)) tempos.push(secondsPerKm(sample))
      else if (/\b1\s*km\b.*\b10\s*km\b/i.test(title)) intervals.push(secondsPerKm(sample))
      continue
    }
    if (
      session &&
      session.kind !== 'Race' &&
      (/\b(?:easy|long run)\b/i.test(session.title) ||
        session.instructions?.some((instruction) => instruction.startsWith('Easy and long runs:')))
    ) {
      easyPaces.push(secondsPerKm(activity))
    }
  }
  if (equivalents.length < 3) return null

  const ranges: PaceEstimates['ranges'] = {}
  if (easyPaces.length >= 5) {
    const typical = easyPaces
      .slice(0, 6)
      .sort((a, b) => a - b)
      .slice(1, -1)
    // Leave more room on the slow side for relaxed running.
    ranges.easy = range(nearestFive(typical[0]!) - 5, nearestFive(typical.at(-1)!) + 20)
  } else if (easyPaces.length >= 3) {
    ranges.easy = range(Math.min(...easyPaces), Math.max(...easyPaces))
  }

  // Use the median of the three fastest Riegel equivalents (k=1.07).
  // Each activity contributes at most one training sample.
  // https://doi.org/10.1186/s13102-016-0052-y
  const tenKm = benchmark ?? equivalents.sort((a, b) => a - b)[1]!
  const hourDistance = 10 * (3600 / (tenKm * 10)) ** (1 / 1.07)
  const tempo = Math.max(tenKm, 3600 / hourDistance)
  const half = tenKm * (21.0975 / 10) ** 0.07
  // ±10 seconds is a display allowance, not a statistical confidence interval.
  ranges.tenKm = range(tenKm - 10, tenKm + 10)
  ranges.tempo = range(tempo - 10, tempo + 10)
  if (tempos.length >= 3) {
    // Use actual work pace. A tempo block isn't a maximal race over that distance.
    const latest = tempos[0]!
    const median = recentMedian(tempos)
    const consistent = Math.abs(latest - median) <= 15
    const center = consistent ? (latest + median) / 2 : median
    const fast = Math.floor(center / 5) * 5
    ranges.tempo = consistent ? range(fast, fast + 5) : range(median - 10, median + 10)
    if (benchmark === undefined) {
      ranges.interval = range(fast - 15, fast)
      ranges.half = range(fast + 5, fast + 20)
    }
  }
  if (intervals.length >= 3) {
    const observed = nearestFive(recentMedian(intervals))
    ranges.interval = range(observed - 5, observed + 5)
  }
  ranges.interval ??= ranges.tenKm
  ranges.half ??= range(half - 10, half + 10)
  return {
    ranges,
    usesTempoLaps: tempos.length >= 3,
    runCount: equivalents.length,
    lapRunCount,
    latestDate,
  }
}
