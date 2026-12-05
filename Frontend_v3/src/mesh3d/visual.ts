/**
 * Pure data -> visual mappings for the 3D mesh (and the 2D fallback). No three.js here, so it is unit-tested.
 * Every visual channel maps to ONE snapshot field; nothing here invents a value.
 */
import { errShare, layout } from "../fleet";

export interface EdgeIn {
  source: string; destination: string; request_rate: number; latency_p95: number; error_rate: number;
  src_request_rate?: number; src_error_rate?: number;
}
export type RGB = [number, number, number];

/** Controller thresholds (config.py): act above 0.85, release below 0.60. */
export const ACT_RISK = 0.85;
export const RELEASE_RISK = 0.6;
/** Latency excess at which an edge is fully amber. Istio p95 is bucketed, so a 150 ms fault often reads ~240 ms. */
export const LAT_FULL_MS = 200;
/** Error share at or above which particles flicker red (same 5% as the 2D fleet graph). */
export const ERR_SHOW = 0.05;

const hex = (h: string): RGB => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as RGB;
export const PALETTE = {
  // neutral: a service with traffic whose risk was not recorded (e.g. the controller logs only its top service)
  dark: { cool: hex("#22d3ee"), warm: hex("#f5a524"), crit: hex("#ff4d5e"), ok: hex("#22d3ee"), idle: hex("#5b6b84"), warn: hex("#f5a524"), neutral: hex("#8aa4c2") },
  light: { cool: hex("#0e7490"), warm: hex("#b45309"), crit: hex("#be123c"), ok: hex("#0e7490"), idle: hex("#94a3b8"), warn: hex("#b45309"), neutral: hex("#64748b") },
};
export type Theme = keyof typeof PALETTE;

export const mix = (a: RGB, b: RGB, t: number): RGB => [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * t) as RGB;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** 0..1 heat of an edge: log-scaled excess of p95 over its normal (`refMs`, 0 when no reference is known). */
export function latencyHeat(p95: number, refMs = 0): number {
  const excess = Math.max(0, p95 - refMs);
  return clamp01(Math.log1p(excess / 10) / Math.log1p(LAT_FULL_MS / 10));
}

/** Edge colour: cool cyan at its normal latency, amber at LAT_FULL_MS above it. Idle (no traffic) is grey. */
export function latencyColor(p95: number, refMs = 0, rate = 1, theme: Theme = "dark"): RGB {
  const p = PALETTE[theme];
  if (rate <= 0) return p.idle;
  return mix(p.cool, p.warm, latencyHeat(p95, refMs));
}

/** Particle speed in edge lengths per second. 0 req/s -> 0 (no particles); log-scaled and capped so 3 req/s and
 *  300 req/s both stay readable. Strictly increasing in rate. */
export function rateToSpeed(rate: number): number {
  if (!(rate > 0)) return 0;
  return Math.min(0.6, 0.08 + 0.22 * Math.log10(1 + rate * 10) / 2);
}

/** Edge tube radius in world units. Idle edges stay visible as hairlines. */
export function rateToWidth(rate: number): number {
  if (!(rate > 0)) return 0.018;
  return Math.min(0.075, 0.02 + 0.02 * Math.log10(1 + rate * 10));
}

/** How many particles an edge gets out of a scene budget, by log traffic share. Idle edges get none. */
export function particleCounts(rates: number[], budget: number): number[] {
  const w = rates.map((r) => (r > 0 ? Math.log10(1 + r * 10) + 0.25 : 0));
  const total = w.reduce((a, b) => a + b, 0);
  if (!total) return rates.map(() => 0);
  return w.map((x) => (x ? Math.max(2, Math.round((x / total) * budget)) : 0));
}

/** Share of failed calls on the edge (caller-side counts preferred), the probability a particle shows red. */
export const errorShare = (e: EdgeIn) => errShare(e);

export type Tone = "ok" | "warn" | "crit" | "idle";
export const riskTone = (r: number | undefined): Tone =>
  r === undefined ? "idle" : r >= ACT_RISK ? "crit" : r >= RELEASE_RISK ? "warn" : "ok";
export const riskColor = (r: number | undefined, theme: Theme = "dark"): RGB => PALETTE[theme][riskTone(r)];

/** Normalised traffic shares from VirtualService weights; zero-weight versions are dropped. */
export function versionShares(weights: Record<string, number>): { version: string; share: number }[] {
  const items = Object.entries(weights).filter(([, w]) => w > 0).sort(([a], [b]) => a.localeCompare(b));
  const total = items.reduce((a, [, w]) => a + w, 0);
  return total ? items.map(([version, w]) => ({ version, share: w / total })) : [];
}

export interface Pos3 { x: number; y: number; z: number }
/** 3D positions from the tested column-by-call-depth layout in fleet.ts: x = depth, y = row centred per column,
 *  z = a small alternating offset so parallel edges do not overlap when the camera orbits. */
export function layout3d(nodes: string[], edges: { source: string; destination: string }[], dx = 3.2, dy = 1.9, dz = 0.9) {
  const l = layout(nodes, edges);
  const perCol: Record<number, number> = {};
  for (const n of nodes) perCol[l.level[n]] = (perCol[l.level[n]] ?? 0) + 1;
  const pos: Record<string, Pos3> = {};
  for (const n of nodes) {
    const c = l.level[n], r = l.row[n], k = perCol[c];
    pos[n] = { x: (c - (l.columns - 1) / 2) * dx, y: ((k - 1) / 2 - r) * dy, z: (r % 2 ? 1 : -1) * (k > 1 ? dz : 0) };
  }
  return pos;
}

/** Plain-text state of the scene for screen readers (the canvas itself is a picture). */
export function sceneSummary(opts: {
  nodes: string[]; edges: EdgeIn[]; risk?: Record<string, number>; riskLabel?: string; focus?: string | null; refs?: Record<string, number>; edgesKnown?: boolean;
}): string {
  const { nodes, edges, risk, riskLabel = "risk", focus, refs = {}, edgesKnown = true } = opts;
  const live = edges.filter((e) => e.request_rate > 0);
  const hot = live
    .map((e) => ({ e, heat: latencyHeat(e.latency_p95, refs[`${e.source}>${e.destination}`] ?? 0) }))
    .filter((x) => x.heat >= 0.5)
    .sort((a, b) => b.e.latency_p95 - a.e.latency_p95)
    .map(({ e }) => `${e.source} to ${e.destination} p95 ${e.latency_p95.toFixed(0)} ms`);
  const failing = live.filter((e) => errorShare(e) >= ERR_SHOW).map((e) => `${e.source} to ${e.destination} ${(errorShare(e) * 100).toFixed(0)}% failed`);
  const atRisk = risk ? nodes.filter((n) => (risk[n] ?? 0) >= ACT_RISK).map((n) => `${n} ${riskLabel} ${risk[n].toFixed(2)}`) : [];
  return [
    edgesKnown ? `${nodes.length} services, ${live.length} of ${edges.length} calls carrying traffic.` : `${nodes.length} services. Call latency and traffic for this moment were not received by this page.`,
    !edgesKnown ? "" : hot.length ? `Slow calls: ${hot.join("; ")}.` : "No call is slow compared with its normal latency.",
    edgesKnown && failing.length ? `Failing calls: ${failing.join("; ")}.` : "",
    risk ? (atRisk.length ? `At or above the act threshold ${ACT_RISK}: ${atRisk.join("; ")}.` : `No service at or above ${riskLabel} ${ACT_RISK}.`) : "",
    focus ? `Focused service: ${focus}.` : "",
  ].filter(Boolean).join(" ");
}
