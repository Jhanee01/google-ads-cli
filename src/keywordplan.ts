/**
 * `google-ads keyword-plan`: one keyword planner for any business. It merges every source the
 * Keyword Planner takes (seed words, a page, your own domain, competitors' domains), then
 * groups the ideas into themes (one theme = one ad group candidate), shows the average CPC,
 * the bid range and the seasonality, and estimates how many clicks a day the budget buys.
 *
 * Pure functions; the command does the API calls.
 */
import { brandOf } from './competitors.js'

export interface PlanIdea {
  keyword: string
  avgMonthlySearches: number
  competition: string
  competitionIndex: number | null
  lowTopOfPageBid: number
  highTopOfPageBid: number
  /** the Keyword Planner's average CPC; null when it has none */
  avgCpc: number | null
  /** last 12 months, oldest first: "2026-01" → searches */
  monthly: Array<{ month: string; searches: number }>
  /** where it came from: "seed", "url", "site:<own>", "competitor:<domain>" */
  sources: string[]
}

const MONTHS = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER']
const m = (v: unknown) => Math.round((Number(v ?? 0) / 1_000_000) * 100) / 100

/** One GenerateKeywordIdeaResult (REST JSON) → PlanIdea. */
export function toPlanIdea(r: any, source: string): PlanIdea {
  const k = r?.keywordIdeaMetrics ?? {}
  const monthly = (k.monthlySearchVolumes ?? [])
    .map((v: any) => {
      const month = typeof v.month === 'string' ? MONTHS.indexOf(v.month) + 1 : Number(v.month)
      return { month: `${v.year}-${String(month).padStart(2, '0')}`, searches: Number(v.monthlySearches ?? 0) }
    })
    .filter((v: { month: string }) => /^\d{4}-(0[1-9]|1[0-2])$/.test(v.month))
    .sort((a: { month: string }, b: { month: string }) => a.month.localeCompare(b.month))
  return {
    keyword: String(r?.text ?? ''),
    avgMonthlySearches: Number(k.avgMonthlySearches ?? 0),
    competition: k.competition ?? 'UNSPECIFIED',
    competitionIndex: k.competitionIndex === undefined || k.competitionIndex === null ? null : Number(k.competitionIndex),
    lowTopOfPageBid: m(k.lowTopOfPageBidMicros),
    highTopOfPageBid: m(k.highTopOfPageBidMicros),
    avgCpc: k.averageCpcMicros ? m(k.averageCpcMicros) : null,
    monthly,
    sources: [source],
  }
}

export const plain = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/** Same keyword (accents, case, spacing ignored) from several sources: one idea, every source kept. */
export function mergePlanIdeas(lists: Array<{ source: string; ideas: PlanIdea[] }>): PlanIdea[] {
  const merged = new Map<string, PlanIdea>()
  for (const { source, ideas } of lists) {
    for (const idea of ideas) {
      if (!idea.keyword) continue
      const key = plain(idea.keyword)
      const seen = merged.get(key)
      if (!seen) { merged.set(key, { ...idea, sources: [source] }); continue }
      if (!seen.sources.includes(source)) seen.sources.push(source)
      if (idea.avgMonthlySearches > seen.avgMonthlySearches) Object.assign(seen, { ...idea, sources: seen.sources })
    }
  }
  return [...merged.values()]
}

/** The busiest and quietest month, and the last 3 months against the 12-month average (%). */
export function seasonality(monthly: PlanIdea['monthly']): { peak: string; low: string; last3VsYear: number | null } | null {
  if (monthly.length < 6) return null
  // on a tie the earliest month wins, for both ends
  const pick = (better: (a: number, b: number) => boolean) =>
    [...monthly].sort((a, b) => a.month.localeCompare(b.month)).reduce((best, v) => (better(v.searches, best.searches) ? v : best)).month
  const year = monthly.reduce((s, v) => s + v.searches, 0) / monthly.length
  const last3 = monthly.slice(-3).reduce((s, v) => s + v.searches, 0) / 3
  return { peak: pick((a, b) => a > b), low: pick((a, b) => a < b), last3VsYear: year ? Math.round(((last3 - year) / year) * 100) : null }
}

/** A CPC to plan with: the Keyword Planner's average, else the middle of the top-of-page range. */
export const planCpc = (i: Pick<PlanIdea, 'avgCpc' | 'lowTopOfPageBid' | 'highTopOfPageBid'>): number | null =>
  i.avgCpc ?? (i.highTopOfPageBid ? Math.round(((i.lowTopOfPageBid + i.highTopOfPageBid) / 2) * 100) / 100 : null)

/** Words that never make a theme: short function words in Hungarian and English. */
const STOP = new Set(['and', 'for', 'the', 'with', 'near', 'from', 'cheap', 'best', 'price', 'prices', 'cost',
  'olcso', 'arak', 'arlista', 'mennyibe', 'kerul', 'kozel', 'hogy', 'egy', 'meg', 'nagy', 'kis'])

/**
 * Themes: every seed is a theme (ideas containing all its words); the rest go to the word that
 * carries the most searches among them, until maxThemes; what is left is "other".
 */
export function themesOf(ideas: PlanIdea[], seeds: string[], opts: { maxThemes?: number; ignore?: string[] } = {}): Map<string, PlanIdea[]> {
  const ignore = new Set([...STOP, ...(opts.ignore ?? []).flatMap(w => plain(w).split(' '))])
  const themes = new Map<string, PlanIdea[]>()
  let rest = [...ideas]
  const take = (name: string, test: (words: string[]) => boolean) => {
    const hit = rest.filter(i => test(plain(i.keyword).split(' ')))
    if (!hit.length) return
    themes.set(name, [...(themes.get(name) ?? []), ...hit])
    rest = rest.filter(i => !hit.includes(i))
  }
  for (const seed of seeds) {
    const words = plain(seed).split(' ').filter(w => !ignore.has(w))
    if (words.length) take(seed, ws => words.every(w => ws.includes(w)))
  }
  const max = opts.maxThemes ?? 15
  while (rest.length && themes.size < max) {
    const weight = new Map<string, number>()
    for (const i of rest) {
      for (const w of new Set(plain(i.keyword).split(' '))) {
        if (w.length < 4 || ignore.has(w) || /^\d+$/.test(w)) continue
        weight.set(w, (weight.get(w) ?? 0) + Math.max(i.avgMonthlySearches, 1))
      }
    }
    const best = [...weight].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]
    if (!best) break
    take(best[0], ws => ws.includes(best[0]))
  }
  if (rest.length) themes.set('other', rest)
  for (const list of themes.values()) list.sort((a, b) => b.avgMonthlySearches - a.avgMonthlySearches || a.keyword.localeCompare(b.keyword))
  return themes
}

/**
 * The content words of the seeds: what the business sells. Place names, stop words and words
 * under 4 letters carry no topic.
 */
export function topicWords(seeds: string[], ignore: string[] = []): string[] {
  const skip = new Set([...STOP, ...ignore.flatMap(w => plain(w).split(' '))])
  return [...new Set(seeds.flatMap(s => plain(s).split(' ')).filter(w => w.length >= 4 && !skip.has(w) && !/^\d+$/.test(w)))]
}

/** Two words are one topic when they share a stem (the first 5 letters) or one holds the other (compounds). */
const related = (a: string, b: string): boolean =>
  a.startsWith(b.slice(0, 5)) || b.startsWith(a.slice(0, 5)) || (b.length >= 6 && a.includes(b)) || (a.length >= 6 && b.includes(a))

/**
 * Whether a keyword is about what the seeds are about: it shares a stem with a seed word
 * ("elszállítása" ~ "elszállítás", "sittszállítás" ~ "szállítás"). null without seed words. A
 * competitor's site seed brings its whole site (real estate, materials): this separates the
 * ideas worth reading from the noise.
 */
export function onTopic(keyword: string, words: string[]): boolean | null {
  if (!words.length) return null
  const ws = plain(keyword).split(' ').filter(w => w.length >= 4)
  return ws.some(w => words.some(t => related(w, t)))
}

/**
 * The competitor whose name is in the keyword (a brand search), or null. A domain named after the
 * service itself (sittszallitas.online, plumber.com) is no brand: a name that one of the `generic`
 * texts (the seeds, your own site's ideas) contains is skipped.
 */
export function brandHit(keyword: string, competitors: string[], generic: string[] = []): string | null {
  const k = plain(keyword).replace(/ /g, '')
  const common = generic.map(g => plain(g).replace(/ /g, ''))
  return competitors.find(site => {
    const b = brandOf(site)
    return b.length >= 4 && k.includes(b) && !common.some(g => g.includes(b))
  }) ?? null
}

/** The excluded word the keyword contains (whole word, accents ignored), or null. */
export function excludedBy(keyword: string, words: string[]): string | null {
  const k = ` ${plain(keyword)} `
  return words.find(w => plain(w) && k.includes(` ${plain(w)} `)) ?? null
}

/**
 * What the daily budget buys: the search-weighted planning CPC of the chosen ideas and the clicks
 * a day at that price. An estimate from the Keyword Planner, not a forecast of the auction.
 */
export function budgetEstimate(ideas: PlanIdea[], dailyBudget: number): { planCpc: number | null; clicksPerDay: number | null; monthlySearches: number } {
  const priced = ideas.map(i => ({ i, cpc: planCpc(i) })).filter((x): x is { i: PlanIdea; cpc: number } => x.cpc !== null && x.cpc > 0)
  const weight = priced.reduce((s, x) => s + Math.max(x.i.avgMonthlySearches, 1), 0)
  const cpc = weight ? Math.round((priced.reduce((s, x) => s + x.cpc * Math.max(x.i.avgMonthlySearches, 1), 0) / weight) * 100) / 100 : null
  return {
    planCpc: cpc,
    clicksPerDay: cpc ? Math.round((dailyBudget / cpc) * 10) / 10 : null,
    monthlySearches: ideas.reduce((s, i) => s + i.avgMonthlySearches, 0),
  }
}
