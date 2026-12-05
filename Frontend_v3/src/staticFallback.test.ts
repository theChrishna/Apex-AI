import { describe, expect, it } from "vitest";
import { fmtClock, fmtStamp, fmtTime } from "./api";
import { staticEvaluation, staticHistorySnapshots, staticState } from "./staticFallback";

describe("staticFallback", () => {
  it("builds a valid REPLAY state from recorded Bookinfo snapshots and acting events", () => {
    const s = staticState();
    const snaps = staticHistorySnapshots();
    expect(s.mode).toBe("REPLAY");
    expect(s.replay).toBeNull();
    expect(snaps.length).toBeGreaterThan(10);
    expect(s.series).toHaveLength(snaps.length);
    expect(s.events.some((e) => e.event === "REROUTE" && e.dry_run === false)).toBe(true);
    expect(s.events.some((e) => e.event === "RELEASE")).toBe(true);
    expect(s.snapshot?.nodes.reviews?.in_rate).toBeGreaterThan(0);
  });

  it("exposes build-time extracted evaluation tables", () => {
    const ev = staticEvaluation();
    expect(ev.loeo.tables.length).toBeGreaterThan(0);
    expect(ev.controls.tables.length).toBeGreaterThan(0);
    expect(ev.shadow.tables.length).toBeGreaterThan(0);
    expect(ev.policy.tables.length).toBeGreaterThan(0);
  });

  it("formats live ISO timestamps using viewer local time", () => {
    const iso = "2026-12-05T06:09:27.123456+00:00";
    const d = new Date(Date.parse("2026-12-05T06:09:27.123+00:00"));
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    expect(fmtTime(iso)).toBe(`${hh}:${mm}:${ss}`);
    expect(fmtClock(d.getTime())).toBe(`${hh}:${mm}:${ss}`);
    expect(fmtStamp(iso)).toContain(`${d.getFullYear()}, ${hh}:${mm}:${ss}`);
  });
});
