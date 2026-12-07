/**
 * `google-ads review-changes`: did an applied plan do what it was for? The same number of full
 * days before and after the day it was applied, for the campaigns it touched: CPC, CTR,
 * conversion rate and cost per conversion. The day of the change itself is left out of both.
 *
 * Pure functions; the command does the reading and writing.
 */
import { isoDate } from './memory.js'
import type { Rules } from './suggest.js'

export interface DayRow { campaignId: string; date: string; cost: number; clicks: number; impressions: number; conversions: number }
export interface Totals {
  cost: number; clicks: number; impressions: number; conversions: number
  cpc: number | null; ctr: number | null; convRate: number | null; cpa: number | null
}
export interface Span { from: string; to: string }

const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)
const r2 = (v: number) => Math.round(v * 100) / 100

/** The windows around the day of the change; ready once the after-window has `days` finished days. */
export function reviewWindows(appliedAt: Date, days: number, today = new Date()): { before: Span; after: Span; ready: boolean; readyOn: string } {
  const day = new Date(appliedAt.getFullYear(), appliedAt.getMonth(), appliedAt.getDate())
  const yesterday = addDays(new Date(today.getFullYear(), today.getMonth(), today.getDate()), -1)
  const afterEnd = addDays(day, days)
  return {
    before: { from: isoDate(addDays(day, -days)), to: isoDate(addDays(day, -1)) },
    after: { from: isoDate(addDays(day, 1)), to: isoDate(afterEnd) },
    ready: afterEnd <= yesterday,
    readyOn: isoDate(addDays(afterEnd, 1)),
  }
}

export function totals(rows: DayRow[], campaignIds: string[], span: Span): Totals {
  const own = rows.filter(r => campaignIds.includes(r.campaignId) && r.date >= span.from && r.date <= span.to)
  const sum = (k: 'cost' | 'clicks' | 'impressions' | 'conversions') => own.reduce((s, r) => s + r[k], 0)
  const cost = r2(sum('cost')), clicks = sum('clicks'), impressions = sum('impressions'), conversions = r2(sum('conversions'))
  return {
    cost, clicks, impressions, conversions,
    cpc: clicks ? r2(cost / clicks) : null,
    ctr: impressions ? r2((clicks / impressions) * 100) : null,
    convRate: clicks ? r2((conversions / clicks) * 100) : null,
    cpa: conversions ? r2(cost / conversions) : null,
  }
}

/** May conversions of this span be used? Only after verified tracking and outside invalid periods. */
export function conversionsTrusted(rules: Pick<Rules, 'trackingVerifiedOn' | 'invalidConversionPeriods'>, span: Span): boolean {
  if (!rules.trackingVerifiedOn || rules.trackingVerifiedOn > span.from) return false
  return !rules.invalidConversionPeriods.some(p => p.from <= span.to && p.to >= span.from)
}

const change = (a: number | null, b: number | null): number | null => (a && b !== null ? Math.round(((b - a) / a) * 100) : null)

export interface Comparison {
  before: Totals
  after: Totals
  /** percent change; null when the before value is zero or missing */
  change: { cpc: number | null; ctr: number | null; convRate: number | null; cpa: number | null; cost: number | null; clicks: number | null }
  conversionsTrusted: boolean
  lowVolume: boolean
  verdict: string
}

export function compare(before: Totals, after: Totals, opts: { trusted: boolean; minClicks: number }): Comparison {
  const lowVolume = before.clicks < opts.minClicks || after.clicks < opts.minClicks
  const fmt = (v: number | null, suffix = '') => (v === null ? '–' : `${Math.round(v * 10) / 10}${suffix}`)
  const pctTxt = (v: number | null) => (v === null ? '' : ` (${v > 0 ? '+' : ''}${v}%)`)
  const ch = {
    cpc: change(before.cpc, after.cpc), ctr: change(before.ctr, after.ctr), convRate: change(before.convRate, after.convRate),
    cpa: change(before.cpa, after.cpa), cost: change(before.cost, after.cost), clicks: change(before.clicks, after.clicks),
  }
  const parts = [
    `CPC ${fmt(before.cpc)} → ${fmt(after.cpc)}${pctTxt(ch.cpc)}`,
    `CTR ${fmt(before.ctr, '%')} → ${fmt(after.ctr, '%')}`,
    `clicks ${before.clicks} → ${after.clicks}`,
    opts.trusted
      ? `conversions ${before.conversions} → ${after.conversions}, CPA ${fmt(before.cpa)} → ${fmt(after.cpa)}${pctTxt(ch.cpa)}`
      : 'conversions not used (tracking not verified for the whole span)',
  ]
  return {
    before, after, change: ch, conversionsTrusted: opts.trusted, lowVolume,
    verdict: `${lowVolume ? `too few clicks to judge (under ${opts.minClicks} in a window); ` : ''}${parts.join(', ')}`,
  }
}

/** Campaign, ad group, budget and shared set IDs named in the resource names of a plan and its results. */
export function touchedResources(json: string): { campaigns: string[]; adGroups: string[]; budgets: string[]; sharedSets: string[] } {
  const find = (type: string) => [...new Set([...json.matchAll(new RegExp(`customers/\\d+/${type}/(\\d+)`, 'g'))].map(m => m[1]))]
  return {
    campaigns: [...new Set([...find('campaigns'), ...find('campaignCriteria'), ...find('campaignAssets'), ...find('campaignSharedSets')])],
    adGroups: [...new Set([...find('adGroups'), ...find('adGroupCriteria'), ...find('adGroupAds')])],
    budgets: find('campaignBudgets'),
    sharedSets: [...new Set([...find('sharedSets'), ...find('sharedCriteria')])],
  }
}

export function reviewNote(c: { command: string; appliedAt: string; summary: string[] }, days: number, cmp: Comparison): string {
  const what = c.summary[0] ?? c.command
  return `Effect of ${c.command} applied ${c.appliedAt.slice(0, 10)} (${what}${c.summary.length > 1 ? ` +${c.summary.length - 1} more` : ''}), ` +
    `${days} days before → after: ${cmp.verdict}.`
}
