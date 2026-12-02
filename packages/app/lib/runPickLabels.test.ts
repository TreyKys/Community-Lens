import { describe, it, expect } from 'vitest';
import { pickLabels } from './runPickLabels';

describe('pickLabels', () => {
  it('labels a mixed card Home / Draw / Away', () => {
    const L = pickLabels('mixed');
    expect(L.long).toEqual({ W: 'Home', D: 'Draw', L: 'Away' });
    expect(L.short).toEqual({ W: 'H', D: 'D', L: 'A' });
  });

  it('labels a single-team card Win / Draw / Loss', () => {
    const L = pickLabels('single_team');
    expect(L.long).toEqual({ W: 'Win', D: 'Draw', L: 'Loss' });
    expect(L.short).toEqual({ W: 'W', D: 'D', L: 'L' });
  });

  it('defaults to mixed, matching the admin API default for kind', () => {
    // A card arriving without a kind is treated as mixed everywhere else, so
    // falling back to Win/Draw/Loss here would relabel real cards wrongly.
    for (const k of [undefined, null, '', 'something-else']) {
      expect(pickLabels(k as any).long.W).toBe('Home');
    }
  });

  it('never changes the stored keys', () => {
    // The whole point: presentation only. run_entry_picks.pick,
    // run_legs.result and odds_w/d/l stay W/D/L, so nothing here can
    // reinterpret an entry that is already placed.
    for (const kind of ['mixed', 'single_team']) {
      expect(Object.keys(pickLabels(kind).long).sort()).toEqual(['D', 'L', 'W']);
      expect(Object.keys(pickLabels(kind).short).sort()).toEqual(['D', 'L', 'W']);
    }
  });

  it('gives a sentence form that matches the long labels', () => {
    expect(pickLabels('mixed').sentence).toBe('Home, Draw or Away');
    expect(pickLabels('single_team').sentence).toBe('Win, Draw or Loss');
  });
});
