import { Command } from 'commander'
import { config, CliError } from './config.js'
import { registerRead } from './commands/read.js'
import { registerWrite } from './commands/write.js'
import { registerAuth } from './commands/auth.js'
import { registerSuggest } from './commands/suggest.js'
import { registerNegatives } from './commands/negatives.js'
import { registerAds } from './commands/ads.js'
import { registerCompetitors, registerKeywordPlan } from './commands/competitors.js'
import { registerMemory } from './commands/memory.js'

/** Exact command names, or a prefix ending in "*" (e.g. "set-*"). */
export function isDenied(command: string, deny: string[]): string | undefined {
  const name = command.toLowerCase()
  return deny.find(d => (d.endsWith('*') ? name.startsWith(d.slice(0, -1)) : name === d))
}

export function buildProgram(): Command {
  const program = new Command()
    .name('google-ads')
    .description(`Agent-friendly CLI for the Google Ads API.

READ commands return JSON and never change anything.
WRITE commands (add-negative, remove-negative, create-negative-list, attach-negative-list, add-keyword, pause-keyword,
set-budget, set-bidding, set-age, set-location, create-campaign, set-campaign-status, set-campaign-assets,
add-ad) only
write a PLAN: the change is validated by the API (validateOnly) and saved to a file. Nothing changes
until a human runs "google-ads apply <plan> --yes". Every apply is appended to an audit log.

FOR AI AGENTS:
  Output is always JSON. Start with "google-ads ping", then "google-ads suggest".
  Judge findings with knowledge/playbook and the account's own knowledge base before proposing.
  Money is in the account currency (micros already converted); ctr 17.02 means 17.02 %.
  Get IDs from "campaigns" and "ad-groups" first; every write command takes IDs.
  After a write command, show the human its "summary" and "warnings" and the plan path. Do not apply.
  Your environment should have DENY_COMMANDS=apply, so apply is refused for you anyway.

QUICK REFERENCE:
  ping            "does it work?"
  campaigns       IDs, bidding, budget, location option
  ad-groups       ad group IDs
  report          campaign spend, clicks, conversions, cost per conversion (--days 1 = yesterday)
  keywords        keyword performance with match type
  search-terms    what people searched (negative candidates)
  negatives       current negative keywords (campaign level)
  negative-lists  shared negative keyword lists, their keywords and campaigns
  ngrams          search terms split into 1-3 word pieces with cost (find one word to exclude)
  ages            performance by age range
  locations       targeted / excluded locations of a campaign
  geo-search      find geo target IDs by name
  ads             live ads by ad group with the ad copy checks (keyword in headline, pins, assets)
  keyword-ideas   Keyword Planner ideas for an area: volume, competition, bid range
  keyword-plan    universal keyword planner: seeds + page + own site + competitors → themes, CPC, seasonality, clicks/day
  competitor-keywords  keywords from competitors' websites (Keyword Planner site seed), gaps vs. the account
  review-changes  measured effect of applied plans: CPC, CTR, conversions, CPA before vs after
  check-spec      check a create-campaign spec (limits + playbook) without uploading anything
  segments        CPC / CPA by time block, weekday, device and position, with the minimum-data gate
  suggest         rule-based findings from the playbook, each with the plan command to run
  add-negative    PLAN  add negative keywords to a campaign or a shared list (--with-accent-variants)
  remove-negative PLAN  remove negative keywords from a campaign
  create-negative-list PLAN  new shared negative keyword list, optionally attached
  attach-negative-list PLAN  attach / detach a shared list
  add-keyword     PLAN  add (exact) keywords, e.g. promoted search terms
  pause-keyword   PLAN  pause / resume keywords
  set-budget      PLAN  daily budget (guarded)
  set-bidding     PLAN  max-conversions (target CPA) | max-clicks (max CPC) | manual-cpc
  set-age         PLAN  exclude / include age ranges, age bid adjustments
  set-location    PLAN  add / exclude / remove locations, presence vs interest
  create-campaign PLAN  new Search campaigns from a JSON spec (created PAUSED); run check-spec first
  add-ad          PLAN  a new RSA in an existing ad group
  set-campaign-status PLAN  start (--enable) or pause (--pause) campaigns
  set-campaign-assets PLAN  link / unlink assets of a campaign, create sitelinks
  note            AGENT FILES  a verified lesson into the agent's notes (memory.md)
  agent-files     AGENT FILES  refresh the generated rules / commands section of agents.md and tools.md
  apply           HUMAN applies a plan (and notes it in the agent's memory when configured)
  auth            HUMAN gets a new refresh token into .env`)
    .option('--deny <commands>', 'extra comma-separated denied commands (added to DENY_COMMANDS)', '')
    .showHelpAfterError()
    .hook('preAction', (root, action) => {
      const extra = String(root.opts().deny ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
      const denied = isDenied(action.name(), [...config.deny, ...extra])
      if (denied) throw new CliError(`Command "${action.name()}" is blocked by the deny list ("${denied}").`)
    })
  registerRead(program)
  registerSuggest(program)
  registerWrite(program)
  registerNegatives(program)
  registerAds(program)
  registerKeywordPlan(program)
  registerCompetitors(program)
  registerMemory(program)
  registerAuth(program)
  return program
}
