"""Non-blocking incident webhook notifier (Slack / Teams / generic JSON webhook).

Hooked onto AuditLog via `on_event` so control loop timing is never delayed by external HTTP calls.
"""
import queue
import threading
import time

DEFAULT_WEBHOOK_EVENTS = (
    "REROUTE",
    "PROBE_START",
    "PROBE_FAILED",
    "PROBE_ABORTED",
    "RELEASE",
    "ACTION_BLOCKED",
    "ACTION_FAILED",
    "SCALE_OUT",
    "SCALE_RELEASE",
    "SHADOW_DRIFT",
)


def format_webhook_payload(rec, namespace=None):
    """Build a compact JSON body accepted by Slack incoming webhooks and generic receivers."""
    ev = rec.get("event", "EVENT")
    target = rec.get("culprit") or rec.get("node") or rec.get("top") or "-"
    parts = [f"[MeshHeal{f'/{namespace}' if namespace else ''}] {ev} on {target}"]
    if rec.get("virtual_service"):
        parts.append(f"vs={rec['virtual_service']}")
    if rec.get("weights"):
        parts.append("weights=" + ",".join(f"{k}:{v}%" for k, v in sorted(rec["weights"].items())))
    if rec.get("replicas") is not None:
        parts.append(f"replicas={rec['replicas']}")
    if rec.get("why") or rec.get("reason"):
        parts.append(f"why={rec.get('why') or rec.get('reason')}")
    if rec.get("dry_run"):
        parts.append("(dry-run)")
    return {
        "text": " · ".join(parts),
        "event": ev,
        "target": target,
        "namespace": namespace,
        "record": dict(rec),
    }


def _default_post(url, payload, timeout_s):
    import requests

    r = requests.post(url, json=payload, timeout=timeout_s)
    r.raise_for_status()


class WebhookNotifier:
    """Asynchronous, rate-limited webhook sender."""

    def __init__(
        self,
        url,
        events=DEFAULT_WEBHOOK_EVENTS,
        timeout_s=3.0,
        min_interval_s=0.0,
        namespace=None,
        post_fn=None,
        async_send=True,
        max_queue=256,
        clock=time.monotonic,
    ):
        self.url = url
        self.events = set(events or DEFAULT_WEBHOOK_EVENTS)
        self.timeout_s = float(timeout_s)
        self.min_interval_s = float(min_interval_s)
        self.namespace = namespace
        self.post_fn = post_fn or _default_post
        self.async_send = async_send
        self.clock = clock
        self._last = {}
        self.sent = 0
        self.failed = 0
        self.dropped = 0
        self._q = queue.Queue(maxsize=max_queue) if async_send else None
        if async_send:
            self._worker = threading.Thread(target=self._run, daemon=True)
            self._worker.start()

    def __call__(self, rec):
        if not self.url or rec.get("event") not in self.events:
            return False
        key = (rec.get("event"), rec.get("culprit") or rec.get("node") or "")
        now = self.clock()
        if self.min_interval_s > 0 and key in self._last and (now - self._last[key]) < self.min_interval_s:
            return False
        self._last[key] = now
        payload = format_webhook_payload(rec, self.namespace)
        if not self.async_send:
            return self._deliver(payload)
        try:
            self._q.put_nowait(payload)
            return True
        except queue.Full:
            self.dropped += 1
            return False

    def _deliver(self, payload):
        try:
            self.post_fn(self.url, payload, self.timeout_s)
            self.sent += 1
            return True
        except Exception:
            self.failed += 1
            return False

    def _run(self):
        while True:
            payload = self._q.get()
            try:
                self._deliver(payload)
            finally:
                self._q.task_done()

    def stats(self):
        return {"sent": self.sent, "failed": self.failed, "dropped": self.dropped}
