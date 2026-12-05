from dataclasses import dataclass, fields


@dataclass
class Config:
    interval_s: float = 15.0            # loop period
    max_snapshot_age_s: float = 45.0    # FR-2.4: reject stale snapshots
    act_threshold: float = 0.85         # risk needed to act
    release_threshold: float = 0.60     # risk must fall below this to release
    persist_window: int = 4             # persistence rule: 3 of last 4
    persist_required: int = 3
    cooldown_s: float = 120.0           # min time in REROUTED before probing / between actions
    probe_s: float = 90.0               # probe length (>= Prometheus 1-min rate window)
    # % of traffic sent back to the suspect path while probing (70/15/15). Evidence arithmetic: reviews gets
    # ~0.27 req/s, so 30% reaches ratings at ~0.08 req/s >= min_evidence_rate 0.05. At 10% it was ~0.027 req/s,
    # below the minimum, so a closed-loop probe would end PROBE_FAILED (no_evidence) and RELEASE could never fire.
    probe_share: int = 30
    min_evidence_rate: float = 0.05     # req/s into the node needed to trust its risk while probing
    self_lat_full_ms: float = 100.0     # rule scorer: self-latency (ms) that maps to risk 1.0
    scorer_timeout_s: float = 0.5       # FR-4.1: primary scorer budget before falling back
    blocked_relog_s: float = 60.0       # don't spam identical ACTION_BLOCKED lines
    namespace: str = "aws-us-east"
    audit_path: str = "audit_log.jsonl"
    # Services that must be present in every snapshot, else the snapshot is rejected. The default is the
    # Bookinfo demo (kept for backward compatibility); set `expected_nodes: []` in a config file to accept any mesh.
    expected_nodes: tuple = ("productpage", "details", "reviews", "ratings")
    prometheus_url: str = "http://localhost:9090"
    app_label: str = "app"              # pod label holding the service name
    version_label: str = "version"      # pod label holding the version/subset (fallback when no DestinationRule)
    playbook_path: str = None           # YAML playbook; None = playbooks/bookinfo.yaml
    # --- Phase 5 safety settings
    max_actions_per_hour: int = 6       # new REROUTEs allowed per rolling hour (stops flapping); 0 = unlimited
    max_reroute_s: float = 3600.0       # a reroute older than this is released automatically; 0 = never
    control_configmap: str = "meshheal-control"   # ConfigMap in the namespace; data paused: "true" freezes ALL writes
    state_annotation: str = "meshheal.io/state"   # VirtualService annotation that records an active reroute
    scale_state_annotation: str = "meshheal.io/scale-state"   # Deployment annotation for active scale-outs
    rollback_margin_ms: float = 50.0     # canary rollback: the bad version must be at least this much slower (and 2x)
    baseline_path: str = None           # learned BaselineScorer YAML, used with --scorer baseline
    audit_stdout: bool = False          # also print every audit event as one JSON line (what a container needs for kubectl logs)
    prom_window: str = "1m"             # Prometheus rate() window for collector snapshots
    leader_elect: bool = False          # enable Kubernetes Lease leader election for HA standby replicas
    leader_lease_name: str = "meshheal-controller"
    leader_lease_namespace: str = None  # defaults to watched namespace when omitted
    leader_lease_duration_s: float = 45.0
    # --- Industrialization & scale extensions (all safe/off by default)
    webhook_url: str = None             # async Slack/HTTP webhook for incident alerts
    webhook_events: tuple = ()          # empty = notify.DEFAULT_WEBHOOK_EVENTS
    webhook_timeout_s: float = 3.0
    max_concurrent_actions: int = 0     # blast-radius cap across active reroutes + scale-outs (0 = unlimited)
    max_extra_replicas: int = 0         # FinOps cap on active extra replicas across all ScaleOuts (0 = unlimited)
    scale_cost_per_replica_hr: float = 0.0   # optional $/hr per extra replica logged in SCALE_OUT events
    early_probe_abort: bool = False     # abort PROBING immediately if culprit spikes back above act_threshold
    probe_abort_min_s: float = 15.0     # minimum probe elapsed time before early abort can trigger
    probe_abort_err_rate: float = 0.10  # abort PROBING if caller/pod error rate reaches this share
    auto_discover_playbook: bool = False
    auto_confirm_discovered: bool = False
    auto_discover_window: str = "10m"
    shadow_scorer: str = None           # read-only candidate scorer: rule | baseline | edge | gnn
    shadow_gnn_manifest: str = None
    shadow_baseline: str = None

    @classmethod
    def from_file(cls, path, **overrides):
        """Load a YAML file whose keys are Config field names. Unknown keys are an error (typos matter here)."""
        import yaml
        with open(path, encoding="utf-8") as f:
            data = yaml.safe_load(f) or {}
        if not isinstance(data, dict):
            raise ValueError(f"{path}: expected a mapping of setting -> value")
        data.update({k: v for k, v in overrides.items() if v is not None})
        known = {f.name for f in fields(cls)}
        unknown = sorted(set(data) - known)
        if unknown:
            raise ValueError(f"{path}: unknown setting(s) {', '.join(unknown)}; valid: {', '.join(sorted(known))}")
        if "expected_nodes" in data:
            data["expected_nodes"] = tuple(data["expected_nodes"] or ())
        if "webhook_events" in data:
            data["webhook_events"] = tuple(data["webhook_events"] or ())
        return cls(**data)
