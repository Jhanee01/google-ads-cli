# Cost per click and cost per conversion

> Rule for the agent: **lower the CPC with the free levers first, and touch bids only past the
> minimum-data gate.** On a small account most "optimisation" advice acts on noise.

Research of December 2026: 15 practitioner videos (Surfside PPC, Aaron Young / Define Digital
Academy, Josiah Roche, Pronto Marketing, The Paid Search Podcast, Hamid Pasha, …), each claim
checked against the Google Ads Help and the API v26 field reference. Sources are at the bottom.

## Order of work

1. **Measurement** ([measurement](measurement.md)). Every CPA rule below needs verified conversions.
2. **Free rank** ([quality-score](quality-score.md), [ad-copy](ad-copy.md), [assets-and-mobile](assets-and-mobile.md)):
   a better Ad Rank lowers the price of the same position. You pay what beats the advertiser below you.
3. **Waste** ([negatives](negatives.md), [match-types](match-types.md)): a cheaper click on a wrong search is still waste.
4. **CPC cap** (Maximize clicks): `cpc-cap-missing`, `cpc-cap-high`, `cpc-cap-binding`.
5. **Segments**: time block, weekday, device, position, only past the gate (`google-ads segments`).
6. **Smart Bidding** only when the signal exists: `smart-bidding-ready` ([bidding](bidding.md)).

Measure every change: `google-ads review-changes` compares the same number of days before and after.

## The minimum-data gate

A segment (time block, weekday, device, position) is judged only when chance is unlikely to explain it:

| Claim | Needs |
|---|---|
| "this segment does not convert" | expected conversions (its clicks × the campaign's conversion rate) **≥ 3** and its cost **≥ 3×** the campaign CPA |
| "this segment converts too expensively" | **≥ 5** conversions in the segment, **≥ 30** in the campaign, CPA ≥ 1.5× the campaign's |
| anything else | `not-enough-data`, which is the honest answer, not a failure |

Why 3: if a segment converts like the rest of the campaign, zero conversions where three were expected
happens about 5 % of the time (Poisson). With fewer expected, zero is normal. This gate is our own
reasoning, not a Google rule; the thresholds are in `google-ads.rules.json`.

The arithmetic for a small budget: 2,000 a day is ~60,000 a month. 30 conversions a month needs a CPA
of 2,000 or less. Until then, segment rules stay mostly silent. Do not lower the gate to make them speak.

## Levers

| Lever | Works under | Rule | Notes |
|---|---|---|---|
| CPC cap | Maximize clicks | `cpc-cap-missing` (no cap → ~4× average CPC), `cpc-cap-high` (budget-limited, average CPC ≥ 85 % of the cap → −15 %), `cpc-cap-binding` (at the cap and ≥ 30 % lost to rank → +20 %, only if the CPA is acceptable) | One step at a time, then 14 days. A too-low cap excludes you from auctions (Help 6268626). There is no simulator for the cap. |
| Ad schedule (4-hour blocks, weekdays) | on/off: every strategy; bid adjustment: Maximize clicks and manual CPC | `segment-zero-conversions`, `segment-high-cpa` | At most 6 periods a day, account time zone. Never judge 168 day×hour cells. For calls: show ads when someone answers. |
| Device | Maximize clicks / manual: −90…+900 %; Maximize conversions: only −100 %; tCPA: target modifier | same | Never cut mobile on CPC alone for a call business; ±20 % per step. |
| Position (top vs other) | lower the cap or bids | `top-slot-overpay`: top CPC ≥ 1.5× other and conversion rate not better | Position 1 is priced against #2. Falling below the organic results can lower the conversion rate. |
| Location bid adjustments | Maximize clicks / manual | report only | Only the most specific location applies; districts rarely pass the gate. |
| Smart Bidding | – | `smart-bidding-ready`: ≥ 30 verified conversions in 30 days, each of the last 4 weeks within ±20 % | Start without a target CPA; CPC rises; 1–2 weaker weeks; no other change for 2–3 weeks. A later target CPA at or above the actual 30-day CPA. |

Smart Bidding ignores schedule, location and demographic bid adjustments. Exclusions and schedule on/off
still apply. Tutorials built on bid adjustments stop applying the day Smart Bidding is switched on.

## Claims to distrust

- "Set the cap at half the average CPC: clicks get 50 % cheaper": an anecdote. Google warns that a too-low cap
  stops the strategy reaching its goal. Practitioners advise against halving bids in one step.
- "Cut mobile by 50 %": dangerous where calls are the conversion and most clicks are mobile.
- "Quality Score 7–10 means ~50 % lower CPC", "sitelinks +10–15 % CTR": numbers Google does not state.
- **Call-only ads**: new call ads can no longer be created since February 2026, and existing ones stop
  serving in February 2027 (Help 6341403). Use call assets on responsive search ads.
- **Broad match without Smart Bidding**: Google says broad needs Smart Bidding. On Maximize clicks it eats the budget.
- Display remarketing, Performance Max, customer lists: need audiences and budgets a small local account does not have.

## Measurement traps behind a "low CPA"

- A `CLICK_TO_CALL` conversion counts a tap on a phone number on mobile, not a call. It inflates the
  conversion rate. Prefer calls from ads (`AD_CALL`) with a minimum call length (Help 6100664).
- Calls from ads need Google forwarding numbers (Hungary is supported, Help 2382961).

## Sources

Videos (the transcripts were read; timestamps in the research note of the account):
- Surfside PPC: [Ep. 9 How do I lower my initial CPC](https://www.youtube.com/watch?v=XRxz2Hy9MOM), [Ep. 21 Optimization strategies for 2026](https://www.youtube.com/watch?v=gR_vMsWMZxA), [12 ways to lower CPC](https://www.youtube.com/watch?v=zzisUVDwgeg)
- Aaron Young: [Local service businesses 2025](https://www.youtube.com/watch?v=DyWrAujWQ8U), [Smart Bidding strategies](https://www.youtube.com/watch?v=PCXzwgch0dU), [Maximise clicks or conversions](https://www.youtube.com/watch?v=bS1294o6EFg), [Cheaper clicks](https://www.youtube.com/watch?v=GHSN1GAT-c8)
- [Josiah Roche: ad schedule](https://www.youtube.com/watch?v=vFFynI65DQE) · [Pronto Marketing: lower CPC](https://www.youtube.com/watch?v=MXTdMNV_ZFg) · [Jim's Digital Marketing: lower CPC](https://www.youtube.com/watch?v=Z0M-LK4iiyk) · [Paid Search Podcast 342](https://www.youtube.com/watch?v=RAewe4sfgMU) · [Hamid Pasha: absolute top](https://www.youtube.com/watch?v=tN3VyGBwBOE)

Google Ads Help (support.google.com/google-ads/answer/…): bid adjustments [2732132](https://support.google.com/google-ads/answer/2732132),
ad schedule [2404244](https://support.google.com/google-ads/answer/2404244) / [6372644](https://support.google.com/google-ads/answer/6372644) / [6372656](https://support.google.com/google-ads/answer/6372656),
Maximize clicks [6268626](https://support.google.com/google-ads/answer/6268626), top metrics [7501826](https://support.google.com/google-ads/answer/7501826),
actual CPC [6297](https://support.google.com/google-ads/answer/6297), target CPA [6268632](https://support.google.com/google-ads/answer/6268632),
Smart Bidding [7065882](https://support.google.com/google-ads/answer/7065882) / [6268633](https://support.google.com/google-ads/answer/6268633),
broad match [2497828](https://support.google.com/google-ads/answer/2497828), call ads [6341403](https://support.google.com/google-ads/answer/6341403),
call assets [2453991](https://support.google.com/google-ads/answer/2453991), calls from ads [6100664](https://support.google.com/google-ads/answer/6100664).
