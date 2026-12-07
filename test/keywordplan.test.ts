import { describe, expect, it } from 'vitest'
import { brandHit, budgetEstimate, excludedBy, mergePlanIdeas, onTopic, planCpc, seasonality, themesOf, toPlanIdea, topicWords, type PlanIdea } from '../src/keywordplan.js'

const idea = (keyword: string, avgMonthlySearches: number, extra: Partial<PlanIdea> = {}): PlanIdea => ({
  keyword, avgMonthlySearches, competition: 'HIGH', competitionIndex: 80, lowTopOfPageBid: 100, highTopOfPageBid: 300,
  avgCpc: null, monthly: [], sources: ['seed'], ...extra,
})

describe('keyword-plan', () => {
  it('reads the REST result: micros, enum months sorted oldest first, average CPC', () => {
    const r = toPlanIdea({
      text: 'debris removal',
      keywordIdeaMetrics: {
        avgMonthlySearches: '590', competition: 'HIGH', competitionIndex: '87', lowTopOfPageBidMicros: '150000000',
        highTopOfPageBidMicros: '600000000', averageCpcMicros: '320500000',
        monthlySearchVolumes: [{ year: '2026', month: 'FEBRUARY', monthlySearches: '480' }, { year: '2026', month: 'JANUARY', monthlySearches: '390' }],
      },
    }, 'seed')
    expect(r).toMatchObject({ avgMonthlySearches: 590, competitionIndex: 87, lowTopOfPageBid: 150, highTopOfPageBid: 600, avgCpc: 320.5 })
    expect(r.monthly).toEqual([{ month: '2026-01', searches: 390 }, { month: '2026-02', searches: 480 }])
  })

  it('merges the same keyword from several sources (accents and case ignored)', () => {
    const res = mergePlanIdeas([
      { source: 'seed', ideas: [idea('Sittszállítás', 500)] },
      { source: 'competitor:rival.hu', ideas: [idea('sittszallitas', 700), idea('konténer', 300)] },
    ])
    expect(res).toHaveLength(2)
    expect(res[0]).toMatchObject({ keyword: 'sittszallitas', avgMonthlySearches: 700, sources: ['seed', 'competitor:rival.hu'] })
  })

  it('seasonality: peak, low and the last 3 months against the year', () => {
    const monthly = ['01', '02', '03', '04', '05', '06'].map((mm, i) => ({ month: `2026-${mm}`, searches: [100, 100, 100, 100, 200, 200][i] }))
    expect(seasonality(monthly)).toEqual({ peak: '2026-05', low: '2026-01', last3VsYear: 25 })
    expect(seasonality(monthly.slice(0, 3))).toBeNull()
  })

  it('themes: seeds first, then the word with the most searches, the place name ignored, the rest "other"', () => {
    const ideas = [idea('sitt elszállítás budapest', 300), idea('zsákos sitt', 200), idea('lomtalanítás budapest', 250),
      idea('lomtalanítás ár', 90), idea('budapest', 5000), idea('xy', 1)]
    const t = themesOf(ideas, ['sitt'], { maxThemes: 5, ignore: ['Budapest'] })
    expect([...t.keys()]).toEqual(['sitt', 'lomtalanitas', 'other'])
    expect(t.get('sitt')!.map(i => i.keyword)).toEqual(['sitt elszállítás budapest', 'zsákos sitt'])
    expect(t.get('other')!.map(i => i.keyword)).toEqual(['budapest', 'xy'])
  })

  it('flags brands and excluded words (whole words, accents ignored)', () => {
    expect(brandHit('tuti teher árak', ['www.tutiteher.hu'])).toBe('www.tutiteher.hu')
    expect(brandHit('teher', ['www.tutiteher.hu'])).toBeNull()
    // a domain named after the service is no brand
    expect(brandHit('zsákos sittszállítás', ['sittszallitas.online'], ['sittszállítás budapest'])).toBeNull()
    expect(brandHit('jocisittszallitas árak', ['sittszallitas.online', 'jocisittszallitas.hu'], ['sittszállítás'])).toBe('jocisittszallitas.hu')
    expect(excludedBy('ingyenes lomtalanítás', ['Ingyenes', 'konténer'])).toBe('Ingyenes')
    expect(excludedBy('konténerház', ['konténer'])).toBeNull()
  })

  it('plans with the average CPC, else the middle of the bid range, and estimates clicks a day', () => {
    expect(planCpc(idea('a', 1, { avgCpc: 250 }))).toBe(250)
    expect(planCpc(idea('a', 1))).toBe(200)
    expect(planCpc(idea('a', 1, { lowTopOfPageBid: 0, highTopOfPageBid: 0 }))).toBeNull()
    const est = budgetEstimate([idea('a', 300, { avgCpc: 100 }), idea('b', 100, { avgCpc: 500 })], 2000)
    expect(est).toEqual({ planCpc: 200, clicksPerDay: 10, monthlySearches: 400 })
  })

  it('on topic: shares a stem with a seed word (inflections, compounds), place names and stop words carry no topic', () => {
    const words = topicWords(['sittszállítás', 'törmelék elszállítás budapest', 'drain cleaning'], ['Budapest'])
    expect(words).toEqual(['sittszallitas', 'tormelek', 'elszallitas', 'drain', 'cleaning'])
    expect(onTopic('építési törmeléket', words)).toBe(true)
    expect(onTopic('betontörmelék elszállítása', words)).toBe(true)
    expect(onTopic('zsákos sitt szállítás', words)).toBe(true)
    expect(onTopic('zsákos vakolat', words)).toBe(false)
    expect(onTopic('drains unblocked', words)).toBe(true)
    expect(onTopic('ingatlan budapest', words)).toBe(false)
    expect(onTopic('csempe árak', [])).toBeNull()
  })
})
