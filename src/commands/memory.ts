import type { Command } from 'commander'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { search, micros, round2, resolveCustomerId } from '../client.js'
import { config, CliError } from '../config.js'
import { audit } from '../plan.js'
import { addNote, commandsSection, memoryConfigured, rulesSection, syncAgentFiles } from '../memory.js'
import { compare, conversionsTrusted, reviewNote, reviewWindows, totals, touchedResources, type DayRow } from '../review.js'
import { loadRules, RULE_CATALOG } from '../suggest.js'
import { cidOf, out } from './read.js'

export const PLAN_COMMANDS = new Set([
  'add-negative', 'remove-negative', 'create-negative-list', 'attach-negative-list', 'add-keyword', 'pause-keyword',
  'set-budget', 'set-bidding', 'set-age', 'set-location', 'create-campaign',
  'set-campaign-status', 'set-campaign-assets', 'add-ad',
])
const HUMAN = new Set(['apply', 'auth'])
const LOCAL = new Set(['note', 'agent-files'])

interface AuditEntry { at: string; event: string; planId?: string; command?: string; customerId?: string; summary?: string[]; results?: unknown }

function readAudit(file = config.auditLog): AuditEntry[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line) as AuditEntry] } catch { return [] }
  })
}

const inList = (list: string[]) => list.map(v => `${Number(v)}`).join(', ')

/** The enabled-or-not campaigns behind the resources a plan touched. */
async function campaignsOf(json: string, cid: string): Promise<string[]> {
  const t = touchedResources(json)
  const found = new Set(t.campaigns)
  if (t.adGroups.length) {
    for (const r of await search(`SELECT campaign.id FROM ad_group WHERE ad_group.id IN (${inList(t.adGroups)})`, cid)) found.add(String(r.campaign?.id))
  }
  if (t.budgets.length) {
    for (const r of await search(`SELECT campaign.id FROM campaign WHERE campaign_budget.id IN (${inList(t.budgets)})`, cid)) found.add(String(r.campaign?.id))
  }
  if (t.sharedSets.length) {
    for (const r of await search(`SELECT campaign.id FROM campaign_shared_set WHERE shared_set.id IN (${inList(t.sharedSets)})`, cid)) found.add(String(r.campaign?.id))
  }
  return [...found]
}

export function registerMemory(program: Command): void {
  program.command('note').description(`Write one verified lesson into the agent's notes (memory.md), dated.

Use it at the end of a piece of work when something is worth knowing next time: an error and what
fixed it, a decision of the owner, a measured effect. One or two sentences, at most 500 characters.
Only facts you checked; no guesses. Writes through the planner when PLANNER_EXE and PLANNER_AGENT
are set, otherwise appends to AGENT_MEMORY_DIR/memory.md. It does not touch the Google Ads account.

EXAMPLE:
  google-ads note "The CPC cap of 400 cut the average CPC from 310 to 260 in 7 days; clicks stayed level."`)
    .argument('<text>', 'the note')
    .action((text: string) => {
      if (!memoryConfigured()) throw new CliError('No memory configured: set PLANNER_EXE and PLANNER_AGENT, or AGENT_MEMORY_DIR (see .env.example).')
      const res = addNote(text)
      if (!res.written) throw new CliError(`The note was not written: ${res.error}`)
      out({ status: 'noted', via: res.via, note: res.note })
    })

  program.command('agent-files').description(`Refresh the generated section of the agent's agents.md (the suggest rules, by
area) and tools.md (the commands of this CLI), so the agent's files follow the CLI as it grows.
Run it after updating the CLI, or every morning from the scheduled agent. Only the part between the
google-ads-cli markers is rewritten; the rest of each file is never touched. Local files only.

OUTPUT: { dir, files: [{ file, chars, changed }] }

EXAMPLES:
  google-ads agent-files                       (AGENT_MEMORY_DIR)
  google-ads agent-files --dir "C:\\agents\\ads" --dry-run`)
    .option('--dir <folder>', 'the folder with agents.md and tools.md; default AGENT_MEMORY_DIR')
    .option('--dry-run', 'show what would change, write nothing')
    .action((o: { dir?: string; dryRun?: boolean }) => {
      const dir = o.dir ?? config.agentMemoryDir
      if (!dir) throw new CliError('Give --dir or set AGENT_MEMORY_DIR (the folder with agents.md and tools.md).')
      const commands = program.commands.map(c => ({
        name: c.name(),
        summary: c.description().split('\n')[0].replace(/[.:]$/, ''),
        kind: (HUMAN.has(c.name()) ? 'human' : LOCAL.has(c.name()) ? 'local' : PLAN_COMMANDS.has(c.name()) ? 'plan' : 'read') as 'read' | 'plan' | 'human' | 'local',
      }))
      const files = syncAgentFiles(dir, { 'agents.md': rulesSection(RULE_CATALOG), 'tools.md': commandsSection(commands) }, o.dryRun)
      out({ dir, dryRun: Boolean(o.dryRun), files })
    })

  program.command('review-changes').description(`The measured effect of every applied plan: the same number of full days before
and after the day it was applied, for the campaigns it touched. Read-only on the account.

Answers "did the CPC cap / the negatives / the new ads lower the CPC or the cost per conversion?".
Conversions are used only when tracking was verified for the whole span (google-ads.rules.json:
trackingVerifiedOn, invalidConversionPeriods). Few clicks make any difference noise: such results
say "too few clicks to judge". "overlaps" lists other changes on the same campaigns in the span:
the effect is then shared. With --note every finished review not noted before goes into the
agent's notes (memory.md) once.

OUTPUT: { reviewed: [{ planId, command, appliedAt, summary, campaigns, before, after, change (%),
  conversionsTrusted, lowVolume, overlaps, verdict }], pending: [{ planId, command, readyOn }], notes }

EXAMPLES:
  google-ads review-changes
  google-ads review-changes --days 14 --note`)
    .option('--days <n>', 'days before and after the change', '7')
    .option('--since <n>', 'look at plans applied in the last n days', '60')
    .option('--min-clicks <n>', 'below this many clicks in a window the result is noise', '30')
    .option('--note', 'write each finished, not yet noted review into the agent\'s notes')
    .option('--rules <file>', 'rules JSON (default ./google-ads.rules.json if present)')
    .option('--customer-id <id>', 'account ID (no dashes); default GOOGLE_ADS_CUSTOMER_ID')
    .option('--json', 'JSON output (always on, accepted for clarity)')
    .action(async (_, cmd) => {
      const o = cmd.opts()
      const cid = resolveCustomerId(cidOf(cmd))
      const days = Math.max(1, Math.min(90, Number(o.days) || 7))
      const since = Date.now() - (Number(o.since) || 60) * 86_400_000
      const { rules } = loadRules(o.rules)
      const log = readAudit()
      const noted = new Set(log.filter(e => e.event === 'reviewed').map(e => e.planId))
      const applied = log.filter(e => e.event === 'applied' && e.planId && e.customerId === cid && Date.parse(e.at) >= since)

      const changes: Array<{ planId: string; command: string; appliedAt: string; summary: string[]; campaigns: string[]; w: ReturnType<typeof reviewWindows> }> = []
      for (const e of applied) {
        const file = join(config.plansDir, `${e.planId}.json`)
        const plan = existsSync(file) ? readFileSync(file, 'utf8') : ''
        const campaigns = await campaignsOf(plan + JSON.stringify(e.results ?? ''), cid)
        changes.push({ planId: e.planId!, command: e.command ?? '', appliedAt: e.at, summary: e.summary ?? [], campaigns, w: reviewWindows(new Date(e.at), days) })
      }
      const ready = changes.filter(c => c.w.ready && c.campaigns.length)
      let rows: DayRow[] = []
      if (ready.length) {
        const from = ready.map(c => c.w.before.from).sort()[0]
        const to = ready.map(c => c.w.after.to).sort().at(-1)!
        const all = [...new Set(ready.flatMap(c => c.campaigns))]
        rows = (await search(
          `SELECT campaign.id, segments.date, metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions
           FROM campaign WHERE campaign.id IN (${inList(all)}) AND segments.date BETWEEN '${from}' AND '${to}'`, cid,
        )).map(r => ({
          campaignId: String(r.campaign?.id), date: r.segments?.date ?? '', cost: micros(r.metrics?.costMicros),
          clicks: Number(r.metrics?.clicks ?? 0), impressions: Number(r.metrics?.impressions ?? 0), conversions: round2(r.metrics?.conversions),
        }))
      }
      const minClicks = Number(o.minClicks) || 30
      const reviewed = ready.map(c => {
        const span = { from: c.w.before.from, to: c.w.after.to }
        const cmp = compare(totals(rows, c.campaigns, c.w.before), totals(rows, c.campaigns, c.w.after),
          { trusted: conversionsTrusted(rules, span), minClicks })
        const overlaps = changes
          .filter(x => x.planId !== c.planId && x.campaigns.some(id => c.campaigns.includes(id)))
          .filter(x => { const d = x.appliedAt.slice(0, 10); return d >= span.from && d <= span.to })
          .map(x => `${x.command} ${x.appliedAt.slice(0, 10)}`)
        return { planId: c.planId, command: c.command, appliedAt: c.appliedAt, summary: c.summary, campaigns: c.campaigns,
          before: { ...c.w.before, ...cmp.before }, after: { ...c.w.after, ...cmp.after }, change: cmp.change,
          conversionsTrusted: cmp.conversionsTrusted, lowVolume: cmp.lowVolume, overlaps,
          verdict: cmp.verdict + (overlaps.length ? `; other changes in the span: ${overlaps.join(', ')}` : ''), cmp }
      })
      const notes: unknown[] = []
      if (o.note) {
        if (!memoryConfigured()) throw new CliError('--note needs PLANNER_EXE + PLANNER_AGENT or AGENT_MEMORY_DIR (see .env.example).')
        for (const r of reviewed.filter(r => !noted.has(r.planId))) {
          const res = addNote(reviewNote(r, days, { ...r.cmp, verdict: r.verdict }))
          notes.push({ planId: r.planId, ...res })
          if (res.written) audit({ event: 'reviewed', planId: r.planId, customerId: cid, days, verdict: r.verdict })
        }
      }
      out({
        days,
        reviewed: reviewed.map(({ cmp, ...r }) => ({ ...r, noted: noted.has(r.planId) })),
        pending: changes.filter(c => !c.w.ready).map(c => ({ planId: c.planId, command: c.command, appliedAt: c.appliedAt, readyOn: c.w.readyOn })),
        ...(changes.some(c => !c.campaigns.length) ? { unknown: changes.filter(c => !c.campaigns.length).map(c => c.planId) } : {}),
        ...(o.note ? { notes } : {}),
      })
    })
}
