"""Decision engine: persistence rule, safety checks (FR-3.3), reroute / probe / release state machine.

Phase 5: every write that changes a reroute also records the reroute in the cluster (an annotation on the
VirtualService, written in the same API call as the weights). After a restart, reconcile() rebuilds the in-memory
state from those annotations, so a crash can never leave a service rerouted with nobody responsible for releasing it.
"""
from collections import deque
from datetime import datetime, timezone

from .cluster import KEEP, ClusterError
from .playbook import Reroute, ScaleOut, default_playbook, reroute_weights
from .scorer import as_result
from .snapshot import BadSnapshot, node_stats, parse_ts

NORMAL, REROUTED, PROBING = "NORMAL", "REROUTED", "PROBING"


def subset_rollback_block(subsets, service, target, cfg):
    """None if a rollback of `service` to version `target` is supported by per-version evidence, else a block reason.

    Evidence: the target version has traffic and is clearly better than at least one other version - its p95 is less
    than half of the other's and at least rollback_margin_ms lower, or its failed share is at least 0.10 lower.
    """
    vers = (subsets or {}).get(service)
    if not vers:
        return "no_subset_evidence"            # the snapshot has no per-version stats for this service
    t = vers.get(target)
    if not t or (t.get("rate") or 0.0) < cfg.min_evidence_rate:
        return "target_subset_no_traffic"
    def num(x):
        return x if isinstance(x, (int, float)) and x == x else None              # None for missing or NaN
    tp = num(t.get("p95"))
    for ver, o in vers.items():
        if ver == target or (o.get("rate") or 0.0) < cfg.min_evidence_rate:
            continue
        op = num(o.get("p95"))
        slower = tp is not None and op is not None and op > 2 * tp and op - tp >= cfg.rollback_margin_ms
        failing = (o.get("err") or 0.0) - (t.get("err") or 0.0) >= 0.10
        if slower or failing:
            return None
    return "target_subset_not_better"


class Controller:
    def __init__(self, cfg, scorer, client, audit, clock=None, dry_run=False, playbook=None, shadow=None):
        self.cfg, self.scorer, self.client, self.audit = cfg, scorer, client, audit
        self.playbook = playbook or default_playbook()
        self.shadow = shadow
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.dry_run = dry_run
        self.history = deque(maxlen=cfg.persist_window)   # top node above threshold, or None
        self.active = {}                                  # culprit -> {"mode","since","started","plan"}
        self.scale_active = {}                            # culprit -> {"since","started","plan"}
        self.last_action = {}                             # culprit -> ts of last write
        self._blocked = {}                                # culprit -> (reason, ts)
        self._last_snap_ts = None                         # newest snapshot timestamp already processed
        self._reroute_times = deque()                     # when new reroutes were started (rate limit)
        self._paused = False                              # frozen by the control ConfigMap (refreshed every step)

    # ------------------------------------------------------------------ helpers
    def _log(self, event, **kw):
        return self.audit.write(self.clock(), event, dry_run=self.dry_run, **kw)

    def status(self):
        out = {"active_reroutes": len(self.active), "active_scale_outs": len(self.scale_active),
               "paused": self._paused, "dry_run": self.dry_run}
        if self.shadow is not None:
            out["shadow"] = self.shadow.stats()
        return out

    def _check_paused(self, now):
        """Operators freeze the controller with the control ConfigMap. If that cannot be read (anything but "not
        found"), assume paused: not writing is the safe direction."""
        fn = getattr(self.client, "is_paused", None)
        if not fn:
            return False
        try:
            return bool(fn())
        except Exception as e:
            self._log_throttled("PAUSE_CHECK_FAILED", "_control", str(e), now, error=str(e), treated_as="paused")
            return True

    def _persistent_top(self, scores):
        top = max(scores, key=scores.get)
        self.history.append(top if scores[top] > self.cfg.act_threshold else None)
        hits = sum(1 for h in self.history if h == top)
        # the current cycle must be a hit too: 3 old hits + a recovered reading is not a fault
        return top if hits >= self.cfg.persist_required and self.history[-1] == top else None

    def _rate_limited(self, now):
        limit = self.cfg.max_actions_per_hour
        if not limit:
            return False
        while self._reroute_times and (now - self._reroute_times[0]).total_seconds() >= 3600:
            self._reroute_times.popleft()
        return len(self._reroute_times) >= limit

    def _common_safety(self, node, confirmed, now):
        if not confirmed:
            return "playbook_unconfirmed"   # a generated draft: a human must set confirmed: true
        if self._paused:
            return "paused"
        if self._rate_limited(now):
            return "rate_limited"
        cap = self.cfg.max_concurrent_actions
        if cap and (len(self.active) + len(self.scale_active)) >= cap:
            return "blast_radius_limit"
        if node in self.last_action and (now - self.last_action[node]).total_seconds() < self.cfg.cooldown_s:
            return "cooldown"
        return None

    def _safety(self, node, plan, scores, now, snap_subsets=None):
        """Return a block reason or None (FR-3.3)."""
        if plan is None:
            return "no_healthy_alternative"
        bad = self._common_safety(node, plan.confirmed, now)
        if bad:
            return bad
        if not self.client.subset_ready(plan.virtual_service, plan.target_subset):
            return "target_pod_not_ready"
        if plan.virtual_service == node:
            # Canary rollback: move the culprit's OWN traffic to another version of it. Only safe when per-version
            # evidence shows that version healthy and another one degraded; the service-level score cannot tell.
            return subset_rollback_block(snap_subsets, node, plan.target_subset, self.cfg)
        if node in self.playbook.deps_of(plan.virtual_service, plan.target_subset):
            return "circular_route"   # target path depends on the faulty node
        if scores.get(plan.virtual_service, 0.0) >= self.cfg.act_threshold:
            return "alternative_unhealthy"
        return None

    def _safety_scale(self, node, plan, now):
        bad = self._common_safety(node, plan.confirmed, now)
        if bad:
            return bad
        cap = self.cfg.max_extra_replicas
        if cap:
            used = sum(max(0, st["plan"].scale_to - st["plan"].normal_replicas) for st in self.scale_active.values())
            need = max(0, plan.scale_to - plan.normal_replicas)
            if used + need > cap:
                return "scale_budget_exceeded"
        fn = getattr(self.client, "deployment_ready", None)
        if fn and not fn(plan.deployment):
            return "target_pod_not_ready"
        return None

    def _log_throttled(self, event, node, key, now, **kw):
        prev = self._blocked.get(node)
        if prev and prev[0] == key and (now - prev[1]).total_seconds() < self.cfg.blocked_relog_s:
            return
        self._blocked[node] = (key, now)
        self._log(event, node=node, **kw)

    def _block(self, node, reason, risk, now):
        self._log_throttled("ACTION_BLOCKED", node, reason, now, risk=round(risk, 3), reason=reason)

    def _victim_of(self, node):
        """Active (rerouted) culprit that `node` depends on, if any."""
        return next((c for c in self.active if self.playbook.depends_on(node, c)), None)

    def _state(self, node, plan, mode, started, since):
        """What is recorded on the VirtualService while a reroute is active."""
        return {"version": 1, "culprit": node, "virtual_service": plan.virtual_service, "mode": mode,
                "target_subset": plan.target_subset, "normal_weights": dict(plan.normal_weights),
                "started": started.isoformat(), "since": since.isoformat()}

    def _apply(self, node, plan, weights, now, event, state=KEEP, **kw):
        """Write the weights (and the recorded state, in the same call) and log `event`. Returns False, with nothing
        changed, if the controller is paused or the cluster refused the change."""
        if self._paused:
            self._log_throttled("ACTION_BLOCKED", node, "paused", now, reason="paused", attempted=event)
            return False
        try:
            self.client.set_weights(plan.virtual_service, weights, state=state)
        except ClusterError as e:
            self._log_throttled("ACTION_FAILED", node, f"{event}:{e}", now, attempted=event,
                                virtual_service=plan.virtual_service, error=str(e))
            return False
        self.last_action[node] = now
        self._log(event, node=node, virtual_service=plan.virtual_service, weights=weights, **kw)
        return True

    def _apply_scale(self, node, plan, replicas, now, event, state=KEEP, **kw):
        if self._paused:
            self._log_throttled("ACTION_BLOCKED", node, "paused", now, reason="paused", attempted=event)
            return False
        try:
            self.client.scale_deployment(plan.deployment, replicas, state=state)
        except ClusterError as e:
            self._log_throttled("ACTION_FAILED", node, f"{event}:{e}", now, attempted=event,
                                deployment=plan.deployment, error=str(e))
            return False
        self.last_action[node] = now
        self._log(event, node=node, deployment=plan.deployment, replicas=replicas, **kw)
        return True

    def _scale_state(self, node, plan, started, since):
        return {"version": 1, "culprit": node, "deployment": plan.deployment,
                "scale_to": plan.scale_to, "normal_replicas": plan.normal_replicas,
                "started": started.isoformat(), "since": since.isoformat()}

    # ------------------------------------------------------------------ restart safety
    def reconcile(self):
        """Call once at startup. Rebuild `active` from the reroutes recorded in the cluster; release any that are too
        old or that this playbook no longer covers (restoring the recorded normal weights: the safe direction)."""
        now = self.clock()
        try:
            states = self.client.list_states()
        except Exception as e:
            self._log("RECONCILE_FAILED", error=str(e))
            return
        self._paused = self._check_paused(now)
        for vs, st in sorted(states.items()):
            culprit = st.get("culprit")
            try:
                started, since = parse_ts(st["started"]), parse_ts(st["since"])
            except (KeyError, ValueError, TypeError):
                started = since = None
            if "_error" in st or not culprit or started is None:
                self._log("RECONCILE_ORPHAN", virtual_service=vs, reason=st.get("_error", "incomplete state"),
                          action="none: needs a human")
                continue
            plan = self.playbook.reroutes.get(culprit)
            usable = plan is not None and plan.virtual_service == vs and plan.confirmed
            expired = bool(self.cfg.max_reroute_s) and (now - started).total_seconds() > self.cfg.max_reroute_s
            if usable and not expired:
                mode = st.get("mode") if st.get("mode") in (REROUTED, PROBING) else REROUTED
                self.active[culprit] = {"mode": mode, "since": since, "started": started, "plan": plan}
                self.last_action[culprit] = since
                self._log("RECONCILED", node=culprit, virtual_service=vs, mode=mode, since=since.isoformat(),
                          started=started.isoformat())
                continue
            weights = dict(plan.normal_weights) if usable else st.get("normal_weights")
            if not isinstance(weights, dict) or not weights or sum(weights.values()) != 100:
                self._log("RECONCILE_ORPHAN", virtual_service=vs, reason="no valid normal weights recorded",
                          action="none: needs a human")
                continue
            release_plan = plan if usable else Reroute(culprit=culprit, virtual_service=vs,
                                                       target_subset=str(st.get("target_subset", "")),
                                                       normal_weights=tuple(weights.items()),
                                                       reason="recovered from cluster state", confirmed=False)
            self._apply(culprit, release_plan, weights, now, "RELEASE", state=None, culprit=culprit,
                        why="expired_on_restart" if usable else "no_confirmed_playbook_entry_on_restart")
        self._reconcile_scales(now)

    def _reconcile_scales(self, now):
        fn = getattr(self.client, "list_scale_states", None)
        if not fn:
            return
        try:
            states = fn()
        except Exception as e:
            self._log("RECONCILE_FAILED", error=str(e))
            return
        for dep, st in sorted(states.items()):
            culprit = st.get("culprit")
            try:
                started, since = parse_ts(st["started"]), parse_ts(st["since"])
            except (KeyError, ValueError, TypeError):
                started = since = None
            if "_error" in st or not culprit or started is None:
                self._log("RECONCILE_ORPHAN", deployment=dep, reason=st.get("_error", "incomplete scale state"),
                          action="none: needs a human")
                continue
            plan = self.playbook.scale_outs.get(culprit)
            usable = plan is not None and plan.deployment == dep and plan.confirmed
            expired = bool(self.cfg.max_reroute_s) and (now - started).total_seconds() > self.cfg.max_reroute_s
            if usable and not expired:
                self.scale_active[culprit] = {"since": since, "started": started, "plan": plan}
                self.last_action[culprit] = since
                self._log("RECONCILED_SCALE", node=culprit, deployment=dep, since=since.isoformat(),
                          started=started.isoformat())
                continue
            normal = plan.normal_replicas if usable else st.get("normal_replicas")
            if isinstance(normal, bool) or not isinstance(normal, int) or normal < 1:
                self._log("RECONCILE_ORPHAN", deployment=dep, reason="no valid normal_replicas recorded",
                          action="none: needs a human")
                continue
            rel = plan if usable else ScaleOut(culprit=culprit, deployment=dep, scale_to=int(st.get("scale_to", normal + 1)),
                                               normal_replicas=normal, reason="recovered from scale state", confirmed=False)
            self._apply_scale(culprit, rel, normal, now, "SCALE_RELEASE", state=None, culprit=culprit,
                              why="expired_on_restart" if usable else "no_confirmed_playbook_entry_on_restart")

    # ------------------------------------------------------------------ main step
    def step(self, snap):
        """One control iteration on a validated snapshot. Returns the audit events it produced."""
        n0 = len(self.audit.events)
        now = self.clock()
        age = (now - snap.ts).total_seconds()
        if age > self.cfg.max_snapshot_age_s:
            self._log("SNAPSHOT_REJECTED", reason="stale", age_s=round(age, 1))
            return self.audit.events[n0:]

        self._paused = self._check_paused(now)
        stats = node_stats(snap)
        res = as_result(self.scorer, stats, snap)
        scores = res.scores
        top = max(scores, key=scores.get)
        self._log("SCORED", top=top, risk=round(scores[top], 3), source=res.source,
                  **({"note": res.note} if res.note else {}))
        if self.shadow is not None:
            drift = self.shadow.evaluate(res, stats, snap)
            if drift is not None:
                self._log("SHADOW_DRIFT", **drift)

        self._manage_active(stats, scores, now)

        node = self._persistent_top(scores)
        culprit = self._victim_of(node) if node and node not in self.active else None
        if culprit:
            self._log_throttled("SUPPRESSED_VICTIM", node, f"victim_of:{culprit}", now,
                                culprit=culprit, risk=round(scores[node], 3))
        elif node and node not in self.active and node not in self.scale_active:
            plan = self.playbook.reroutes.get(node)
            if plan is not None:
                reason = self._safety(node, plan, scores, now, getattr(snap, "subsets", None))
                if reason:
                    self._block(node, reason, scores[node], now)
                elif self._apply(node, plan, reroute_weights(plan), now, "REROUTE",
                                 state=self._state(node, plan, REROUTED, now, now),
                                 culprit=node, risk=round(scores[node], 3), why=plan.reason):
                    self.active[node] = {"mode": REROUTED, "since": now, "started": now, "plan": plan}
                    self._reroute_times.append(now)
                    self._blocked.pop(node, None)
            elif node in self.playbook.scale_outs:
                splan = self.playbook.scale_outs[node]
                reason = self._safety_scale(node, splan, now)
                if reason:
                    self._block(node, reason, scores[node], now)
                elif self._apply_scale(node, splan, splan.scale_to, now, "SCALE_OUT",
                                       state=self._scale_state(node, splan, now, now),
                                       culprit=node, normal_replicas=splan.normal_replicas,
                                       risk=round(scores[node], 3), why=splan.reason,
                                       **({"est_cost_per_hr": round((splan.scale_to - splan.normal_replicas) * self.cfg.scale_cost_per_replica_hr, 3)}
                                          if self.cfg.scale_cost_per_replica_hr > 0 else {})):
                    self.scale_active[node] = {"since": now, "started": now, "plan": splan}
                    self._reroute_times.append(now)
                    self._blocked.pop(node, None)
            else:
                self._block(node, "no_healthy_alternative", scores[node], now)
        return self.audit.events[n0:]

    def _manage_active(self, stats, scores, now):
        for node, st in list(self.active.items()):
            plan, elapsed = st["plan"], (now - st["since"]).total_seconds()
            started = st.get("started", st["since"])
            if self.cfg.max_reroute_s and (now - started).total_seconds() > self.cfg.max_reroute_s:
                # a reroute must never be permanent: give the traffic back, and let the normal rules decide again
                if self._apply(node, plan, dict(plan.normal_weights), now, "RELEASE", state=None,
                               culprit=node, why="expired", risk=round(scores.get(node, 0.0), 3)):
                    del self.active[node]
                    self.history.clear()
                continue
            if st["mode"] == REROUTED and elapsed >= self.cfg.cooldown_s:
                if self._apply(node, plan, reroute_weights(plan, self.cfg.probe_share), now, "PROBE_START",
                               state=self._state(node, plan, PROBING, started, now), culprit=node):
                    st.update(mode=PROBING, since=now)
            elif st["mode"] == PROBING and (
                self.cfg.early_probe_abort
                and elapsed >= self.cfg.probe_abort_min_s
                and stats[node]["in_rate"] >= self.cfg.min_evidence_rate
                and (scores[node] >= self.cfg.act_threshold or stats[node].get("in_err", 0.0) >= self.cfg.probe_abort_err_rate)
            ):
                why = f"err={stats[node].get('in_err', 0.0):.2f}" if stats[node].get("in_err", 0.0) >= self.cfg.probe_abort_err_rate else f"risk={scores[node]:.2f}"
                if self._apply(node, plan, reroute_weights(plan), now, "PROBE_ABORTED",
                               state=self._state(node, plan, REROUTED, started, now), culprit=node, why=why):
                    st.update(mode=REROUTED, since=now)
            elif st["mode"] == PROBING and elapsed >= self.cfg.probe_s:
                evidence = stats[node]["in_rate"] >= self.cfg.min_evidence_rate
                if evidence and scores[node] < self.cfg.release_threshold:
                    if self._apply(node, plan, dict(plan.normal_weights), now, "RELEASE", state=None,
                                   culprit=node, risk=round(scores[node], 3)):
                        del self.active[node]
                        self.history.clear()
                else:
                    why = "no_evidence" if not evidence else f"risk={scores[node]:.2f}"
                    if self._apply(node, plan, reroute_weights(plan), now, "PROBE_FAILED",
                                   state=self._state(node, plan, REROUTED, started, now), culprit=node, why=why):
                        st.update(mode=REROUTED, since=now)
        for node, st in list(self.scale_active.items()):
            plan, elapsed = st["plan"], (now - st["since"]).total_seconds()
            started = st.get("started", st["since"])
            expired = bool(self.cfg.max_reroute_s) and (now - started).total_seconds() > self.cfg.max_reroute_s
            healthy = elapsed >= self.cfg.cooldown_s and scores.get(node, 1.0) < self.cfg.release_threshold
            if expired or healthy:
                why = "expired" if expired else "recovered"
                if self._apply_scale(node, plan, plan.normal_replicas, now, "SCALE_RELEASE", state=None,
                                     culprit=node, why=why, risk=round(scores.get(node, 0.0), 3)):
                    del self.scale_active[node]
                    self.history.clear()


def step_from_file(ctrl, path):
    """Read newest snapshot from disk, validate, step. Bad input -> SNAPSHOT_REJECTED, never a crash."""
    from .snapshot import read_last_snapshot
    try:
        snap = read_last_snapshot(path, ctrl.cfg.expected_nodes)
    except BadSnapshot as e:
        ctrl._log("SNAPSHOT_REJECTED", reason=e.reason)
        return None
    if snap.ts == ctrl._last_snap_ts:
        return None
    ctrl._last_snap_ts = snap.ts
    return ctrl.step(snap)
