/**
 * The Home page story, derived from recorded.json. Every number in the beat texts is computed here from the recorded
 * snapshots and events; nothing is typed in by hand. Pure functions, unit-tested in story.test.ts.
 */
import type { RecEvent, RecSnapshot, Recording } from "./data/recorded";
import { bookinfoReroute, boutiqueStory } from "./data/recorded";

/** Snapshot closest to `t` seconds after the fault start. */
export function snapshotAt(rec: Recording, t: number): RecSnapshot {
  return rec.snapshots.reduce((best, s) => (Math.abs(s.t_s - t) < Math.abs(best.t_s - t) ? s : best), rec.snapshots[0]);
}

export const edgeP95 = (s: RecSnapshot, src: string, dst: string) =>
  s.edges.find((e) => e.source === src && e.destination === dst && e.request_rate > 0)?.latency_p95 ?? null;

/** Fault-period snapshots (lag excluded: the first 30 s are still mostly pre-fault in the 1-minute rate window). */
const faultSnaps = (rec: Recording, from: number, to: number) => rec.snapshots.filter((s) => s.t_s >= from && s.t_s <= to);

/** How often the hand-set rule does NOT put the culprit alone on top (it ranks a caller higher, or ties). */
export function ruleMisses(rec: Recording, culprit: string, from: number, to: number) {
  const snaps = faultSnaps(rec, from, to);
  let wrong = 0, tied = 0;
  for (const s of snaps) {
    const mine = s.rule[culprit] ?? 0;
    const others = Object.entries(s.rule).filter(([n]) => n !== culprit).map(([, v]) => v);
    const best = Math.max(0, ...others);
    if (best > mine) wrong++;
    else if (best === mine) tied++;
  }
  return { snapshots: snaps.length, wrong, tied, alone: snaps.length - wrong - tied };
}

export const firstEvent = (events: RecEvent[], pred: (e: RecEvent) => boolean) => events.find(pred) ?? null;

/** Latest event of the given kinds at or before t (the state the controller was in at that moment). */
export function eventAt(events: RecEvent[], t: number, kinds: string[]) {
  let last: RecEvent | null = null;
  for (const e of events) if (kinds.includes(e.event) && e.t_s <= t) last = e;
  return last;
}

export function boutiqueFacts(rec = boutiqueStory) {
  const culprit = rec.fault.node;
  const pre = snapshotAt(rec, -17);
  const peak = rec.snapshots.filter((s) => s.t_s > 0 && s.t_s < rec.fault.duration_s)
    .reduce((m, s) => Math.max(m, edgeP95(s, "loadgenerator", "frontend") ?? 0), 0);
  const firstTop = firstEvent(rec.events, (e) => e.event === "SCORED" && e.top === culprit && (e.risk ?? 0) >= 0.85);
  const blocked = firstEvent(rec.events, (e) => e.event === "ACTION_BLOCKED");
  return {
    culprit,
    callers: rec.topology.edges.filter((e) => e.destination === culprit).map((e) => e.source).sort(),
    pagePre: edgeP95(pre, "loadgenerator", "frontend"),
    pagePeak: peak,
    ruleFrontendPre: pre.rule.frontend ?? null,
    misses: ruleMisses(rec, culprit, 30, rec.fault.duration_s),
    firstTop, blocked,
  };
}

export function bookinfoFacts(rec = bookinfoReroute) {
  const reroute = firstEvent(rec.events, (e) => e.event === "REROUTE");
  const probe = firstEvent(rec.events, (e) => e.event === "PROBE_START");
  const release = firstEvent(rec.events, (e) => e.event === "RELEASE");
  // first snapshot after the reroute in which reviews -> ratings carries no traffic (absent or 0 req/s)
  const drained = reroute ? rec.snapshots.find((s) => s.t_s > reroute.t_s && edgeP95(s, "reviews", "ratings") === null) ?? null : null;
  const removed = typeof rec.result.fault_removed_utc === "string" && typeof rec.result.fault_start_utc === "string"
    ? Math.round((Date.parse(rec.result.fault_removed_utc) - Date.parse(rec.result.fault_start_utc)) / 100) / 10 : null;
  return { reroute, probe, release, drained, removedAt: removed };
}

export const fmtMs = (ms: number | null) => (ms === null ? "n/a" : ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`);
export const fmtT = (t: number) => `${t < 0 ? "−" : "+"}${Math.abs(t).toFixed(t % 1 ? 1 : 0)} s`;
