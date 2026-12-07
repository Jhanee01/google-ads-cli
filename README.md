# google-ads-cli

[![CI](https://github.com/Jhanee01/google-ads-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/Jhanee01/google-ads-cli/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) [![node >=20](https://img.shields.io/badge/node-%3E%3D20-blue.svg)](package.json)

An agent-friendly command line tool for the Google Ads API. An AI agent (Claude Code, or any
agent that can run shell commands) uses it to read campaign data and to **propose** changes.
Nothing changes in the account until a human approves the exact change.

I built it to run real campaigns for small service businesses with Claude Code: the agent reads
the search terms, finds wasted spend, and drafts the negative keywords, budget, bidding, age and
location changes. I check the plan and apply it.

Three layers, each doing what it is good at:

| Layer | Does | Lives in |
|---|---|---|
| **Rules** | finds the measurable problems on live data, every time, the same way | `google-ads suggest` (`src/suggest.ts`) |
| **Judgement** | weighs the findings against what the business is and what went wrong before | the agent + [`knowledge/`](knowledge/) |
| **Approval** | decides; nothing changes without it | a human running `google-ads apply` |

```
 agent                          google-ads-cli                         Google Ads API
 ─────                          ──────────────                         ──────────────
 "spend is wasted on         →  search-terms --days 7          →       searchStream (read)
  'free' searches"
                             →  add-negative --terms free      →       read current state
                                                                       mutate validateOnly=true
                                writes plans/<id>.json  ←────────────  (checked, nothing changed)
 shows summary + warnings
 to the human
 human: google-ads apply     →  hash / expiry / account check  →       mutate (real)
        plans/<id>.json --yes   audit.log.jsonl ← every run
```

## Why it is built this way

- **Propose, don't act.** Every write command reads the live state, builds the operations, has the
  API check them with `validateOnly`, and writes a plan file with a summary, warnings, the "before"
  state and the exact operations. The agent never needs write access.
- **The approval is enforced in code, not in a prompt.** Give the agent `DENY_COMMANDS=apply` and it
  physically cannot apply. `apply` checks a SHA-256 hash of the operations (an edited plan is
  refused), an expiry (24 h by default; the account may have changed), the account ID, and that the
  plan was not applied before. Without `--yes` it asks in the terminal and refuses when there is none.
- **Guards for the expensive mistakes.** A budget change above `MAX_BUDGET_CHANGE_PCT` (50 %) needs
  `--force`. Removing the last targeted location (which silently means *worldwide*) needs
  `--force`. Excluding every age range is refused. Switching to Maximize conversions with fewer than
  15 conversions in 30 days gets a warning. So do shared budgets, age bid adjustments under Smart
  Bidding (they are ignored), and an uncapped Maximize clicks.
- **Output an agent can use directly.** Always JSON; money in the account currency (no micros);
  CTR in percent; every row carries the IDs the next command needs. The `--help` texts are written
  for agents: when to use the command, the output fields, examples.
- **Small and dependency-light.** Plain REST calls with `fetch` (OAuth2 refresh, GAQL `searchStream`,
  `mutate`), `commander` for the CLI. No client library, no code generation.

## Commands

| Read (JSON, never changes anything) | |
|---|---|
| `ping` | connection and account check |
| `campaigns` | IDs, status, bidding strategy, target CPA / max CPC, daily budget, location option |
| `ad-groups [--campaign]` | ad group IDs |
| `report --days 1\|7\|14\|30` | (`1` = yesterday) cost, clicks, impressions, CTR, avg. CPC, conversions, cost per conversion |
| `keywords --days` | keyword performance with match type, the criterion ID, and Quality Score with its three components |
| `search-terms --days` | what people actually searched (negative keyword candidates) |
| `negatives` | campaign-level negative keywords |
| `negative-lists` | shared negative keyword lists: their keywords and the campaigns they are attached to |
| `ngrams --days 60 [--campaign] [--n 1,2]` | search terms split into 1–3 word pieces with summed cost, clicks, conversions; pieces an existing negative already blocks are hidden |
| `ages --days [--campaign]` | performance by age range, exclusions and bid adjustments |
| `locations --campaign` | targeted / excluded locations and the presence-vs-interest option |
| `geo-search <name> [--country HU]` | geo target IDs by name |
| `ads [--campaign]` | the live responsive search ads by ad group (headlines with pins, Ad Strength, approval) and the assets each campaign shows, with the ad copy checks |
| `keyword-ideas --seed a,b [--url] --geo ids --language id` | Keyword Planner ideas for the area: monthly searches, competition, bid range; `inAccount` (close variants count) and `blockedIn` (a negative would block it) |
| `keyword-plan [--seed a,b] [--url] [--site own.com] [--competitor a.com,b.com] --geo Budapest\|ids --language hu\|id [--daily-budget 2000] [--exclude jobs] [--no-off-topic]` | the universal keyword planner: every Keyword Planner source in one run, merged (each idea keeps its sources), filtered, grouped into themes (one theme = one ad group candidate) with average CPC, bid range, seasonality (peak / low month, last 3 months vs the year) and clicks a day the budget buys; `inAccount`, `blockedIn`, `brandOf` (a competitor's name: a negative candidate), `onTopic` (shares a stem with a seed word: competitor sites bring their whole site, off-topic ideas are noise; `--no-off-topic` drops them); with `--competitor` a `gaps` list: on-topic competitor ideas the account neither has nor blocks |
| `competitor-keywords --site a.com,b.com [--own example.com] --geo ids --language id` | keywords the competitors' websites are about (Keyword Planner site seed): how many competitors produce each, volume, bid range, gaps against your own site. Google does not reveal what others bid on (Auction insights is UI-only); copy the competitor domains from there |
| `segments [--by hour,day,device,slot] [--days 90] [--campaign]` | CPC, CTR, conversion rate and CPA by 4-hour block, weekday, device and position, each row judged by the minimum-data gate ([cpc-and-cpa](knowledge/playbook/cpc-and-cpa.md)) |
| `review-changes [--days 7] [--note]` | the measured effect of every applied plan: the same number of days before and after, for the campaigns it touched; CPC, CTR, conversions, CPA; other changes in the span listed |
| `check-spec --spec file [--offline]` | every check of `create-campaign` without uploading: errors (Google's limits) and warnings (playbook), with keyword–headline coverage per ad group |
| `suggest --days [--rules file]` | rule-based findings from the playbook, each with its reason and the plan command |

| Plan (validated, written to a file, nothing changes) | |
|---|---|
| `add-negative --campaign \| --list --terms a,b --match EXACT [--with-accent-variants]` | negative keywords for a campaign or a shared list; existing and already covered ones are skipped; `--with-accent-variants` adds the unaccented twin of every accented term |
| `remove-negative --campaign --terms a,b [--match BROAD]` | remove campaign negatives, e.g. one that blocks a service the business does offer; without `--match` every match type of the text goes; a term that is not a negative of the campaign is refused |
| `create-negative-list --name --terms --match BROAD [--attach 1,2]` | a new shared negative keyword list, attached in the same atomic call |
| `attach-negative-list --list --campaign 1,2 [--detach]` | attach or detach a shared list |
| `add-keyword --ad-group --terms a,b --match EXACT` | keywords (e.g. promoted search terms); existing ones are skipped |
| `pause-keyword --keyword "…" \| --criterion ag~id [--resume]` | pause or re-enable keywords |
| `set-budget --campaign --daily 2500 [--force]` | daily budget, with the change guard |
| `set-bidding --campaign --strategy max-conversions [--target-cpa 7000]` | bidding goal: conversions |
| `set-bidding --campaign --strategy max-clicks [--max-cpc 400]` | bidding goal: clicks, with a CPC cap |
| `set-bidding --campaign --strategy manual-cpc` | manual CPC bids |
| `set-age --ad-group --exclude 18-24,65+ / --include / --bid-adjust 35-44:+20` | age targeting |
| `set-location --campaign --add / --exclude / --remove <geo IDs> [--presence-only]` | location targeting |
| `set-campaign-status --campaign 123,456 --enable \| --pause \| --remove [--force]` | start, pause or permanently remove whole campaigns (a running one is removed only with `--force`) |
| `set-campaign-assets --campaign 123 [--link ids] [--unlink ids] [--sitelink "Text=https://…"] [--spec assets.json]` | link or unlink existing assets (sitelinks, callouts, call, images…) and create new ones, in one atomic call. `--spec` creates sitelinks with both description lines, callouts and structured snippets (`{ "sitelinks": [{ "text", "url", "description1", "description2" }], "callouts": [], "snippets": [{ "header": "Service catalog", "values": [] }] }`), checked like `create-campaign` assets; `--unlink` the old ones in the same call |
| `create-campaign --spec new-campaigns.json` | new Search campaigns from a JSON spec, created **PAUSED** (see below); run `check-spec` first |
| `add-ad --ad-group 456 --spec ads.json [--pause adIds] [--paused]` | new responsive search ads (one or an array) in an existing ad group; RSA text cannot be edited, so `--pause` pauses the old ads in the same atomic call; limit errors refuse it, playbook warnings go into the plan |

### `create-campaign`: new Search campaigns from a spec

Everything in the spec goes into **one atomic** `googleAds:mutate` call (new resources reference
each other through temporary IDs), so either all of it is created or nothing is:
budget (not shared) → campaign → locations, languages, negatives → ad groups → keywords →
responsive search ads (`"ad"` or `"ads"`, Google recommends 2 per ad group) → call asset link,
sitelinks, callouts, structured snippets.

The campaign is always created **PAUSED**, Google Search only (no search partners, no Display),
with Maximize clicks and a **required** CPC cap, location option PRESENCE, automatic text assets
off. Starting it is a separate plan (`set-campaign-status --enable`).

The command refuses before calling the API when: a campaign with that name exists, `geoIds` is
empty (= the whole world), `maxCpc` is missing, an ad text is too long (headline 30, description
90, path 15, sitelink 25, sitelink description 35, callout 25, snippet value 25 characters, counted
as characters, so accents count once), there are fewer than 3 headlines / 2 descriptions, every
headline position is pinned, a keyword contains a comma or another refused character, a snippet
header is not one of Google's, or a campaign negative would block one of its own keywords
(matched as Google matches negatives).
Identical sitelinks, callouts and snippets are created once and linked to every campaign that uses them.

**`check-spec` runs the same checks without the API**, plus the playbook's recommendations as
warnings ([ad-copy](knowledge/playbook/ad-copy.md), [keyword-planning](knowledge/playbook/keyword-planning.md)):
- keywords not entirely inside one headline, with the coverage per ad group;
- fewer than 10 headlines or 4 descriptions, similar or all-same-length headlines, no number;
- one version pinned to a position, pins on several positions;
- one RSA per ad group, the same ad in two ad groups;
- fewer than 6 sitelinks or sitelinks without descriptions, fewer than 4 callouts, a callout
  repeating a headline, no structured snippet, no call asset;
- close-variant keywords, the same keyword in two campaigns;
- accented negatives without their unaccented twin.

`create-campaign` puts these warnings into the plan.

```json
{
  "campaigns": [{
    "name": "Search – Moving – City",
    "dailyBudget": 2000,
    "maxCpc": 800,
    "geoIds": ["1007633"],
    "languageIds": ["1000"],
    "callAssetId": "123456789",
    "sitelinks": [{ "text": "Prices", "url": "https://example.com/prices" },
                  { "text": "Get a quote", "url": "https://example.com/#contact" }],
    "callouts": ["Open 24/7", "Invoice provided"],
    "snippets": [{ "header": "Service catalog", "values": ["Moving", "Transport", "Waste removal"] }],
    "negatives": [{ "text": "jobs" }, { "text": "free" }, { "text": "truck rental", "match": "PHRASE" }],
    "negativeAccentVariants": true,
    "adGroups": [{
      "name": "Moving – exact",
      "keywords": ["moving city", "moving company city"],
      "ads": [{
        "finalUrl": "https://example.com/moving",
        "path1": "moving",
        "headlines": [{ "text": "Moving in the City", "pin": 1 }, { "text": "Moving City Fast", "pin": 1 }, "Fair, fixed prices", "Call now"],
        "descriptions": ["We move your flat with a van, loading included.", { "text": "Call us any day.", "pin": 2 }]
      }]
    }]
  }]
}
```

Keywords are EXACT unless an ad group sets `"match"`; negatives are BROAD unless they set it.
`"ad"` (one RSA) and `"ads"` (several) can both be used. `"negativeAccentVariants": true` adds the
unaccented twin of every accented negative (Google treats them as two keywords).
Geo IDs come from `geo-search`; language IDs are Google's language constants (English `1000`).
Commas are not allowed in keywords, and Google treats them as word breaks: a PHRASE negative
`"5 ton"` would also block the search `"1,5 ton"`. Use EXACT for such negatives.

| Human | |
|---|---|
| `apply <plan.json> [--yes]` | runs a plan; appends to the audit log |
| `auth` | gets a new refresh token in the browser and saves it into `.env` (never printed) |

| Agent memory (local files only) | |
|---|---|
| `note "<text>"` | one verified lesson into the agent's dated notes (`memory.md`) |
| `agent-files [--dir] [--dry-run]` | rewrites the generated section of the agent's `agents.md` (the suggest rules by area) and `tools.md` (the commands), so the agent's files follow the CLI; text outside the markers is kept |

An agent that runs this CLI on a schedule keeps Markdown files about itself. Set `AGENT_MEMORY_DIR`
(the folder with `agents.md`, `tools.md`, `memory.md`), and optionally `PLANNER_EXE` + `PLANNER_AGENT`
when a planner owns the notes (`<planner> agent memory "<agent>" --add "<note>"`, append-only). Then
`apply` notes every applied plan, `review-changes --note` notes its measured effect once, and a daily
`agent-files` keeps the capability lists current. A note that cannot be written never fails `apply`.

A plan looks like this (shortened):

```json
{
  "status": "planned",
  "plan": "C:\\work\\plans\\20261105T081500-set-location-3fa9c1.json",
  "validated": "api-validate-only",
  "summary": [
    "target Budapest,Hungary (1007633) on campaign \"Search – Services – Budapest\"",
    "exclude Pest County,Hungary (20429) on campaign \"Search – Services – Budapest\"",
    "location option of \"Search – Services – Budapest\": PRESENCE_OR_INTEREST → PRESENCE (only people who are in or regularly in the area)"
  ],
  "warnings": [],
  "expiresAt": "2026-11-06T08:15:00.000Z",
  "next": "A human reviews the summary, then runs: google-ads apply \"…\" --yes"
}
```

## Setup

```bash
git clone https://github.com/Jhanee01/google-ads-cli && cd google-ads-cli
npm install && npm run build
npm link            # makes `google-ads` available everywhere
cp .env.example .env
```

### Credentials

1. **Developer token**: Google Ads → Tools → API Center (a test account token works for test accounts).
2. **OAuth client**: Google Cloud console → APIs & Services → enable *Google Ads API* → Credentials →
   *Create OAuth client ID* → *Desktop app*. Put the ID and secret into `.env`.
3. **Refresh token**: `google-ads auth` opens the consent screen and writes `GOOGLE_ADS_REFRESH_TOKEN`
   into `.env`. If the OAuth app stays in *Testing* status, Google expires the token after 7 days;
   publish the app (an internal or unverified app is fine for your own use) to keep it.
4. `GOOGLE_ADS_CUSTOMER_ID` (no dashes), and `GOOGLE_ADS_LOGIN_CUSTOMER_ID` only if you reach the
   account through a manager account.
5. `google-ads ping`

`.env`, client secret files, plans and the audit log are git-ignored.

## `suggest`: the playbook as rules

`google-ads suggest --days 30` reads the account (campaigns with impression share, keywords,
search terms, negatives, age ranges) and runs the rules from [`knowledge/playbook`](knowledge/playbook/).
Every rule comes from something that actually went wrong on a live account:

| Rule | Fires when | Suggests |
|---|---|---|
| `tracking-unverified` / `invalid-conversion-period` / `measurement-suspect` | no verification date (the default), the window overlaps a period marked broken, or many clicks with zero conversions | verify tracking; conversion-based rules are switched off |
| `no-auction` | zero impressions **and** no impression share data | check billing in the UI (invisible in the API) |
| `smart-bidding-without-signal` | Smart Bidding with < 15 conversions (high if rank loss is high) | `set-bidding --strategy max-clicks --max-cpc …` |
| `rank-lost` / `budget-limited` | lost impression share above the thresholds | assets and relevance / report only, never a budget raise |
| `presence-or-interest` | local business on "presence or interest" | `set-location --presence-only` |
| `broad-phrase-share` | broad + phrase take most of the keyword spend | `pause-keyword` for the biggest wasteful ones |
| `negative-missing-accent-variant` | an accented negative has no unaccented twin (Google treats them as two keywords) and nothing else covers it | `add-negative` with the twins, one per match type |
| `negative-blocks-keyword` | a negative of the campaign, an ad group or an attached list blocks an enabled keyword's own search | narrow or remove the negative |
| `always-negative` | search terms contain words the account never wants | one BROAD `add-negative --with-accent-variants` |
| `wasted-search-terms` | terms above the waste threshold, zero conversions, trusted tracking | review, `add-negative` EXACT for the irrelevant ones |
| `promote-to-exact` | converting terms (or clicked ones, if tracking is unverified) that are no exact keyword yet | `add-keyword --match EXACT` |
| `low-quality-score-spend` | a large share of the keyword spend goes to keywords with Quality Score ≤ 4 | report the weakest component (CTR, ad relevance, landing page) and its fix |
| `anomaly-serving-stopped` / `anomaly-cost-spike` | zero impressions yesterday after a normal week / yesterday's cost ≥ 2x the 28-day daily average | find the cause first (billing, change, search terms) |
| `anomaly-weekly` | last 7 days vs the average of the 3 weeks before: a metric fell ≥ 50 % or rose ≥ 100 % (silent on a quiet baseline) | report and explain, no action |
| `age-without-conversions` | an age range spent without converting while the ad group converts | `set-age --exclude` |

```json
{
  "rule": "smart-bidding-without-signal",
  "severity": "high",
  "campaign": "Search – Services – Budapest",
  "title": "MAXIMIZE_CONVERSIONS with only 0 conversions: Smart Bidding has no signal",
  "why": "Fewer than 15 conversions in 30 days, 90% of impressions lost to rank. Without a signal it lowers bids until the campaign stops serving.",
  "playbook": "knowledge/playbook/bidding.md",
  "action": "google-ads set-bidding --campaign 123 --strategy max-clicks --max-cpc 850"
}
```

Findings are candidates. An action only creates a plan, and the agent is told to read the
playbook page and the account's own pages before proposing it. Conversions are **not trusted until the account's
`trackingVerifiedOn` date is set**: broken tracking can report a few conversions for months and
look fine. Thresholds, the always-negative words and the invalid conversion periods are per account in `google-ads.rules.json`
(see [`google-ads.rules.example.json`](google-ads.rules.example.json)).

## Using it with an agent

- `skills/google-ads/SKILL.md` is a ready Claude Code skill: copy it to `~/.claude/skills/google-ads/`.
  Workflow: `ping` → `suggest` → read the playbook and the account pages → explain → plan → hand over.
- Run the agent with `DENY_COMMANDS=apply` so that `apply` stays the human's job even if it tries.
- [`knowledge/playbook`](knowledge/playbook/) holds the general lessons (measurement, bidding,
  diagnosis, match types, negatives, targeting, assets, approval).
  [`knowledge/account-template`](knowledge/account-template/) is the per-account part you fill in
  and keep private: the business, what it does not offer, broken tracking periods, history.

## Development

```bash
npm test          # vitest: builders, suggest rules, and plan → apply end to end with a fake API
npm run typecheck
npm run dev -- report --days 7
```

The change logic is in `src/builders.ts` and the suggest rules in `src/suggest.ts`, both as pure
functions (data in, operations or findings out), so every rule is unit-tested without the network;
`test/suggest.test.ts` has one scenario per playbook lesson. `test/cli.test.ts` runs the
real command line against a mocked `fetch` and checks the safety properties: validate-only during
planning, single use, hash, expiry, account match, `--yes`, and the deny list.

The API version is `GOOGLE_ADS_API_VERSION` (default `v26`); Google retires versions about a year
after release, so bump it when `ping` reports an unsupported version.

## License

MIT
