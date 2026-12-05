from datetime import datetime, timedelta, timezone

from controlplane.audit import AuditLog
from controlplane.cluster import FakeClient
from controlplane.config import Config
from controlplane.controller import Controller
from controlplane.health import Health
from controlplane.notify import WebhookNotifier, format_webhook_payload
from controlplane.playbook import Playbook, Reroute, ScaleOut
from controlplane.playbook_gen import auto_discover_playbook, merge_playbooks
from controlplane.run import build_parser
from controlplane.scorer import RuleScorer
from controlplane.shadow import ShadowEvaluator
from controlplane.snapshot import parse_snapshot

T0 = datetime(2026, 12, 5, 10, 0, 0, tzinfo=timezone.utc)
NODES = [{"id": n, "region": "aws-us-east"} for n in ("productpage", "details", "reviews", "ratings")]


def _snap(ts, ratings_ms=0.0, details_ms=0.0, rate=5.0, err=0.0):
    def edge(s, d, lat, e=0.0):
        return {"source": s, "destination": d, "request_rate": rate, "error_rate": e, "latency_p95": lat}

    obj = {
        "timestamp": ts.isoformat(),
        "nodes": NODES,
        "edges": [
            edge("productpage", "details", 10 + details_ms),
            edge("productpage", "reviews", 25 + ratings_ms),
            edge("reviews", "ratings", 10 + ratings_ms, err),
        ],
    }
    return parse_snapshot(obj)


class _ConstScorer:
    def __init__(self, scores):
        self._scores = dict(scores)

    def score(self, stats, snap=None):
        return {n: self._scores.get(n, 0.0) for n in stats}


def test_webhook_notifier_filters_formats_and_rate_limits():
    delivered = []
    now = [100.0]

    def post(url, payload, timeout):
        delivered.append((url, payload, timeout))

    notifier = WebhookNotifier(
        "https://hooks.example.test/services/a",
        events=("REROUTE", "PROBE_ABORTED"),
        min_interval_s=30.0,
        namespace="aws-us-east",
        post_fn=post,
        async_send=False,
        clock=lambda: now[0],
    )
    audit = AuditLog(None, on_event=notifier)
    audit.write(T0, "SCORED", top="ratings", risk=0.2)
    assert len(delivered) == 0

    audit.write(T0, "REROUTE", node="ratings", culprit="ratings", virtual_service="reviews", weights={"v1": 100})
    assert len(delivered) == 1
    url, body, _ = delivered[0]
    assert url == "https://hooks.example.test/services/a"
    assert "[MeshHeal/aws-us-east] REROUTE on ratings" in body["text"]
    assert "weights=v1:100%" in body["text"]

    # Rate-limited duplicate within min_interval_s
    now[0] = 110.0
    audit.write(T0 + timedelta(seconds=10), "REROUTE", node="ratings", culprit="ratings")
    assert len(delivered) == 1

    # Passes once interval elapses
    now[0] = 135.0
    audit.write(T0 + timedelta(seconds=35), "PROBE_ABORTED", node="ratings", culprit="ratings", why="risk=1.00")
    assert len(delivered) == 2
    assert notifier.stats() == {"sent": 2, "failed": 0, "dropped": 0}


def test_webhook_notifier_counts_failures_without_raising():
    def bad_post(url, payload, timeout):
        raise RuntimeError("webhook down")

    notifier = WebhookNotifier("https://hooks.example.test/err", post_fn=bad_post, async_send=False)
    audit = AuditLog(None, on_event=notifier)
    audit.write(T0, "REROUTE", node="ratings")
    assert notifier.stats() == {"sent": 0, "failed": 1, "dropped": 0}
    p = format_webhook_payload({"event": "SCALE_OUT", "node": "details", "replicas": 3, "dry_run": True})
    assert "replicas=3" in p["text"] and "(dry-run)" in p["text"]


def test_shadow_evaluator_logs_drift_and_exports_metrics():
    cfg = Config(persist_required=10)  # scoring/shadow focus only
    shadow = ShadowEvaluator(_ConstScorer({"ratings": 0.95, "reviews": 0.1, "details": 0.0, "productpage": 0.0}),
                             name="candidate_gnn", agree_delta=0.20, act_threshold=0.85)
    audit = AuditLog(None)
    ctrl = Controller(cfg, _ConstScorer({"ratings": 0.1, "reviews": 0.1, "details": 0.92, "productpage": 0.0}),
                      FakeClient(), audit, clock=lambda: T0, dry_run=True, shadow=shadow)
    events = ctrl.step(_snap(T0))
    assert any(e["event"] == "SHADOW_DRIFT" for e in events)
    drift = next(e for e in events if e["event"] == "SHADOW_DRIFT")
    assert drift["shadow"] == "candidate_gnn"
    assert drift["primary_top"] == "details"
    assert drift["shadow_top"] == "ratings"

    h = Health(ctrl, 15.0)
    metrics = h.metrics_text()
    assert "meshheal_shadow_comparisons_total 1" in metrics
    assert "meshheal_shadow_agreement_ratio 0.0000" in metrics
    assert "meshheal_shadow_drift_total 1" in metrics


def test_max_concurrent_actions_blast_radius_guardrail():
    box = {"now": T0}
    pb = Playbook(
        reroutes=[Reroute("ratings", "reviews", "v1", (("v1", 34), ("v2", 33), ("v3", 33)), "bypass", confirmed=True)],
        scale_outs=[ScaleOut("details", "details-v1", scale_to=2, normal_replicas=1, reason="scale", confirmed=True)],
    )
    cfg = Config(persist_required=1, persist_window=1, cooldown_s=0.0, max_concurrent_actions=1)
    client = FakeClient()
    ctrl = Controller(cfg, RuleScorer(), client, AuditLog(None), clock=lambda: box["now"], dry_run=False, playbook=pb)

    evs1 = ctrl.step(_snap(box["now"], ratings_ms=200))
    assert any(e["event"] == "REROUTE" for e in evs1)

    box["now"] += timedelta(seconds=15)
    evs2 = ctrl.step(_snap(box["now"], details_ms=200))
    blocked = [e for e in evs2 if e["event"] == "ACTION_BLOCKED"]
    assert len(blocked) == 1
    assert blocked[0]["node"] == "details"
    assert blocked[0]["reason"] == "blast_radius_limit"


def test_early_probe_abort_reverts_before_probe_window():
    box = {"now": T0}
    cfg = Config(persist_required=1, persist_window=1, cooldown_s=60.0, probe_s=90.0,
                 early_probe_abort=True, probe_abort_min_s=15.0)
    client = FakeClient()
    ctrl = Controller(cfg, RuleScorer(), client, AuditLog(None), clock=lambda: box["now"], dry_run=False)

    # 1. Trigger REROUTE
    evs = ctrl.step(_snap(box["now"], ratings_ms=200))
    assert any(e["event"] == "REROUTE" for e in evs)

    # 2. Advance past cooldown to trigger PROBE_START
    box["now"] += timedelta(seconds=60)
    evs = ctrl.step(_snap(box["now"], ratings_ms=0))
    assert any(e["event"] == "PROBE_START" for e in evs)

    # 3. Just 15s into probe (< probe_s=90s), ratings spikes again -> PROBE_ABORTED
    box["now"] += timedelta(seconds=15)
    evs = ctrl.step(_snap(box["now"], ratings_ms=200, rate=5.0))
    aborted = [e for e in evs if e["event"] == "PROBE_ABORTED"]
    assert len(aborted) == 1
    assert client.weights["reviews"] == {"v1": 100, "v2": 0, "v3": 0}


def test_merge_and_auto_discover_playbook_keeps_curated_rules():
    base = Playbook(
        reroutes=[Reroute("ratings", "reviews", "v1", (("v1", 34), ("v2", 33), ("v3", 33)), "curated", confirmed=True)],
        depends={("reviews", "v2"): ("ratings",)},
    )
    disc = Playbook(
        reroutes=[
            Reroute("ratings", "reviews", "v1", (("v1", 50), ("v2", 50)), "draft", confirmed=False),
            Reroute("catalog", "frontend", "v1", (("v1", 50), ("v2", 50)), "new draft", confirmed=False),
        ],
        depends={("reviews", "v2"): ("wrong",), ("frontend", "v2"): ("catalog",)},
    )
    merged, added = merge_playbooks(base, disc, auto_confirm=False)
    assert added == 1
    assert merged.reroutes["ratings"].confirmed is True
    assert merged.reroutes["ratings"].reason == "curated"
    assert merged.reroutes["catalog"].confirmed is False
    assert merged.depends[("reviews", "v2")] == ("ratings",)
    assert merged.depends[("frontend", "v2")] == ("catalog",)

    class _FakeKube:
        def all_subsets(self):
            return {"api": {"v1": {"version": "v1"}, "v2": {"version": "v2"}}}

        def list_virtual_services(self):
            return [{"spec": {"hosts": ["api"], "http": [{"route": [
                {"destination": {"host": "api", "subset": "v1"}, "weight": 80},
                {"destination": {"host": "api", "subset": "v2"}, "weight": 20},
            ]}]}}]

    def fake_prom(promql):
        if "source_app, source_version, destination_app" in promql:
            return {"data": {"result": [
                {"metric": {"source_app": "api", "source_version": "v2", "destination_app": "db"}, "value": [0, "1.0"]},
            ]}}
        return {"data": {"result": [
            {"metric": {"destination_app": "api", "destination_version": "v1"}, "value": [0, "2.0"]},
            {"metric": {"destination_app": "api", "destination_version": "v2"}, "value": [0, "1.0"]},
        ]}}

    auto_pb, added2, _ = auto_discover_playbook(
        _FakeKube(), "http://prom", "shop", base_playbook=base, auto_confirm=True, query_fn=fake_prom)
    assert added2 == 1
    assert auto_pb.reroutes["db"].virtual_service == "api"
    assert auto_pb.reroutes["db"].target_subset == "v1"
    assert auto_pb.reroutes["db"].confirmed is True


def test_cli_parses_industrial_flags():
    a = build_parser().parse_args([
        "--snapshots", "s.jsonl",
        "--webhook-url", "https://hooks.example.test/h",
        "--max-concurrent-actions", "2",
        "--max-extra-replicas", "3",
        "--scale-cost-per-replica-hr", "0.12",
        "--early-probe-abort",
        "--auto-discover",
        "--shadow-scorer", "rule",
    ])
    assert a.webhook_url == "https://hooks.example.test/h"
    assert a.max_concurrent_actions == 2
    assert a.max_extra_replicas == 3
    assert a.scale_cost_per_replica_hr == 0.12
    assert a.early_probe_abort is True
    assert a.auto_discover is True
    assert a.shadow_scorer == "rule"


def test_finops_scale_budget_and_cost_logging():
    box = {"now": T0}
    pb = Playbook(
        scale_outs=[
            ScaleOut("details", "details-v1", scale_to=2, normal_replicas=1, reason="scale details", confirmed=True),
            ScaleOut("ratings", "ratings-v1", scale_to=4, normal_replicas=1, reason="scale ratings", confirmed=True),
        ],
    )
    cfg = Config(
        persist_required=1, persist_window=1, cooldown_s=0.0,
        max_extra_replicas=2, scale_cost_per_replica_hr=0.25,
    )
    ctrl = Controller(cfg, RuleScorer(), FakeClient(), AuditLog(None), clock=lambda: box["now"], dry_run=False, playbook=pb)

    evs1 = ctrl.step(_snap(box["now"], details_ms=200))
    sc = [e for e in evs1 if e["event"] == "SCALE_OUT"]
    assert len(sc) == 1
    assert sc[0]["est_cost_per_hr"] == 0.25  # +1 extra replica * $0.25/hr

    box["now"] += timedelta(seconds=15)
    evs2 = ctrl.step(_snap(box["now"], ratings_ms=200))
    blk = [e for e in evs2 if e["event"] == "ACTION_BLOCKED"]
    assert len(blk) == 1
    assert blk[0]["node"] == "ratings"
    assert blk[0]["reason"] == "scale_budget_exceeded"


def test_retrain_pipeline_infers_labels_and_loads_in_gnn_scorer(tmp_path):
    import json
    import os
    from controlplane.gnn_adapter import GnnScorer
    from controlplane.retrain import retrain_pipeline

    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
    snap_file = tmp_path / "snaps.jsonl"
    audit_file = tmp_path / "audit.jsonl"

    rows = []
    audits = []
    for i in range(10):
        t = T0 + timedelta(seconds=15 * i)
        bad = i % 2 == 1
        ms = 220.0 if bad else 5.0
        rows.append({
            "timestamp": t.isoformat(),
            "nodes": NODES,
            "edges": [
                {"source": "productpage", "destination": "details", "request_rate": 5.0, "error_rate": 0.0, "latency_p95": 8.0},
                {"source": "productpage", "destination": "reviews", "request_rate": 5.0, "error_rate": 0.0, "latency_p95": 20.0 + ms},
                {"source": "reviews", "destination": "ratings", "request_rate": 5.0, "error_rate": 0.0, "latency_p95": ms},
            ],
        })
        if bad:
            audits.append({"ts": t.isoformat(), "event": "REROUTE", "culprit": "ratings", "node": "ratings"})

    snap_file.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
    audit_file.write_text("\n".join(json.dumps(a) for a in audits) + "\n", encoding="utf-8")

    out_dir = tmp_path / "cand"
    manifest, mpath = retrain_pipeline(
        [str(snap_file)],
        str(out_dir),
        repo_root=repo_root,
        audit_paths=[str(audit_file)],
        seeds=(42,),
        epochs=5,
        min_f1=0.0,
    )
    assert manifest["promoted"] is True
    assert manifest["data"]["train_graphs"] == 8
    assert manifest["data"]["val_graphs"] == 2
    assert os.path.exists(mpath)

    # Verify generated candidate manifest loads cleanly into live GnnScorer inference!
    scorer = GnnScorer(mpath, repo_root=repo_root)
    scores = scorer.score({}, _snap(T0, ratings_ms=200))
    assert set(scores) == {"productpage", "details", "reviews", "ratings"}

    # Verify validation gate rejects impossible min_f1 and omits manifest when keep_rejected=False
    rej_dir = tmp_path / "rejected"
    rej_manifest, rej_path = retrain_pipeline(
        [str(snap_file)],
        str(rej_dir),
        repo_root=repo_root,
        audit_paths=[str(audit_file)],
        seeds=(42,),
        epochs=2,
        min_f1=1.1,
        keep_rejected=False,
    )
    assert rej_manifest["promoted"] is False
    assert not os.path.exists(rej_path)
