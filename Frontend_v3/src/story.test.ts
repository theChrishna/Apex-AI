import { describe, expect, it } from "vitest";
import { bookinfoReroute, boutiqueStory } from "./data/recorded";
import { bookinfoFacts, boutiqueFacts, eventAt, fmtMs, ruleMisses, snapshotAt } from "./story";

describe("Boutique story facts come from the recording", () => {
  const f = boutiqueFacts();
  it("names the injected service and its callers from the topology", () => {
    expect(f.culprit).toBe(boutiqueStory.fault.node);
    expect(f.callers).toEqual(["checkoutservice", "frontend", "recommendationservice"]);
  });
  it("finds the page latency before and at the peak of the fault", () => {
    expect(f.pagePre).toBeGreaterThan(50);
    expect(f.pagePre).toBeLessThan(150);
    expect(f.pagePeak).toBeGreaterThan(1000);
  });
  it("uses the controller's own recorded events, in time order", () => {
    expect(f.firstTop?.top).toBe(f.culprit);
    expect(f.blocked?.event).toBe("ACTION_BLOCKED");
    expect(f.blocked!.t_s).toBeGreaterThan(f.firstTop!.t_s);
  });
  it("counts rule misses so the numbers add up", () => {
    const m = f.misses;
    expect(m.wrong + m.tied + m.alone).toBe(m.snapshots);
    expect(m.snapshots).toBeGreaterThan(5);
  });
});

describe("ruleMisses", () => {
  const rec = {
    ...boutiqueStory,
    snapshots: [
      { ts: "", t_s: 40, nodes: [], edges: [], in_lat: {}, rule: { a: 1, b: 0.5 } },
      { ts: "", t_s: 50, nodes: [], edges: [], in_lat: {}, rule: { a: 1, b: 1 } },
      { ts: "", t_s: 60, nodes: [], edges: [], in_lat: {}, rule: { a: 0.2, b: 0.9 } },
      { ts: "", t_s: 999, nodes: [], edges: [], in_lat: {}, rule: { a: 0, b: 1 } },
    ],
  };
  it("classifies each snapshot in the window as alone on top, tied or wrong", () => {
    expect(ruleMisses(rec, "a", 30, 240)).toEqual({ snapshots: 3, wrong: 1, tied: 1, alone: 1 });
  });
});

describe("Bookinfo reroute facts", () => {
  const f = bookinfoFacts();
  it("reads REROUTE, PROBE_START and RELEASE from the audit log", () => {
    expect(f.reroute?.weights).toEqual({ v1: 100, v2: 0, v3: 0 });
    expect(f.probe?.weights).toEqual({ v1: 70, v2: 15, v3: 15 });
    expect(f.release?.weights).toEqual({ v1: 34, v2: 33, v3: 33 });
    expect(f.reroute!.t_s).toBeCloseTo(Number(bookinfoReroute.result.detect_s_after_fault), 0);
  });
  it("finds the first snapshot after the reroute with no reviews -> ratings traffic", () => {
    expect(f.drained).not.toBeNull();
    expect(f.drained!.t_s).toBeGreaterThan(f.reroute!.t_s);
    expect(f.drained!.t_s).toBeLessThan(f.probe!.t_s);
  });
  it("knows the fault was removed before the probe started (so the probe did not face a live fault)", () => {
    expect(f.removedAt).not.toBeNull();
    expect(f.removedAt!).toBeLessThan(f.probe!.t_s);
  });
  it("eventAt gives the controller state at a moment", () => {
    const kinds = ["REROUTE", "PROBE_START", "RELEASE"];
    expect(eventAt(bookinfoReroute.events, 0, kinds)).toBeNull();
    expect(eventAt(bookinfoReroute.events, 150, kinds)?.event).toBe("REROUTE");
    expect(eventAt(bookinfoReroute.events, 400, kinds)?.event).toBe("RELEASE");
  });
});

describe("helpers", () => {
  it("picks the nearest snapshot", () => {
    expect(Math.abs(snapshotAt(boutiqueStory, 60).t_s - 60)).toBeLessThan(8);
  });
  it("formats milliseconds", () => {
    expect([fmtMs(92.7), fmtMs(2362), fmtMs(null)]).toEqual(["93 ms", "2.36 s", "n/a"]);
  });
});
