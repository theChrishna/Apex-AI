"""CLI.

Live, shadow (the default: reads the cluster, never writes):   python -m controlplane.run --snapshots snapshots.jsonl
Live, acting (writes VirtualServices; needs --act):            python -m controlplane.run --snapshots snapshots.jsonl --act
Replay stored data (no cluster):                               python -m controlplane.run --snapshots snapshots.jsonl --replay
--dry-run is still accepted and means the same as the default.
"""
import argparse
import json
import time
from datetime import datetime, timezone

from .audit import AuditLog
from .cluster import DryRunClient, FakeClient, KubeClient
from .config import Config
from .controller import Controller, step_from_file
from .health import Health, start_server
from .leader import KubeLeaseClient, LeaderElector
from .notify import WebhookNotifier
from .playbook import DEFAULT_PATH, Playbook
from .playbook_gen import auto_discover_playbook
from .scorer import BaselineScorer, EdgeScorer, ResilientScorer, RuleScorer
from .shadow import ShadowEvaluator
from .snapshot import BadSnapshot, parse_snapshot


def build_scorer(name, cfg, gnn_manifest=None, gnn_kill_file=None, baseline_path=None):
    rule = RuleScorer(cfg.self_lat_full_ms)
    if name == "rule":
        return rule
    if name in ("baseline", "edge"):
        path = baseline_path or cfg.baseline_path
        if not path:
            raise SystemExit(f"--scorer {name} needs --baseline FILE (learn one with python -m controlplane.learn_baseline)")
        # the learned scorer is the primary; the hand-set rule is the fallback if it ever fails
        cls = EdgeScorer if name == "edge" else BaselineScorer
        return ResilientScorer(cls.from_file(path, full_ms=cfg.self_lat_full_ms), rule, cfg.scorer_timeout_s)
    from .gnn_adapter import GnnScorer
    return ResilientScorer(GnnScorer(gnn_manifest, kill_file=gnn_kill_file), rule, cfg.scorer_timeout_s)


def replay(path, cfg, scorer, playbook=None):
    """Offline: step through every stored snapshot with a simulated clock. Decisions only (no feedback)."""
    audit = AuditLog(None)
    box = {"now": datetime.now(timezone.utc)}
    ctrl = Controller(cfg, scorer, FakeClient(), audit, clock=lambda: box["now"], dry_run=True, playbook=playbook)
    n = 0
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                snap = parse_snapshot(json.loads(line), cfg.expected_nodes)
            except (BadSnapshot, json.JSONDecodeError):
                continue
            box["now"] = snap.ts
            ctrl.step(snap)
            n += 1
    for e in audit.events:
        if e["event"] not in ("SCORED",):
            print(json.dumps(e))
    print(f"replayed {n} snapshots")


def resolve_dry_run(ap, a):
    """Shadow mode (no writes) unless --act was given."""
    if a.act and a.dry_run:
        ap.error("--act and --dry-run contradict each other")
    return not a.act


def build_parser():
    ap = argparse.ArgumentParser()
    ap.add_argument("--snapshots", default="snapshots.jsonl")
    ap.add_argument("--config", default=None, help="YAML file of Config settings (see meshheal.example.yaml)")
    ap.add_argument("--playbook", default=None, help="YAML playbook (default playbooks/bookinfo.yaml)")
    ap.add_argument("--namespace", default=None)
    ap.add_argument("--scorer", choices=["rule", "baseline", "edge", "gnn"], default="rule")
    ap.add_argument("--baseline", default=None, help="learned baseline YAML for --scorer baseline (controlplane.learn_baseline)")
    ap.add_argument("--gnn-manifest", default="../models/gnn_final_manifest.json",
                    help="written by train_final.py (seed weights sit next to it)")
    ap.add_argument("--gnn-kill-file", default=None,
                    help="demo kill switch: while this file exists the GNN raises and the rule fallback scores")
    ap.add_argument("--act", action="store_true",
                    help="ALLOW cluster writes. Without it the controller is in shadow mode and only reads.")
    ap.add_argument("--dry-run", action="store_true", help="shadow mode (the default); kept for older commands")
    ap.add_argument("--replay", action="store_true", help="offline replay of the snapshot file")
    ap.add_argument("--audit", default=None)
    ap.add_argument("--interval", type=float, default=None)
    ap.add_argument("--metrics-port", type=int, default=0, help="serve /healthz and /metrics on this port (0 = off)")
    ap.add_argument("--leader-elect", action="store_true", help="enable Kubernetes Lease leader election for HA replicas")
    ap.add_argument("--leader-lease-name", default=None)
    ap.add_argument("--leader-lease-namespace", default=None)
    ap.add_argument("--leader-lease-duration", type=float, default=None)
    ap.add_argument("--webhook-url", default=None, help="async JSON/Slack webhook URL for incident notifications")
    ap.add_argument("--webhook-timeout", type=float, default=None)
    ap.add_argument("--max-concurrent-actions", type=int, default=None, help="blast-radius cap (0 = unlimited)")
    ap.add_argument("--max-extra-replicas", type=int, default=None, help="FinOps cap on active extra replicas (0 = unlimited)")
    ap.add_argument("--scale-cost-per-replica-hr", type=float, default=None, help="estimated $/hr per extra replica")
    ap.add_argument("--early-probe-abort", action="store_true", help="abort PROBING early if culprit spikes back")
    ap.add_argument("--auto-discover", action="store_true", help="merge Istio subsets/routes discovered at startup")
    ap.add_argument("--auto-confirm-discovered", action="store_true", help="mark auto-discovered reroutes confirmed")
    ap.add_argument("--auto-discover-window", default=None)
    ap.add_argument("--shadow-scorer", choices=["rule", "baseline", "edge", "gnn"], default=None,
                    help="optional read-only shadow scorer benchmarked alongside the active scorer")
    ap.add_argument("--shadow-gnn-manifest", default=None)
    ap.add_argument("--shadow-baseline", default=None)
    return ap


def main(argv=None):
    ap = build_parser()
    a = ap.parse_args(argv)
    dry_run = resolve_dry_run(ap, a)         # safe by default: writing to the cluster has to be asked for

    # explicit command-line flags win over the config file, which wins over the defaults
    cli = dict(namespace=a.namespace, audit_path=a.audit, interval_s=a.interval or None, playbook_path=a.playbook,
               leader_lease_name=a.leader_lease_name, leader_lease_namespace=a.leader_lease_namespace,
               leader_lease_duration_s=a.leader_lease_duration, webhook_url=a.webhook_url,
               webhook_timeout_s=a.webhook_timeout, max_concurrent_actions=a.max_concurrent_actions,
               max_extra_replicas=a.max_extra_replicas, scale_cost_per_replica_hr=a.scale_cost_per_replica_hr,
               auto_discover_window=a.auto_discover_window, shadow_scorer=a.shadow_scorer,
               shadow_gnn_manifest=a.shadow_gnn_manifest, shadow_baseline=a.shadow_baseline)
    if a.leader_elect:
        cli["leader_elect"] = True
    if a.early_probe_abort:
        cli["early_probe_abort"] = True
    if a.auto_discover:
        cli["auto_discover_playbook"] = True
    if a.auto_confirm_discovered:
        cli["auto_confirm_discovered"] = True
    cfg = Config.from_file(a.config, **cli) if a.config else Config(**{k: v for k, v in cli.items() if v is not None})
    playbook = Playbook.from_file(cfg.playbook_path or DEFAULT_PATH)
    scorer = build_scorer(a.scorer, cfg, a.gnn_manifest, a.gnn_kill_file, a.baseline)
    shadow = None
    if cfg.shadow_scorer:
        s_model = build_scorer(cfg.shadow_scorer, cfg, cfg.shadow_gnn_manifest or a.gnn_manifest,
                               baseline_path=cfg.shadow_baseline or a.baseline)
        shadow = ShadowEvaluator(s_model, name=cfg.shadow_scorer, timeout_s=cfg.scorer_timeout_s,
                                 act_threshold=cfg.act_threshold)
    if a.replay:
        return replay(a.snapshots, cfg, scorer, playbook)

    raw_client = KubeClient(cfg.namespace, cfg.app_label, cfg.version_label, cfg.state_annotation,
                            cfg.control_configmap, cfg.scale_state_annotation)
    notifier = (WebhookNotifier(cfg.webhook_url, events=cfg.webhook_events or None,
                                timeout_s=cfg.webhook_timeout_s, namespace=cfg.namespace)
                if cfg.webhook_url else None)
    audit = AuditLog(cfg.audit_path, echo=cfg.audit_stdout, on_event=notifier)
    if cfg.auto_discover_playbook:
        try:
            playbook, added, notes = auto_discover_playbook(
                raw_client, cfg.prometheus_url, cfg.namespace, window=cfg.auto_discover_window,
                version_label=cfg.version_label, base_playbook=playbook, auto_confirm=cfg.auto_confirm_discovered)
            audit.write(datetime.now(timezone.utc), "PLAYBOOK_DISCOVERED", added=added,
                        confirmed=cfg.auto_confirm_discovered, notes=len(notes))
        except Exception as e:
            audit.write(datetime.now(timezone.utc), "PLAYBOOK_DISCOVERY_FAILED", error=repr(e))
    client = DryRunClient(raw_client) if dry_run else raw_client
    ctrl = Controller(cfg, scorer, client, audit, dry_run=dry_run, playbook=playbook)
    if shadow is not None:
        ctrl.shadow = shadow
    elector = None
    if cfg.leader_elect:
        lease_ns = cfg.leader_lease_namespace or cfg.namespace
        elector = LeaderElector(KubeLeaseClient(), lease_ns, cfg.leader_lease_name,
                                lease_duration_s=cfg.leader_lease_duration_s)
    mode = ("SHADOW MODE: reading only, no cluster writes. Pass --act to allow writes." if dry_run
            else "ACTING: this controller WILL change VirtualServices.")
    print(f"control plane up: {mode}\n  scorer={a.scorer} ns={cfg.namespace} interval={cfg.interval_s}s "
          f"playbook={len(playbook.reroutes)} reroute(s), {len(playbook.scale_outs)} scale_out(s), "
          f"{sum(1 for r in playbook.reroutes.values() if not r.confirmed)} unconfirmed; "
          f"max {cfg.max_actions_per_hour} reroutes/hour, auto-release after {cfg.max_reroute_s:.0f}s"
          + (f"  leader_elect={cfg.leader_lease_name}" if elector else "")
          + (f"  shadow={cfg.shadow_scorer}" if shadow else "")
          + ("  webhook=on" if notifier else ""), flush=True)
    health = Health(ctrl, cfg.interval_s, is_leader_fn=(lambda: elector.is_leader) if elector else None, notifier=notifier)
    if a.metrics_port:
        server, _ = start_server(health, a.metrics_port)
        print(f"  /healthz and /metrics on port {server.server_address[1]}", flush=True)
    if elector is None:
        ctrl.reconcile()                         # pick up reroutes recorded before a restart
    was_leader = elector is None
    try:
        while True:
            t0 = time.time()
            ok = True
            try:
                if elector is not None:
                    now_leader = elector.acquire_or_renew()
                    if now_leader and not was_leader:
                        ctrl._log("LEADER_ACQUIRED", lease=elector.name, identity=elector.identity)
                        ctrl.reconcile()
                    elif not now_leader and was_leader:
                        ctrl._log("LEADER_LOST", lease=elector.name, identity=elector.identity)
                    was_leader = now_leader
                if elector is None or was_leader:
                    step_from_file(ctrl, a.snapshots)
            except Exception as e:   # the loop must survive anything
                ctrl._log("LOOP_ERROR", error=repr(e))
                ok = False
            health.loop_done(ok)
            time.sleep(max(0.0, cfg.interval_s - (time.time() - t0)))
    except KeyboardInterrupt:
        pass
    finally:
        if elector is not None:
            elector.release()


if __name__ == "__main__":
    main()
