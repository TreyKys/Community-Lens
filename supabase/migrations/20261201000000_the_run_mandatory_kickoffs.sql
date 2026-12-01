-- The Run: close entries at the first kickoff, and make kickoff times mandatory.
--
-- THREE BUGS, ONE CAUSE. run_legs.kickoff_at was nullable, the admin UI never
-- rendered an input for it, and so every leg in production carried NULL. That
-- silently disabled two separate protections and left a third gap:
--
--   1. ENTRIES STAYED OPEN AFTER MATCHES HAD PLAYED. Every entry picks all
--      five legs, so a card must stop taking entries before ANY fixture
--      starts. It never did: the only gate was the card-level closes_at,
--      which an admin sets weeks out to cover the whole run. In practice the
--      first thing that stopped entries was an admin GRADING leg one — long
--      after that match had finished. Until then a player could back four
--      known results and guess the fifth.
--
--   2. THE IN-PLAY CASH-OUT LOCK HAD NEVER FIRED. It counted legs where
--      `kickoff_at IS NOT NULL AND kickoff_at <= now()`. With every kickoff
--      NULL that count was always zero, so cash-out stayed open while a match
--      was being played, priced off a model that could not see the score the
--      player was watching.
--
--   3. No kickoff data existed at all, so neither could ever be fixed by
--      configuration.
--
-- Both checks now fail CLOSED on a missing kickoff, and the column is NOT
-- NULL so it cannot go missing again.
--
-- NOT CHANGED, deliberately: resolve_run_leg still flips the card to 'live'
-- on the first graded leg, which stops new entries. That was reported as
-- "resolving one match closes the whole market", but it is correct — it is a
-- backstop, not the primary gate. With this migration the card has already
-- been closed for entries since the first kickoff, so the flip is a no-op in
-- the normal case.

-- ─── 1. backfill, then make it mandatory ─────────────────────────────────
-- Only settled/void/live cards exist right now and none are open for entry,
-- so there is nothing to break. Backfilling to the card's close is the
-- conservative choice: it cannot make a historical card look like it was
-- enterable for longer than it was.
UPDATE public.run_legs l
   SET kickoff_at = r.closes_at
  FROM public.runs r
 WHERE r.id = l.run_id AND l.kickoff_at IS NULL;

ALTER TABLE public.run_legs ALTER COLUMN kickoff_at SET NOT NULL;

COMMENT ON COLUMN public.run_legs.kickoff_at IS
  'When this fixture starts. Mandatory: entries close at the EARLIEST kickoff on the card, and the in-play cash-out lock keys off it.';

-- ─── 2. place_run_entry — close entries at the first kickoff ─────────────
CREATE OR REPLACE FUNCTION public.place_run_entry(p_user_id uuid, p_run_id uuid, p_stake numeric, p_picks jsonb)
 RETURNS TABLE(entry_id uuid, coefficient numeric, max_payout_tngn numeric, net_stake_tngn numeric, new_tngn numeric, new_bonus numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  c_entry_rake constant numeric := 0.015;
  v_run        public.runs%ROWTYPE;
  v_leg        public.run_legs%ROWTYPE;
  v_pick       text;
  v_idx        integer;
  v_odds       numeric;
  v_or         numeric;
  v_odds_arr   numeric[] := '{}';
  v_or_arr     numeric[] := '{}';
  v_prod       numeric := 1;
  v_k          numeric;
  v_curve      numeric[];
  v_net        numeric;
  v_rake       numeric;
  v_max_payout numeric;
  v_liability  numeric;
  v_user_stake numeric;
  v_real       numeric;
  v_bonus      numeric;
  v_from_bonus numeric;
  v_bonus_exp  timestamptz;
  v_first_kick timestamptz;
  v_entry      uuid;
  v_count      integer;
BEGIN
  -- ── the card ─────────────────────────────────────────────────────────
  SELECT * INTO v_run FROM public.runs WHERE id = p_run_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'run_not_found' USING ERRCODE='P0001'; END IF;
  IF v_run.status <> 'open' THEN
    RAISE EXCEPTION 'run_not_open' USING ERRCODE='P0001';
  END IF;
  IF v_run.closes_at <= now() THEN
    RAISE EXCEPTION 'run_closed' USING ERRCODE='P0001';
  END IF;

  -- Entries must be in before ANY fixture starts.
  --
  -- Every entry picks all five legs, so a card still taking entries after the
  -- first kickoff is selling a known result: back the matches that already
  -- played and guess the rest. The card-level closes_at did not stop this,
  -- because an admin sets it weeks out to cover the whole run. The only thing
  -- that ever closed such a card was the first leg being GRADED, which happens
  -- long after the match is over.
  --
  -- NULL kicks off reject too — fail closed. Every leg carrying a kickoff is
  -- now enforced by a NOT NULL constraint, and a missing one must never read
  -- as "safe to enter".
  SELECT MIN(kickoff_at) INTO v_first_kick
    FROM public.run_legs WHERE run_id = p_run_id;
  IF v_first_kick IS NULL OR v_first_kick <= now() THEN
    RAISE EXCEPTION 'legs_started' USING ERRCODE='P0001';
  END IF;

  -- ── stake ────────────────────────────────────────────────────────────
  IF p_stake IS NULL OR p_stake < v_run.min_stake_tngn THEN
    RAISE EXCEPTION 'stake_below_min' USING ERRCODE='P0001';
  END IF;
  IF p_stake > v_run.max_stake_tngn THEN
    RAISE EXCEPTION 'stake_above_max' USING ERRCODE='P0001';
  END IF;

  -- Per-user total on this card, so repeat entries cannot defeat the cap.
  SELECT COALESCE(SUM(stake_tngn),0) INTO v_user_stake
    FROM public.run_entries
   WHERE run_id = p_run_id AND user_id = p_user_id AND status <> 'void';
  IF v_user_stake + p_stake > v_run.max_stake_tngn THEN
    RAISE EXCEPTION 'user_stake_cap' USING ERRCODE='P0001';
  END IF;

  -- ── picks: exactly one per leg, all five, each a real cell ───────────
  IF jsonb_typeof(p_picks) <> 'array' OR jsonb_array_length(p_picks) <> 5 THEN
    RAISE EXCEPTION 'need_five_picks' USING ERRCODE='P0001';
  END IF;

  SELECT COUNT(DISTINCT (e->>'leg_index')::int) INTO v_count
    FROM jsonb_array_elements(p_picks) e;
  IF v_count <> 5 THEN
    RAISE EXCEPTION 'duplicate_leg' USING ERRCODE='P0001';
  END IF;

  FOR v_idx IN 0..4 LOOP
    SELECT e->>'pick' INTO v_pick
      FROM jsonb_array_elements(p_picks) e
     WHERE (e->>'leg_index')::int = v_idx;
    IF v_pick IS NULL OR v_pick NOT IN ('W','D','L') THEN
      RAISE EXCEPTION 'bad_pick' USING ERRCODE='P0001';
    END IF;

    SELECT * INTO v_leg FROM public.run_legs
     WHERE run_id = p_run_id AND leg_index = v_idx;
    IF NOT FOUND THEN RAISE EXCEPTION 'leg_missing' USING ERRCODE='P0001'; END IF;
    -- A leg that already kicked off cannot be picked.
    IF v_leg.result IS NOT NULL THEN
      RAISE EXCEPTION 'leg_already_resolved' USING ERRCODE='P0001';
    END IF;

    v_odds := CASE v_pick WHEN 'W' THEN v_leg.odds_w
                          WHEN 'D' THEN v_leg.odds_d
                          ELSE v_leg.odds_l END;
    v_or   := (1.0/v_leg.odds_w) + (1.0/v_leg.odds_d) + (1.0/v_leg.odds_l);

    v_odds_arr := array_append(v_odds_arr, v_odds);
    v_or_arr   := array_append(v_or_arr, v_or);
    v_prod     := v_prod * v_odds;
  END LOOP;

  -- ── price it ─────────────────────────────────────────────────────────
  v_rake := round(p_stake * c_entry_rake, 4);
  v_net  := p_stake - v_rake;
  -- Curve-aware coefficient. A card with no curve set expands to the flat
  -- decay, which is bit-for-bit the old closed form, so nothing re-prices.
  v_curve := public.run_decay_curve(v_run.decay, v_run.decay_curve);
  v_k := public.run_coefficient_curve(v_odds_arr, v_or_arr, v_run.rtp_target, v_curve);

  -- Worst case for the house on this entry: every leg lands.
  v_max_payout := LEAST(
    v_net * v_k * v_prod,
    v_run.payout_cap_tngn,
    v_net * v_run.payout_cap_multiple
  );

  -- ── card liability cap — the guardrail that actually matters ─────────
  SELECT COALESCE(SUM(
           LEAST(
             e.net_stake_tngn * e.coefficient * (
               SELECT COALESCE(EXP(SUM(LN(pk.odds))),1)
                 FROM public.run_entry_picks pk WHERE pk.entry_id = e.id
             ),
             e.payout_cap_tngn
           )
         ),0)
    INTO v_liability
    FROM public.run_entries e
   WHERE e.run_id = p_run_id AND e.status = 'live';

  IF v_liability + v_max_payout > v_run.card_liability_cap_tngn THEN
    RAISE EXCEPTION 'card_liability_cap' USING ERRCODE='P0001';
  END IF;

  -- ── funds: cash first, then bonus (same order as Multiplier) ─────────
  SELECT COALESCE(tngn_balance,0), COALESCE(bonus_balance,0), bonus_expires_at
    INTO v_real, v_bonus, v_bonus_exp
    FROM public.users WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'user_not_found' USING ERRCODE='P0001'; END IF;

  -- Burn stale bonus before working out what is available. place_bet,
  -- place_bet_locked, place_multiplier_slip and execute_open_trade all do
  -- this; place_run_entry did not, which made The Run the one place expired
  -- bonus credit was still spendable.
  IF v_bonus > 0 AND v_bonus_exp IS NOT NULL AND v_bonus_exp <= now() THEN
    v_bonus := 0;
    UPDATE public.users SET bonus_balance = 0, bonus_expires_at = NULL WHERE id = p_user_id;
  END IF;

  IF v_real + v_bonus < p_stake THEN
    RAISE EXCEPTION 'insufficient_balance' USING ERRCODE='P0001';
  END IF;

  IF v_real >= p_stake THEN
    v_real := v_real - p_stake;
    v_from_bonus := 0;
  ELSE
    v_from_bonus := p_stake - v_real;
    v_bonus := v_bonus - v_from_bonus;
    v_real  := 0;
  END IF;

  UPDATE public.users
     SET tngn_balance = v_real, bonus_balance = v_bonus
   WHERE id = p_user_id;

  -- ── write it ─────────────────────────────────────────────────────────
  INSERT INTO public.run_entries
    (run_id, user_id, stake_tngn, net_stake_tngn, coefficient, decay,
     payout_cap_tngn, status, bonus_proportion, decay_curve)
  VALUES
    (p_run_id, p_user_id, p_stake, v_net, v_k, v_run.decay,
     LEAST(v_run.payout_cap_tngn, v_net * v_run.payout_cap_multiple), 'live',
     -- How much of this stake came out of bonus credit. Decides, at payout
     -- time, how much of the winnings is withdrawable cash and how much
     -- goes back to bonus — same rule as single bets and Multiplier.
     CASE WHEN p_stake > 0 THEN round(v_from_bonus / p_stake, 6) ELSE 0 END,
     -- Snapshot: an admin editing the card must never re-price a live entry.
     v_curve)
  RETURNING id INTO v_entry;

  INSERT INTO public.run_entry_picks (entry_id, leg_index, pick, odds)
  SELECT v_entry,
         (e->>'leg_index')::smallint,
         e->>'pick',
         v_odds_arr[(e->>'leg_index')::int + 1]
    FROM jsonb_array_elements(p_picks) e;

  RETURN QUERY SELECT v_entry, v_k, v_max_payout, v_net, v_real, v_bonus;
END;
$function$;

-- ─── 3. cash_out_run_entry — in-play lock fails closed ──────────────────
CREATE OR REPLACE FUNCTION public.cash_out_run_entry(p_entry_id uuid, p_user_id uuid, p_dry_run boolean DEFAULT true)
 RETURNS TABLE(applied boolean, reason text, value_tngn numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_e     public.run_entries%ROWTYPE;
  v_run   public.runs%ROWTYPE;
  v_open  integer;
  v_live  integer;
  v_mult  numeric;
  v_val   numeric;
  v_split record;
BEGIN
  SELECT * INTO v_e FROM public.run_entries WHERE id = p_entry_id FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT false,'entry_not_found',0::numeric; RETURN; END IF;
  IF v_e.user_id <> p_user_id THEN
    RETURN QUERY SELECT false,'not_your_entry',0::numeric; RETURN;
  END IF;
  IF v_e.status <> 'live' THEN
    RETURN QUERY SELECT false,'entry_'||v_e.status,0::numeric; RETURN;
  END IF;

  SELECT * INTO v_run FROM public.runs WHERE id = v_e.run_id;
  IF v_run.status = 'void' THEN
    RETURN QUERY SELECT false,'run_void',0::numeric; RETURN;
  END IF;

  SELECT COUNT(*) INTO v_open FROM public.run_legs
   WHERE run_id = v_e.run_id AND result IS NULL;
  -- Nothing left to be uncertain about: settlement is the correct path.
  IF v_open = 0 THEN
    RETURN QUERY SELECT false,'all_legs_resolved_settle_instead',0::numeric; RETURN;
  END IF;

  -- In-play lock: an ungraded leg that has already kicked off means the
  -- player can see what the model cannot.
  SELECT COUNT(*) INTO v_live FROM public.run_legs
   WHERE run_id = v_e.run_id AND result IS NULL
     -- Fail CLOSED on a missing kickoff. Written the other way round, this
     -- lock never fired once in production: every leg had kickoff_at NULL, so
     -- the count was always zero and cash-out stayed open through a match
     -- the player could watch.
     AND (kickoff_at IS NULL OR kickoff_at <= now());
  IF v_live > 0 THEN
    RETURN QUERY SELECT false,'in_play_locked',0::numeric; RETURN;
  END IF;

  v_mult := public.run_entry_value(p_entry_id, false);      -- expected value
  v_val  := round(v_e.net_stake_tngn * v_mult * (1 - v_run.cashout_spread_pct), 2);
  v_val  := LEAST(v_val, v_e.payout_cap_tngn);
  IF v_val < 0 THEN v_val := 0; END IF;

  IF p_dry_run THEN
    RETURN QUERY SELECT false,'dry_run',v_val; RETURN;
  END IF;

  -- Same split as settlement. Without it, cash-out is the shorter
  -- laundering route: fund an entry entirely from bonus credit, cash out
  -- minutes later at ~95%, withdraw real money.
  IF v_val > 0 THEN
    SELECT * INTO v_split
      FROM public.bonus_winnings_split(v_val, COALESCE(v_e.bonus_proportion, 0));
    PERFORM public.credit_user(v_e.user_id, v_split.tngn_amount, v_split.bonus_amount);
  ELSE
    SELECT 0::numeric, 0::numeric INTO v_split;
  END IF;
  UPDATE public.run_entries
     SET status='cashed_out', cashed_out_tngn=v_val,
         cashed_out_bonus_tngn=COALESCE(v_split.bonus_amount, 0), cashed_out_at=now()
   WHERE id = p_entry_id;

  RETURN QUERY SELECT true,'cashed_out',v_val;
END;
$function$;
