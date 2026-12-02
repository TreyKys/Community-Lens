// How a Run's three outcomes are labelled, by card kind.
//
// A MIXED card is five different fixtures. "Win" is meaningless on it — win
// for whom? The only unambiguous labelling is Home / Draw / Away.
//
// A SINGLE-TEAM card is the opposite: every leg is the same team's next five
// matches, so Win / Draw / Loss reads correctly, and Home / Away would be
// actively wrong because that team plays some of those fixtures away.
//
// The STORED values are 'W' | 'D' | 'L' in both cases — run_entry_picks.pick,
// run_legs.result and the odds_w / odds_d / odds_l columns do not change. This
// is presentation only, so nothing here needs a migration and no existing
// entry is reinterpreted. 'W' means "the first listed outcome", which is the
// home win on a mixed card and the team's win on a single-team card.

export type RunPick = 'W' | 'D' | 'L';

export type PickLabels = {
  /** Full words for buttons and prose. */
  long: Record<RunPick, string>;
  /** Single letters for pips and tight columns. */
  short: Record<RunPick, string>;
  /** Reads naturally in a sentence: "mark every fixture <list>". */
  sentence: string;
};

const MIXED: PickLabels = {
  long: { W: 'Home', D: 'Draw', L: 'Away' },
  short: { W: 'H', D: 'D', L: 'A' },
  sentence: 'Home, Draw or Away',
};

const SINGLE_TEAM: PickLabels = {
  long: { W: 'Win', D: 'Draw', L: 'Loss' },
  short: { W: 'W', D: 'D', L: 'L' },
  sentence: 'Win, Draw or Loss',
};

/** Mixed is the default, matching the admin API's own default for `kind`. */
export function pickLabels(kind?: string | null): PickLabels {
  return kind === 'single_team' ? SINGLE_TEAM : MIXED;
}
