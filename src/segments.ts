/**
 * Where the cost per click and the cost per conversion come from: the same campaign split by
 * time of day (4-hour blocks: an ad schedule has at most 6 periods a day), day of the week,
 * device and position (top of page vs other). Used by `google-ads segments` and by the
 * cost rules of `suggest`. Pure functions.
 *
 * The minimum-data gate (knowledge/playbook/cpc-and-cpa.md): a segment with 0 conversions is
 * judged only when, at the campaign's conversion rate, about 3 would have been expected
 * (Poisson: 0 from an expected 3 happens by chance ~5 % of the time) AND it cost at least 3x the
 * campaign's cost per conversion. A higher cost per conversion is judged only with at least 5
 * conversions in the segment and 30 in the campaign. Everything else is "not enough data".
 */
export type SegmentBy = 'hour' | 'day' | 'device' | 'slot'
export interface SegmentRow { campaignId: string; by: SegmentBy; key: string; cost: number; clicks: number; impressions: number; conversions: number }

export interface GateRules {
  /** expected conversions (clicks x campaign conversion rate) before 0 conversions means anything */
  segmentMinExpectedConversions: number
  /** a zero-conversion segment must also have cost this many times the campaign CPA */
  segmentCostFactor: number
  /** conversions a segment needs before its CPA is compared */
  segmentMinConversions: number
  /** conversions the campaign needs in the window before any CPA is compared */
  campaignMinConversions: number
  /** a segment CPA at least this many times the campaign CPA is reported */
  cpaWorseFactor: number
  /** top-of-page CPC at least this many times the other positions' CPC */
  topSlotCpcFactor: number
}

export const HOUR_BLOCKS = ['00-04', '04-08', '08-12', '12-16', '16-20', '20-24'] as const
export const hourBlock = (hour: number): string => HOUR_BLOCKS[Math.min(5, Math.max(0, Math.floor(hour / 4)))]

const DEVICE_LABEL: Record<string, string> = { MOBILE: 'mobile', DESKTOP: 'desktop', TABLET: 'tablet', CONNECTED_TV: 'TV', OTHER: 'other' }
const SLOT_LABEL: Record<string, string> = { SEARCH_TOP: 'top', SEARCH_SIDE: 'other', SEARCH_OTHER: 'other' }
const DAY_ORDER = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY']

/** The raw API key of a row (hour 0–23, MONDAY, MOBILE, SEARCH_TOP) → the key we judge by. */
export function segmentKey(by: SegmentBy, raw: unknown): string | null {
  if (by === 'hour') return Number.isInteger(Number(raw)) ? hourBlock(Number(raw)) : null
  if (by === 'day') return DAY_ORDER.includes(String(raw)) ? String(raw).toLowerCase() : null
  if (by === 'device') return DEVICE_LABEL[String(raw)] ?? null
  return SLOT_LABEL[String(raw)] ?? null
}

/** Sums rows with the same campaign, dimension and key (hours into blocks, side and other slots together). */
export function sumSegments(rows: SegmentRow[]): SegmentRow[] {
  const sums = new Map<string, SegmentRow>()
  for (const r of rows) {
    const k = `${r.campaignId}|${r.by}|${r.key}`
    const s = sums.get(k) ?? { ...r, cost: 0, clicks: 0, impressions: 0, conversions: 0 }
    s.cost += r.cost; s.clicks += r.clicks; s.impressions += r.impressions; s.conversions += r.conversions
    sums.set(k, s)
  }
  return [...sums.values()].map(s => ({ ...s, cost: r2(s.cost), conversions: r2(s.conversions) }))
}

const r2 = (v: number) => Math.round(v * 100) / 100

export type Judgement = 'not-enough-data' | 'ok' | 'zero-conversions' | 'high-cpa'
export interface JudgedSegment extends SegmentRow {
  cpc: number | null; ctr: number | null; convRate: number | null; cpa: number | null
  /** conversions the segment would have at the campaign's conversion rate */
  expectedConversions: number
  judgement: Judgement
}

/** Every segment of one campaign and one dimension, judged against the campaign total of that dimension. */
export function judgeSegments(rows: SegmentRow[], rules: GateRules): JudgedSegment[] {
  const clicks = rows.reduce((s, r) => s + r.clicks, 0)
  const cost = rows.reduce((s, r) => s + r.cost, 0)
  const conv = rows.reduce((s, r) => s + r.conversions, 0)
  const rate = clicks ? conv / clicks : 0
  const cpa = conv ? cost / conv : null
  return rows.map(r => {
    const expected = r2(r.clicks * rate)
    const own = r.conversions ? r.cost / r.conversions : null
    let judgement: Judgement = 'not-enough-data'
    if (cpa !== null && r.conversions === 0 && expected >= rules.segmentMinExpectedConversions && r.cost >= rules.segmentCostFactor * cpa) judgement = 'zero-conversions'
    else if (cpa !== null && own !== null && conv >= rules.campaignMinConversions && r.conversions >= rules.segmentMinConversions) {
      judgement = own >= rules.cpaWorseFactor * cpa ? 'high-cpa' : 'ok'
    }
    return {
      ...r,
      cpc: r.clicks ? r2(r.cost / r.clicks) : null,
      ctr: r.impressions ? r2((r.clicks / r.impressions) * 100) : null,
      convRate: r.clicks ? r2((r.conversions / r.clicks) * 100) : null,
      cpa: own === null ? null : r2(own),
      expectedConversions: expected,
      judgement,
    }
  })
}

/**
 * Top of page costs much more per click but converts no better: the position is bought, not earned.
 * Judged only when both positions have enough conversions.
 */
export function topSlotOverpay(slots: JudgedSegment[], rules: GateRules): { top: JudgedSegment; other: JudgedSegment } | null {
  const top = slots.find(s => s.key === 'top')
  const other = slots.find(s => s.key === 'other')
  if (!top || !other || top.cpc === null || other.cpc === null || top.convRate === null || other.convRate === null) return null
  const total = top.conversions + other.conversions
  if (total < rules.campaignMinConversions || top.conversions < rules.segmentMinConversions || other.conversions < rules.segmentMinConversions) return null
  return top.cpc >= rules.topSlotCpcFactor * other.cpc && top.convRate <= other.convRate ? { top, other } : null
}

/**
 * The window in which conversions may be used: the last `days` days, but not before tracking was
 * verified and not before the end of the last invalid period. null when that leaves under 14 days.
 */
export function trustedWindow(
  rules: { trackingVerifiedOn: string | null; invalidConversionPeriods: Array<{ from: string; to: string }> },
  days: number,
  today = new Date(),
): { from: string; to: string; days: number } | null {
  if (!rules.trackingVerifiedOn) return null
  const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const day = (offset: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset)
  const to = iso(day(1))
  let from = iso(day(days))
  if (rules.trackingVerifiedOn > from) from = rules.trackingVerifiedOn
  for (const p of rules.invalidConversionPeriods) {
    if (p.to >= from && p.from <= to) {
      const after = new Date(`${p.to}T00:00:00`)
      after.setDate(after.getDate() + 1)
      from = iso(after)
    }
  }
  if (from > to) return null
  const span = Math.round((Date.parse(`${to}T00:00:00`) - Date.parse(`${from}T00:00:00`)) / 86_400_000) + 1
  return span >= 14 ? { from, to, days: span } : null
}
