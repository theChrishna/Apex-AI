"""Extract the recorded data the redesigned pages show into src/data/recorded.json (committed).

Writes src/data/recorded.json (Home story) and src/data/phase4.json (Evaluation tables).
Run by hand from the repository root:   .venv/Scripts/python Frontend_v3/scripts/extract_recorded.py
Not part of `npm run build`: the Docker build cannot see these result files (.dockerignore drops *.jsonl and
topo/results), so the small extracted file is committed instead. Read-only on everything outside Frontend_v3.

Every block names its source files with their SHA-256, so anyone can check the numbers against the originals.
Per-service rule risk is computed with the control plane's own parser (`node_stats`) and `RuleScorer`; the
controller's verdicts are copied from its recorded events, never recomputed here.
"""
import hashlib
import json
import statistics
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "meshheal_controlplane"))
from controlplane.scorer import RuleScorer  # noqa: E402
from controlplane.snapshot import node_stats, parse_snapshot, parse_ts  # noqa: E402

OUT = ROOT / "Frontend_v3" / "src" / "data" / "recorded.json"


def sha(rel):
    return hashlib.sha256((ROOT / rel).read_bytes()).hexdigest()


def src(*rels):
    return [{"file": r, "sha256": sha(r)} for r in rels]


def jsonl(rel):
    return [json.loads(line) for line in (ROOT / rel).read_text(encoding="utf8").splitlines() if line.strip()]


def view(snap, t0):
    """Trimmed snapshot: what the 3D mesh needs, numbers rounded to what the source resolution supports."""
    stats = node_stats(snap)
    rule = RuleScorer().score(stats)
    edges = []
    for e in snap.edges:
        x = {"source": e["source"], "destination": e["destination"], "request_rate": round(e["request_rate"], 3),
             "latency_p95": round(e["latency_p95"], 1), "error_rate": round(e["error_rate"], 4)}
        if "src_request_rate" in e:
            x["src_request_rate"] = round(e["src_request_rate"], 3)
            x["src_error_rate"] = round(e.get("src_error_rate") or 0.0, 4)
        edges.append(x)
    return {
        "ts": snap.ts.isoformat(), "t_s": round((snap.ts - t0).total_seconds(), 1),
        "nodes": [n["id"] for n in snap.nodes], "edges": edges,
        "rule": {n: round(v, 3) for n, v in rule.items()},
        "in_lat": {n: round(s["in_lat"], 1) for n, s in stats.items()},
    }


def topology(snaps):
    """Union of services and calls over the window. The collector lists only what had traffic in its 1-minute rate
    window, so a rarely used path (Boutique checkout, ~0.04 req/s) is missing from some snapshots; the scene keeps a
    stable layout and draws a call that is absent from a snapshot as idle."""
    nodes = sorted({n["id"] for s in snaps for n in s.nodes})
    edges = sorted({(e["source"], e["destination"]) for s in snaps for e in s.edges})
    return {"nodes": nodes, "edges": [{"source": a, "destination": b} for a, b in edges]}


def reference(snaps):
    """Per-edge median p95 over the fault-free snapshots just before the fault: the 'normal' an edge is compared to."""
    per = {}
    for s in snaps:
        for e in s.edges:
            if e["request_rate"] > 0:
                per.setdefault(f'{e["source"]}>{e["destination"]}', []).append(e["latency_p95"])
    return {k: round(statistics.median(v), 1) for k, v in per.items()}


def boutique_story(episode=13):
    snaps_f, log_f, ev_f = ("topo/live_boutique_20261125c.jsonl", "topo/boutique_fault_log_run3.jsonl",
                            "topo/results/run3_controller_boutique_events.jsonl")
    ep = next(e for e in jsonl(log_f) if e["episode"] == episode)
    a, b = parse_ts(ep["start"]), parse_ts(ep["end"])
    snaps = [parse_snapshot(o) for o in jsonl(snaps_f)]
    win = [s for s in snaps if -60 <= (s.ts - a).total_seconds() <= (b - a).total_seconds() + 60]
    pre = [s for s in win if s.ts < a]
    events = []
    for x in jsonl(ev_f):
        t = (parse_ts(x["ts"]) - a).total_seconds()
        if -60 <= t <= (b - a).total_seconds() + 60:
            events.append({k: x.get(k) for k in ("ts", "event", "top", "node", "risk", "reason", "source", "dry_run") if x.get(k) is not None}
                          | {"t_s": round(t, 1)})
    return {
        "app": "Online Boutique", "namespace": "boutique",
        "what": f"run3 episode {episode}: {ep['delay_ms']} ms delay injected on {ep['node']} for 4 minutes",
        "fault": {"node": ep["node"], "type": ep["type"], "delay_ms": ep["delay_ms"], "start": ep["start"], "end": ep["end"],
                  "duration_s": round((b - a).total_seconds(), 1)},
        "controller": "in-cluster meshheal-boutique, shadow mode, per-edge scorer (decisions logged, nothing written; "
                      "no playbook for Boutique, so a persistent alarm is ACTION_BLOCKED no_healthy_alternative)",
        "reference": {"what": "per-edge median p95 over the fault-free snapshots in the 60 s before the fault", "edges": reference(pre)},
        "topology": topology(win), "snapshots": [view(s, a) for s in win], "events": events,
        "sources": src(snaps_f, log_f, ev_f),
    }


def bookinfo_reroute():
    snaps_f, audit_f, res_f = ("shadow_run/snapshots.jsonl", "live_demo/audit_A_20261029T053627Z.jsonl",
                               "live_demo/result_A_20261029T053627Z.json")
    res = json.loads((ROOT / res_f).read_text(encoding="utf8"))
    a = parse_ts(res["fault_start_utc"])
    lo, hi = parse_ts("2026-10-29T05:35:00+00:00"), parse_ts("2026-10-29T05:42:00+00:00")
    snaps = [s for s in (parse_snapshot(o) for o in jsonl(snaps_f)) if lo <= s.ts <= hi]
    events = [{k: x.get(k) for k in ("ts", "event", "node", "culprit", "virtual_service", "weights", "risk", "why", "dry_run") if x.get(k) is not None}
              | {"t_s": round((parse_ts(x["ts"]) - a).total_seconds(), 1)}
              for x in jsonl(audit_f) if x["event"] != "SCORED"]
    keep = ("scenario", "scorer", "fault_start_utc", "first_reroute_audit_ts", "detect_s_after_fault", "reroute_culprit",
            "latency_median_s_faulted_before_reroute", "latency_median_s_after_recovery", "fault_removed_utc",
            "release_audit_ts", "release_s_after_fault_removed")
    return {
        "app": "Bookinfo", "namespace": "aws-us-east",
        "what": "live closed-loop run A, 29 Oct 2026: 150 ms delay on ratings, acting controller (GNN scores); one run",
        "result": {k: res.get(k) for k in keep},
        "versions": {"reviews": ["v1", "v2", "v3"], "note": "reviews v1 does not call ratings; v2 and v3 do"},
        "weights_note": "per-version lanes show the VirtualService weights from the audit log; traffic per version was "
                        "not measured in this run (the snapshots have no per-version data)",
        "reference": {"what": "per-edge median p95 over 05:35:00-05:36:40 UTC, before the fault", "edges":
                      reference([s for s in snaps if s.ts < a])},
        "topology": topology(snaps), "snapshots": [view(s, a) for s in snaps], "events": events,
        "sources": src(snaps_f, audit_f, res_f),
    }


def md_tables(rel):
    """Every pipe table in a markdown result file, with the nearest heading above it. Cells are kept as text."""
    tables, heading, cur = [], "", None
    for line in (ROOT / rel).read_text(encoding="utf8").splitlines():
        s = line.strip()
        if s.startswith("#"):
            heading, cur = s.lstrip("#").strip(), None
        elif s.startswith("|"):
            cells = [c.strip() for c in s.strip("|").split("|")]
            if cur is None:
                cur = {"heading": heading, "header": cells, "rows": []}
                tables.append(cur)
            elif not all(set(c) <= set("-: ") and c for c in cells):
                cur["rows"].append(cells)
        else:
            cur = None
    return tables


# Phase 4 results the Evaluation page shows (the demo API does not serve topo/results, and the Docker build cannot see it)
PHASE4 = {
    "fresh_run3": "topo/results/phase4_fresh_run3.md",            # REPORT_PHASE4 result 5b: scorers frozen before run3
    "live_run3": "topo/results/phase4_live_shadow_run3.md",       # result 5a: the deployed controller during run3
    "boutique_run2": "topo/results/phase4_models_vs_baseline_boutique.md",  # result 2 (design iterated on this data)
    "persistence_run2": "topo/results/phase4_persistence.md",     # result 4
    "persistence_edge_run2": "topo/results/phase4_persistence_edge.md",
    "bookinfo_v3clean": "topo/results/phase4_baseline_bookinfo_v3clean.md",  # result 1
    "edge_bookinfo_v3clean": "topo/results/phase4_edge_bookinfo_v3clean.md",
}


def phase4():
    return {k: {"file": rel, "sha256": sha(rel), "tables": md_tables(rel)} for k, rel in PHASE4.items()}


def main():
    out = {"generated_by": "Frontend_v3/scripts/extract_recorded.py", "boutique_story": boutique_story(),
           "bookinfo_reroute": bookinfo_reroute()}
    # the Phase 4 tables go to their own file so only the Evaluation page downloads them
    p4 = OUT.parent / "phase4.json"
    p4.write_text(json.dumps({"generated_by": out["generated_by"], **phase4()}, indent=1, ensure_ascii=False) + "\n", encoding="utf8")
    print(f"wrote {p4.relative_to(ROOT)} ({p4.stat().st_size // 1024} KB)")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(out, indent=1) + "\n", encoding="utf8")
    print(f"wrote {OUT.relative_to(ROOT)} ({OUT.stat().st_size // 1024} KB): "
          f"{len(out['boutique_story']['snapshots'])} Boutique + {len(out['bookinfo_reroute']['snapshots'])} Bookinfo snapshots")


if __name__ == "__main__":
    main()
