/**
 * `google-ads competitor-keywords`: what competitors' websites are about, in keywords.
 *
 * Google does not tell anyone which keywords another advertiser bids on. The Auction Insights
 * metrics are "not publicly available" in the API. What the API does give is the Keyword Planner's
 * site seed: keyword ideas Google derives from a whole domain, with search volume, competition and
 * the top-of-page bid range. A keyword that several competitors' sites produce is a keyword the
 * market fights for; one that comes from a competitor's name is a negative candidate, not a target.
 */
import { CliError } from './config.js'

export interface Idea { keyword: string; avgMonthlySearches: number; competition: string; lowTopOfPageBid: number; highTopOfPageBid: number }

/** "https://www.Example.hu/path?x" → "www.example.hu". Refuses anything that is not a domain. */
export function normalizeSite(input: string): string {
  const host = input.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split(/[/?#]/)[0].replace(/:\d+$/, '')
  if (!/^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}]{2,}$/u.test(host)) {
    throw new CliError(`Not a domain: "${input}". Give a domain such as example.com (no path).`)
  }
  return host
}

const plain = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

/** The name part of a domain: "www.tuti-teher.hu" → "tutiteher". */
export function brandOf(site: string): string {
  const labels = site.split('.').filter(l => l !== 'www')
  return plain(labels.length > 1 ? labels[labels.length - 2] : labels[0])
}

export interface CompetitorIdea extends Idea {
  /** the competitor sites that produced this idea */
  sites: string[]
  /** the competitor whose name is in the keyword (a brand search: a negative candidate), or null */
  brandOf: string | null
  /** true / false when --own was given: whether our own site produces it too; null otherwise */
  onOwnSite: boolean | null
}

/**
 * Merges the ideas of each competitor site: the highest numbers win when two sites report the
 * same keyword. Sorted by the number of sites, then by volume.
 */
export function mergeCompetitorIdeas(
  bySite: Array<{ site: string; ideas: Idea[] }>,
  opts: { own?: Idea[]; minSearches?: number } = {},
): CompetitorIdea[] {
  // A domain named after the service (sittszallitas.online) is no brand: skip names your own site's ideas contain.
  const common = (opts.own ?? []).map(i => plain(i.keyword))
  const brands = bySite.map(s => ({ site: s.site, brand: brandOf(s.site) }))
    .filter(b => b.brand.length >= 4 && !common.some(c => c.includes(b.brand)))
  const ownKeys = opts.own ? new Set(opts.own.map(i => plain(i.keyword))) : null
  const merged = new Map<string, CompetitorIdea>()
  for (const { site, ideas } of bySite) {
    for (const idea of ideas) {
      if (!idea.keyword) continue
      const key = plain(idea.keyword)
      const seen = merged.get(key)
      if (seen) {
        if (!seen.sites.includes(site)) seen.sites.push(site)
        seen.avgMonthlySearches = Math.max(seen.avgMonthlySearches, idea.avgMonthlySearches)
        seen.lowTopOfPageBid = Math.max(seen.lowTopOfPageBid, idea.lowTopOfPageBid)
        seen.highTopOfPageBid = Math.max(seen.highTopOfPageBid, idea.highTopOfPageBid)
        continue
      }
      merged.set(key, {
        ...idea,
        sites: [site],
        brandOf: brands.find(b => key.includes(b.brand))?.site ?? null,
        onOwnSite: ownKeys ? ownKeys.has(key) : null,
      })
    }
  }
  return [...merged.values()]
    .filter(i => i.avgMonthlySearches >= (opts.minSearches ?? 0))
    .sort((a, b) => b.sites.length - a.sites.length || b.avgMonthlySearches - a.avgMonthlySearches || a.keyword.localeCompare(b.keyword))
}
