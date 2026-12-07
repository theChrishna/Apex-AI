/**
 * Fleet platform: every cluster's service graph as an island, all islands on one platform. Node ids are prefixed
 * "cluster/service" so two meshes with the same service names never merge. Pure, tested in fleet3d.test.ts.
 */
import type { FleetState } from "./fleet";
import type { EdgeIn, Pos3 } from "./mesh3d/visual";
import { layout3d } from "./mesh3d/visual";

/** Fact about this deployment (REPORT_PHASE6.md, "Limits, stated plainly"); shown on the platform, never guessed. */
export const PLATFORM_FACT = { text: "namespaces of one physical cluster", source: "REPORT_PHASE6.md" };

export function platform(states: FleetState[], scale = 0.8, gap = 1.6) {
  const nodes: string[] = [], edges: EdgeIn[] = [], topoEdges: { source: string; destination: string }[] = [];
  const risk: Record<string, number> = {}, positions: Record<string, Pos3> = {}, label: Record<string, string> = {};
  const islands: { label: string; sub: string; x: number; z: number; r: number }[] = [];
  const shapes = states.map((s) => {
    const ids = s.graph?.nodes.map((n) => n.id) ?? [];
    const es = s.graph?.edges ?? [];
    const l = layout3d(ids, es);
    // lay the graph flat: call depth along x, rows along z
    const pts = Object.fromEntries(Object.entries(l).map(([n, q]) => [n, { x: q.x * scale, z: -q.y * scale, y: 0.25 + q.z * 0.15 }]));
    const r = Math.max(1.2, ...Object.values(pts).map((q) => Math.hypot(q.x, q.z))) + 0.7;
    return { s, ids, es, pts, r };
  });
  const total = shapes.reduce((a, x) => a + 2 * x.r, 0) + gap * Math.max(0, shapes.length - 1);
  let cursor = -total / 2;
  for (const { s, ids, es, pts, r } of shapes) {
    const cx = cursor + r;
    cursor += 2 * r + gap;
    const pre = (n: string) => `${s.cluster}/${n}`;
    for (const n of ids) {
      nodes.push(pre(n));
      positions[pre(n)] = { x: cx + pts[n].x, y: pts[n].y, z: pts[n].z };
      label[pre(n)] = n;
    }
    for (const n of s.graph?.nodes ?? []) risk[pre(n.id)] = n.risk;
    for (const e of es) {
      topoEdges.push({ source: pre(e.source), destination: pre(e.destination) });
      edges.push({ ...e, source: pre(e.source), destination: pre(e.destination) });
    }
    islands.push({ label: s.cluster, sub: `${ids.length} services · ${s.scorer} scorer${s.controller.shadow ? " · shadow" : ""}`, x: cx, z: 0, r });
  }
  return { topology: { nodes, edges: topoEdges }, edges, risk, positions, label, islands };
}

/** Culprits the controllers hold (REROUTED / PROBING), prefixed, for the pulse. The first one is focused. */
export const fleetCulprits = (states: FleetState[]) => states.flatMap((s) => Object.keys(s.mesh.culprits).map((c) => `${s.cluster}/${c}`));
