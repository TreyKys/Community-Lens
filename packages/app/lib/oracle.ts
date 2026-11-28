import { createClient, SupabaseClient } from '@supabase/supabase-js';

export function getSupabaseAdmin(): SupabaseClient {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

export function getBaseUrl() {
  return process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
}

export function cronHeaders() {
  return {
    'Content-Type': 'application/json',
    'x-cron-secret': process.env.CRON_SECRET!,
  };
}

// ── SPORT DATA PROVIDERS ──────────────────────────────────────────────────
//
// FOOTBALL IS DELIBERATELY THREE COMPETITIONS, NOT TWELVE.
//
// Seeding every league football-data.org offers filled the board with
// fixtures a Nigerian audience does not follow — Eredivisie mid-table, the
// Brazilian Série A, the EFL Championship — each one a market the house has to
// price and stand behind for almost no volume. The rule now: the two leagues
// people here actually watch, plus the competition everyone watches.
//
//   PL — Premier League, in full
//   CL — Champions League, in full
//   PD — La Liga, but only the fixtures that are events (see LA_LIGA_BIG_3)
//
// To add a league back, it goes here AND in lib/leagues.ts (the hub's own
// list) — the two must agree or the hub shows a league that never seeds.
export const FOOTBALL_LEAGUES = ['PL', 'CL', 'PD'];

// La Liga earns its place on the strength of three clubs. A Girona v Getafe
// fixture is a real match and a dead market here; a Clásico is an event. So PD
// is seeded only when one of these is playing.
//
// Matched by football-data.org's stable team IDs first (exact, survives any
// naming change), with a name fallback so a wrong ID degrades to "still
// probably catches it" rather than "silently seeds nothing".
const LA_LIGA_BIG_3_IDS = new Set([86, 81, 78]); // Real Madrid, Barcelona, Atlético
const LA_LIGA_BIG_3_NAMES = ['real madrid', 'barcelona', 'atlético', 'atletico', 'barça', 'barca'];

function involvesLaLigaBig3(match: any): boolean {
  const teams = [match?.homeTeam, match?.awayTeam];
  for (const t of teams) {
    if (t?.id && LA_LIGA_BIG_3_IDS.has(Number(t.id))) return true;
    const name = `${t?.name || ''} ${t?.shortName || ''}`.toLowerCase();
    if (LA_LIGA_BIG_3_NAMES.some(n => name.includes(n))) return true;
  }
  return false;
}

/**
 * Which fixtures from a competition are worth a market.
 *
 * Everything in FOOTBALL_LEAGUES seeds every fixture EXCEPT La Liga, which is
 * narrowed to its big three. Kept as one function so the "which matches" rule
 * lives in exactly one place rather than being an `if (code === 'PD')` buried
 * in the seed loop.
 */
export function selectSeedableFixtures(code: string, fixtures: any[]): any[] {
  if (code === 'PD') return fixtures.filter(involvesLaLigaBig3);
  return fixtures;
}

export const BASKETBALL_LEAGUES: { code: string; apiSportsId: number }[] = [
  { code: 'NBA', apiSportsId: 12 },
  { code: 'EUROLEAGUE', apiSportsId: 120 },
];

// PandaScore videogame slug → short code we render and filter on.
export const ESPORTS_GAME_CODES: Record<string, string> = {
  'league-of-legends': 'LOL',
  'lol': 'LOL',
  'cs-go': 'CSGO',
  'csgo': 'CSGO',
  'cs2': 'CSGO',
  'dota-2': 'DOTA2',
  'dota2': 'DOTA2',
  'valorant': 'VAL',
  'rainbow-six-siege': 'R6S',
  'r6-siege': 'R6S',
};

export function esportsGameCode(slug: string | undefined | null, fallbackName?: string | null): string {
  if (slug && ESPORTS_GAME_CODES[slug]) return ESPORTS_GAME_CODES[slug];
  const name = (fallbackName || slug || 'ESPORTS').toString().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  return name || 'ESPORTS';
}

export async function fetchFootballFixtures(competitionCode: string): Promise<any[]> {
  const apiKey = process.env.FOOTBALL_DATA_API_KEY;
  if (!apiKey) {
    console.warn(`[seed] football-data: FOOTBALL_DATA_API_KEY not set, skipping ${competitionCode}`);
    return [];
  }
  const dateFrom = new Date().toISOString().split('T')[0];
  const dateTo = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  try {
    const res = await fetch(
      `https://api.football-data.org/v4/competitions/${competitionCode}/matches?dateFrom=${dateFrom}&dateTo=${dateTo}&status=SCHEDULED`,
      { headers: { 'X-Auth-Token': apiKey } }
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error(`[seed] football-data ${competitionCode} HTTP ${res.status}: ${body.slice(0, 200)}`);
      return [];
    }
    const data = await res.json();
    return data.matches || [];
  } catch (err: any) {
    console.error(`[seed] football-data ${competitionCode} threw:`, err?.message || err);
    return [];
  }
}

export async function fetchApiSportsFixtures(sport: string, leagueId: number): Promise<any[]> {
  const apiKey = process.env.API_SPORTS_KEY;
  if (!apiKey) {
    console.warn(`[seed] api-sports: API_SPORTS_KEY not set, skipping ${sport}/${leagueId}`);
    return [];
  }
  const host = sport === 'basketball' ? 'api-basketball.p.rapidapi.com' : 'api-tennis.p.rapidapi.com';
  const season = new Date().getFullYear();
  const endpoint = sport === 'basketball'
    ? `https://${host}/games?league=${leagueId}&season=${season}`
    : `https://${host}/matches?league_id=${leagueId}&season=${season}`;
  try {
    const res = await fetch(endpoint, {
      headers: { 'X-RapidAPI-Key': apiKey, 'X-RapidAPI-Host': host }
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error(`[seed] api-sports ${sport}/${leagueId} HTTP ${res.status}: ${body.slice(0, 200)}`);
      return [];
    }
    const data = await res.json();
    return data.response || [];
  } catch (err: any) {
    console.error(`[seed] api-sports ${sport}/${leagueId} threw:`, err?.message || err);
    return [];
  }
}

export async function fetchEsportsFixtures(): Promise<any[]> {
  const apiKey = process.env.PANDASCORE_API_KEY;
  if (!apiKey) {
    console.warn('[seed] pandascore: PANDASCORE_API_KEY not set, skipping esports');
    return [];
  }
  try {
    const res = await fetch(
      'https://api.pandascore.co/matches/upcoming?per_page=10&sort=begin_at',
      { headers: { Authorization: `Bearer ${apiKey}` } }
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error(`[seed] pandascore HTTP ${res.status}: ${body.slice(0, 200)}`);
      return [];
    }
    return await res.json();
  } catch (err: any) {
    console.error('[seed] pandascore threw:', err?.message || err);
    return [];
  }
}

// Normalize team names so "Manchester United FC" matches "Man United".
function normalizeTeamName(name: string | null | undefined): string {
  if (!name) return '';
  return name.toLowerCase()
    .replace(/\b(fc|afc|cf|sc|ac|football club)\b/g, '')
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function teamsMatch(a: string, b: string): boolean {
  const na = normalizeTeamName(a);
  const nb = normalizeTeamName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // Token-overlap: at least 50% of tokens shared (handles "Man United" vs "Manchester United")
  const ta = new Set(na.split(' ').filter(Boolean));
  const tb = new Set(nb.split(' ').filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return false;
  let shared = 0;
  for (const t of Array.from(ta)) if (tb.has(t)) shared++;
  return shared / Math.min(ta.size, tb.size) >= 0.5;
}

// Search StatsAPI for a finished match given home/away names + a date hint.
// Paginates through results so we don't miss matches on a busy fixture day.
export async function fetchStatsAPIMatch(opts: {
  homeTeam: string;
  awayTeam: string;
  closesAt: string; // ISO date — kickoff time
}): Promise<
  | { ok: true; match: any }
  | { ok: false; reason: string; matchesScanned: number }
> {
  const apiKey = process.env.STATSAPI_KEY;
  if (!apiKey) {
    console.warn('[result] statsapi: STATSAPI_KEY not set');
    return { ok: false, reason: 'no_statsapi_key', matchesScanned: 0 };
  }

  const kickoff = new Date(opts.closesAt);
  // Look ±1 day around kickoff to handle timezone slop and late finishes.
  const dateFrom = new Date(kickoff.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const dateTo = new Date(kickoff.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  console.log(`[statsapi] Searching for "${opts.homeTeam}" vs "${opts.awayTeam}" between ${dateFrom} and ${dateTo}`);

  const targetHome = opts.homeTeam;
  const targetAway = opts.awayTeam;
  const PER_PAGE = 100;
  const MAX_PAGES = 10; // up to 1000 matches scanned
  let totalScanned = 0;

  for (let page = 1; page <= MAX_PAGES; page++) {
    let res: Response;
    try {
      res = await fetch(
        `https://api.thestatsapi.com/api/football/matches?status=finished&date_from=${dateFrom}&date_to=${dateTo}&per_page=${PER_PAGE}&page=${page}`,
        { headers: { Authorization: `Bearer ${apiKey}` } }
      );
    } catch (err: any) {
      console.error('[statsapi] network error:', err?.message || err);
      return { ok: false, reason: `network_${err?.message || 'error'}`, matchesScanned: totalScanned };
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error(`[statsapi] HTTP ${res.status} on page ${page}: ${body.slice(0, 200)}`);
      return { ok: false, reason: `http_${res.status}`, matchesScanned: totalScanned };
    }

    const data = await res.json();
    const matches: any[] = data?.data || [];
    totalScanned += matches.length;
    console.log(`[statsapi] page ${page}: ${matches.length} matches (running total: ${totalScanned})`);

    for (const m of matches) {
      const mh = m.home_team?.name;
      const ma = m.away_team?.name;
      if (teamsMatch(mh, targetHome) && teamsMatch(ma, targetAway)) {
        console.log(`[statsapi] ✓ Matched on page ${page}: "${mh}" vs "${ma}" (normal orientation)`);
        return { ok: true, match: { ...m, _orientation: 'normal' } };
      }
      if (teamsMatch(mh, targetAway) && teamsMatch(ma, targetHome)) {
        console.log(`[statsapi] ✓ Matched on page ${page}: "${mh}" vs "${ma}" (FLIPPED orientation)`);
        return { ok: true, match: { ...m, _orientation: 'flipped' } };
      }
    }

    const totalPages = data?.meta?.total_pages || 1;
    if (page >= totalPages) {
      console.log(`[statsapi] ✗ Reached last page (${totalPages}). No match for "${targetHome}" vs "${targetAway}" in ${totalScanned} matches.`);
      return { ok: false, reason: 'no_match_in_window', matchesScanned: totalScanned };
    }
  }

  console.warn(`[statsapi] Hit MAX_PAGES limit (${MAX_PAGES}) without finding match. Scanned ${totalScanned}.`);
  return { ok: false, reason: 'max_pages_exhausted', matchesScanned: totalScanned };
}

// Helper: verify football result from scores (not relying on a single 'winner' field)
function calculateOutcomeFromScores(homeScore: number | null, awayScore: number | null): number | null {
  if (homeScore === null || awayScore === null) return null;
  if (homeScore > awayScore) return 0; // Home Win
  if (homeScore === awayScore) return 1; // Draw
  return 2; // Away Win
}

async function lookupFootballResultFDA(fixtureId: number): Promise<{
  found: boolean;
  outcomeIndex: number | null;
  reason: string;
}> {
  const key = process.env.FOOTBALL_DATA_API_KEY;
  if (!key) {
    return { found: false, outcomeIndex: null, reason: 'no_fda_key' };
  }
  try {
    const res = await fetch(
      `https://api.football-data.org/v4/matches/${fixtureId}`,
      { headers: { 'X-Auth-Token': key } }
    );
    if (!res.ok) {
      const status = res.status;
      if (status === 429) return { found: false, outcomeIndex: null, reason: 'fda_rate_limit' };
      if (status >= 500) return { found: false, outcomeIndex: null, reason: 'fda_server_error' };
      return { found: false, outcomeIndex: null, reason: `fda_http_${status}` };
    }
    const d = await res.json();
    if (d.status !== 'FINISHED') {
      return { found: false, outcomeIndex: null, reason: `fda_status_${d.status}` };
    }

    // Prefer calculating from scores to avoid single 'winner' field issues
    const homeScore = d.score?.fullTime?.home;
    const awayScore = d.score?.fullTime?.away;
    const outcomeIndex = calculateOutcomeFromScores(homeScore, awayScore);

    if (outcomeIndex !== null) {
      console.log(`[lookup] FDA verified fixture ${fixtureId}: home=${homeScore} away=${awayScore} outcome=${outcomeIndex}`);
      return { found: true, outcomeIndex, reason: 'fda_score_verified' };
    }

    // Fallback: try the 'winner' field if scores aren't available
    const map: Record<string, number> = { HOME_TEAM: 0, DRAW: 1, AWAY_TEAM: 2 };
    const winnerOutcome = map[d.score?.winner] ?? null;
    if (winnerOutcome !== null) {
      console.log(`[lookup] FDA verified fixture ${fixtureId} via winner field: ${d.score?.winner}`);
      return { found: true, outcomeIndex: winnerOutcome, reason: 'fda_winner_verified' };
    }

    return { found: false, outcomeIndex: null, reason: 'fda_no_result' };
  } catch (err: any) {
    console.error(`[lookup] FDA threw for fixture ${fixtureId}:`, err?.message || err);
    return { found: false, outcomeIndex: null, reason: `fda_error_${err?.message}` };
  }
}

async function lookupFootballResultStatsAPI(opts: {
  homeTeam: string | null;
  awayTeam: string | null;
  closesAt: string | null;
}): Promise<{
  found: boolean;
  outcomeIndex: number | null;
  reason: string;
}> {
  if (!opts.homeTeam || !opts.awayTeam || !opts.closesAt) {
    return { found: false, outcomeIndex: null, reason: 'statsapi_missing_team_or_date' };
  }
  const result = await fetchStatsAPIMatch({
    homeTeam: opts.homeTeam,
    awayTeam: opts.awayTeam,
    closesAt: opts.closesAt,
  });
  if (!result.ok) {
    return { found: false, outcomeIndex: null, reason: `statsapi_${result.reason}` };
  }
  const match = result.match;
  if (match.status !== 'finished') {
    return { found: false, outcomeIndex: null, reason: `statsapi_status_${match.status}` };
  }

  let homeScore = match.score?.home;
  let awayScore = match.score?.away;
  // If StatsAPI has the orientation flipped, swap scores so they align with our home/away.
  if (match._orientation === 'flipped') {
    [homeScore, awayScore] = [awayScore, homeScore];
  }

  const outcomeIndex = calculateOutcomeFromScores(homeScore, awayScore);
  if (outcomeIndex !== null) {
    console.log(`[lookup] StatsAPI verified ${opts.homeTeam} vs ${opts.awayTeam}: home=${homeScore} away=${awayScore} outcome=${outcomeIndex} (orientation=${match._orientation})`);
    return { found: true, outcomeIndex, reason: 'statsapi_verified' };
  }
  return { found: false, outcomeIndex: null, reason: 'statsapi_no_score' };
}

export async function createMarketIfNotExists(params: {
  question: string; category: string; sport: string;
  options: string[]; closesAt: string; fixtureId: number | null;
  homeTeam: string; awayTeam: string; leagueCode: string;
  parentMarketId?: number;
  // Locked-odds fields. Omitted, the market is created parimutuel exactly as
  // before — which is what every caller did until 1X2 auto-pricing, and what
  // every caller still does when the model cannot price a fixture.
  lockedOdds?: { seedPool: number[]; seedSizeTngn: number; vigPct: number };
}): Promise<{ skipped?: boolean; success?: boolean; error?: string; marketId?: number }> {
  const supabaseAdmin = getSupabaseAdmin();
  const baseUrl = getBaseUrl();
  const adminSecret = process.env.ADMIN_SECRET;

  if (params.fixtureId && !params.parentMarketId) {
    const { data } = await supabaseAdmin
      .from('markets')
      .select('id')
      .eq('fixture_id', params.fixtureId)
      .is('parent_market_id', null)
      .single();
    if (data) return { skipped: true };
  }

  const res = await fetch(`${baseUrl}/api/admin/market`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminSecret}` },
    body: JSON.stringify({
      question: params.question,
      title: params.question,
      category: params.category,
      sport: params.sport,
      options: params.options,
      closesAt: params.closesAt,
      fixtureId: params.fixtureId,
      homeTeam: params.homeTeam,
      awayTeam: params.awayTeam,
      leagueCode: params.leagueCode,
      parentMarketId: params.parentMarketId || null,
      ...(params.lockedOdds ? {
        isLockedOdds: true,
        seedPool: params.lockedOdds.seedPool,
        seedSizeTngn: params.lockedOdds.seedSizeTngn,
        vigPct: params.lockedOdds.vigPct,
      } : {}),
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'unknown' }));
    return { success: false, error: err.error };
  }

  const { market } = await res.json();
  return { success: true, marketId: market.id };
}

// Core market-result lookup by sport. Returns winningOutcomeIndex (0-based) or null.
export async function lookupMarketResult(
  market: {
    id: number;
    sport: string | null;
    fixture_id: number | null;
    options: string[];
    home_team?: string | null;
    away_team?: string | null;
    closes_at?: string | null;
  }
): Promise<{ winningOutcomeIndex: number | null; reason?: string }> {
  const sport = market.sport || 'football';

  try {
    if (sport === 'football') {
      // Try football-data.org first when we actually have its fixture_id.
      // Markets created without one (e.g. the AI bulk generator always
      // sets fixture_id: null) skip straight to the team-name lookup
      // instead of wasting a call on a fixture id we know is missing.
      let result: { found: boolean; outcomeIndex: number | null; reason: string };
      if (market.fixture_id) {
        result = await lookupFootballResultFDA(market.fixture_id);
        if (!result.found) {
          console.warn(`[lookup] FDA failed for market ${market.id} (${result.reason}), trying StatsAPI by team names`);
        }
      } else {
        result = { found: false, outcomeIndex: null, reason: 'no_fixture_id' };
      }
      if (!result.found) {
        // StatsAPI doesn't share fixture IDs with FDA — search by team names + date.
        result = await lookupFootballResultStatsAPI({
          homeTeam: market.home_team || null,
          awayTeam: market.away_team || null,
          closesAt: market.closes_at || null,
        });
      }
      return { winningOutcomeIndex: result.outcomeIndex, reason: result.reason };
    }

    if (sport === 'basketball' || sport === 'tennis') {
      const key = process.env.API_SPORTS_KEY;
      if (!key) return { winningOutcomeIndex: null, reason: 'no_api_sports_key' };
      const host = sport === 'basketball' ? 'api-basketball.p.rapidapi.com' : 'api-tennis.p.rapidapi.com';
      const url = sport === 'basketball'
        ? `https://${host}/games?id=${market.fixture_id}`
        : `https://${host}/matches/${market.fixture_id}`;
      const res = await fetch(url, {
        headers: { 'X-RapidAPI-Key': key, 'X-RapidAPI-Host': host }
      });
      if (!res.ok) return { winningOutcomeIndex: null, reason: `api_sports_${res.status}` };
      const d = await res.json();
      const game = d.response?.[0];
      if (!game) return { winningOutcomeIndex: null, reason: 'no_data' };
      const finished = ['FT', 'AOT', 'Finished'].includes(game.status?.short || game.status);
      if (!finished) return { winningOutcomeIndex: null, reason: 'not_finished' };
      const homeScore = game.scores?.home?.total ?? 0;
      const awayScore = game.scores?.away?.total ?? 0;
      return { winningOutcomeIndex: homeScore > awayScore ? 0 : 1 };
    }

    if (sport === 'esports') {
      const key = process.env.PANDASCORE_API_KEY;
      if (!key) return { winningOutcomeIndex: null, reason: 'no_pandascore_key' };
      const res = await fetch(`https://api.pandascore.co/matches/${market.fixture_id}`, {
        headers: { Authorization: `Bearer ${key}` }
      });
      if (!res.ok) return { winningOutcomeIndex: null, reason: `pandascore_${res.status}` };
      const m = await res.json();
      if (m.status !== 'finished') return { winningOutcomeIndex: null, reason: m.status };
      const winner = m.winner?.name;
      const idx = market.options.findIndex(
        (o) => o.toLowerCase().includes((winner || '').toLowerCase())
      );
      return { winningOutcomeIndex: idx >= 0 ? idx : null };
    }
  } catch (e: any) {
    return { winningOutcomeIndex: null, reason: e.message };
  }

  return { winningOutcomeIndex: null, reason: 'unsupported_sport' };
}
