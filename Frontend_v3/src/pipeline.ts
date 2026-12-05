/**
 * The eight stages of the control loop, with the rule text filled in from the controller's own Config
 * (meshheal_controlplane/controlplane/config.py, read at build time into facts.json). A value that could not be read
 * shows as "?" so a parsing failure is visible instead of silently showing an old number.
 */
export type Cfg = Record<string, { value: string | number | boolean | null; comment: string | null }> | null | undefined;

export interface Stage {
  id: string; title: string; short: string;
  rule: string;                 // the exact rule, one sentence, with live config values
  details: string[];
  events: string[];             // audit events this stage can write
  where: string;                // file (and function) that implements it
  keys: string[];               // config fields used (shown as source)
}

export function stages(cfg: Cfg): Stage[] {
  const v = (k: string) => { const x = cfg?.[k]?.value; return x === undefined || x === null ? "?" : String(x); };
  const pct = (k: string) => { const x = Number(cfg?.[k]?.value); return Number.isFinite(x) ? x : NaN; };
  const share = pct("probe_share");
  const probeSplit = Number.isFinite(share) ? `${100 - share}/${share / 2}/${share / 2}` : "?";
  return [
    { id: "prometheus", title: "Prometheus", short: "Istio telemetry",
      rule: "Per call: request rate, failed share and p95 latency, measured on the caller's side (reporter=source) over a 1-minute rate window.",
      details: ["Istio applies an injected delay on the caller side, so the caller's view is the one that sees it.", "p95 comes from a histogram, so it is bucketed (97.5, 241, 242.5 ms): latencies jump between bucket edges."],
      events: [], where: "meshheal_controlplane/controlplane/collect.py", keys: ["prometheus_url"] },
    { id: "snapshot", title: "Snapshot", short: `every ${v("interval_s")} s`,
      rule: `Every ${v("interval_s")} s the newest snapshot is read; it is rejected if older than ${v("max_snapshot_age_s")} s, has a NaN, or misses an expected service.`,
      details: ["A rejected snapshot is logged and the cycle does nothing: no decision on stale or broken data.", "The collector lists only calls with traffic in its window, so rarely used paths come and go."],
      events: ["SNAPSHOT_REJECTED"], where: "controlplane/snapshot.py parse_snapshot", keys: ["interval_s", "max_snapshot_age_s"] },
    { id: "scorer", title: "Scorer", short: "which service adds the latency",
      rule: `Each service is scored on the latency it adds itself: what it receives minus what it waits on (hand-set rule: (in − out) / ${v("self_lat_full_ms")} ms; learned envelopes: above its own normal high).`,
      details: [`A primary scorer (e.g. the GNN) gets ${v("scorer_timeout_s")} s; on a timeout, error or non-finite score the rule scores that cycle and the audit says fallback.`, "Per-edge scoring subtracts the worst slow call (or the fan-out sum), so a caller waiting on a slow callee cancels out."],
      events: ["SCORED"], where: "controlplane/scorer.py (RuleScorer, BaselineScorer, EdgeScorer, ResilientScorer)", keys: ["self_lat_full_ms", "scorer_timeout_s"] },
    { id: "persist", title: "Persistence rule", short: `${v("persist_required")} of the last ${v("persist_window")}`,
      rule: `Act only on a service that was the top risk above ${v("act_threshold")} in ${v("persist_required")} of the last ${v("persist_window")} checks, including the current one.`,
      details: ["This sets detection time: about 60 to 80 s in the live and shadow runs (snapshots every 15 s plus the 1-minute rate window).", "It trades speed for fewer actions on single noisy snapshots."],
      events: [], where: "controlplane/controller.py _persistent_top", keys: ["act_threshold", "persist_required", "persist_window"] },
    { id: "safety", title: "Safety checks", short: "or ACTION_BLOCKED",
      rule: `A playbook entry exists, the target is ready and does not depend on the culprit, the alternative is healthy, ${v("cooldown_s")} s since the last action, at most ${v("max_actions_per_hour")} reroutes per hour, and writes are not paused.`,
      details: [`Any failed check logs ACTION_BLOCKED with the reason (e.g. no_healthy_alternative); identical lines are repeated at most every ${v("blocked_relog_s")} s.`, `A ConfigMap (${v("control_configmap")}, paused: "true") freezes every write.`, "A caller of the culprit is logged as SUPPRESSED_VICTIM instead of being acted on."],
      events: ["ACTION_BLOCKED", "SUPPRESSED_VICTIM"], where: "controlplane/controller.py, controlplane/playbook.py", keys: ["cooldown_s", "max_actions_per_hour", "blocked_relog_s", "control_configmap"] },
    { id: "patch", title: "VirtualService patch", short: "shadow by default",
      rule: "Shift the culprit's callers to a version that avoids it (Bookinfo: all reviews traffic to v1, which does not call ratings); in shadow mode the patch is logged, not written.",
      details: [`The active reroute is recorded on the VirtualService (${v("state_annotation")}) so a restarted controller recovers it.`, "Canary rollback: a culprit's own traffic can move to another of its versions, only with per-version evidence from the snapshot."],
      events: ["REROUTE"], where: "controlplane/cluster.py, controlplane/controller.py", keys: ["state_annotation", "rollback_margin_ms"] },
    { id: "probe", title: "Probe", short: `${probeSplit} for ${v("probe_s")} s`,
      rule: `After ${v("cooldown_s")} s, send ${v("probe_share")}% of traffic back to the suspect path (${probeSplit}) for ${v("probe_s")} s, long enough for the 1-minute rate window.`,
      details: [`${v("probe_share")}% (not 10%) so the culprit gets at least ${v("min_evidence_rate")} req/s of real traffic; below that its risk cannot be trusted.`],
      events: ["PROBE_START", "PROBE_FAILED"], where: "controlplane/controller.py", keys: ["probe_share", "probe_s", "cooldown_s"] },
    { id: "release", title: "Release", short: `risk below ${v("release_threshold")}`,
      rule: `Restore the normal split only if the culprit's risk is below ${v("release_threshold")} with at least ${v("min_evidence_rate")} req/s of real traffic; otherwise PROBE_FAILED and stay rerouted.`,
      details: [`A reroute older than ${v("max_reroute_s")} s is released automatically.`, "In both live runs the fault was removed before the probe started, so RELEASE there shows the release logic, not that a probe catches a fault still present."],
      events: ["RELEASE"], where: "controlplane/controller.py", keys: ["release_threshold", "min_evidence_rate", "max_reroute_s"] },
  ];
}
