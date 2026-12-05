from datetime import datetime, timedelta, timezone

import pytest

from controlplane.audit import AuditLog
from controlplane.cluster import FakeClient
from controlplane.config import Config
from controlplane.controller import Controller
from controlplane.health import Health
from controlplane.leader import FakeLeaseClient, LeaderElector
from controlplane.playbook import Playbook, PlaybookError
from controlplane.scorer import RuleScorer
from controlplane.snapshot import Snapshot

T0 = datetime(2026, 12, 4, 12, 0, 0, tzinfo=timezone.utc)


def _snap(ts, slow_node=None):
    edges = [
        {"source": "web", "destination": "adservice", "request_rate": 1.0,
         "error_rate": 0.0, "latency_p95": 220.0 if slow_node == "adservice" else 10.0},
    ]
    return Snapshot(ts=ts, nodes=[{"id": "web"}, {"id": "adservice"}], edges=edges)


def test_leader_elector_acquire_renew_failover_and_release():
    now = [T0]
    client = FakeLeaseClient()
    a = LeaderElector(client, "meshheal-system", "meshheal-leader", identity="pod-a",
                      lease_duration_s=30.0, clock=lambda: now[0])
    b = LeaderElector(client, "meshheal-system", "meshheal-leader", identity="pod-b",
                      lease_duration_s=30.0, clock=lambda: now[0])

    assert a.acquire_or_renew() is True and a.is_leader is True
    assert b.acquire_or_renew() is False and b.is_leader is False

    # Renewing keeps acquireTime and does not increment leaseTransitions
    now[0] += timedelta(seconds=10)
    assert a.acquire_or_renew() is True
    lease = client.get("meshheal-system", "meshheal-leader")
    assert lease["spec"]["leaseTransitions"] == 0
    assert b.acquire_or_renew() is False

    # Once lease expires without renewal, standby pod-b takes over cleanly
    now[0] += timedelta(seconds=31)
    assert b.acquire_or_renew() is True and b.is_leader is True
    lease = client.get("meshheal-system", "meshheal-leader")
    assert lease["spec"]["holderIdentity"] == "pod-b"
    assert lease["spec"]["leaseTransitions"] == 1

    # Graceful release lets pod-a re-acquire immediately
    assert b.release() is True and b.is_leader is False
    assert a.acquire_or_renew() is True and a.is_leader is True


def test_scale_out_playbook_validation_and_round_trip():
    pb = Playbook.from_dict({
        "reroutes": [],
        "depends": {"web": {"*": ["adservice"]}},
        "scale_outs": [{
            "culprit": "adservice", "deployment": "adservice",
            "scale_to": 3, "normal_replicas": 1, "reason": "saturation", "confirmed": True,
        }],
    })
    assert "adservice" in pb.scale_outs
    again = Playbook.from_dict(pb.to_dict())
    assert again.scale_outs["adservice"].scale_to == 3

    with pytest.raises(PlaybookError):
        Playbook.from_dict({"scale_outs": [{"culprit": "x", "deployment": "x", "scale_to": 1, "normal_replicas": 1}]})
    with pytest.raises(PlaybookError):
        Playbook.from_dict({"scale_outs": [
            {"culprit": "x", "deployment": "x", "scale_to": 2, "normal_replicas": 1},
            {"culprit": "x", "deployment": "x", "scale_to": 3, "normal_replicas": 1},
        ]})


def test_controller_scale_out_release_and_reconcile():
    now = [T0]
    cfg = Config(expected_nodes=("web", "adservice"), cooldown_s=60.0)
    pb = Playbook.from_dict({
        "reroutes": [],
        "depends": {"web": {"*": ["adservice"]}},
        "scale_outs": [{
            "culprit": "adservice", "deployment": "adservice",
            "scale_to": 3, "normal_replicas": 1, "reason": "cpu saturation", "confirmed": True,
        }],
    })
    client = FakeClient()
    ctrl = Controller(cfg, RuleScorer(100.0), client, AuditLog(None), clock=lambda: now[0], playbook=pb)

    for _ in range(3):
        now[0] += timedelta(seconds=15)
        ctrl.step(_snap(now[0], slow_node="adservice"))

    assert client.replicas["adservice"] == 3
    assert "adservice" in client.scale_states
    assert any(e["event"] == "SCALE_OUT" for e in ctrl.audit.events)

    # Restart recovery adopts active scale-out and releases after cooldown + healthy readings
    now[0] += timedelta(seconds=70)
    ctrl2 = Controller(cfg, RuleScorer(100.0), client, AuditLog(None), clock=lambda: now[0], playbook=pb)
    ctrl2.reconcile()
    assert "adservice" in ctrl2.scale_active
    assert any(e["event"] == "RECONCILED_SCALE" for e in ctrl2.audit.events)

    ctrl2.step(_snap(now[0], slow_node=None))
    assert client.replicas["adservice"] == 1
    assert "adservice" not in client.scale_states
    assert any(e["event"] == "SCALE_RELEASE" for e in ctrl2.audit.events)

    # Health metrics expose leadership and active scale-outs
    h = Health(ctrl2, 15.0, is_leader_fn=lambda: False)
    txt = h.metrics_text()
    assert "meshheal_is_leader 0" in txt
    assert "meshheal_active_scale_outs 0" in txt
