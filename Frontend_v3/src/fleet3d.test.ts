import { describe, expect, it } from "vitest";
import type { FleetState } from "./fleet";
import { fleetCulprits, platform } from "./fleet3d";

const st = (cluster: string, ids: string[], edges: [string, string][], culprits: Record<string, string> = {}): FleetState => ({
  cluster, now: "", scorer: "edge",
  graph: { ts: "", age_s: 5, stale: false, subsets: null,
    nodes: ids.map((id, i) => ({ id, risk: i / 10, in_lat: 5, out_lat: 0, in_rate: 1 })),
    edges: edges.map(([source, destination]) => ({ source, destination, request_rate: 1, latency_p95: 5, error_rate: 0 })) },
  series: [], controller: { last_scored: null, age_s: null, running: true, shadow: true },
  mesh: { state: Object.keys(culprits).length ? "REROUTED" : "NORMAL", culprits }, decisions: [],
});

describe("fleet platform", () => {
  const a = st("bookinfo", ["productpage", "reviews", "ratings"], [["productpage", "reviews"], ["reviews", "ratings"]], { ratings: "REROUTED" });
  const b = st("boutique", ["frontend", "reviews"], [["frontend", "reviews"]]);
  const p = platform([a, b]);
  it("keeps same-named services of different clusters apart", () => {
    expect(p.topology.nodes).toContain("bookinfo/reviews");
    expect(p.topology.nodes).toContain("boutique/reviews");
    expect(p.label["boutique/reviews"]).toBe("reviews");
  });
  it("puts each cluster on its own island, islands side by side without overlap", () => {
    expect(p.islands.map((i) => i.label)).toEqual(["bookinfo", "boutique"]);
    const [i, j] = p.islands;
    expect(j.x - i.x).toBeGreaterThan(i.r + j.r);
    for (const n of ["productpage", "reviews", "ratings"]) {
      const q = p.positions[`bookinfo/${n}`];
      expect(Math.hypot(q.x - i.x, q.z - i.z)).toBeLessThan(i.r);
    }
  });
  it("carries the fleet API's risk and edges, prefixed", () => {
    expect(p.risk["bookinfo/ratings"]).toBe(0.2);
    expect(p.edges.map((e) => `${e.source}>${e.destination}`)).toContain("bookinfo/reviews>bookinfo/ratings");
  });
  it("focuses only culprits a controller holds", () => {
    expect(fleetCulprits([a, b])).toEqual(["bookinfo/ratings"]);
  });
  it("handles a cluster without a snapshot", () => {
    const empty = { ...b, cluster: "empty", graph: null };
    expect(platform([empty]).islands[0].sub).toMatch(/^0 services/);
  });
});
