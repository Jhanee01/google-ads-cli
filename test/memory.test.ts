import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addNote, BEGIN, clipNote, commandsSection, END, NOTE_MAX, replaceSection, rulesSection, syncAgentFiles } from '../src/memory.js'
import { brandOf, mergeCompetitorIdeas, normalizeSite } from '../src/competitors.js'
import { compare, conversionsTrusted, reviewNote, reviewWindows, totals, touchedResources } from '../src/review.js'
import { RULE_CATALOG } from '../src/suggest.js'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gads-mem-'))
  Object.assign(process.env, { AGENT_MEMORY_DIR: dir, PLANNER_EXE: '', PLANNER_AGENT: '' })
})
afterEach(() => { process.env.AGENT_MEMORY_DIR = '' })

describe('agent memory', () => {
  it('clips a note to one line within the limit, at a word', () => {
    expect(clipNote('a  b\n c')).toBe('a b c')
    const long = clipNote('word '.repeat(200))
    expect(long.length).toBeLessThanOrEqual(NOTE_MAX)
    expect(long.endsWith('word…')).toBe(true)
  })

  it('appends dated notes to memory.md when no planner is set', () => {
    writeFileSync(join(dir, 'memory.md'), '# Memory\n\nOld note.')
    const res = addNote('The CPC cap worked.', new Date(2026, 11, 7))
    expect(res).toMatchObject({ written: true, via: 'file' })
    expect(readFileSync(join(dir, 'memory.md'), 'utf8')).toBe('# Memory\n\nOld note.\n- 2026-12-07: The CPC cap worked.\n')
  })

  it('reports a planner that cannot run instead of throwing', () => {
    Object.assign(process.env, { PLANNER_EXE: join(dir, 'missing.exe'), PLANNER_AGENT: 'Ads agent' })
    const res = addNote('x')
    expect(res.written).toBe(false)
    expect(res.error).toMatch(/planner/)
  })

  it('replaces only the marked section', () => {
    const once = replaceSection('# Agent\n\nHand-written.', 'v1')
    expect(once).toBe(`# Agent\n\nHand-written.\n\n${BEGIN}\nv1\n${END}\n`)
    const twice = replaceSection(once + 'Tail.\n', 'v2')
    expect(twice).toBe(`# Agent\n\nHand-written.\n\n${BEGIN}\nv2\n${END}\nTail.\n`)
  })

  it('writes agents.md and tools.md, keeps the rest, and counts a date-only change as no change', () => {
    writeFileSync(join(dir, 'agents.md'), '# Ads agent\n\nOwn text.\n')
    const sections = {
      'agents.md': rulesSection(RULE_CATALOG, new Date(2026, 11, 7)),
      'tools.md': commandsSection([{ name: 'suggest', summary: 'findings', kind: 'read' }, { name: 'apply', summary: 'applies', kind: 'human' }], new Date(2026, 11, 7)),
    }
    const first = syncAgentFiles(dir, sections)
    expect(first.every(f => f.changed)).toBe(true)
    const agents = readFileSync(join(dir, 'agents.md'), 'utf8')
    expect(agents).toContain('Own text.')
    expect(agents).toContain('`low-quality-score-spend`')
    expect(readFileSync(join(dir, 'tools.md'), 'utf8')).toContain('**Human only**\n- `apply`: applies')
    const again = syncAgentFiles(dir, { ...sections, 'agents.md': rulesSection(RULE_CATALOG, new Date(2026, 11, 8)) })
    expect(again.every(f => !f.changed)).toBe(true)
  })

  it('refuses a file that would pass the size limit', () => {
    writeFileSync(join(dir, 'agents.md'), 'x'.repeat(5990))
    expect(() => syncAgentFiles(dir, { 'agents.md': 'more text', 'tools.md': '' })).toThrow(/more than 6000/)
  })
})

describe('competitor keywords', () => {
  it('normalizes domains and refuses anything else', () => {
    expect(normalizeSite('https://www.Rival.hu/arak?x=1')).toBe('www.rival.hu')
    expect(normalizeSite('sittfutár.hu')).toBe('sittfutár.hu')
    expect(() => normalizeSite('not a domain')).toThrow(/Not a domain/)
  })

  it('takes the brand from the domain', () => {
    expect(brandOf('www.tuti-teher.hu')).toBe('tutiteher')
    expect(brandOf('sos.example.co')).toBe('example')
  })

  it('merges sites, flags brands and gaps, sorts by site count then volume', () => {
    const idea = (keyword: string, avgMonthlySearches: number) => ({ keyword, avgMonthlySearches, competition: 'HIGH', lowTopOfPageBid: 100, highTopOfPageBid: 300 })
    const res = mergeCompetitorIdeas([
      { site: 'www.rivalone.hu', ideas: [idea('debris removal', 500), idea('rivalone prices', 90), idea('rare', 5)] },
      { site: 'rivaltwo.hu', ideas: [idea('Debris Removal', 700), idea('waste bags', 200)] },
    ], { own: [idea('waste bags', 200)], minSearches: 10 })
    expect(res.map(r => r.keyword)).toEqual(['debris removal', 'waste bags', 'rivalone prices'])
    expect(res[0]).toMatchObject({ sites: ['www.rivalone.hu', 'rivaltwo.hu'], avgMonthlySearches: 700, onOwnSite: false, brandOf: null })
    expect(res[1].onOwnSite).toBe(true)
    expect(res[2].brandOf).toBe('www.rivalone.hu')
  })

  it('a domain named after the service is no brand when our own site produces that word', () => {
    const idea = (keyword: string) => ({ keyword, avgMonthlySearches: 100, competition: 'HIGH', lowTopOfPageBid: 1, highTopOfPageBid: 2 })
    const res = mergeCompetitorIdeas([{ site: 'sittszallitas.online', ideas: [idea('zsákos sittszállítás')] }], { own: [idea('sittszállítás budapest')] })
    expect(res[0].brandOf).toBeNull()
  })
})

describe('review-changes', () => {
  const rows = [
    ...[1, 2, 3, 4, 5, 6, 7].map(d => ({ campaignId: '10', date: `2026-11-${String(d).padStart(2, '0')}`, cost: 3000, clicks: 10, impressions: 200, conversions: 1 })),
    { campaignId: '10', date: '2026-11-08', cost: 99999, clicks: 1, impressions: 1, conversions: 0 },
    ...[9, 10, 11, 12, 13, 14, 15].map(d => ({ campaignId: '10', date: `2026-11-${String(d).padStart(2, '0')}`, cost: 2500, clicks: 10, impressions: 160, conversions: 1 })),
    { campaignId: '20', date: '2026-11-10', cost: 5000, clicks: 5, impressions: 50, conversions: 0 },
  ]

  it('leaves out the day of the change and waits for full days', () => {
    const w = reviewWindows(new Date(2026, 10, 8, 15), 7, new Date(2026, 10, 16))
    expect(w).toEqual({ before: { from: '2026-11-01', to: '2026-11-07' }, after: { from: '2026-11-09', to: '2026-11-15' }, ready: true, readyOn: '2026-11-16' })
    expect(reviewWindows(new Date(2026, 10, 8), 7, new Date(2026, 10, 15)).ready).toBe(false)
  })

  it('compares CPC, CTR and CPA of the touched campaigns only', () => {
    const before = totals(rows, ['10'], { from: '2026-11-01', to: '2026-11-07' })
    const after = totals(rows, ['10'], { from: '2026-11-09', to: '2026-11-15' })
    expect(before).toMatchObject({ cost: 21000, clicks: 70, cpc: 300, ctr: 5, cpa: 3000 })
    const cmp = compare(before, after, { trusted: true, minClicks: 30 })
    expect(cmp.change).toMatchObject({ cpc: -17, cpa: -17, ctr: 25 })
    expect(cmp.lowVolume).toBe(false)
    expect(cmp.verdict).toBe('CPC 300 → 250 (-17%), CTR 5% → 6.3%, clicks 70 → 70, conversions 7 → 7, CPA 3000 → 2500 (-17%)')
    expect(reviewNote({ command: 'set-bidding', appliedAt: '2026-11-08T10:00:00Z', summary: ['cap 400', 'b'] }, 7, cmp))
      .toMatch(/^Effect of set-bidding applied 2026-11-08 \(cap 400 \+1 more\), 7 days before → after: CPC 300/)
  })

  it('does not use conversions before verified tracking, and flags low volume', () => {
    const span = { from: '2026-11-01', to: '2026-11-15' }
    expect(conversionsTrusted({ trackingVerifiedOn: '2026-11-05', invalidConversionPeriods: [] }, span)).toBe(false)
    expect(conversionsTrusted({ trackingVerifiedOn: '2026-10-01', invalidConversionPeriods: [{ from: '2026-11-10', to: '2026-11-11' }] }, span)).toBe(false)
    expect(conversionsTrusted({ trackingVerifiedOn: '2026-10-01', invalidConversionPeriods: [] }, span)).toBe(true)
    const t = totals(rows, ['20'], span)
    const cmp = compare(t, t, { trusted: false, minClicks: 30 })
    expect(cmp.lowVolume).toBe(true)
    expect(cmp.verdict).toMatch(/^too few clicks to judge.*conversions not used/)
  })

  it('finds the campaigns, ad groups, budgets and lists a plan touched', () => {
    const json = JSON.stringify({ a: 'customers/1/campaigns/10', b: 'customers/1/campaignCriteria/11~2', c: 'customers/1/adGroupCriteria/50~7',
      d: 'customers/1/campaignBudgets/5', e: 'customers/1/sharedCriteria/9~1', f: 'customers/1/adGroupAds/51~3' })
    expect(touchedResources(json)).toEqual({ campaigns: ['10', '11'], adGroups: ['50', '51'], budgets: ['5'], sharedSets: ['9'] })
  })
})
