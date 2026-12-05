import { describe, expect, it } from "vitest";
import type { AuditEvent, SnapshotView, State } from "./api";
import { describe as describeEvent, outcome } from "./derive";
import { expandBookinfoSubsets, focusAt, indexAt, remember, riskAt, stepMs, timeline, topologyOf, victimsAt, weightsAt } from "./replay";

const ev = (ts: string, event: string, extra: Partial<AuditEvent> = {}): AuditEvent => ({ ts: `2026-10-26T06:${ts}Z`, event, stream: "gnn", ...extra });
const T = (mmss: string) => Date.parse(`2026-10-26T06:${mmss}Z`);
const snap = (mmss: string): SnapshotView => ({ ts: `2026-10-26T06:${mmss}Z`, edges: [{ source: "productpage", destination: "reviews", request_rate: 0.3, error_rate: 0, latency_p95: 20 }], valid: true, reject_reason: null, nodes: {} });
const state = (snapshot: SnapshotView | null, series: string[] = []) => ({ snapshot, series: series.map((s) => ({ ts: `2026-10-26T06:${s}Z`, risk: { ratings: 0.9 } })) }) as unknown as State;

describe("history buffer", () => {
  it("keeps each received snapshot once, by timestamp", () => {
    let h = new Map<number, SnapshotView>();
    h = remember(h, state(snap("00:00")));
    h = remember(h, state(snap("00:00")));
    h = remember(h, state(snap("00:15")));
    expect([...h.keys()]).toEqual([T("00:00"), T("00:15")]);
    expect(remember(h, state(null))).toBe(h);
  });
  it("builds the scrubber timeline from the risk series plus buffered snapshots, sorted", () => {
    const h = remember(new Map(), state(snap("01:00")));
    expect(timeline(state(null, ["00:30", "00:45"]), h)).toEqual([T("00:30"), T("00:45"), T("01:00")]);
  });
});

describe("scrubbing", () => {
  const times = [T("00:00"), T("00:15"), T("00:30")];
  it("finds the last point at or before t", () => {
    expect(indexAt(times, T("00:20"))).toBe(1);
    expect(indexAt(times, T("00:30"))).toBe(2);
    expect(indexAt(times, T("00:00") - 1)).toBe(0);
  });
  it("steps 15 s of recorded time per step, faster at 4x and 16x", () => {
    expect([stepMs(1), stepMs(4), stepMs(16)]).toEqual([15000, 3750, 937.5]);
  });
  it("reads rule risk from the series at t", () => {
    expect(riskAt(state(null, ["00:00"]), T("00:10"))).toEqual({ ratings: 0.9 });
    expect(riskAt(state(null, ["00:30"]), T("00:10"))).toBeUndefined();
  });
});

describe("focus and victims come only from audit events", () => {
  const events = [
    ev("00:00", "ACTION_BLOCKED", { node: "details", reason: "no_healthy_alternative" }),
    ev("02:00", "REROUTE", { culprit: "ratings" }),
    ev("02:00", "SUPPRESSED_VICTIM", { node: "reviews", culprit: "ratings" }),
    ev("04:00", "PROBE_START", { culprit: "ratings" }),
    ev("05:30", "RELEASE", { culprit: "ratings" }),
  ];
  it("shows a recent ACTION_BLOCKED, then forgets it", () => {
    expect(focusAt(events, T("00:30"))?.culprit).toBe("details");
    expect(focusAt(events, T("01:30"))).toBeNull();
  });
  it("keeps the rerouted culprit in focus through the probe and abort until RELEASE", () => {
    const withAbort = [
      ...events.slice(0, 4),
      ev("04:30", "PROBE_ABORTED", { culprit: "ratings", why: "risk=1.00" }),
      events[4],
    ];
    expect(focusAt(withAbort, T("03:00"))?.culprit).toBe("ratings");
    expect(focusAt(withAbort, T("04:15"))?.event.event).toBe("PROBE_START");
    expect(focusAt(withAbort, T("05:00"))?.event.event).toBe("PROBE_ABORTED");
    expect(focusAt(withAbort, T("06:00"))).toBeNull();
  });
  it("formats industrial events cleanly in derive helpers", () => {
    expect(outcome(ev("04:30", "PROBE_ABORTED"))).toEqual(["Aborted", "crit"]);
    expect(outcome(ev("04:30", "SHADOW_DRIFT"))).toEqual(["Drift", "warn"]);
    const drift = ev("04:30", "SHADOW_DRIFT", { shadow: "gnn_next", primary_top: "details", shadow_top: "ratings", risk_diff: 0.42 });
    expect(describeEvent(drift)).toContain("details vs ratings");
    const sc = ev("04:30", "SCALE_OUT", { culprit: "details", replicas: 2, est_cost_per_hr: 0.25 });
    expect(describeEvent(sc)).toContain("~$0.25/hr");
  });
  it("dims only services the controller called victims, near that moment", () => {
    expect(victimsAt(events, T("02:30"))).toEqual(["reviews"]);
    expect(victimsAt(events, T("04:00"))).toEqual([]);
  });
});

describe("topology", () => {
  it("starts from Bookinfo's call graph and adds edges actually seen", () => {
    const h = new Map([[1, { ...snap("00:00"), edges: [{ source: "productpage", destination: "extra", request_rate: 1, error_rate: 0, latency_p95: 5 }] } as unknown as SnapshotView]]);
    const t = topologyOf(h, ["productpage", "details", "reviews", "ratings"]);
    expect(t.nodes).toEqual(["details", "extra", "productpage", "ratings", "reviews"]);
    expect(t.edges).toHaveLength(4);
  });
});

describe("weightsAt", () => {
  const events = [
    ev("02:00", "REROUTE", { culprit: "ratings", virtual_service: "reviews", weights: { v1: 100, v2: 0, v3: 0 } }),
    ev("04:00", "PROBE_START", { culprit: "ratings", virtual_service: "reviews", weights: { v1: 70, v2: 15, v3: 15 } }),
    ev("05:30", "RELEASE", { culprit: "ratings", virtual_service: "reviews", weights: { v1: 34, v2: 33, v3: 33 } }),
  ];
  it("tracks VirtualService subset weights across reroute, probe, and release", () => {
    expect(weightsAt(events, T("01:00"))).toBeNull();
    expect(weightsAt(events, T("02:30"))).toEqual({ virtualService: "reviews", weights: { v1: 100, v2: 0, v3: 0 }, event: "REROUTE" });
    expect(weightsAt(events, T("04:30"))?.weights).toEqual({ v1: 70, v2: 15, v3: 15 });
    expect(weightsAt(events, T("06:00"))?.event).toBe("RELEASE");
  });
});

describe("expandBookinfoSubsets", () => {
  it("redirects all reviews traffic onto reviews-v1 and stops reviews-v2/v3 on 100% v1 reroute", () => {
    const topo = topologyOf(new Map(), ["productpage", "details", "reviews", "ratings"]);
    const edges = [
      { source: "productpage" as const, destination: "details" as const, request_rate: 0.3, error_rate: 0, latency_p95: 7 },
      { source: "productpage" as const, destination: "reviews" as const, request_rate: 0.3, error_rate: 0, latency_p95: 15 },
    ];
    const ex = expandBookinfoSubsets({
      topology: topo,
      edges,
      risk: { productpage: 0, details: 0.07, reviews: 0.15, ratings: 1 },
      weights: { v1: 100, v2: 0, v3: 0 },
      dimmed: ["reviews"],
    });
    expect(ex.topology.nodes).toContain("reviews-v1");
    expect(ex.topology.nodes).toContain("reviews-v2/v3");
    expect(ex.topology.edges.some((e) => e.source === "reviews-v1" && e.destination === "ratings")).toBe(false);
    expect(ex.edges.find((e) => e.destination === "reviews-v1")?.request_rate).toBeCloseTo(0.3, 6);
    expect(ex.edges.find((e) => e.destination === "reviews-v2/v3")?.request_rate).toBe(0);
    expect(ex.dimmed).toEqual(["reviews-v2/v3"]);
  });
});
