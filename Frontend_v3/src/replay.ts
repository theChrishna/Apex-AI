/**
 * Client-side replay for mission control. The demo API returns the latest snapshot (with edges) and a 90-point series of
 * per-service rule risk, never older edges. So: every snapshot this page receives is kept (a ring buffer), and the
 * scrubber moves over the risk series; where a moment's edges were not received, the scene says so instead of guessing.
 * Pure functions, tested in replay.test.ts.
 */
import type { AuditEvent, Edge, SnapshotView, State } from "./api";
import { isoMs } from "./api";

export const SPEEDS = [1, 4, 16] as const;
export type Speed = (typeof SPEEDS)[number];
/** Snapshots arrive every 15 s; at 4x the replay steps every 3.75 s of wall time. */
export const SNAPSHOT_S = 15;
export const stepMs = (speed: Speed) => (SNAPSHOT_S * 1000) / speed;

const HISTORY_MAX = 600;
/** Adds the state's latest snapshot to the history (keyed by its timestamp), dropping the oldest beyond HISTORY_MAX. */
export function remember(history: Map<number, SnapshotView>, s: State | null): Map<number, SnapshotView> {
  const snap = s?.snapshot;
  if (!snap) return history;
  const t = isoMs(snap.ts);
  if (history.has(t)) return history;
  const next = new Map(history);
  next.set(t, snap);
  if (next.size > HISTORY_MAX) next.delete(Math.min(...next.keys()));
  return next;
}

/** Sorted epoch-ms of the points the scrubber can visit: the API's risk series plus any buffered snapshots. */
export function timeline(s: State | null, history: Map<number, SnapshotView>): number[] {
  const set = new Set<number>([...(s?.series ?? []).map((p) => isoMs(p.ts)), ...history.keys()]);
  return [...set].sort((a, b) => a - b);
}

/** Index of the last point at or before t (0 when t is before the first point). */
export function indexAt(times: number[], t: number): number {
  let lo = 0, hi = times.length - 1, ans = 0;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (times[mid] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}

/** Rule risk per service at t from the API's series (exact point or the last one before). */
export function riskAt(s: State | null, t: number): Record<string, number> | undefined {
  const pts = s?.series ?? [];
  let best: (typeof pts)[number] | undefined;
  for (const p of pts) if (isoMs(p.ts) <= t) best = p;
  return best ? (best.risk as Record<string, number>) : undefined;
}

const ACTIVE = new Set(["REROUTE", "PROBE_START", "PROBE_FAILED", "PROBE_ABORTED"]);
/**
 * The service the controller was acting on at t, from the audit events only:
 *  - rerouted/probing: the last REROUTE/PROBE_* for that culprit at or before t has no RELEASE after it (up to t);
 *  - otherwise an ACTION_BLOCKED in the `recentMs` before t.
 * Returns the most recent such event's culprit, or null.
 */
export function focusAt(events: AuditEvent[], t: number, recentMs = 60_000): { culprit: string; event: AuditEvent } | null {
  const last: Record<string, AuditEvent> = {};
  let blocked: AuditEvent | null = null;
  for (const e of events) {
    const et = isoMs(e.ts);
    if (et > t) continue;
    const who = e.culprit ?? e.node;
    if (!who) continue;
    if (ACTIVE.has(e.event) || e.event === "RELEASE") last[who] = e;
    if (e.event === "ACTION_BLOCKED" && t - et <= recentMs && (!blocked || isoMs(blocked.ts) <= et)) blocked = e;
  }
  const active = Object.entries(last).filter(([, e]) => ACTIVE.has(e.event)).sort((a, b) => isoMs(b[1].ts) - isoMs(a[1].ts))[0];
  if (active) return { culprit: active[0], event: active[1] };
  if (blocked) return { culprit: (blocked.culprit ?? blocked.node)!, event: blocked };
  return null;
}

/** Latest VirtualService subset weights from audit events at or before t (REROUTE, PROBE_START, PROBE_FAILED, RELEASE). */
export function weightsAt(events: AuditEvent[], t: number): { virtualService: string; weights: Record<string, number>; event: string } | null {
  let hit: { virtualService: string; weights: Record<string, number>; event: string } | null = null;
  for (const e of events) {
    if (isoMs(e.ts) > t || !e.weights) continue;
    hit = { virtualService: e.virtual_service ?? "reviews", weights: e.weights, event: e.event };
  }
  return hit;
}

/** Services the controller itself labelled as victims (SUPPRESSED_VICTIM) in the window before t. */
export function victimsAt(events: AuditEvent[], t: number, windowMs = 60_000): string[] {
  const out = new Set<string>();
  for (const e of events) {
    const et = isoMs(e.ts);
    if (e.event === "SUPPRESSED_VICTIM" && e.node && et <= t && t - et <= windowMs) out.add(e.node);
  }
  return [...out].sort();
}

/** Bookinfo's call graph (CLAUDE.md, "Bookinfo facts"), merged with any edges actually seen, so the layout is stable. */
export const BOOKINFO_EDGES = [
  { source: "productpage", destination: "details" }, { source: "productpage", destination: "reviews" }, { source: "reviews", destination: "ratings" },
];
export function topologyOf(history: Map<number, SnapshotView>, nodes: string[]) {
  const seen = new Map(BOOKINFO_EDGES.map((e) => [`${e.source}>${e.destination}`, e]));
  for (const s of history.values()) for (const e of s.edges) seen.set(`${e.source}>${e.destination}`, { source: e.source, destination: e.destination });
  const ids = new Set(nodes);
  for (const e of seen.values()) { ids.add(e.source); ids.add(e.destination); }
  return { nodes: [...ids].sort(), edges: [...seen.values()] };
}

/**
 * Splits Bookinfo's `reviews` service into its Kubernetes subsets (`reviews-v1`, which skips `ratings`, and
 * `reviews-v2/v3`, which call `ratings`) using the active VirtualService weights. Shows traffic visibly
 * redirecting onto `reviews-v1` on REROUTE and splitting 70/30 during PROBE_START.
 */
export function expandBookinfoSubsets(opts: {
  topology: { nodes: string[]; edges: { source: string; destination: string }[] };
  edges: Edge[];
  risk?: Record<string, number>;
  weights?: Record<string, number> | null;
  dimmed: string[];
}) {
  const { topology, edges, risk, weights, dimmed } = opts;
  const w = weights ?? { v1: 34, v2: 33, v3: 33 };
  const raw1 = Math.max(0, w.v1 ?? 0), raw23 = Math.max(0, (w.v2 ?? 0) + (w.v3 ?? 0));
  const tot = raw1 + raw23 || 100;
  const s1 = raw1 / tot, s23 = raw23 / tot;

  const nodes = topology.nodes.flatMap((n) => (n === "reviews" ? ["reviews-v1", "reviews-v2/v3"] : [n]));
  const topoEdges = topology.edges.flatMap((e) => {
    if (e.source === "productpage" && e.destination === "reviews") {
      return [
        { source: "productpage", destination: "reviews-v1" },
        { source: "productpage", destination: "reviews-v2/v3" },
      ];
    }
    if (e.source === "reviews" && e.destination === "ratings") {
      return [{ source: "reviews-v2/v3", destination: "ratings" }];
    }
    return [e];
  });

  const rr = edges.find((e) => e.source === "reviews" && e.destination === "ratings");
  const outEdges: { source: string; destination: string; request_rate: number; error_rate: number; latency_p95: number }[] = [];
  for (const e of edges) {
    if (e.source === "productpage" && e.destination === "reviews") {
      const v1Lat = s1 > 0 ? (rr && rr.latency_p95 >= 50 ? Math.max(5, e.latency_p95 - rr.latency_p95) : e.latency_p95) : 0;
      outEdges.push(
        { source: "productpage", destination: "reviews-v1", request_rate: e.request_rate * s1, error_rate: e.error_rate * s1, latency_p95: v1Lat },
        { source: "productpage", destination: "reviews-v2/v3", request_rate: e.request_rate * s23, error_rate: e.error_rate * s23, latency_p95: s23 > 0 ? e.latency_p95 : 0 },
      );
    } else if (e.source === "reviews" && e.destination === "ratings") {
      outEdges.push({ ...e, source: "reviews-v2/v3" });
    } else {
      outEdges.push(e);
    }
  }

  const outRisk = risk ? { ...risk } : undefined;
  if (outRisk) {
    if (s1 > 0) outRisk["reviews-v1"] = 0;
    if (s23 > 0 && risk?.reviews !== undefined) outRisk["reviews-v2/v3"] = risk.reviews;
    delete outRisk.reviews;
  }
  const outDimmed = dimmed.flatMap((n) => (n === "reviews" ? ["reviews-v2/v3"] : [n]));
  const nodeLabel = { "reviews-v1": "reviews-v1 (bypass)", "reviews-v2/v3": "reviews-v2/v3" };
  return { topology: { nodes, edges: topoEdges }, edges: outEdges, risk: outRisk, dimmed: outDimmed, nodeLabel };
}

/** Events worth a timeline row: decisions, probes, releases, rejections, shadow drift, and fallback scoring. */
export const TIMELINE_KINDS = [
  "REROUTE", "SCALE_OUT", "SCALE_RELEASE", "ACTION_BLOCKED", "SUPPRESSED_VICTIM",
  "PROBE_START", "PROBE_FAILED", "PROBE_ABORTED", "RELEASE", "SHADOW_DRIFT", "SNAPSHOT_REJECTED", "SCORED",
] as const;
