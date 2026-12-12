// sim/race/referee.js - Robotour 2026 referee state machine (pure: no DOM, no THREE, no clock).
//
// The race module feeds observations (zone membership, the robot's arrival signal, referee
// actions, violations) and the referee decides which stage points are earned, logs every event
// with the rules2026 `sim_interface.event_log_contract` type names and computes the score:
//   score           = max(floor, stage points + penalties)        (rules: scoring.round_floor)
//   published_style = max(floor, stage points)                    (2026 results showed no deductions)
// Rules come from sim/data/rules2026.json; every fact there is read as `.value`.
//
// Stage logic (rules2026 scoring.stages, ambiguities defaults):
//   enter_autonomous   +1 (keg/can)  first time the robot leaves the semi-autonomous strip outwards
//   reach_loading      +10 / +5      arrival signal while inside the loading zone (once per round)
//   reach_unloading    +10 / +5      arrival signal inside the unloading zone with the payload on board
//   return_service...  +10 / +10     entering the service area after >= 1 completed delivery (once)
//   repeat_delivery... +20 / +10     second load + second unload completed (all or nothing)
// Penalties (-5, ending the attempt): off_path, obstacle_contact, estop_used, left_competition_polygon.
// Attempt ends without penalty: voluntary stop with indication, time up, traffic block, team removal,
// 3rd false traffic-block accusation by our team.
// Team intervention (rules2026 assistance.carry_back_from_semi_autonomous / self_return_and_resume, rule/high):
// a robot with a problem in the service area or the semi-autonomous strip is carried back / fixed by the team
// and the attempt continues (intervention()). Carrying it into the service area never earns the return points.
// Return points (+10) only when the robot itself enters the service area after the task is done (phase
// after_delivery or returning), not mid-repeat. Restarting after an ended attempt is not modelled.

/** Phase ids of one attempt, in rule order. */
export const PHASES = ['service', 'to_load', 'at_load', 'to_unload', 'at_unload', 'after_delivery',
  'to_load2', 'at_load2', 'to_unload2', 'at_unload2', 'returning', 'ended'];

/** Fallback stage table (rules2026 scoring.stages, v11) used only when the rules file lacks it. */
const STAGES_FALLBACK = [
  { id: 'enter_autonomous', keg: 1, can: 1 }, { id: 'reach_loading', keg: 10, can: 5 }, { id: 'loaded', keg: 0, can: 0 },
  { id: 'reach_unloading', keg: 10, can: 5 }, { id: 'unloaded', keg: 0, can: 0 },
  { id: 'return_service_after_delivery', keg: 10, can: 10 }, { id: 'repeat_delivery_complete', keg: 20, can: 10 },
  { id: 'return_to_first_loading_only', keg: 0, can: 0 }
];
const PEN_FALLBACK = [
  { id: 'off_path', points: -5, ends_attempt: true }, { id: 'obstacle_contact', points: -5, ends_attempt: true },
  { id: 'estop_used', points: -5, ends_attempt: true }, { id: 'left_competition_polygon', points: -5, ends_attempt: true },
  { id: 'voluntary_stop_with_indication', points: 0, ends_attempt: true }
];

const val = (o, d) => (o && typeof o === 'object' && 'value' in o ? o.value : d);

/**
 * Read the scoring tables from a parsed rules2026.json (or null for the built-in v11 copy).
 * @returns {{stages: Map<string, {keg:number, can:number}>, penalties: Map<string, {points:number, ends:boolean}>, floor:number, max:{keg:number, can:number}, duration_s:number}}
 */
export function scoringTables(rules) {
  const st = val(rules && rules.scoring && rules.scoring.stages, null) || STAGES_FALLBACK;
  const pe = val(rules && rules.scoring && rules.scoring.penalties, null) || PEN_FALLBACK;
  return {
    stages: new Map(st.map((s) => [s.id, { keg: +s.keg || 0, can: +s.can || 0 }])),
    penalties: new Map(pe.map((p) => [p.id, { points: +p.points || 0, ends: p.ends_attempt !== false }])),
    floor: +val(rules && rules.scoring && rules.scoring.round_floor, 0) || 0,
    max: val(rules && rules.scoring && rules.scoring.max_per_round, { keg: 51, can: 31 }),
    duration_s: +val(rules && rules.rounds && rules.rounds.duration_s, 3600) || 3600
  };
}

/**
 * Create a referee for one round (one attempt; no restart).
 * @param {object|null} rules parsed rules2026.json
 * @param {{category?: 'keg'|'can', penalties?: boolean}} cfg  penalties=false is the `cezasiz` flag
 */
export function createReferee(rules, cfg = {}) {
  const T = scoringTables(rules);
  const cat = cfg.category === 'can' ? 'can' : 'keg';
  const applyPen = cfg.penalties !== false;
  const S = {
    phase: 'service', started: false, ended: false, end_reason: null, t_end: null,
    inside: { S: true, SEMI: true, L: false, U: false }, everAutonomous: false,
    payload: false, deliveries: 0, loads: 0, repeat: null,
    stages: [], penalties: [], log: [], points: 0, penPoints: 0, arrivals: 0, badArrivals: 0
  };
  const stageOnce = new Set();

  function emit(t, type, data) { const e = { t_s: +(+t).toFixed(2), type, data: data || {} }; S.log.push(e); return e; }
  function award(t, id) {
    if (stageOnce.has(id)) return 0;
    stageOnce.add(id);
    const p = (T.stages.get(id) || { keg: 0, can: 0 })[cat];
    S.stages.push({ id, t_s: +(+t).toFixed(2), points: p });
    S.points += p;
    return p;
  }
  const live = () => S.started && !S.ended;
  // +10 return: the robot is in the service area after the delivery task is done (after_delivery: no repeat
  // decided yet; returning: no repeat or repeat finished). Called on the S entry edge and when the phase flips
  // while the robot is already inside (unloading point inside the 35 m circle).
  function returnCheck(t, out) {
    if (!S.inside.S || S.deliveries < 1 || !S.everAutonomous) return;
    if (S.phase !== 'after_delivery' && S.phase !== 'returning') return;
    const p = award(t, 'return_service_after_delivery');
    const e = emit(t, 'return_service', { points: p, deliveries: S.deliveries }); if (out) out.push(e);
    ref.endAttempt(t, 'completed');
  }

  const ref = {
    category: cat, tables: T, state: S,
    /** Round clock starts: the loading place is announced (rules rounds.start_mode). */
    roundStart(t, data) { S.started = true; emit(t, 'round_start', data); },
    /** Team enters the loading QR in the service area. */
    qrLoading(t, qr, data) { if (!live()) return; emit(t, 'qr_loading_entered', { qr, ...(data || {}) }); if (S.phase === 'service') S.phase = 'to_load'; },
    /**
     * Zone membership update (call on every check; transitions are detected here).
     * zones: { S: in service area, SEMI: in service area or semi-autonomous strip, L, U: inside goal zones }
     * Returns the list of events emitted.
     */
    zones(t, z) {
      if (!live()) return [];
      const out = [], was = S.inside;
      if (was.S && !z.S && z.SEMI) out.push(emit(t, 'enter_semi', {}));
      if (was.SEMI && !z.SEMI) {
        if (!S.everAutonomous) { S.everAutonomous = true; const p = award(t, 'enter_autonomous'); out.push(emit(t, 'enter_autonomous', { points: p })); }
        else out.push(emit(t, 'enter_autonomous', { points: 0, again: true }));
      }
      for (const k of ['L', 'U']) if (z[k] && !was[k]) out.push(emit(t, 'zone_enter', { zone: k }));
      S.inside = { S: !!z.S, SEMI: !!z.SEMI, L: !!z.L, U: !!z.U };
      if (z.S && !was.S) {
        // mid-repeat (keg on board, to_load2/to_unload2) the robot may pass through or return to the service area
        // and continue (rules: return any time); the return points need the task done
        out.push(emit(t, 'zone_enter', { zone: 'S', phase: S.phase }));
        returnCheck(t, out);
      }
      return out;
    },
    /**
     * Team intervention (no penalty, attempt continues): the robot is carried back from the semi-autonomous strip
     * or fixed in the service area, then placed at the start. Zone membership is set without zone events, so a
     * carried robot never earns the return points. data: { why, zone, n, carried, dist_m, hold_s, ... }
     */
    intervention(t, data) {
      if (!live()) return;
      emit(t, 'team_intervention', { phase: S.phase, ...(data || {}) });
      S.interventions = (S.interventions || 0) + 1;
      S.inside = { S: true, SEMI: true, L: false, U: false };
    },
    /**
     * The robot's arrival indication (lamp/siren) for zone 'L' | 'U' | 'S'.
     * Returns 'load' | 'unload' | null: what the referee does next.
     */
    arrival(t, zone) {
      if (!live()) return null;
      S.arrivals++;
      const inside = !!S.inside[zone];
      emit(t, 'arrival_signal', { zone, inside, phase: S.phase });
      if (!inside) { S.badArrivals++; return null; }
      if (zone === 'L' && !S.payload && (S.phase === 'to_load' || S.phase === 'after_delivery' || S.phase === 'to_load2')) {
        if (S.deliveries === 0) { award(t, 'reach_loading'); S.phase = 'at_load'; }
        else { S.phase = 'at_load2'; if (S.repeat === null) S.repeat = true; }
        return 'load';
      }
      if (zone === 'U' && S.payload && (S.phase === 'to_unload' || S.phase === 'to_unload2')) {
        if (S.deliveries === 0) award(t, 'reach_unloading');
        S.phase = S.phase === 'to_unload' ? 'at_unload' : 'at_unload2';
        return 'unload';
      }
      return null;
    },
    /** Referee placed the payload and pressed the team's "done" input. */
    loadDone(t) {
      if (!live() || (S.phase !== 'at_load' && S.phase !== 'at_load2')) return false;
      S.payload = true; S.loads++;
      if (S.loads === 1) award(t, 'loaded');
      emit(t, 'load_done', { n: S.loads });
      S.phase = S.phase === 'at_load' ? 'to_unload' : 'to_unload2';
      return true;
    },
    /** Organiser entered the unloading QR at the loading zone. */
    qrUnloading(t, qr) { if (live()) emit(t, 'qr_unloading_entered', { qr }); },
    /** Referee took the payload off and pressed "done". */
    unloadDone(t) {
      if (!live() || (S.phase !== 'at_unload' && S.phase !== 'at_unload2')) return false;
      S.payload = false; S.deliveries++;
      if (S.deliveries === 1) award(t, 'unloaded');
      emit(t, 'unload_done', { n: S.deliveries });
      if (S.deliveries >= 2) { award(t, 'repeat_delivery_complete'); S.phase = 'returning'; returnCheck(t); }
      else S.phase = 'after_delivery';
      return true;
    },
    /** Robot announced whether it does the optional repeat delivery. */
    decision(t, repeat) {
      if (!live()) return;
      emit(t, 'repeat_decision', { repeat: !!repeat });
      if (S.phase === 'after_delivery') { S.repeat = !!repeat; S.phase = repeat ? 'to_load2' : 'returning'; if (!repeat) returnCheck(t); }
    },
    /**
     * A rule violation or stop. id: rules2026 scoring.penalties id (or a termination id).
     * opt.continue: record the points but keep the attempt running (contact in the semi-autonomous strip, then
     * carry-back: contact rule -5 + semi-strip rule "attempt does not end"; our reading, estimate).
     */
    penalty(t, id, data, opt) {
      if (!live()) return 0;
      const P = T.penalties.get(id) || { points: 0, ends: true };
      const pts = applyPen ? P.points : 0;
      S.penalties.push({ id, t_s: +(+t).toFixed(2), points: pts, rule_points: P.points, ...(data || {}) });
      S.penPoints += pts;
      if (id === 'voluntary_stop_with_indication') emit(t, 'voluntary_stop', data);
      else { emit(t, 'penalty', { id, points: pts, ...(data || {}) }); if (id === 'estop_used') emit(t, 'estop', data); }
      if (P.ends && !(opt && opt.continue)) ref.endAttempt(t, id);
      return pts;
    },
    /** End the attempt (no restart). reason: completed | time_up | stalled | traffic_block | false_accusation_3rd | team_gave_up | stopped | <penalty id>. */
    endAttempt(t, reason, data) {
      if (!S.started || S.ended) return;
      if (S.deliveries === 1 && (S.phase === 'at_load2' || S.phase === 'to_unload2' || S.phase === 'at_unload2')) award(t, 'return_to_first_loading_only');
      S.ended = true; S.end_reason = reason; S.t_end = +(+t).toFixed(2);
      emit(t, 'attempt_end', { reason, phase: S.phase, ...(data || {}) });
      S.endPhase = S.phase; S.phase = 'ended';
    },
    roundEnd(t) { emit(t, 'round_end', { score: ref.score(), published_style: ref.publishedStyle() }); },
    score() { return Math.max(T.floor, S.points + S.penPoints); },
    publishedStyle() { return Math.max(T.floor, S.points); },
    done: () => S.ended
  };
  return ref;
}
