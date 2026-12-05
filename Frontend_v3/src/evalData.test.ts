import { describe, expect, it } from "vitest";
import p4 from "./data/phase4.json";
import { caughtGrid, column, findTable, meanRow, parseFrac, parseNum, scorerName } from "./evalData";

describe("cell parsing", () => {
  it("reads plain numbers, bold numbers and mean ± std", () => {
    expect(parseNum("0.569")).toEqual({ v: 0.569, sd: null });
    expect(parseNum("**0.983**")).toEqual({ v: 0.983, sd: null });
    expect(parseNum("0.334 ± 0.036")).toEqual({ v: 0.334, sd: 0.036 });
  });
  it("refuses anything that is not a number", () => {
    expect([parseNum("n/a"), parseNum("-"), parseNum(""), parseNum(undefined), parseNum("0.9 (old)")]).toEqual([null, null, null, null, null]);
  });
  it("reads caught counts", () => {
    expect(parseFrac("7/8")).toEqual({ n: 7, d: 8 });
    expect(parseFrac("yes")).toBeNull();
  });
});

describe("the real Phase 4 tables", () => {
  it("run3 fresh test: 4 fault types x 8 episodes for the per-edge scorer, 28 caught (REPORT_PHASE4 5b)", () => {
    const g = caughtGrid(findTable(p4.fresh_run3.tables, "What the controller would do", "fault type"));
    expect(Object.keys(g.edge).sort()).toEqual(["abort", "cpu", "crash", "delay"]);
    expect(Object.values(g.edge).every((x) => x.d === 8)).toBe(true);
    expect(Object.values(g.edge).reduce((a, x) => a + x.n, 0)).toBe(28);
  });
  it("deployed controller during run3: 29 of 32 caught (REPORT_PHASE4 5a)", () => {
    const g = caughtGrid(findTable(p4.live_run3.tables, "Deployed", "fault type"));
    expect(Object.values(g.controller).reduce((a, x) => a + x.n, 0)).toBe(29);
  });
  it("run2 Boutique models keep their seed std", () => {
    const ap = column(findTable(p4.boutique_run2.tables, "boutique", "model"), "AP");
    expect(parseNum(ap.mlp)).toEqual({ v: 0.556, sd: 0.044 });
    expect(parseNum(ap.baseline)?.v).toBe(0.569);
  });
  it("finds a Mean row", () => {
    const t = { heading: "x", header: ["Fold", "GNN"], rows: [["0", "1.000"], ["**Mean**", "0.928"]] };
    expect(meanRow(t)).toEqual({ Fold: "**Mean**", GNN: "0.928" });
  });
  it("names scorers in plain words", () => {
    expect(scorerName("edge")).toBe("Per-edge envelope");
    expect(scorerName("something_new")).toBe("something_new");
  });
  it("every Phase 4 block names its file with a SHA-256", () => {
    for (const [k, v] of Object.entries(p4)) if (k !== "generated_by") expect((v as { sha256: string }).sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
