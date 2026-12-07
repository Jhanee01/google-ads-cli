import type { Command } from 'commander'
import { call, micros } from '../client.js'
import { CliError } from '../config.js'
import { ids } from '../gaql.js'
import { adGroupKeywords, geoByIds, geoSearch, listCampaigns, negativeState, type AdGroupKeyword, type CampaignState } from '../state.js'
import { mergeCompetitorIdeas, normalizeSite, type Idea } from '../competitors.js'
import { brandHit, budgetEstimate, excludedBy, mergePlanIdeas, onTopic, plain, planCpc, seasonality, themesOf, toPlanIdea, topicWords, type PlanIdea } from '../keywordplan.js'
import { loadRules } from '../suggest.js'
import { annotateIdeas } from './ads.js'
import { cidOf, out } from './read.js'

const MAX_SITES = 10

export function registerCompetitors(program: Command): void {
  program.command('competitor-keywords').description(`Keywords from competitors' websites (Keyword Planner site seed), merged
and compared with the account. Read-only (it changes nothing).

What it is and is not: Google does not reveal which keywords another advertiser bids on (Auction
Insights is UI-only; its API metrics are not public). This asks the Keyword Planner which keywords
each competitor's whole domain is about, for your area and language, with search volume,
competition and the top-of-page bid range. A keyword that several competitors' sites produce is
one the market fights for (and pays for: see the bid range). Judge by intent and by what the
business offers (knowledge/playbook/keyword-planning.md), not by volume.

OUTPUT FIELDS: sites (queried), ideas: [{ keyword, avgMonthlySearches, competition, lowTopOfPageBid,
  highTopOfPageBid, sites (which competitors produced it), brandOf (the competitor whose name is in
  it: a negative candidate, not a target), onOwnSite (with --own: does our site produce it too;
  false = a gap), inAccount (the existing keyword in any campaign that is not removed, close variants
  count), inAccountServing (it serves now), blockedIn (campaigns, paused ones too, whose negatives
  block it) }]
Sorted by the number of competitor sites, then by volume. Needs a developer token with Basic
access or higher. Every site is one Keyword Planner request.

EXAMPLES:
  google-ads competitor-keywords --site rival-one.hu,rival-two.hu --own example.hu --geo 1007633 --language 1024
  google-ads competitor-keywords --site rival-one.hu --geo 1007633 --language 1024 --min-searches 20 --top 50`)
    .requiredOption('--site <domains>', `comma-separated competitor domains (at most ${MAX_SITES})`)
    .option('--own <domain>', 'your own domain: marks the ideas your site does not produce (gaps)')
    .requiredOption('--geo <ids>', 'geo target IDs, e.g. a city and its county (see: google-ads geo-search)')
    .requiredOption('--language <id>', 'language constant ID, e.g. 1024 Hungarian, 1000 English')
    .option('--min-searches <n>', 'leave out ideas with fewer average monthly searches', '10')
    .option('--top <count>', 'at most this many ideas', '200')
    .option('--customer-id <id>', 'account ID (no dashes); default GOOGLE_ADS_CUSTOMER_ID')
    .option('--json', 'JSON output (always on, accepted for clarity)')
    .action(async (_, cmd) => {
      const o = cmd.opts()
      const cid = cidOf(cmd)
      const sites = [...new Set(String(o.site).split(',').map(s => s.trim()).filter(Boolean).map(normalizeSite))]
      if (!sites.length) throw new CliError('--site is empty')
      if (sites.length > MAX_SITES) throw new CliError(`At most ${MAX_SITES} sites per run, got ${sites.length}`)
      const own = o.own ? normalizeSite(o.own) : undefined
      if (own && sites.includes(own)) throw new CliError(`${own} is given both as a competitor and as --own`)
      const geo = ids(o.geo, 'geo ID')
      if (!geo.length) throw new CliError('--geo is empty')
      const language = ids(o.language, 'language ID')[0]
      const ideasFor = async (site: string): Promise<Idea[]> => {
        const res = await call('generateKeywordIdeas', {
          language: `languageConstants/${language}`,
          geoTargetConstants: geo.map(g => `geoTargetConstants/${g}`),
          keywordPlanNetwork: 'GOOGLE_SEARCH',
          includeAdultKeywords: false,
          pageSize: 10000,
          siteSeed: { site },
        }, cid)
        return (res.results ?? []).map((r: any) => ({
          keyword: String(r.text ?? ''),
          avgMonthlySearches: Number(r.keywordIdeaMetrics?.avgMonthlySearches ?? 0),
          competition: r.keywordIdeaMetrics?.competition ?? 'UNSPECIFIED',
          lowTopOfPageBid: micros(r.keywordIdeaMetrics?.lowTopOfPageBidMicros),
          highTopOfPageBid: micros(r.keywordIdeaMetrics?.highTopOfPageBidMicros),
        }))
      }
      // One site after the other: the Keyword Planner has a low request rate limit.
      const bySite: Array<{ site: string; ideas: Idea[] }> = []
      for (const site of sites) bySite.push({ site, ideas: await ideasFor(site) })
      const ownIdeas = own ? await ideasFor(own) : undefined
      const [keywords, { negatives, lists }, campaigns] = await Promise.all([adGroupKeywords(undefined, cid), negativeState(cid), listCampaigns(cid)])

      const merged = mergeCompetitorIdeas(bySite, { own: ownIdeas, minSearches: Number(o.minSearches) || 0 }).slice(0, Number(o.top) || 200)
      const flags = accountFlags(merged, keywords, negatives, lists, campaigns)
      out({
        sites: bySite.map(s => ({ site: s.site, ideas: s.ideas.length })),
        ...(own ? { own: { site: own, ideas: ownIdeas!.length } } : {}),
        ideas: merged.map(i => ({ ...i, ...flags.get(i.keyword) })),
        warnings: bySite.filter(s => !s.ideas.length).map(s =>
          `${s.site} gave no ideas: check that it is a real, live competitor website (copy the domains from Auction insights in the Google Ads UI).`),
        note: 'Ideas from the competitors\' websites, not their bids. brandOf = a competitor name: a negative candidate. ' +
          'Check every candidate against what the business offers before proposing add-keyword.',
      })
    })
}

/**
 * inAccount / blockedIn against every campaign that is not removed: a paused account is planned
 * for its restart, so its keywords and negatives count. inAccountServing says whether the
 * keyword serves now.
 */
function accountFlags(ideas: Array<{ keyword: string; avgMonthlySearches: number; competition: string; lowTopOfPageBid: number; highTopOfPageBid: number }>,
  keywords: AdGroupKeyword[], negatives: Parameters<typeof annotateIdeas>[2], lists: Parameters<typeof annotateIdeas>[3], campaigns: CampaignState[]) {
  const live = new Set(campaigns.map(c => c.id))
  const own = keywords.filter(k => live.has(k.campaignId))
  const camps = campaigns.map(c => ({ id: c.id, name: c.status === 'ENABLED' ? c.name : `${c.name} (${c.status.toLowerCase()})` }))
  const all = annotateIdeas(ideas, own, negatives, lists, camps, ideas.length) as any[]
  const serving = new Set((annotateIdeas(ideas, own.filter(k => k.serving), negatives, lists, [], ideas.length) as any[]).filter(a => a.inAccount).map(a => a.keyword))
  return new Map(all.map(a => [a.keyword, { inAccount: a.inAccount, inAccountServing: serving.has(a.keyword), blockedIn: a.blockedIn }]))
}

const LANGUAGES: Record<string, string> = { hu: '1024', en: '1000', de: '1001', sk: '1033', ro: '1032', fr: '1002', es: '1003', it: '1004', pl: '1030', cs: '1021' }

/** "1007633" stays; "Budapest" is looked up (exact name, accents ignored); an unclear name is refused with the candidates. */
async function resolveGeo(values: string[], country: string | undefined, cid: string | undefined): Promise<Array<{ id: string; name: string }>> {
  const out: Array<{ id: string; name: string }> = []
  const known = await geoByIds(values.filter(v => /^\d+$/.test(v)), cid)
  for (const v of values) {
    if (/^\d+$/.test(v)) {
      if (!known[v]) throw new CliError(`Geo target ${v} not found (see: google-ads geo-search <name>)`)
      out.push({ id: v, name: known[v].canonicalName }); continue
    }
    const found = await geoSearch(v, country, cid)
    const exact = found.filter(g => plain(g.name) === plain(v))
    if (exact.length !== 1) {
      const list = (exact.length ? exact : found).slice(0, 8).map(g => `${g.id} ${g.canonicalName} (${g.type})`).join('; ')
      throw new CliError(`Location "${v}" is ${exact.length ? 'ambiguous' : 'not found'}${list ? `: ${list}` : ''}. Give the ID, or add --country.`)
    }
    out.push({ id: exact[0].id, name: exact[0].canonicalName })
  }
  return out
}

export function registerKeywordPlan(program: Command): void {
  program.command('keyword-plan').description(`Universal keyword planner: every Keyword Planner source in one run, for any business.

Read-only (it changes nothing). Give any mix of sources:
  --seed      words that describe what you sell (any number; sent 20 at a time)
  --url       one page of your site (e.g. a service page)
  --site      your whole domain
  --competitor competitors' domains (copy them from Auction insights in the Google Ads UI)
The ideas are merged (one row per keyword, every source kept), filtered (--min-searches, --exclude
words, the rules file's alwaysNegative), flagged (inAccount, blockedIn, brandOf a competitor) and
grouped into themes: each seed is a theme, the rest go to the word with the most searches. One
theme is one ad group candidate; then follow knowledge/playbook/keyword-planning.md (exact first,
no close-variant copies) and write a create-campaign spec, checked with check-spec.

Prices: avgCpc is the Keyword Planner's average CPC; low/highTopOfPageBid the 20th/80th percentile
of top-of-page bids. planCpc = avgCpc, else the middle of the range. With --daily-budget it shows
how many clicks a day the budget buys at the themes' planning CPC: on a small budget pick themes
whose clicks per day is not far below 3-5, or the campaign learns nothing.

OUTPUT: { geo, language, sources: [{ source, ideas }], themes: [{ theme, keywords, monthlySearches,
  planCpc, clicksPerDay, ideas: [{ keyword, avgMonthlySearches, competition, competitionIndex, avgCpc,
  lowTopOfPageBid, highTopOfPageBid, planCpc, season: { peak, low, last3VsYear }, sources, inAccount,
  inAccountServing, blockedIn (paused campaigns too: planned for a restart), brandOf, onTopic }] }],
  gaps (with --competitor): [{ keyword, avgMonthlySearches, planCpc, competitors, onOwnSite }],
  offTopic: { count, words }, excluded: [{ keyword, reason }], warnings }

Competitor site seeds bring the competitor's whole site (its blog, other trades, real estate...).
onTopic says whether an idea shares a stem with a seed word; --no-off-topic drops the rest. gaps
is the short list to read first: on topic, from a competitor, not a competitor's name, and the
account neither has it nor blocks it. Finding competitors: Auction insights in the Google Ads UI,
or the advertisers on a Google search for your main keyword (do not click their ads).

EXAMPLES:
  google-ads keyword-plan --seed "sittszállítás,törmelék elszállítás" --site sittfutar.hu --geo Budapest --language hu --daily-budget 2000
  google-ads keyword-plan --seed "plumber,drain cleaning" --competitor rival.com --geo 1023191 --language en --exclude jobs,salary`)
    .option('--seed <keywords>', 'comma-separated seed keywords')
    .option('--url <url>', 'one page to take ideas from')
    .option('--site <domain>', 'your own domain (the whole site)')
    .option('--competitor <domains>', `comma-separated competitor domains (at most ${MAX_SITES})`)
    .requiredOption('--geo <ids-or-names>', 'locations: geo target IDs or exact names, e.g. "Budapest" or 1007633,20429')
    .option('--country <code>', 'narrows location names to a country, e.g. HU')
    .requiredOption('--language <id-or-code>', `language constant ID or code (${Object.keys(LANGUAGES).join(', ')})`)
    .option('--min-searches <n>', 'leave out ideas with fewer average monthly searches', '10')
    .option('--exclude <words>', 'comma-separated words: ideas containing one go to "excluded" (e.g. jobs, free)')
    .option('--daily-budget <amount>', 'daily budget in the account currency: clicks a day per theme')
    .option('--max-themes <n>', 'at most this many themes besides the seeds and "other"', '15')
    .option('--top <n>', 'at most this many ideas per theme', '30')
    .option('--rules <file>', 'rules JSON (its alwaysNegative words are excluded too)')
    .option('--no-off-topic', 'drop the ideas that share no stem with a seed word (needs --seed)')
    .option('--customer-id <id>', 'account ID (no dashes); default GOOGLE_ADS_CUSTOMER_ID')
    .option('--json', 'JSON output (always on, accepted for clarity)')
    .action(async (_, cmd) => {
      const o = cmd.opts()
      const cid = cidOf(cmd)
      const list = (v: unknown) => String(v ?? '').split(',').map(s => s.trim()).filter(Boolean)
      const seeds = [...new Set(list(o.seed))]
      const competitors = [...new Set(list(o.competitor).map(normalizeSite))]
      const own = o.site ? normalizeSite(o.site) : undefined
      if (!seeds.length && !o.url && !own && !competitors.length) throw new CliError('Give at least one source: --seed, --url, --site or --competitor')
      if (o.offTopic === false && !seeds.length) throw new CliError('--no-off-topic needs --seed: the seed words define the topic')
      if (competitors.length > MAX_SITES) throw new CliError(`At most ${MAX_SITES} competitors per run, got ${competitors.length}`)
      if (own && competitors.includes(own)) throw new CliError(`${own} is given both as --site and as a competitor`)
      const language = /^\d+$/.test(o.language) ? o.language : LANGUAGES[String(o.language).toLowerCase()]
      if (!language) throw new CliError(`Unknown language "${o.language}": give the constant ID (e.g. 1024) or one of ${Object.keys(LANGUAGES).join(', ')}`)
      const geo = await resolveGeo(list(o.geo), o.country, cid)
      if (!geo.length) throw new CliError('--geo is empty')
      const budget = o.dailyBudget === undefined ? undefined : Number(o.dailyBudget)
      if (budget !== undefined && !(budget > 0)) throw new CliError('--daily-budget must be a positive number')
      const { rules } = loadRules(o.rules)

      const request = async (seed: Record<string, unknown>, source: string): Promise<{ source: string; ideas: PlanIdea[] }> => {
        const res = await call('generateKeywordIdeas', {
          language: `languageConstants/${language}`,
          geoTargetConstants: geo.map(g => `geoTargetConstants/${g.id}`),
          keywordPlanNetwork: 'GOOGLE_SEARCH',
          includeAdultKeywords: false,
          historicalMetricsOptions: { includeAverageCpc: true },
          pageSize: 10000,
          ...seed,
        }, cid)
        return { source, ideas: (res.results ?? []).map((r: any) => toPlanIdea(r, source)) }
      }
      // One request after the other: the Keyword Planner has a low request rate limit.
      const bySource: Array<{ source: string; ideas: PlanIdea[] }> = []
      for (let i = 0; i < seeds.length; i += 20) bySource.push(await request({ keywordSeed: { keywords: seeds.slice(i, i + 20) } }, 'seed'))
      if (o.url) bySource.push(await request({ urlSeed: { url: o.url } }, 'url'))
      if (own) bySource.push(await request({ siteSeed: { site: own } }, `site:${own}`))
      for (const c of competitors) bySource.push(await request({ siteSeed: { site: c } }, `competitor:${c}`))

      const exclude = [...list(o.exclude), ...rules.alwaysNegative]
      const minSearches = Number(o.minSearches) || 0
      const excluded: Array<{ keyword: string; reason: string }> = []
      const kept = mergePlanIdeas(bySource).filter(i => {
        const word = excludedBy(i.keyword, exclude)
        if (word) excluded.push({ keyword: i.keyword, reason: `contains "${word}"` })
        return !word && i.avgMonthlySearches >= minSearches
      })
      const [keywords, { negatives, lists }, campaigns] = await Promise.all([adGroupKeywords(undefined, cid), negativeState(cid), listCampaigns(cid)])
      const flags = accountFlags(kept, keywords, negatives, lists, campaigns)
      const top = Number(o.top) || 30
      // texts that name the service itself: a competitor domain made of them is no brand
      const generic = [...seeds, ...bySource.filter(b => b.source === 'seed' || b.source.startsWith('site:')).flatMap(b => b.ideas.map(i => i.keyword))]
      const places = geo.map(g => g.name.split(',')[0])
      const topic = topicWords(seeds, places)
      const offTopic = new Set(kept.filter(i => onTopic(i.keyword, topic) === false).map(i => i.keyword))
      const planned = o.offTopic === false ? kept.filter(i => !offTopic.has(i.keyword)) : kept
      const themes = themesOf(planned, seeds, { maxThemes: Number(o.maxThemes) || 15, ignore: places })
      const brand = (k: string) => brandHit(k, competitors, generic)
      // Gaps: on topic, a competitor's site produces it, and the account neither has it nor blocks it.
      const gaps = competitors.length
        ? planned.filter(i => i.sources.some(s => s.startsWith('competitor:')) && !offTopic.has(i.keyword) && !brand(i.keyword)
            && !flags.get(i.keyword)?.inAccount && !flags.get(i.keyword)?.blockedIn?.length)
          .sort((a, b) => b.avgMonthlySearches - a.avgMonthlySearches || a.keyword.localeCompare(b.keyword))
          .slice(0, top)
          .map(i => ({ keyword: i.keyword, avgMonthlySearches: i.avgMonthlySearches, planCpc: planCpc(i),
            competitors: i.sources.filter(s => s.startsWith('competitor:')).map(s => s.slice('competitor:'.length)),
            onOwnSite: own ? i.sources.includes(`site:${own}`) : null }))
        : undefined
      // Sources that gave nothing are a sign of a wrong domain or URL, not of "no demand".
      const warnings = bySource.filter(s => !s.ideas.length).map(s => `${s.source} gave no ideas: check that it is a real, live website or a real word.`)
      out({
        geo, language,
        sources: bySource.reduce<Array<{ source: string; ideas: number }>>((acc, s) => {
          const seen = acc.find(a => a.source === s.source)
          if (seen) seen.ideas += s.ideas.length; else acc.push({ source: s.source, ideas: s.ideas.length })
          return acc
        }, []),
        themes: [...themes].map(([theme, ideas]) => {
          const est = budget ? budgetEstimate(ideas, budget) : { ...budgetEstimate(ideas, 1), clicksPerDay: undefined }
          return {
            theme, keywords: ideas.length, monthlySearches: est.monthlySearches, planCpc: est.planCpc,
            ...(budget ? { clicksPerDay: est.clicksPerDay } : {}),
            ideas: ideas.slice(0, top).map(({ monthly, ...i }) => ({
              ...i, planCpc: planCpc(i), season: seasonality(monthly), ...flags.get(i.keyword), brandOf: brand(i.keyword),
              onTopic: onTopic(i.keyword, topic),
            })),
          }
        }),
        ...(gaps ? { gaps } : {}),
        offTopic: { count: offTopic.size, words: topic, ...(o.offTopic === false ? { dropped: true } : {}) },
        excluded,
        warnings,
        note: 'Keyword Planner estimates, not auction results. brandOf = a competitor name: a negative candidate. ' +
          'onTopic = shares a stem with a seed word; gaps = on-topic competitor ideas the account neither has nor blocks. ' +
          'Choose by intent and by what the business offers; exact match first (knowledge/playbook/keyword-planning.md).',
      })
    })
}
