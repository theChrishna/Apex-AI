/** DEV ONLY: a two-cluster FleetState built from the recorded snapshots in recorded.json, to check the Fleet layout
 *  without a read token. Imported only behind `import.meta.env.DEV`, so production builds never contain it. */
import { bookinfoReroute, boutiqueStory } from "../data/recorded";
import type { FleetState } from "../fleet";
import { snapshotAt } from "../story";

export function fleetFixture(): FleetState[] {
  const make = (cluster: string, rec: typeof boutiqueStory | typeof bookinfoReroute, t: number): FleetState => {
    const s = snapshotAt(rec, t);
    const ids = rec.topology.nodes;
    return {
      cluster, now: s.ts, scorer: "rule (fixture)",
      graph: { ts: s.ts, age_s: 0, stale: false, subsets: null,
        nodes: ids.map((id) => ({ id, risk: s.rule[id] ?? 0, in_lat: s.in_lat[id] ?? 0, out_lat: 0, in_rate: 0 })),
        edges: s.edges.map((e) => ({ ...e })) },
      series: rec.snapshots.map((x) => ({ ts: x.ts, risk: x.rule })),
      controller: { last_scored: null, age_s: 0, running: true, shadow: true },
      mesh: { state: "NORMAL", culprits: {} },
      decisions: rec.events.filter((e) => e.event !== "SCORED").map((e) => ({ ...e })),
    };
  };
  return [make("bookinfo (fixture)", bookinfoReroute, -26), make("boutique (fixture)", boutiqueStory, 59)];
}
