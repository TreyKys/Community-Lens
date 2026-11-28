// 1X2 pricing for auto-seeded fixture markets.
//
// WHY THIS EXISTS. The daily fixture job creates "[PL] Home vs Away — Match
// Winner" markets with is_locked_odds = false and seed_pool = {}, because
// football-data.org gives us fixtures but no odds. A locked-odds market has no
// odds column — its price IS its seed pool (odds = (total/chosen) / (1+vig)) —
// so a market with an empty seed pool has no price, cannot be locked-odds, and
// therefore cannot go in a Multiplier. That is the whole bug.
//
// WHAT WE ARE AND ARE NOT CLAIMING. We are not sharp on 1X2 and should not
// pretend to be. Sportybet prices these with a real trading desk and a feed we
// do not have. This model exists to produce a *defensible* price rather than a
// constant, so the market can exist at all — not to beat anyone.
//
// Everything below is therefore built to make being wrong survivable rather
// than to make being right likely. Four defences, in order of how much work
// they do:
//
//   1. THE SEED IS TINY (the floor the admin API allows, 1,000). Odds come
//      from seed + real money, so a small seed means the first few real bets
//      move the line hard. If we price Real Madrid at 1.80 and the crowd knows
//      better, the crowd re-prices it after a couple of thousand naira, not
//      after fifty thousand. On a market we cannot price sharply, a small seed
//      is worth more than any amount of modelling.
//   2. PROBABILITIES ARE CLAMPED. No outcome is posted outside [0.10, 0.68],
//      whatever the model says. We do not trust ourselves to post a 1.30
//      favourite.
//   3. STRENGTH IS SHRUNK toward the league average by games played, so an
//      early-season three-game sample cannot produce a confident price.
//   4. THE VIG IS WIDER than hand-priced football (12% vs ~7%). That is the
//      cushion for not being sharp, and it is a real cost: a price-checking
//      user will see we are worse than Sportybet. That trade is deliberate —
//      see the note on AUTO_1X2_VIG below.

const BASE = 'https://api.football-data.org/v4';

/** Shrinkage half-point: at this many games played, strength is halfway
 *  between "league average" and "what this team has actually done". */
const SHRINK_GAMES = 6;

/** Nothing is posted outside this band, whatever the model believes. */
const MIN_PROB = 0.10;
const MAX_PROB = 0.68;

/** Goal ceiling for the Poisson grid. 0..8 covers >99.9% of football. */
const MAX_GOALS = 8;

/** Long-run 1X2 base rates across the top European leagues. Used as the
 *  shrinkage target and as the fallback when standings are unavailable. */
export const BASE_RATES: [number, number, number] = [0.45, 0.26, 0.29];

/** The smallest seed the admin API accepts. Deliberately the floor: see (1). */
export const AUTO_1X2_SEED_TNGN = 1_000;

/** Wider than VIG_DEFAULTS.sports (0.07) because we are not sharp here. It is
 *  not set higher than this on purpose: past ~15% a price-checking user simply
 *  will not play, and an unplayed market protects nobody. The seed size, not
 *  the vig, is the main defence. */
export const AUTO_1X2_VIG = 0.12;

type Row = {
  team: { id: number; name: string; shortName?: string };
  playedGames: number;
  goalsFor: number;
  goalsAgainst: number;
};

export type TeamSplit = { played: number; gf: number; ga: number };

export type LeagueForm = {
  code: string;
  /** League-average goals per game, scored by the home side and by the away side. */
  lgHome: number;
  lgAway: number;
  home: Map<number, TeamSplit>;
  away: Map<number, TeamSplit>;
};

/** Pull the HOME and AWAY standings tables. Both are on the free tier; the
 *  odds endpoint is not, which is the reason this file exists. */
export async function fetchLeagueForm(code: string): Promise<LeagueForm | null> {
  const key = process.env.FOOTBALL_DATA_API_KEY;
  if (!key) return null;

  try {
    const res = await fetch(`${BASE}/competitions/${code}/standings`, {
      headers: { 'X-Auth-Token': key },
      cache: 'no-store',
    });
    if (!res.ok) {
      console.error(`[1x2] standings ${code} HTTP ${res.status}`);
      return null;
    }
    const body = await res.json();
    const tables: any[] = Array.isArray(body?.standings) ? body.standings : [];

    // A league phase can be split into groups; merge every group's table.
    const collect = (type: string): Row[] =>
      tables.filter(t => t?.type === type).flatMap(t => (Array.isArray(t.table) ? t.table : []));

    const homeRows = collect('HOME');
    const awayRows = collect('AWAY');
    if (!homeRows.length || !awayRows.length) return null;

    const home = new Map<number, TeamSplit>();
    const away = new Map<number, TeamSplit>();
    let hGames = 0, hGoals = 0, aGames = 0, aGoals = 0;

    for (const r of homeRows) {
      const id = r?.team?.id;
      const played = Number(r?.playedGames) || 0;
      if (!id || played <= 0) continue;
      home.set(id, { played, gf: Number(r.goalsFor) || 0, ga: Number(r.goalsAgainst) || 0 });
      hGames += played; hGoals += Number(r.goalsFor) || 0;
    }
    for (const r of awayRows) {
      const id = r?.team?.id;
      const played = Number(r?.playedGames) || 0;
      if (!id || played <= 0) continue;
      away.set(id, { played, gf: Number(r.goalsFor) || 0, ga: Number(r.goalsAgainst) || 0 });
      aGames += played; aGoals += Number(r.goalsFor) || 0;
    }

    if (hGames === 0 || aGames === 0) return null;
    return { code, lgHome: hGoals / hGames, lgAway: aGoals / aGames, home, away };
  } catch (err: any) {
    console.error(`[1x2] standings ${code} threw:`, err?.message || err);
    return null;
  }
}

/** Shrink a ratio toward 1 (league average) by how much we have seen. */
function shrink(ratio: number, played: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return 1;
  const w = played / (played + SHRINK_GAMES);
  return 1 + w * (ratio - 1);
}

/**
 * Force probabilities into [MIN_PROB, MAX_PROB] while still summing to 1.
 *
 * The obvious version — clamp each value, then divide by the new sum — does
 * NOT work, and the test for it is the reason this function exists. Clamping
 * [0.92, 0.05, 0.03] gives [0.68, 0.10, 0.10], which sums to 0.88, and
 * renormalising sends the favourite back to 0.77: above the bound we just
 * imposed, i.e. a 1.29 favourite posted by a guard meant to prevent exactly
 * that.
 *
 * Water-filling instead: pin whatever violates a bound AT that bound, share
 * the remaining probability among the entries still free, and repeat until
 * nothing violates. Terminates in at most three passes for three outcomes.
 */
function clampToSimplex(raw: number[]): [number, number, number] {
  const p = raw.slice();
  const pinned = new Array(p.length).fill(false);

  for (let pass = 0; pass < p.length; pass++) {
    const freeIdx = p.map((_, i) => i).filter(i => !pinned[i]);
    if (!freeIdx.length) break;

    const pinnedMass = p.reduce((s, v, i) => s + (pinned[i] ? v : 0), 0);
    const remaining = 1 - pinnedMass;
    const freeMass = freeIdx.reduce((s, i) => s + p[i], 0);

    // Degenerate input (all free mass zero): split what is left evenly.
    for (const i of freeIdx) {
      p[i] = freeMass > 0 ? (p[i] / freeMass) * remaining : remaining / freeIdx.length;
    }

    // Pin exactly ONE entry per pass — the worst offender. Pinning every
    // violator at once is the second way to get this wrong: [0.92, 0.05, 0.03]
    // pins all three in a single pass, leaving 0.68 + 0.10 + 0.10 = 0.88, and
    // there is nothing free left to absorb the missing 0.12.
    let worst = -1, worstBy = 0;
    for (const i of freeIdx) {
      const by = p[i] > MAX_PROB ? p[i] - MAX_PROB
               : p[i] < MIN_PROB ? MIN_PROB - p[i]
               : 0;
      if (by > worstBy) { worstBy = by; worst = i; }
    }
    if (worst < 0) break;                       // everything free is in range
    p[worst] = p[worst] > MAX_PROB ? MAX_PROB : MIN_PROB;
    pinned[worst] = true;
  }

  return [p[0], p[1], p[2]];
}

function poissonPmf(lambda: number, k: number): number {
  let p = Math.exp(-lambda);
  for (let i = 1; i <= k; i++) p = (p * lambda) / i;
  return p;
}

export type Priced = {
  probs: [number, number, number];
  /** Fair decimal odds before vig — for logging and the preview screen. */
  fairOdds: [number, number, number];
  lambdaHome: number;
  lambdaAway: number;
  /** Fewest games either side has played in the relevant split. Low = guessy. */
  sampleGames: number;
  clamped: boolean;
};

/**
 * 1X2 probabilities for a fixture. Returns null when either side is unknown to
 * the standings — a fixture we cannot price is left parimutuel rather than
 * guessed at, which is the correct failure mode.
 */
export function priceOneXTwo(
  league: LeagueForm, homeId: number, awayId: number,
): Priced | null {
  const h = league.home.get(homeId);
  const a = league.away.get(awayId);
  // The defensive splits come from the same tables, read the other way round.
  if (!h || !a || h.played <= 0 || a.played <= 0) return null;

  // Attack and defence as multiples of the league average for that venue.
  // Goals a home side concedes are scored by away sides, so home defence is
  // measured against the league's AWAY scoring rate, and vice versa.
  const homeAttack = shrink((h.gf / h.played) / league.lgHome, h.played);
  const homeDefence = shrink((h.ga / h.played) / league.lgAway, h.played);
  const awayAttack = shrink((a.gf / a.played) / league.lgAway, a.played);
  const awayDefence = shrink((a.ga / a.played) / league.lgHome, a.played);

  const lambdaHome = Math.max(0.15, homeAttack * awayDefence * league.lgHome);
  const lambdaAway = Math.max(0.15, awayAttack * homeDefence * league.lgAway);

  const hp = Array.from({ length: MAX_GOALS + 1 }, (_, k) => poissonPmf(lambdaHome, k));
  const ap = Array.from({ length: MAX_GOALS + 1 }, (_, k) => poissonPmf(lambdaAway, k));

  let pH = 0, pD = 0, pA = 0;
  for (let i = 0; i <= MAX_GOALS; i++) {
    for (let j = 0; j <= MAX_GOALS; j++) {
      const p = hp[i] * ap[j];
      if (i > j) pH += p; else if (i === j) pD += p; else pA += p;
    }
  }
  // The grid truncates a little mass; put it back proportionally.
  const grid = pH + pD + pA;
  if (!(grid > 0)) return null;
  pH /= grid; pD /= grid; pA /= grid;

  const clamped = pH < MIN_PROB || pH > MAX_PROB || pD < MIN_PROB || pD > MAX_PROB
    || pA < MIN_PROB || pA > MAX_PROB;

  const probs = clampToSimplex([pH, pD, pA]);

  return {
    probs,
    fairOdds: [1 / probs[0], 1 / probs[1], 1 / probs[2]],
    lambdaHome, lambdaAway,
    sampleGames: Math.min(h.played, a.played),
    clamped,
  };
}

/**
 * Seed pool for a 1X2 market.
 *
 * Locked-odds pricing is odds = (total / chosen) / (1 + vig), so a seed pool
 * proportional to the probabilities reproduces exactly those probabilities as
 * the opening line, with the vig as the overround on top. Nothing clever here
 * — the cleverness would be a bug, because any deviation means the posted
 * price is not the price we modelled.
 */
export function seedPoolFromProbs(
  probs: [number, number, number], totalSeed = AUTO_1X2_SEED_TNGN,
): [number, number, number] {
  const raw = probs.map(p => p * totalSeed);
  // Whole naira, and never zero — a zero entry would make that outcome's odds
  // infinite until someone backed it.
  const out = raw.map(v => Math.max(1, Math.round(v))) as [number, number, number];
  // Put any rounding drift on the largest entry so the total is exact.
  const drift = totalSeed - (out[0] + out[1] + out[2]);
  const big = out.indexOf(Math.max(...out));
  out[big] = Math.max(1, out[big] + drift);
  return out;
}

/** Posted decimal odds for a seed pool at a given vig — what a player sees
 *  before any real money is on. Mirrors calculateLockedOdds step 7/8. */
export function postedOdds(
  seed: [number, number, number], vig = AUTO_1X2_VIG,
): [number, number, number] {
  const total = seed[0] + seed[1] + seed[2];
  return seed.map(s => (total / s) / (1 + vig)) as [number, number, number];
}
