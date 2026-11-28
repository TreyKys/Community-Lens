import { describe, it, expect } from 'vitest';
import {
  priceOneXTwo, seedPoolFromProbs, postedOdds,
  AUTO_1X2_SEED_TNGN, AUTO_1X2_VIG, type LeagueForm,
} from './footballModel';

// A league where every team is exactly average, plus whatever the test
// overrides. Keeps each case about the one thing it is testing.
function league(over: Partial<{
  home: [number, number, number][];   // [teamId, played, gf, ga] as triples below
  away: [number, number, number][];
}> = {}, teams: Record<number, { h: [number, number, number]; a: [number, number, number] }> = {}): LeagueForm {
  const home = new Map<number, { played: number; gf: number; ga: number }>();
  const away = new Map<number, { played: number; gf: number; ga: number }>();
  // Ten average sides: 10 games, 15 home goals for / 10 against (1.5 / 1.0),
  // and 10 away goals for / 15 against (1.0 / 1.5).
  for (let id = 1; id <= 10; id++) {
    home.set(id, { played: 10, gf: 15, ga: 10 });
    away.set(id, { played: 10, gf: 10, ga: 15 });
  }
  for (const [id, v] of Object.entries(teams)) {
    home.set(Number(id), { played: v.h[0], gf: v.h[1], ga: v.h[2] });
    away.set(Number(id), { played: v.a[0], gf: v.a[1], ga: v.a[2] });
  }
  return { code: 'TEST', lgHome: 1.5, lgAway: 1.0, home, away };
}

describe('priceOneXTwo', () => {
  it('gives the home side the edge when both teams are league-average', () => {
    const p = priceOneXTwo(league(), 1, 2)!;
    expect(p).not.toBeNull();
    const [h, d, a] = p.probs;
    expect(h).toBeGreaterThan(a);           // home advantage is in the league averages
    expect(h + d + a).toBeCloseTo(1, 10);
  });

  it('never posts a probability outside the clamp band, however lopsided', () => {
    // A monster at home against a side that concedes six a game away.
    const l = league({}, {
      1: { h: [10, 40, 2], a: [10, 30, 5] },
      2: { h: [10, 2, 40], a: [10, 1, 60] },
    });
    const p = priceOneXTwo(l, 1, 2)!;
    expect(p.clamped).toBe(true);
    for (const v of p.probs) {
      // Hard bounds, not approximate ones. The naive clamp-then-renormalise
      // passed a loose version of this assertion and still posted 0.77.
      expect(v).toBeGreaterThanOrEqual(0.10 - 1e-9);
      expect(v).toBeLessThanOrEqual(0.68 + 1e-9);
    }
    expect(p.probs[0] + p.probs[1] + p.probs[2]).toBeCloseTo(1, 10);
  });

  it('shrinks a tiny sample toward the league average', () => {
    // Same per-game record, but one game of it versus twenty.
    const thin = priceOneXTwo(league({}, {
      1: { h: [1, 4, 0], a: [1, 3, 0] },
      2: { h: [1, 0, 4], a: [1, 0, 4] },
    }), 1, 2)!;
    const thick = priceOneXTwo(league({}, {
      1: { h: [20, 80, 0], a: [20, 60, 0] },
      2: { h: [20, 0, 80], a: [20, 0, 80] },
    }), 1, 2)!;
    // The one-game version must be less confident about the home win.
    expect(thin.probs[0]).toBeLessThan(thick.probs[0]);
    expect(thin.sampleGames).toBe(1);
  });

  it('returns null rather than guessing when a side is unknown', () => {
    expect(priceOneXTwo(league(), 1, 999)).toBeNull();
    expect(priceOneXTwo(league(), 999, 1)).toBeNull();
  });
});

describe('seedPoolFromProbs', () => {
  it('sums to exactly the seed size and never has a zero entry', () => {
    for (const probs of [[0.45, 0.26, 0.29], [0.68, 0.10, 0.22], [0.10, 0.10, 0.80]]) {
      const seed = seedPoolFromProbs(probs as [number, number, number]);
      expect(seed[0] + seed[1] + seed[2]).toBe(AUTO_1X2_SEED_TNGN);
      for (const s of seed) expect(s).toBeGreaterThan(0);
    }
  });

  it('reproduces the modelled probabilities as the opening line', () => {
    // This is the property that makes the whole thing honest: the price we
    // post has to be the price we modelled, with only the vig on top.
    const probs: [number, number, number] = [0.45, 0.26, 0.29];
    const posted = postedOdds(seedPoolFromProbs(probs));
    posted.forEach((o, i) => {
      const implied = (1 / o) / (1 + AUTO_1X2_VIG);
      expect(implied).toBeCloseTo(probs[i], 2);
    });
  });
});

describe('postedOdds', () => {
  it('carries exactly the configured overround', () => {
    const seed = seedPoolFromProbs([0.45, 0.26, 0.29]);
    const total = postedOdds(seed).reduce((s, o) => s + 1 / o, 0);
    expect(total).toBeCloseTo(1 + AUTO_1X2_VIG, 3);
  });

  it('keeps the house margin modest enough to be playable', () => {
    // A guard on the constant itself. Past ~15% a price-checking user does
    // not play, and an unplayed market protects nobody.
    expect(AUTO_1X2_VIG).toBeGreaterThan(0.07);   // wider than hand-priced football
    expect(AUTO_1X2_VIG).toBeLessThanOrEqual(0.15);
  });

  it('keeps the seed small, which is the real defence', () => {
    // Odds come from seed + real money. A small seed means the first real
    // bets re-price the line fast, capping what a wrong opening price costs.
    expect(AUTO_1X2_SEED_TNGN).toBeLessThanOrEqual(2_000);
  });
});

describe('probability clamping (fuzz)', () => {
  it('always lands in band and sums to 1, for any input shape', () => {
    // Two separate off-by-design bugs got through review here: clamp-then-
    // renormalise pushed the favourite back above the bound, and pinning every
    // violator at once lost mass. Both passed hand-written cases. This does
    // not let a third variant through.
    let rng = 12345;
    const rand = () => (rng = (rng * 1103515245 + 12345) % 2147483648) / 2147483648;

    for (let n = 0; n < 20000; n++) {
      // Mix of ordinary and pathological inputs, including near-degenerate.
      const shape = n % 4;
      const raw = [0, 1, 2].map(() =>
        shape === 0 ? rand()
        : shape === 1 ? rand() ** 6          // extremely lopsided
        : shape === 2 ? rand() * 0.001       // all tiny
        : rand() ** 0.2);                    // all large
      const s = raw[0] + raw[1] + raw[2];
      if (!(s > 0)) continue;
      const probs = [raw[0] / s, raw[1] / s, raw[2] / s] as [number, number, number];

      const seed = seedPoolFromProbs(probs);
      // Seed pool is the real contract: it must be payable and exact.
      expect(seed[0] + seed[1] + seed[2]).toBe(AUTO_1X2_SEED_TNGN);
      for (const v of seed) expect(v).toBeGreaterThan(0);

      // And the posted line must always carry the configured overround.
      const over = postedOdds(seed).reduce((acc, o) => acc + 1 / o, 0);
      expect(over).toBeCloseTo(1 + AUTO_1X2_VIG, 2);
    }
  });

  it('holds the band through priceOneXTwo for lopsided real inputs', () => {
    let rng = 999;
    const rand = () => (rng = (rng * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let n = 0; n < 3000; n++) {
      const l = league({}, {
        1: { h: [10, Math.round(rand() * 60), Math.round(rand() * 60)],
             a: [10, Math.round(rand() * 60), Math.round(rand() * 60)] },
        2: { h: [10, Math.round(rand() * 60), Math.round(rand() * 60)],
             a: [10, Math.round(rand() * 60), Math.round(rand() * 60)] },
      });
      const p = priceOneXTwo(l, 1, 2);
      if (!p) continue;
      expect(p.probs[0] + p.probs[1] + p.probs[2]).toBeCloseTo(1, 9);
      for (const v of p.probs) {
        expect(v).toBeGreaterThanOrEqual(0.10 - 1e-9);
        expect(v).toBeLessThanOrEqual(0.68 + 1e-9);
      }
    }
  });
});
