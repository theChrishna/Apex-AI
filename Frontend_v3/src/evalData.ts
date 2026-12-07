/**
 * Read numbers out of result-file tables for the Evaluation charts. Cells stay as written in the files; these helpers
 * only parse them ("0.334 ± 0.036", "7/8", "**0.983**"). Anything unparsable is null and the chart says so.
 */
import type { MdTable } from "./api";

export interface Num { v: number; sd: number | null }
const clean = (c: string) => c.replace(/\*\*/g, "").trim();

/** "0.569", "0.334 ± 0.036", "**0.983**" -> {v, sd}; "n/a", "-" -> null. */
export function parseNum(cell: string | undefined): Num | null {
  if (cell === undefined) return null;
  const m = clean(cell).match(/^(-?\d+(?:\.\d+)?)\s*(?:±|\+\/-)\s*(\d+(?:\.\d+)?)$|^(-?\d+(?:\.\d+)?)$/);
  if (!m) return null;
  return m[3] !== undefined ? { v: Number(m[3]), sd: null } : { v: Number(m[1]), sd: Number(m[2]) };
}

/** "7/8" -> {n: 7, d: 8}. */
export function parseFrac(cell: string | undefined): { n: number; d: number } | null {
  const m = cell ? clean(cell).match(/^(\d+)\s*\/\s*(\d+)$/) : null;
  return m ? { n: Number(m[1]), d: Number(m[2]) } : null;
}

export const findTable = (tables: MdTable[] | undefined, headingStart: string, firstHeader?: string) =>
  tables?.find((t) => t.heading.startsWith(headingStart) && (!firstHeader || t.header.includes(firstHeader)));

/** Column of a table as {row label -> cell}, label from column 0. */
export function column(t: MdTable | undefined, col: string): Record<string, string> {
  if (!t) return {};
  const i = t.header.indexOf(col);
  if (i < 0) return {};
  return Object.fromEntries(t.rows.map((r) => [clean(r[0]), r[i]]));
}

/** The "Mean" row of a per-fold table, as {column -> cell}. */
export function meanRow(t: MdTable | undefined): Record<string, string> | null {
  const r = t?.rows.find((x) => /mean/i.test(clean(x[0])));
  return r && t ? Object.fromEntries(t.header.map((h, i) => [h, r[i]])) : null;
}

/** Plain-language names for the scorer keys the result files use. */
export const SCORER: Record<string, string> = {
  edge: "Per-edge envelope", baseline: "Per-service envelope", baseline_clamp: "Per-service, capped", rule: "Hand-set rule",
  mlp: "MLP", "mlp (5 seeds avg)": "MLP (5 seeds)", gnn: "GNN", gnn_degree: "GNN + degree", p95: "p95 latency",
  "p95-BL": "p95 latency baseline", "CS(raw)": "Culprit rule (in − out)", "CS(log1p)": "Culprit rule, log1p", MLP: "MLP (no graph)", GNN: "GNN",
};
export const scorerName = (k: string) => SCORER[clean(k)] ?? clean(k);

/** Per fault type, how many episodes each scorer caught: { scorer: { type: {n, d} } }. */
export function caughtGrid(t: MdTable | undefined) {
  const out: Record<string, Record<string, { n: number; d: number; wrong: number | null; delay: string }>> = {};
  if (!t) return out;
  const si = t.header.indexOf("scorer"), ti = t.header.indexOf("fault type"), ci = t.header.indexOf("caught"),
    wi = t.header.indexOf("wrong service first"), di = Math.max(t.header.indexOf("median detection delay"), t.header.indexOf("median delay"));
  for (const r of t.rows) {
    const f = parseFrac(r[ci]);
    if (!f) continue;
    const s = si >= 0 ? clean(r[si]) : "controller";
    (out[s] ??= {})[clean(r[ti])] = { ...f, wrong: wi >= 0 ? Number(r[wi]) : null, delay: di >= 0 ? clean(r[di]) : "" };
  }
  return out;
}
