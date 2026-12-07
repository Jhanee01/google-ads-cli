/**
 * End-to-end through the real commander program with a fake Google Ads API (fetch is mocked):
 * plan → file → apply, and the safety checks around apply.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildProgram, isDenied } from '../src/program.js'
import { resetTokenCache } from '../src/client.js'
import { dateClause, str, id } from '../src/gaql.js'
import { upsertEnv } from '../src/commands/auth.js'

interface Call { url: string; body: any }
let calls: Call[]
let logs: string[]
let dir: string

const CAMPAIGN_ROW = {
  campaign: {
    resourceName: 'customers/111/campaigns/10', id: '10', name: 'Search – City', status: 'ENABLED',
    advertisingChannelType: 'SEARCH', biddingStrategyType: 'TARGET_SPEND',
    geoTargetTypeSetting: { positiveGeoTargetType: 'PRESENCE_OR_INTEREST' },
  },
  campaignBudget: { resourceName: 'customers/111/campaignBudgets/5', amountMicros: '2000000000', explicitlyShared: false },
}

function fakeApi(url: string, body: any): unknown {
  if (url.includes('oauth2')) return { access_token: 'test-access', expires_in: 3600 }
  if (url.endsWith(':searchStream')) {
    const q: string = body.query
    if (q.includes('FROM customer ')) return [{ results: [{ customer: { id: '111', descriptiveName: 'Demo', currencyCode: 'HUF', timeZone: 'Europe/Budapest' } }] }]
    if (q.includes('FROM campaign_criterion') && q.includes("'KEYWORD'")) return [{ results: [] }]
    if (q.includes('FROM campaign ')) return [{ results: [CAMPAIGN_ROW] }]
    if (q.includes('FROM geo_target_constant')) {
      const g = (id: string, name: string, canonicalName: string, targetType: string) => ({ geoTargetConstant: { id, name, canonicalName, targetType, countryCode: 'HU', status: 'ENABLED' } })
      return [{ results: [g('1007633', 'Budapest', 'Budapest,Hungary', 'City'), g('9999', 'Budapest District V', 'Budapest District V,Hungary', 'City District')] }]
    }
    return [{ results: [] }]
  }
  if (url.endsWith(':generateKeywordIdeas')) {
    const site = body.siteSeed?.site
    const idea = (text: string, n: number) => ({ text, keywordIdeaMetrics: { avgMonthlySearches: String(n), competition: 'HIGH', lowTopOfPageBidMicros: '100000000', highTopOfPageBidMicros: '400000000' } })
    if (site === 'rival.hu') return { results: [idea('debris removal', 500), idea('rival prices', 50)] }
    if (site === 'other.hu') return { results: [idea('debris removal', 400), idea('waste bags', 90)] }
    return { results: [idea('waste bags', 90)] }
  }
  if (url.endsWith('googleAds:mutate')) return { mutateOperationResponses: body.mutateOperations.map(() => ({})) }
  if (url.endsWith(':mutate')) return { results: body.operations.map((_: unknown, i: number) => ({ resourceName: `customers/111/x/${i}` })) }
  throw new Error(`unexpected ${url}`)
}

async function run(...argv: string[]): Promise<any> {
  logs = []
  await buildProgram().exitOverride().parseAsync(['node', 'google-ads', ...argv])
  return JSON.parse(logs.join('\n'))
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gads-'))
  Object.assign(process.env, {
    GOOGLE_ADS_CLIENT_ID: 'id', GOOGLE_ADS_CLIENT_SECRET: 'secret', GOOGLE_ADS_REFRESH_TOKEN: 'refresh',
    GOOGLE_ADS_DEVELOPER_TOKEN: 'dev', GOOGLE_ADS_CUSTOMER_ID: '111-000', GOOGLE_ADS_LOGIN_CUSTOMER_ID: '',
    PLANS_DIR: join(dir, 'plans'), AUDIT_LOG: join(dir, 'audit.log.jsonl'), DENY_COMMANDS: '',
  })
  calls = []
  resetTokenCache()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : Object.fromEntries(init.body)
    calls.push({ url, body })
    return new Response(JSON.stringify(fakeApi(url, body)), { status: 200 })
  }))
  vi.spyOn(console, 'log').mockImplementation((s: string) => { logs.push(s) })
})

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

const mutateCalls = () => calls.filter(c => c.url.endsWith(':mutate'))

describe('read commands', () => {
  it('ping returns the account as JSON', async () => {
    expect(await run('ping')).toEqual({ status: 'ok', customerId: '111', descriptiveName: 'Demo', currency: 'HUF', timeZone: 'Europe/Budapest' })
    expect(calls.at(-1)!.url).toContain('/customers/111000/googleAds:searchStream')
  })
  it('campaigns converts micros', async () => {
    const [c] = await run('campaigns')
    expect(c).toMatchObject({ id: '10', dailyBudget: 2000, bidding: 'TARGET_SPEND', locationOption: 'PRESENCE_OR_INTEREST' })
  })
})

describe('suggest', () => {
  it('runs every query and reports findings with playbook pages', async () => {
    const res = await run('suggest', '--days', '7')
    expect(res.rules).toBe('defaults')
    expect(res.findings.map((f: any) => f.rule)).toEqual(['tracking-unverified', 'no-auction'])
    expect(calls.filter(c => c.url.endsWith(':searchStream')).length).toBe(16)
    expect(mutateCalls()).toHaveLength(0)
  })
})

describe('plan → apply', () => {
  it('a write command only validates and writes a plan', async () => {
    const res = await run('set-budget', '--campaign', '10', '--daily', '2500')
    expect(res.status).toBe('planned')
    expect(res.summary[0]).toContain('2000 → 2500')
    const muts = mutateCalls()
    expect(muts).toHaveLength(1)
    expect(muts[0].body.validateOnly).toBe(true)
    expect(existsSync(res.plan)).toBe(true)
  })

  it('apply runs the plan once, then refuses to run it again', async () => {
    const { plan } = await run('add-negative', '--campaign', '10', '--terms', 'free,jobs')
    calls = []
    const res = await run('apply', plan, '--yes')
    expect(res.status).toBe('applied')
    const [m] = mutateCalls()
    expect(m.body.validateOnly).toBeUndefined()
    expect(m.body.operations).toHaveLength(2)
    expect(readFileSync(process.env.AUDIT_LOG!, 'utf8')).toContain('"event":"applied"')
    await expect(run('apply', plan, '--yes')).rejects.toThrow(/already applied/)
  })

  it('refuses an edited plan', async () => {
    const { plan } = await run('set-budget', '--campaign', '10', '--daily', '2500')
    const p = JSON.parse(readFileSync(plan, 'utf8'))
    p.mutations[0].operations[0].update.amountMicros = '90000000000'
    writeFileSync(plan, JSON.stringify(p))
    await expect(run('apply', plan, '--yes')).rejects.toThrow(/hash mismatch/)
  })

  it('refuses an expired plan and a plan for another account', async () => {
    const { plan } = await run('set-bidding', '--campaign', '10', '--strategy', 'max-clicks', '--max-cpc', '400')
    await expect(run('apply', plan, '--yes', '--customer-id', '222')).rejects.toThrow(/for account 111000/)
    const p = JSON.parse(readFileSync(plan, 'utf8'))
    p.expiresAt = '2000-01-01T00:00:00.000Z'
    writeFileSync(plan, JSON.stringify(p))
    await expect(run('apply', plan, '--yes')).rejects.toThrow(/expired/)
  })

  it('refuses to apply without --yes when there is no terminal', async () => {
    const { plan } = await run('set-budget', '--campaign', '10', '--daily', '2500')
    const tty = process.stdin.isTTY
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true })
    try {
      await expect(run('apply', plan)).rejects.toThrow(/without --yes/)
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true })
    }
  })

  it('DENY_COMMANDS=apply blocks the agent from applying', async () => {
    const { plan } = await run('set-budget', '--campaign', '10', '--daily', '2500')
    process.env.DENY_COMMANDS = 'apply'
    await expect(run('apply', plan, '--yes')).rejects.toThrow(/blocked by the deny list/)
    expect(mutateCalls().filter(c => !c.body.validateOnly)).toHaveLength(0)
  })
})

describe('helpers', () => {
  it('deny list matches whole names or a prefix*', () => {
    expect(isDenied('apply', ['apply'])).toBe('apply')
    expect(isDenied('set-budget', ['set-*'])).toBe('set-*')
    expect(isDenied('report', ['rep'])).toBeUndefined()
  })
  it('auth updates only its own .env line', () => {
    expect(upsertEnv('A=1\nGOOGLE_ADS_REFRESH_TOKEN=old\nB=2\n', 'GOOGLE_ADS_REFRESH_TOKEN', 'new')).toBe('A=1\nGOOGLE_ADS_REFRESH_TOKEN=new\nB=2\n')
    expect(upsertEnv('A=1', 'GOOGLE_ADS_REFRESH_TOKEN', 'x')).toBe('A=1\nGOOGLE_ADS_REFRESH_TOKEN=x\n')
  })
  it('GAQL guards', () => {
    expect(dateClause(7)).toBe('segments.date DURING LAST_7_DAYS')
    expect(dateClause(90)).toBe('segments.date DURING LAST_30_DAYS')
    expect(dateClause(1)).toBe('segments.date DURING YESTERDAY')
    expect(str("o'reilly")).toBe("'o\\'reilly'")
    expect(() => id('10 OR 1=1')).toThrow(/numeric/)
  })
})

describe('create-campaign and set-campaign-status', () => {
  const spec = {
    campaigns: [{
      name: 'Search – Moving – City', dailyBudget: 2000, maxCpc: 800, geoIds: ['1007633'], languageIds: ['1000'],
      callouts: ['Open 24/7'], negatives: [{ text: 'jobs' }],
      adGroups: [{ name: 'Moving', keywords: ['moving city'], ad: { finalUrl: 'https://example.com/moving', headlines: ['Moving in the City', 'Fair prices', 'Call now'], descriptions: ['We move your flat.', 'Call us any time.'] } }],
    }],
  }

  it('plans one atomic googleAds:mutate with mutateOperations, validate-only, then applies it', async () => {
    const file = join(dir, 'spec.json')
    writeFileSync(file, JSON.stringify(spec))
    const res = await run('create-campaign', '--spec', file)
    expect(res.status).toBe('planned')
    const validate = mutateCalls()
    expect(validate).toHaveLength(1)
    expect(validate[0].url).toContain('/customers/111000/googleAds:mutate')
    expect(validate[0].body.validateOnly).toBe(true)
    expect(validate[0].body.operations).toBeUndefined()
    expect(validate[0].body.mutateOperations[1].campaignOperation.create.status).toBe('PAUSED')
    await run('apply', res.plan, '--yes')
    expect(mutateCalls().at(-1)!.body.validateOnly).toBeUndefined()
  })

  it('refuses a spec whose campaign name already exists', async () => {
    const file = join(dir, 'spec.json')
    writeFileSync(file, JSON.stringify({ campaigns: [{ ...spec.campaigns[0], name: 'Search – City' }] }))
    await expect(run('create-campaign', '--spec', file)).rejects.toThrow(/already exists/)
    expect(mutateCalls()).toHaveLength(0)
  })

  it('set-campaign-status plans a status change', async () => {
    const res = await run('set-campaign-status', '--campaign', '10', '--pause')
    expect(res.summary[0]).toMatch(/pause campaign "Search – City"/)
    expect(mutateCalls()[0].body.operations[0]).toEqual({ updateMask: 'status', update: { resourceName: 'customers/111/campaigns/10', status: 'PAUSED' } })
  })
})

describe('competitor-keywords', () => {
  it('asks the Keyword Planner per site with a site seed, one after the other, and merges', async () => {
    const res = await run('competitor-keywords', '--site', 'https://rival.hu/x,other.hu', '--own', 'example.hu', '--geo', '1007633', '--language', '1024')
    const seeds = calls.filter(c => c.url.endsWith(':generateKeywordIdeas')).map(c => c.body.siteSeed.site)
    expect(seeds).toEqual(['rival.hu', 'other.hu', 'example.hu'])
    expect(res.ideas.map((i: any) => [i.keyword, i.sites.length, i.onOwnSite, i.brandOf])).toEqual([
      ['debris removal', 2, false, null], ['waste bags', 1, true, null], ['rival prices', 1, false, 'rival.hu'],
    ])
    expect(res.ideas[0]).toMatchObject({ highTopOfPageBid: 400, inAccount: null, blockedIn: [] })
    expect(mutateCalls()).toHaveLength(0)
  })
})

describe('agent memory', () => {
  it('apply writes a note into the agent memory; review-changes waits for full days', async () => {
    process.env.AGENT_MEMORY_DIR = join(dir, 'mem')
    try {
      const { plan } = await run('set-bidding', '--campaign', '10', '--strategy', 'max-clicks', '--max-cpc', '400')
      const res = await run('apply', plan, '--yes')
      expect(res.memory).toMatchObject({ written: true, via: 'file' })
      const notes = readFileSync(join(dir, 'mem', 'memory.md'), 'utf8')
      expect(notes).toMatch(/- \d{4}-\d{2}-\d{2}: Applied set-bidding \(plan .*\): .*Measure it with review-changes from \d{4}-\d{2}-\d{2}\./)
      const review = await run('review-changes')
      expect(review.reviewed).toEqual([])
      expect(review.pending).toHaveLength(1)
      expect(review.pending[0]).toMatchObject({ command: 'set-bidding', readyOn: res.reviewOn })
    } finally {
      process.env.AGENT_MEMORY_DIR = ''
    }
  })

  it('agent-files writes the rules and commands sections', async () => {
    const mem = join(dir, 'mem2')
    mkdirSync(mem)
    const res = await run('agent-files', '--dir', mem)
    expect(res.files.map((f: any) => f.changed)).toEqual([true, true])
    const tools = readFileSync(join(mem, 'tools.md'), 'utf8')
    expect(tools).toContain('`competitor-keywords`')
    expect(tools).toContain('(write a validated plan file; a human applies it)**\n- `add-negative`')
    expect(readFileSync(join(mem, 'agents.md'), 'utf8')).toContain('`wasted-search-terms`')
  })
})

describe('keyword-plan', () => {
  it('resolves a place name, sends seeds 20 at a time with average CPC, merges sources, excludes words and groups themes', async () => {
    const seeds = Array.from({ length: 21 }, (_, i) => `seed${i}`).join(',')
    const res = await run('keyword-plan', '--seed', seeds, '--competitor', 'rival.hu', '--geo', 'Budapest', '--language', 'en',
      '--exclude', 'prices', '--daily-budget', '2000')
    const req = calls.filter(c => c.url.endsWith(':generateKeywordIdeas')).map(c => c.body)
    expect(req.map(b => b.keywordSeed?.keywords.length ?? b.siteSeed.site)).toEqual([20, 1, 'rival.hu'])
    expect(req[0]).toMatchObject({ language: 'languageConstants/1000', geoTargetConstants: ['geoTargetConstants/1007633'], historicalMetricsOptions: { includeAverageCpc: true } })
    expect(res.geo).toEqual([{ id: '1007633', name: 'Budapest,Hungary' }])
    expect(res.sources).toEqual([{ source: 'seed', ideas: 2 }, { source: 'competitor:rival.hu', ideas: 2 }])
    expect(res.excluded).toEqual([{ keyword: 'rival prices', reason: 'contains "prices"' }])
    const all = res.themes.flatMap((t: any) => t.ideas)
    expect(all.find((i: any) => i.keyword === 'debris removal')).toMatchObject({ sources: ['competitor:rival.hu'], planCpc: 250, inAccount: null })
    expect(res.themes[0]).toHaveProperty('clicksPerDay')
    expect(res.offTopic.words.length).toBeGreaterThan(0)
    expect(Array.isArray(res.gaps)).toBe(true)
    for (const g of res.gaps) expect(g.competitors).toEqual(['rival.hu'])
    expect(mutateCalls()).toHaveLength(0)
  })

  it('lists on-topic competitor ideas the account lacks as gaps, and drops off-topic ideas on request', async () => {
    const res = await run('keyword-plan', '--seed', 'debris', '--competitor', 'rival.hu,other.hu', '--geo', '1007633', '--language', 'en', '--no-off-topic')
    expect(res.offTopic).toEqual({ count: 2, words: ['debris'], dropped: true })
    expect(res.gaps).toEqual([{ keyword: 'debris removal', avgMonthlySearches: 500, planCpc: 250, competitors: ['rival.hu', 'other.hu'], onOwnSite: null }])
    const all = res.themes.flatMap((t: any) => t.ideas.map((i: any) => [i.keyword, i.onTopic]))
    expect(all).toEqual([['debris removal', true]])
  })

  it('refuses an unknown language and a run without a source', async () => {
    await expect(run('keyword-plan', '--seed', 'a', '--geo', '1007633', '--language', 'xx')).rejects.toThrow(/Unknown language/)
    await expect(run('keyword-plan', '--geo', '1007633', '--language', 'hu')).rejects.toThrow(/at least one source/)
    await expect(run('keyword-plan', '--site', 'example.hu', '--geo', '1007633', '--language', 'hu', '--no-off-topic')).rejects.toThrow(/needs --seed/)
  })
})

describe('segments', () => {
  it('queries each dimension in an explicit window and says when conversions are not verified', async () => {
    const res = await run('segments', '--by', 'hour,slot', '--days', '60', '--campaign', '10')
    const q = calls.filter(c => c.url.endsWith(':searchStream')).map(c => c.body.query as string).filter(s => s.includes('segments.date BETWEEN'))
    expect(q).toHaveLength(2)
    expect(q[0]).toContain('segments.hour')
    expect(q[1]).toContain('segments.slot')
    expect(q[0]).toContain('campaign.id = 10')
    expect(res.conversionsTrusted).toBe(false)
    expect(res.note).toMatch(/not verified/)
    await expect(run('segments', '--by', 'week')).rejects.toThrow(/--by takes/)
  })
})
