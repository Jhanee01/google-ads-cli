import type { Command } from 'commander'
import { search, micros, round2 } from '../client.js'
import { dateClause } from '../gaql.js'
import { AGE_RANGES } from '../builders.js'
import { adGroupKeywords, adsState, listCampaigns, negativeState } from '../state.js'
import { analyze, loadRules, type SuggestData } from '../suggest.js'
import { cidOf, out, qualityOf } from './read.js'
import { judgeSegments, segmentKey, sumSegments, trustedWindow, type SegmentBy, type SegmentRow } from '../segments.js'
import { conversionsTrusted } from '../review.js'
import { CliError } from '../config.js'
import { id as numericId } from '../gaql.js'

const SEGMENT_FIELD: Record<SegmentBy, string> = { hour: 'segments.hour', day: 'segments.day_of_week', device: 'segments.device', slot: 'segments.slot' }
const camel = (f: string) => f.split('.')[1].replace(/_(\w)/g, (_m, ch) => ch.toUpperCase())

/** Campaign metrics by time block, weekday, device and position in [from, to]; summed into the keys we judge by. */
export async function segmentRows(window: { from: string; to: string }, by: SegmentBy[], cid?: string, campaignId?: string): Promise<SegmentRow[]> {
  const rows: SegmentRow[] = []
  for (const b of by) {
    const res = await search(
      `SELECT campaign.id, ${SEGMENT_FIELD[b]}, metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions
       FROM campaign WHERE campaign.status = 'ENABLED' AND segments.date BETWEEN '${window.from}' AND '${window.to}'${campaignId ? ` AND campaign.id = ${campaignId}` : ''}`,
      cid,
    )
    for (const r of res) {
      const key = segmentKey(b, r.segments?.[camel(SEGMENT_FIELD[b])])
      if (key === null) continue
      rows.push({ campaignId: String(r.campaign?.id), by: b, key, cost: micros(r.metrics?.costMicros), clicks: Number(r.metrics?.clicks ?? 0),
        impressions: Number(r.metrics?.impressions ?? 0), conversions: round2(r.metrics?.conversions) })
    }
  }
  return sumSegments(rows)
}

const AGE_LABEL = Object.fromEntries(Object.entries(AGE_RANGES).map(([k, v]) => [v, k]))
const share = (v: unknown): number | null => (v === undefined || v === null ? null : Number(v))
const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

export function registerSuggest(program: Command): void {
  program.command('segments').description(`Where the cost per click and the cost per conversion come from: each campaign split
by time block (4 hours; an ad schedule has at most 6 periods a day), weekday, device and position
(top of page vs other). Read-only.

Every row has cost, clicks, CPC, CTR, conversion rate, CPA, the conversions it would have at the
campaign's conversion rate (expectedConversions), and a judgement from the minimum-data gate:
not-enough-data | ok | zero-conversions | high-cpa | conversions-not-verified. Act only on
zero-conversions or high-cpa; on a small account most rows say not-enough-data for a long time,
and that is the honest answer (knowledge/playbook/cpc-and-cpa.md). The CPC columns are always usable.

OUTPUT: { window, conversionsTrusted, campaigns: [{ campaignId, campaign, by: { hour|day|device|slot: [rows] } }] }

EXAMPLES:
  google-ads segments
  google-ads segments --by hour,device --days 60 --campaign 123456`)
    .option('--by <list>', 'hour, day, device, slot (comma-separated)', 'hour,day,device,slot')
    .option('--days <n>', 'the last n finished days (7–365)', '90')
    .option('--campaign <id>', 'one campaign only')
    .option('--rules <file>', 'rules JSON (default ./google-ads.rules.json if present)')
    .option('--customer-id <id>', 'account ID (no dashes); default GOOGLE_ADS_CUSTOMER_ID')
    .option('--json', 'JSON output (always on, accepted for clarity)')
    .action(async (_, cmd) => {
      const o = cmd.opts()
      const cid = cidOf(cmd)
      const by = String(o.by).split(',').map(s => s.trim()).filter(Boolean) as SegmentBy[]
      const bad = by.filter(b => !['hour', 'day', 'device', 'slot'].includes(b))
      if (bad.length || !by.length) throw new CliError(`--by takes hour, day, device, slot; got "${o.by}"`)
      const days = Number(o.days)
      if (!Number.isInteger(days) || days < 7 || days > 365) throw new CliError('--days must be 7–365')
      const campaignId = o.campaign ? numericId(o.campaign, 'campaign ID') : undefined
      const { rules } = loadRules(o.rules)
      const day = (offset: number) => isoDay(new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate() - offset))
      const window = { from: day(days), to: day(1) }
      const trusted = conversionsTrusted(rules, window)
      const [campaigns, rows] = await Promise.all([listCampaigns(cid), segmentRows(window, by, cid, campaignId)])
      const ids = [...new Set(rows.map(r => r.campaignId))]
      out({
        window: `${window.from} – ${window.to} (${days} days)`,
        conversionsTrusted: trusted,
        ...(trusted ? {} : { note: 'Conversions in this window are not verified (trackingVerifiedOn / invalidConversionPeriods): judge by CPC and CTR only, or use a shorter --days.' }),
        campaigns: ids.map(id => ({
          campaignId: id,
          campaign: campaigns.find(c => c.id === id)?.name ?? id,
          by: Object.fromEntries(by.map(b => [b, judgeSegments(rows.filter(r => r.campaignId === id && r.by === b), rules)
            .map(({ campaignId: _c, by: _b, ...r }) => ({ ...r, judgement: trusted ? r.judgement : 'conversions-not-verified' }))])),
        })),
      })
    })

  program.command('suggest').description(`Rule-based findings on live data, from the playbook in knowledge/playbook.

Read-only. Each finding has: rule, severity, campaign, title, why (the numbers), playbook (the page
that explains the rule) and, where a change makes sense, "action": the plan command to run.
The agent should read the playbook page and the account's own knowledge base, then decide which
actions to propose to the human. Running an action only creates a plan.

RULES: invalid-conversion-period, measurement-suspect, no-auction, smart-bidding-without-signal,
  rank-lost, budget-limited, presence-or-interest, broad-phrase-share, negative-missing-accent-variant,
  negative-blocks-keyword, always-negative, wasted-search-terms, promote-to-exact, low-quality-score-spend,
  ad-keyword-coverage, single-rsa, ad-pinning, duplicate-ads, ad-assets,
  age-without-conversions, anomaly-serving-stopped, anomaly-cost-spike, anomaly-weekly,
  cpc-cap-missing, cpc-cap-binding, cpc-cap-high, segment-zero-conversions, segment-high-cpa,
  top-slot-overpay, smart-bidding-ready
The cost rules by time block / weekday / device / position read up to segmentDays (90) days, never
before trackingVerifiedOn, and judge a segment only past the minimum-data gate
(knowledge/playbook/cpc-and-cpa.md); with less data they stay silent.
Negatives are matched the way Google matches them (campaign, ad group and attached shared lists;
no close variants; accented ≠ unaccented): see knowledge/playbook/negatives.md.
The anomaly rules always use the last 30 days, whatever --days is: yesterday against the 28 days
before (serving stopped, cost spike), and the last 7 days against the average of the 3 weeks before.
Thresholds and the always-negative words come from google-ads.rules.json (or --rules <file>);
see google-ads.rules.example.json.

EXAMPLES:
  google-ads suggest --days 30
  google-ads suggest --days 14 --rules accounts/acme/google-ads.rules.json`)
    .option('--customer-id <id>', 'account ID (no dashes); default GOOGLE_ADS_CUSTOMER_ID')
    .option('--days <n>', 'period: 7, 14 or 30', '30')
    .option('--rules <file>', 'rules JSON (default ./google-ads.rules.json if present)')
    .option('--json', 'JSON output (always on, accepted for clarity)')
    .action(async (_, cmd) => {
      const o = cmd.opts()
      const cid = cidOf(cmd)
      const days = [7, 14, 30].includes(Number(o.days)) ? Number(o.days) : 30
      const window = dateClause(days)
      const { rules, source } = loadRules(o.rules)
      // The cost rules need verified conversions: no query at all without them.
      const segWindow = trustedWindow(rules, rules.segmentDays) ?? undefined

      const [campaigns, metrics, keywords, terms, existingKeywords, negatives, ages, daily, live] = await Promise.all([
        listCampaigns(cid),
        search(
          `SELECT campaign.id, metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions,
                  metrics.search_impression_share, metrics.search_rank_lost_impression_share, metrics.search_budget_lost_impression_share
           FROM campaign WHERE campaign.status = 'ENABLED' AND ${window}`,
          cid,
        ),
        search(
          `SELECT campaign.id, ad_group.id, ad_group.name, ad_group_criterion.criterion_id, ad_group_criterion.keyword.text,
                  ad_group_criterion.keyword.match_type, ad_group_criterion.status, ad_group_criterion.quality_info.quality_score,
                  ad_group_criterion.quality_info.search_predicted_ctr, ad_group_criterion.quality_info.creative_quality_score,
                  ad_group_criterion.quality_info.post_click_quality_score, metrics.cost_micros, metrics.clicks, metrics.conversions
           FROM keyword_view WHERE campaign.status = 'ENABLED' AND ${window}`,
          cid,
        ),
        search(
          `SELECT search_term_view.search_term, search_term_view.status, campaign.id, ad_group.id, ad_group.name,
                  metrics.cost_micros, metrics.clicks, metrics.conversions
           FROM search_term_view WHERE campaign.status = 'ENABLED' AND ${window}`,
          cid,
        ),
        adGroupKeywords(undefined, cid),
        negativeState(cid),
        search(
          `SELECT campaign.id, ad_group.id, ad_group.name, ad_group_criterion.age_range.type, ad_group_criterion.negative,
                  metrics.cost_micros, metrics.clicks, metrics.conversions
           FROM age_range_view WHERE campaign.status = 'ENABLED' AND ${window}`,
          cid,
        ),
        // Always 30 days, whatever --days is: the anomaly rules compare yesterday and the last week with the weeks before.
        search(
          `SELECT campaign.id, segments.date, metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions
           FROM campaign WHERE campaign.status = 'ENABLED' AND segments.date DURING LAST_30_DAYS`,
          cid,
        ),
        adsState(cid),
      ])
      const segments = segWindow ? await segmentRows(segWindow, ['hour', 'day', 'device', 'slot'], cid) : []

      const m = new Map<string, any>()
      for (const r of metrics) m.set(String(r.campaign?.id), r.metrics ?? {})
      const end = new Date()
      end.setDate(end.getDate() - 1)
      const start = new Date()
      start.setDate(start.getDate() - days)

      const data: SuggestData = {
        windowDays: days,
        windowStart: isoDay(start),
        windowEnd: isoDay(end),
        campaigns: campaigns.filter(c => c.status === 'ENABLED').map(c => {
          const x = m.get(c.id) ?? {}
          return {
            id: c.id, name: c.name, status: c.status, biddingStrategyType: c.biddingStrategyType, geoTargetType: c.geoTargetType,
            cost: micros(x.costMicros), clicks: Number(x.clicks ?? 0), impressions: Number(x.impressions ?? 0),
            conversions: round2(x.conversions), impressionShare: share(x.searchImpressionShare),
            rankLost: share(x.searchRankLostImpressionShare), budgetLost: share(x.searchBudgetLostImpressionShare),
            maxCpc: c.maxCpc,
          }
        }),
        keywords: keywords.map(r => ({
          criterion: `${r.adGroup?.id}~${r.adGroupCriterion?.criterionId}`, text: r.adGroupCriterion?.keyword?.text ?? '',
          match: r.adGroupCriterion?.keyword?.matchType ?? '', status: r.adGroupCriterion?.status ?? '', campaignId: String(r.campaign?.id),
          adGroup: r.adGroup?.name ?? '', cost: micros(r.metrics?.costMicros), clicks: Number(r.metrics?.clicks ?? 0), conversions: round2(r.metrics?.conversions),
          ...qualityOf(r.adGroupCriterion?.qualityInfo),
        })),
        daily: daily.map(r => ({
          campaignId: String(r.campaign?.id), date: r.segments?.date ?? '', cost: micros(r.metrics?.costMicros),
          clicks: Number(r.metrics?.clicks ?? 0), impressions: Number(r.metrics?.impressions ?? 0), conversions: round2(r.metrics?.conversions),
        })),
        searchTerms: terms.map(r => ({
          term: r.searchTermView?.searchTerm ?? '', status: r.searchTermView?.status ?? 'NONE', campaignId: String(r.campaign?.id),
          adGroupId: String(r.adGroup?.id), adGroup: r.adGroup?.name ?? '', cost: micros(r.metrics?.costMicros),
          clicks: Number(r.metrics?.clicks ?? 0), conversions: round2(r.metrics?.conversions),
        })),
        existingKeywords,
        negatives: negatives.negatives,
        negativeLists: negatives.lists,
        segments,
        segmentWindow: segWindow,
        ads: live.ads,
        adAssets: live.assets,
        ages: ages.map(r => ({
          adGroupId: String(r.adGroup?.id), adGroup: r.adGroup?.name ?? '', campaignId: String(r.campaign?.id),
          age: AGE_LABEL[r.adGroupCriterion?.ageRange?.type] ?? String(r.adGroupCriterion?.ageRange?.type),
          excluded: Boolean(r.adGroupCriterion?.negative), cost: micros(r.metrics?.costMicros),
          clicks: Number(r.metrics?.clicks ?? 0), conversions: round2(r.metrics?.conversions),
        })),
      }
      const result = analyze(data, rules)
      out({
        window: `${data.windowStart} – ${data.windowEnd} (${days} days)`,
        rules: source,
        wasteThreshold: result.wasteThreshold,
        costRulesWindow: segWindow ? `${segWindow.from} – ${segWindow.to} (${segWindow.days} days)` : 'not run: needs at least 14 days of verified conversions (trackingVerifiedOn)',
        conversionsTrusted: Object.fromEntries(data.campaigns.map(c => [c.name, result.measurementTrusted[c.id]])),
        findings: result.findings,
        note: 'Findings are candidates, not decisions. Check the playbook page and the account knowledge base; every action only creates a plan.',
      })
    })
}
