import { NextResponse } from 'next/server';
import { isAdminRequest } from '@/lib/adminAuth';
import { FOOTBALL_LEAGUES, fetchFootballFixtures, selectSeedableFixtures } from '@/lib/oracle';
import {
  fetchLeagueForm, priceOneXTwo, seedPoolFromProbs, postedOdds,
  AUTO_1X2_SEED_TNGN, AUTO_1X2_VIG,
} from '@/lib/footballModel';

export const dynamic = 'force-dynamic';

// GET /api/admin/fixture-odds-preview
//
// Read-only. Shows the 1X2 prices the model WOULD post for the fixtures the
// daily job is about to create, and creates nothing.
//
// This is the whole point of shipping the model behind a flag: a week of
// looking at this screen against Sportybet's board costs nothing and tells us
// whether the prices are sane. Turning AUTO_LOCK_1X2 on before doing that
// would be pricing a market with real money on a model nobody has ever
// eyeballed.
//
// Read it looking for three things:
//   - `clamped: true` — the model wanted to post outside [0.10, 0.68] and was
//     overruled. Common for a big favourite. The posted price is then
//     deliberately worse for us than the model thinks is fair, which is the
//     safe direction, but a lot of clamping means the model is straining.
//   - `sampleGames` under about 5 — early season, the price is mostly the
//     league average wearing a disguise. Fine, but don't read it as insight.
//   - the `posted` odds against a real bookmaker. If we are consistently
//     shorter than Sportybet on favourites, we are handing out money.

export async function GET(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const out: Record<string, any> = {};
  for (const code of FOOTBALL_LEAGUES) {
    const form = await fetchLeagueForm(code);
    if (!form) {
      out[code] = { error: 'no standings (missing API key, or league has no table yet)' };
      continue;
    }

    const all = await fetchFootballFixtures(code);
    const fixtures = selectSeedableFixtures(code, all).slice(0, 4);

    out[code] = {
      leagueAvgGoals: { home: +form.lgHome.toFixed(2), away: +form.lgAway.toFixed(2) },
      fixtures: fixtures.map((m: any) => {
        const home = m.homeTeam?.shortName || m.homeTeam?.name || 'Home';
        const away = m.awayTeam?.shortName || m.awayTeam?.name || 'Away';
        const priced = priceOneXTwo(form, m.homeTeam?.id, m.awayTeam?.id);
        if (!priced) {
          return { fixture: `${home} vs ${away}`, kickoff: m.utcDate, priceable: false,
                   reason: 'one or both sides missing from the standings' };
        }
        const seed = seedPoolFromProbs(priced.probs);
        const posted = postedOdds(seed);
        return {
          fixture: `${home} vs ${away}`,
          kickoff: m.utcDate,
          priceable: true,
          expectedGoals: { home: +priced.lambdaHome.toFixed(2), away: +priced.lambdaAway.toFixed(2) },
          probs: priced.probs.map(p => +(p * 100).toFixed(1)),
          fair: priced.fairOdds.map(o => +o.toFixed(2)),
          posted: posted.map(o => +o.toFixed(2)),
          overround: +(posted.reduce((s, o) => s + 1 / o, 0) * 100).toFixed(1),
          seedPool: seed,
          sampleGames: priced.sampleGames,
          clamped: priced.clamped,
        };
      }),
    };
  }

  return NextResponse.json({
    settings: {
      seedTngn: AUTO_1X2_SEED_TNGN,
      vigPct: AUTO_1X2_VIG,
      autoLockEnabled: process.env.AUTO_LOCK_1X2 === 'true',
    },
    note: 'Preview only — nothing was created. Order is [Home Win, Draw, Away Win].',
    leagues: out,
  }, { headers: { 'Cache-Control': 'no-store' } });
}
