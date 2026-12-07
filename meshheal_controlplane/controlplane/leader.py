"""Kubernetes Lease leader election so multiple controller replicas can run as HA standbys.

Only the pod holding the `coordination.k8s.io/v1` Lease reconciles and writes cluster state. Standbys keep
renewing checks and stay warm behind `/healthz` so failover happens within `lease_duration_s` without two
controllers ever patching the same VirtualService or Deployment concurrently.
"""
import os
import socket
from datetime import datetime, timedelta, timezone


def default_identity():
    return f"{socket.gethostname()}-{os.getpid()}"


class FakeLeaseClient:
    """In-memory Lease store for unit tests (simulates optimistic concurrency via resourceVersion)."""

    def __init__(self):
        self.leases = {}  # (ns, name) -> dict

    def get(self, namespace, name):
        lease = self.leases.get((namespace, name))
        return dict(lease) if lease is not None else None

    def create(self, namespace, body):
        key = (namespace, body["metadata"]["name"])
        if key in self.leases:
            raise ConflictError("already exists")
        stored = {**body, "metadata": {**body["metadata"], "resourceVersion": "1"}}
        self.leases[key] = stored
        return dict(stored)

    def replace(self, namespace, name, body):
        key = (namespace, name)
        cur = self.leases.get(key)
        if cur is None:
            raise ConflictError("missing")
        if body["metadata"].get("resourceVersion") != cur["metadata"].get("resourceVersion"):
            raise ConflictError("resourceVersion mismatch")
        rv = str(int(cur["metadata"]["resourceVersion"]) + 1)
        stored = {**body, "metadata": {**body["metadata"], "resourceVersion": rv}}
        self.leases[key] = stored
        return dict(stored)


class ConflictError(Exception):
    pass


class KubeLeaseClient:
    """Thin wrapper over Kubernetes CoordinationV1Api for `coordination.k8s.io/v1` Leases."""

    def __init__(self):
        from kubernetes import client, config
        try:
            config.load_kube_config()
        except Exception:
            config.load_incluster_config()
        self.api = client.CoordinationV1Api()

    def get(self, namespace, name):
        from kubernetes.client.rest import ApiException
        try:
            obj = self.api.read_namespaced_lease(name, namespace)
            return obj.to_dict()
        except ApiException as e:
            if e.status == 404:
                return None
            raise

    def create(self, namespace, body):
        from kubernetes.client.rest import ApiException
        try:
            return self.api.create_namespaced_lease(namespace, body).to_dict()
        except ApiException as e:
            if e.status == 409:
                raise ConflictError(str(e)) from e
            raise

    def replace(self, namespace, name, body):
        from kubernetes.client.rest import ApiException
        try:
            return self.api.replace_namespaced_lease(name, namespace, body).to_dict()
        except ApiException as e:
            if e.status in (404, 409):
                raise ConflictError(str(e)) from e
            raise


def _parse_iso(val):
    if isinstance(val, datetime):
        return val if val.tzinfo else val.replace(tzinfo=timezone.utc)
    if not val:
        return None
    dt = datetime.fromisoformat(str(val).replace("Z", "+00:00"))
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


class LeaderElector:
    """Single-lease leader elector with optimistic concurrency and fail-closed error handling."""

    def __init__(self, client, namespace, name="meshheal-controller", identity=None,
                 lease_duration_s=45.0, clock=None):
        self.client = client
        self.namespace = namespace
        self.name = name
        self.identity = identity or default_identity()
        self.lease_duration_s = float(lease_duration_s)
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.is_leader = False

    def _spec(self, now, transitions, acquire_time):
        return {
            "holderIdentity": self.identity,
            "leaseDurationSeconds": int(round(self.lease_duration_s)),
            "acquireTime": acquire_time.strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
            "renewTime": now.strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
            "leaseTransitions": transitions,
        }

    def acquire_or_renew(self):
        """Try to acquire or renew the lease. Returns True iff this instance holds leadership."""
        now = self.clock()
        try:
            cur = self.client.get(self.namespace, self.name)
            if cur is None:
                body = {"apiVersion": "coordination.k8s.io/v1", "kind": "Lease",
                        "metadata": {"name": self.name, "namespace": self.namespace},
                        "spec": self._spec(now, 0, now)}
                self.client.create(self.namespace, body)
                self.is_leader = True
                return True

            spec = cur.get("spec") or {}
            holder = spec.get("holderIdentity") or ""
            renew = _parse_iso(spec.get("renewTime"))
            dur = float(spec.get("leaseDurationSeconds") or self.lease_duration_s)
            expired = renew is None or (now - renew) >= timedelta(seconds=dur)
            transitions = int(spec.get("leaseTransitions") or 0)

            if holder == self.identity:
                acq = _parse_iso(spec.get("acquireTime")) or now
                next_spec = self._spec(now, transitions, acq)
            elif not holder or expired:
                next_spec = self._spec(now, transitions + (1 if holder else 0), now)
            else:
                self.is_leader = False
                return False

            updated = {
                "apiVersion": "coordination.k8s.io/v1",
                "kind": "Lease",
                "metadata": {"name": self.name, "namespace": self.namespace,
                             "resourceVersion": (cur.get("metadata") or {}).get("resourceVersion")},
                "spec": next_spec,
            }
            self.client.replace(self.namespace, self.name, updated)
            self.is_leader = True
            return True
        except ConflictError:
            self.is_leader = False
            return False
        except Exception:
            self.is_leader = False
            return False

    def release(self):
        """Give up leadership gracefully on shutdown so a standby can take over immediately."""
        if not self.is_leader:
            return False
        try:
            cur = self.client.get(self.namespace, self.name)
            if cur and (cur.get("spec") or {}).get("holderIdentity") == self.identity:
                spec = dict(cur.get("spec") or {})
                spec["holderIdentity"] = ""
                updated = {
                    "apiVersion": "coordination.k8s.io/v1",
                    "kind": "Lease",
                    "metadata": {"name": self.name, "namespace": self.namespace,
                                 "resourceVersion": (cur.get("metadata") or {}).get("resourceVersion")},
                    "spec": spec,
                }
                self.client.replace(self.namespace, self.name, updated)
            self.is_leader = False
            return True
        except Exception:
            self.is_leader = False
            return False
