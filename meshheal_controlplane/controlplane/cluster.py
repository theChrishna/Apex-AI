"""Cluster access. FakeClient for tests/replay, KubeClient for the real cluster, DryRunClient wrapper."""
import copy
import json

KEEP = object()        # set_weights(..., state=KEEP): leave the recorded reroute state as it is


class ClusterError(Exception):
    """A cluster write could not be done safely. The controller logs it and does not change state."""


class FakeClient:
    def __init__(self, ready=None):
        self.ready = ready or {}          # (service, subset) -> bool; default True
        self.weights = {}                 # virtual_service -> {subset: weight}
        self.states = {}                  # virtual_service -> recorded reroute state (what the annotation holds)
        self.replicas = {}                # deployment -> replica count
        self.scale_states = {}            # deployment -> recorded scale-out state
        self.paused = False
        self.calls = []
        self.scale_calls = []

    def subset_ready(self, service, subset):
        return self.ready.get((service, subset), True)

    def deployment_ready(self, deployment):
        return self.ready.get(("deployment", deployment), True)

    def set_weights(self, virtual_service, weights, state=KEEP):
        self.weights[virtual_service] = dict(weights)
        if state is None:
            self.states.pop(virtual_service, None)
        elif state is not KEEP:
            self.states[virtual_service] = copy.deepcopy(state)
        self.calls.append((virtual_service, dict(weights)))

    def scale_deployment(self, deployment, replicas, state=KEEP):
        self.replicas[deployment] = int(replicas)
        if state is None:
            self.scale_states.pop(deployment, None)
        elif state is not KEEP:
            self.scale_states[deployment] = copy.deepcopy(state)
        self.scale_calls.append((deployment, int(replicas)))

    def list_states(self):
        return copy.deepcopy(self.states)

    def list_scale_states(self):
        return copy.deepcopy(self.scale_states)

    def is_paused(self):
        return self.paused


def _host_names(vs, virtual_service):
    """Names a route destination may use for this VirtualService's service: the VS name, its spec.hosts, and
    the short form of each (so `reviews`, `reviews.ns` and `reviews.ns.svc.cluster.local` all match)."""
    names = {virtual_service}
    for h in vs.get("spec", {}).get("hosts", []) or []:
        names.add(h)
        names.add(h.split(".")[0])
    return names


def default_route_index(http_rules, names):
    """Index of the one http rule this controller may change: the catch-all rule (no `match`) that routes to one
    of `names`. Anything ambiguous raises ClusterError instead of guessing."""
    cands = [i for i, rule in enumerate(http_rules)
             if not rule.get("match") and any(d.get("destination", {}).get("host") in names
                                              for d in rule.get("route", []))]
    if len(cands) != 1:
        raise ClusterError(f"expected exactly one catch-all http route to {sorted(names)}, found {len(cands)}; "
                           f"refusing to change it")
    return cands[0]


def apply_weights(vs, virtual_service, weights):
    """Return a copy of VirtualService object `vs` with only the destination weights changed.

    Everything else in the object (match rules, retries, timeout, fault, ports, other hosts) is kept as it was.
    Subsets with weight 0 are dropped from the route (as before); a subset that has weight but was not in the
    route is added, using the same destination host as the existing route.
    """
    if sum(weights.values()) != 100:
        raise ClusterError(f"weights sum to {sum(weights.values())}, not 100")
    new = copy.deepcopy(vs)
    rules = new.get("spec", {}).get("http", [])
    names = _host_names(new, virtual_service)
    try:
        idx = default_route_index(rules, names)
    except ClusterError as e:
        raise ClusterError(f"VirtualService {virtual_service}: {e}") from None
    current = [d for d in rules[idx]["route"] if d.get("destination", {}).get("host") in names]
    host = current[0]["destination"]["host"]
    old = {d["destination"].get("subset"): d for d in current}
    route = []
    for subset, w in weights.items():
        if w <= 0:
            continue
        dest = copy.deepcopy(old[subset]) if subset in old else {"destination": {"host": host, "subset": subset}}
        dest["weight"] = w
        route.append(dest)
    rules[idx]["route"] = route
    return new


def apply_state(vs, key, state):
    """Copy of `vs` with the reroute-state annotation set (dict), removed (None) or left alone (KEEP)."""
    if state is KEEP:
        return vs
    new = copy.deepcopy(vs)
    meta = new.setdefault("metadata", {})
    ann = dict(meta.get("annotations") or {})
    if state is None:
        ann.pop(key, None)
    else:
        ann[key] = json.dumps(state, sort_keys=True)
    if ann:
        meta["annotations"] = ann
    else:
        meta.pop("annotations", None)
    return new


def read_state(vs, key):
    """The recorded reroute state of a VirtualService: a dict, None if there is none, or {"_error": ...} if corrupt."""
    raw = ((vs.get("metadata") or {}).get("annotations") or {}).get(key)
    if raw is None:
        return None
    try:
        st = json.loads(raw)
        return st if isinstance(st, dict) else {"_error": "not an object"}
    except (TypeError, ValueError):
        return {"_error": "unparseable"}


def catch_all_weights(vs):
    """{subset: weight} of the catch-all route, or None when there is not exactly one (read-only helper)."""
    names = _host_names(vs, vs.get("metadata", {}).get("name", ""))
    rules = vs.get("spec", {}).get("http", []) or []
    try:
        idx = default_route_index(rules, names)
    except ClusterError:
        return None
    return {d["destination"].get("subset"): d.get("weight", 0) for d in rules[idx]["route"]
            if d.get("destination", {}).get("host") in names}


class KubeClient:
    GROUP, VERSION = "networking.istio.io", "v1"
    state_annotation = "meshheal.io/state"          # class defaults: tests build the client without __init__
    scale_state_annotation = "meshheal.io/scale-state"
    control_configmap = "meshheal-control"

    def __init__(self, namespace, app_label="app", version_label="version",
                 state_annotation="meshheal.io/state", control_configmap="meshheal-control",
                 scale_state_annotation="meshheal.io/scale-state"):
        from kubernetes import client, config   # lazy: not needed for tests/replay
        try:
            config.load_kube_config()
        except Exception:
            config.load_incluster_config()
        self.ns = namespace
        self.app_label, self.version_label = app_label, version_label
        self.state_annotation, self.control_configmap = state_annotation, control_configmap
        self.scale_state_annotation = scale_state_annotation
        self.core = client.CoreV1Api()
        self.apps = client.AppsV1Api()
        self.custom = client.CustomObjectsApi()

    # ---- reads --------------------------------------------------------------------------------
    def all_subsets(self):
        """{service host (short name): {subset: labels}} from every DestinationRule in the namespace."""
        items = self.custom.list_namespaced_custom_object(self.GROUP, self.VERSION, self.ns, "destinationrules")["items"]
        out = {}
        for dr in items:
            host = dr.get("spec", {}).get("host", "").split(".")[0]
            for s in dr.get("spec", {}).get("subsets", []) or []:
                out.setdefault(host, {})[s["name"]] = s.get("labels", {})
        return out

    def list_subsets(self, service):
        """{subset: labels} from the DestinationRule(s) whose host is `service`. {} when there is none."""
        return self.all_subsets().get(service, {})

    def subset_ready(self, service, subset):
        labels = self.list_subsets(service).get(subset) or {self.version_label: subset}
        selector = ",".join([f"{self.app_label}={service}"] + [f"{k}={v}" for k, v in labels.items()])
        pods = self.core.list_namespaced_pod(self.ns, label_selector=selector).items
        for p in pods:
            if p.status.phase == "Running" and p.status.container_statuses and \
               all(cs.ready for cs in p.status.container_statuses) and not p.metadata.deletion_timestamp:
                return True
        return False

    def get_virtual_service(self, name):
        return self.custom.get_namespaced_custom_object(self.GROUP, self.VERSION, self.ns, "virtualservices", name)

    def list_virtual_services(self):
        return self.custom.list_namespaced_custom_object(self.GROUP, self.VERSION, self.ns, "virtualservices")["items"]

    def list_states(self):
        """{virtual service name: recorded reroute state} for every VirtualService this controller marked."""
        out = {}
        for vs in self.list_virtual_services():
            st = read_state(vs, self.state_annotation)
            if st is not None:
                out[vs["metadata"]["name"]] = st
        return out

    def is_paused(self):
        """True when the control ConfigMap says paused: "true". No ConfigMap = not paused. Any other error raises, and
        the controller then treats it as paused (fail closed)."""
        from kubernetes.client.rest import ApiException
        try:
            cm = self.core.read_namespaced_config_map(self.control_configmap, self.ns)
        except ApiException as e:
            if e.status == 404:
                return False
            raise
        return str((cm.data or {}).get("paused", "false")).strip().lower() == "true"

    # ---- write --------------------------------------------------------------------------------
    def set_weights(self, virtual_service, weights, state=KEEP):
        """Read-modify-write: change only the destination weights of the catch-all route and, in the SAME write, the
        reroute-state annotation (so weights and recorded state can never disagree). `replace` carries the
        resourceVersion we read, so if anyone else edited the object meanwhile the API server answers 409 and we
        stop instead of overwriting their change."""
        from kubernetes.client.rest import ApiException
        try:
            current = self.get_virtual_service(virtual_service)
            updated = apply_state(apply_weights(current, virtual_service, weights), self.state_annotation, state)
            self.custom.replace_namespaced_custom_object(
                self.GROUP, self.VERSION, self.ns, "virtualservices", virtual_service, updated)
        except ApiException as e:
            raise ClusterError(f"VirtualService {virtual_service}: HTTP {e.status} {e.reason}") from e

    def deployment_ready(self, deployment):
        from kubernetes.client.rest import ApiException
        try:
            dep = self.apps.read_namespaced_deployment(deployment, self.ns)
            return (dep.status.ready_replicas or 0) >= 1
        except ApiException:
            return False

    def list_scale_states(self):
        from kubernetes.client.rest import ApiException
        try:
            deps = self.apps.list_namespaced_deployment(self.ns).items
        except ApiException:
            return {}
        out = {}
        for d in deps:
            raw = ((d.metadata.annotations or {}).get(self.scale_state_annotation))
            if raw is None:
                continue
            try:
                st = json.loads(raw)
                out[d.metadata.name] = st if isinstance(st, dict) else {"_error": "not an object"}
            except (TypeError, ValueError):
                out[d.metadata.name] = {"_error": "unparseable"}
        return out

    def scale_deployment(self, deployment, replicas, state=KEEP):
        from kubernetes.client.rest import ApiException
        try:
            dep = self.apps.read_namespaced_deployment(deployment, self.ns)
            dep.spec.replicas = int(replicas)
            if state is not KEEP:
                ann = dict(dep.metadata.annotations or {})
                if state is None:
                    ann.pop(self.scale_state_annotation, None)
                else:
                    ann[self.scale_state_annotation] = json.dumps(state, sort_keys=True)
                dep.metadata.annotations = ann or None
            self.apps.replace_namespaced_deployment(deployment, self.ns, dep)
        except ApiException as e:
            raise ClusterError(f"Deployment {deployment}: HTTP {e.status} {e.reason}") from e


class DryRunClient:
    """Reads are real, writes are only logged. The controller behaves as if the write succeeded."""

    def __init__(self, inner, log=print):
        self.inner, self.log, self.calls, self.scale_calls = inner, log, [], []

    def subset_ready(self, service, subset):
        return self.inner.subset_ready(service, subset)

    def deployment_ready(self, deployment):
        fn = getattr(self.inner, "deployment_ready", None)
        return fn(deployment) if fn else True

    def list_states(self):
        fn = getattr(self.inner, "list_states", None)
        return fn() if fn else {}

    def list_scale_states(self):
        fn = getattr(self.inner, "list_scale_states", None)
        return fn() if fn else {}

    def is_paused(self):
        fn = getattr(self.inner, "is_paused", None)
        return fn() if fn else False

    def set_weights(self, virtual_service, weights, state=KEEP):
        getter = getattr(self.inner, "get_virtual_service", None)
        if getter:   # still read-only: check the real object so a dry run reveals a patch that would be refused
            apply_weights(getter(virtual_service), virtual_service, weights)
        self.calls.append((virtual_service, dict(weights)))
        self.log(f"[dry-run] would set {virtual_service} weights {weights}")

    def scale_deployment(self, deployment, replicas, state=KEEP):
        self.scale_calls.append((deployment, int(replicas)))
        self.log(f"[dry-run] would scale Deployment {deployment} to {replicas} replicas")
