import { describe, expect, it } from "vitest";
import facts from "./generated/facts.json";
import { stages } from "./pipeline";

describe("pipeline stages use the controller's own config", () => {
  const s = stages(facts.config?.fields as never);
  it("has the eight stages in loop order", () => {
    expect(s.map((x) => x.id)).toEqual(["prometheus", "snapshot", "scorer", "persist", "safety", "patch", "probe", "release"]);
  });
  it("quotes the persistence rule from config.py", () => {
    expect(s[3].rule).toContain("above 0.85 in 3 of the last 4 checks");
  });
  it("derives the probe split from probe_share", () => {
    expect(s[6].short).toMatch(/^70\/15\/15 for 90 s$/);
  });
  it("quotes the release rule", () => {
    expect(s[7].rule).toContain("below 0.6 with at least 0.05 req/s");
  });
  it("shows ? instead of an invented number when config could not be read", () => {
    const blank = stages(null);
    expect(blank[3].rule).toContain("above ? in ? of the last ? checks");
    expect(blank[6].short).toBe("? for ? s");
  });
});
