import { describe, expect, it } from "vitest";
import { bookinfoReroute, boutiqueStory } from "../data/recorded";
const recorded = { boutique_story: boutiqueStory, bookinfo_reroute: bookinfoReroute };
import {
  LAT_FULL_MS, PALETTE, latencyColor, latencyHeat, layout3d, particleCounts, rateToSpeed, rateToWidth, riskTone, sceneSummary, versionShares,
} from "./visual";

describe("latency -> colour", () => {
  it("is cool at or below the edge's normal and fully warm at LAT_FULL_MS above it", () => {
    expect(latencyHeat(5, 5)).toBe(0);
    expect(latencyHeat(3, 5)).toBe(0);                          // faster than normal never heats
    expect(latencyHeat(5 + LAT_FULL_MS, 5)).toBeCloseTo(1, 6);
    expect(latencyHeat(2000, 5)).toBe(1);                      // clamped
    expect(latencyColor(5, 5)).toEqual(PALETTE.dark.cool);
    latencyColor(5 + LAT_FULL_MS, 5).forEach((c, i) => expect(c).toBeCloseTo(PALETTE.dark.warm[i], 9));
  });
  it("increases monotonically with latency", () => {
    const h = [0, 10, 25, 50, 100, 150, 237].map((x) => latencyHeat(5 + x, 5));
    for (let i = 1; i < h.length; i++) expect(h[i]).toBeGreaterThan(h[i - 1]);
  });
  it("shows an idle edge as grey whatever its stale p95 says", () => {
    expect(latencyColor(240, 5, 0)).toEqual(PALETTE.dark.idle);
    expect(latencyColor(240, 5, 0, "light")).toEqual(PALETTE.light.idle);
  });
  it("judges against the reference: a normal 93 ms page is cool, a 2.3 s page is warm", () => {
    expect(latencyHeat(94, 92.7)).toBeLessThan(0.1);
    expect(latencyHeat(2350, 92.7)).toBe(1);
  });
});

describe("rate -> particle speed and width", () => {
  it("has no particles without traffic", () => {
    expect(rateToSpeed(0)).toBe(0);
    expect(rateToSpeed(-1)).toBe(0);
    expect(rateToSpeed(NaN)).toBe(0);
  });
  it("is strictly increasing, then capped", () => {
    const s = [0.02, 0.04, 0.2, 0.5, 1, 3, 10, 30].map(rateToSpeed);
    for (let i = 1; i < s.length; i++) expect(s[i]).toBeGreaterThan(s[i - 1]);
    expect(rateToSpeed(1e6)).toBe(0.6);
    expect(rateToSpeed(0.04)).toBeGreaterThan(0);              // the rare checkout path still moves
  });
  it("widths grow with traffic and idle edges stay as hairlines", () => {
    expect(rateToWidth(0)).toBeLessThan(rateToWidth(0.04));
    expect(rateToWidth(0.5)).toBeLessThan(rateToWidth(3));
    expect(rateToWidth(1e6)).toBe(0.075);
  });
  it("shares a particle budget by traffic and gives idle edges none", () => {
    const c = particleCounts([0, 0.04, 3], 100);
    expect(c[0]).toBe(0);
    expect(c[2]).toBeGreaterThan(c[1]);
    expect(c[1]).toBeGreaterThanOrEqual(2);
    expect(particleCounts([0, 0], 100)).toEqual([0, 0]);
  });
});

describe("risk tone and version shares", () => {
  it("uses the controller thresholds 0.60 and 0.85", () => {
    expect([riskTone(undefined), riskTone(0.59), riskTone(0.6), riskTone(0.849), riskTone(0.85)]).toEqual(["idle", "ok", "warn", "warn", "crit"]);
  });
  it("normalises VirtualService weights and drops zero versions", () => {
    expect(versionShares({ v1: 100, v2: 0, v3: 0 })).toEqual([{ version: "v1", share: 1 }]);
    expect(versionShares({ v2: 15, v3: 15, v1: 70 }).map((x) => x.version)).toEqual(["v1", "v2", "v3"]);
    expect(versionShares({ v1: 34, v2: 33, v3: 33 }).reduce((a, x) => a + x.share, 0)).toBeCloseTo(1, 9);
    expect(versionShares({})).toEqual([]);
  });
});

describe("3D layout of a real snapshot", () => {
  const topo = recorded.boutique_story.topology;
  const pos = layout3d(topo.nodes, topo.edges);
  it("places all 11 Boutique services at distinct points with calls pointing deeper (x grows)", () => {
    expect(Object.keys(pos)).toHaveLength(11);
    expect(new Set(Object.values(pos).map((p) => `${p.x},${p.y},${p.z}`)).size).toBe(11);
    for (const e of topo.edges) expect(pos[e.destination].x).toBeGreaterThan(pos[e.source].x);
  });
  it("centres the scene on the origin in x", () => {
    const xs = Object.values(pos).map((p) => p.x);
    expect(Math.min(...xs) + Math.max(...xs)).toBeCloseTo(0, 9);
  });
});

describe("recorded data", () => {
  it("names a source with a SHA-256 for every block", () => {
    for (const block of [recorded.boutique_story, recorded.bookinfo_reroute]) {
      expect(block.sources.length).toBeGreaterThan(0);
      for (const s of block.sources) expect(s.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });
  it("text summary reports the slow calls of the faulted snapshot against the pre-fault reference", () => {
    const st = recorded.boutique_story;
    const s = st.snapshots.find((x) => x.t_s > 55 && x.t_s < 65)!;
    const text = sceneSummary({ nodes: st.topology.nodes, edges: s.edges, risk: s.rule, riskLabel: "rule risk", refs: st.reference.edges });
    expect(text).toContain("11 services");
    expect(text).toMatch(/productcatalogservice p95 2\d\d ms/);
    expect(text).toContain("loadgenerator to frontend");
  });
});
