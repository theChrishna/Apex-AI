/**
 * Static fallback data used only when /api/state or /api/evaluation is unavailable (e.g. static Vercel hosting
 * without the local Python API). Every value comes from the repo's own extracted build files (`recorded.json`
 * and `generated/evaluation.json`); when the local API is running, live/replay responses take precedence.
 */
import { AuditEvent, Edge, Evaluation, NODES, NodeId, NodeStat, SnapshotView, State } from "./api";
import { bookinfoReroute, RecSnapshot } from "./data/recorded";
import evalJson from "./generated/evaluation.json";

function toSnapshotView(s: RecSnapshot): SnapshotView {
  const nodes: Partial<Record<NodeId, NodeStat>> = {};
  for (const id of NODES) {
    const incoming = s.edges.filter((e) => e.destination === id);
    const outgoing = s.edges.filter((e) => e.source === id);
    const inRate = incoming.reduce((a, e) => a + e.request_rate, 0);
    const outRate = outgoing.reduce((a, e) => a + e.request_rate, 0);
    const inLat = s.in_lat[id] ?? (inRate > 0 ? incoming.reduce((a, e) => a + e.latency_p95 * e.request_rate, 0) / inRate : 0);
    const outLat = outRate > 0 ? outgoing.reduce((a, e) => a + e.latency_p95 * e.request_rate, 0) / outRate : 0;
    const inErr = inRate > 0 ? incoming.reduce((a, e) => a + e.error_rate, 0) / inRate : 0;
    nodes[id] = {
      risk_rule: Number((s.rule[id] ?? 0).toFixed(3)),
      in_lat: Number(inLat.toFixed(1)),
      out_lat: Number(outLat.toFixed(1)),
      in_rate: Number(inRate.toFixed(3)),
      in_err: Number(inErr.toFixed(4)),
    };
  }
  const edges: Edge[] = s.edges.map((e) => ({
    source: e.source as NodeId,
    destination: e.destination as NodeId,
    request_rate: e.request_rate,
    error_rate: e.error_rate,
    latency_p95: e.latency_p95,
  }));
  return { ts: s.ts, edges, valid: true, reject_reason: null, nodes };
}

let cachedSnaps: SnapshotView[] | null = null;
/** All Bookinfo snapshots from the recorded acting run, for populating Overview's scrubber on static hosts. */
export function staticHistorySnapshots(): SnapshotView[] {
  return (cachedSnaps ??= bookinfoReroute.snapshots.map(toSnapshotView));
}

/** Static State built from the recorded Oct 29 Bookinfo acting run (REROUTE -> PROBE_START -> RELEASE). */
export function staticState(): State {
  const snaps = staticHistorySnapshots();
  const last = snaps[snaps.length - 1] ?? null;
  const events: AuditEvent[] = bookinfoReroute.events.map((e) => ({
    ts: e.ts,
    event: e.event,
    stream: "gnn",
    node: e.node,
    culprit: e.culprit,
    risk: e.risk,
    reason: e.reason,
    why: e.why,
    virtual_service: e.virtual_service,
    weights: e.weights,
    dry_run: e.dry_run,
    scorer_source: e.source ?? "primary",
  }));
  return {
    mode: "REPLAY",
    label: "REPLAY of the 2026-10-29 Bookinfo acting run (static build data, no local API connected)",
    now: last?.ts ?? new Date().toISOString(),
    wall_now: new Date().toISOString(),
    replay: null,
    status: {
      snapshot_age_s: 0,
      snapshot_stale: false,
      scorer_in_use: "gnn",
      scorer_source: "GNN",
      controller_running: false,
      note: "static build snapshot: run the local API for live cluster telemetry",
    },
    snapshot: last,
    series: bookinfoReroute.snapshots.map((s) => ({ ts: s.ts, risk: s.rule as Partial<Record<NodeId, number>> })),
    mesh: { gnn: { state: "NORMAL", culprits: {} } },
    streams: [{
      name: "gnn",
      path: "live_demo/audit_A_20261029T053627Z.jsonl",
      age_s: 0,
      stale: false,
      fallback_scored: 0,
      scored_total: 21,
      dry_run: false,
      last_scored: null,
    }],
    events,
    import_error: null,
  };
}

/** Build-time extracted evaluation tables (same 4 markdown files served by /api/evaluation locally). */
export function staticEvaluation(): Evaluation {
  return evalJson as unknown as Evaluation;
}
