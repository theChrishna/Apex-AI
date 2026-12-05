"""Automated GNN retraining & validation gate for continuous production updates.

Reads labeled snapshots (or unlabeled snapshots paired with controller audit logs), trains a candidate
RiskGNN ensemble using the exact same feature builder (`build_dataset_v2.record_to_graph`) as live
inference, evaluates validation precision/recall/F1, and writes a GnnScorer-compatible manifest only if
validation gates pass (unless --keep-rejected is specified for inspection).

Example:
  python -m controlplane.retrain --snapshots live_run/snapshots_viva.jsonl --audit live_run/audit_viva.jsonl --out-dir models/candidate_next
"""
import argparse
import hashlib
import json
import os
import sys
from datetime import datetime, timedelta, timezone

from .snapshot import parse_ts


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _import_training(repo_root):
    repo_root = os.path.abspath(repo_root)
    if repo_root not in sys.path:
        sys.path.insert(0, repo_root)
    cwd = os.getcwd()
    try:
        os.chdir(repo_root)
        import torch
        from build_dataset_v2 import NODE_VOCAB, record_to_graph
        from loeo_eval import EPOCHS, LR, NUM_FEATURES, POS_WEIGHT, train_gnn
        from model import RiskGNN
    finally:
        os.chdir(cwd)
    return torch, NODE_VOCAB, record_to_graph, RiskGNN, train_gnn, EPOCHS, LR, NUM_FEATURES, POS_WEIGHT


def load_jsonl(path):
    rows = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return rows


def infer_labels(records, audit_events=(), node_vocab=None, before_s=30.0, after_s=15.0):
    """Attach `labels` dict to snapshot records lacking one, using incident audit decisions.

    Audit events of type REROUTE / PROBE_FAILED / PROBE_ABORTED / ACTION_BLOCKED mark their culprit node
    as 1.0 within [event_ts - before_s, event_ts + after_s]. Healthy RELEASE or calm windows get 0.0.
    """
    fault_windows = []
    release_times = []
    for ev in audit_events:
        kind = ev.get("event")
        try:
            ets = parse_ts(ev["ts"])
        except Exception:
            continue
        who = ev.get("culprit") or ev.get("node")
        if kind in ("REROUTE", "PROBE_FAILED", "PROBE_ABORTED", "ACTION_BLOCKED") and who:
            fault_windows.append((ets - timedelta(seconds=before_s), ets + timedelta(seconds=after_s), who))
        elif kind == "RELEASE":
            release_times.append(ets)

    labeled = []
    for rec in records:
        if rec.get("labels"):
            labeled.append(rec)
            continue
        nodes = [n.get("id") for n in (rec.get("nodes") or []) if n.get("id")]
        vocab = list(node_vocab) if node_vocab else nodes
        try:
            ts = parse_ts(rec["timestamp"])
        except Exception:
            continue
        culprits = {w for lo, hi, w in fault_windows if lo <= ts <= hi}
        if culprits:
            labels = {n: (1 if n in culprits else 0) for n in vocab}
            labeled.append({**rec, "labels": labels})
            continue
        # Quiet snapshots without active faults or errors provide negative training examples.
        edges = rec.get("edges") or []
        calm = edges and all(
            (e.get("latency_p95") or 0.0) <= 50.0 and (e.get("error_rate") or 0.0) <= 0.01
            for e in edges
        )
        near_release = any(abs((ts - rt).total_seconds()) <= after_s for rt in release_times)
        if calm or near_release:
            labeled.append({**rec, "labels": {n: 0 for n in vocab}})
    return labeled


def eval_ensemble(torch, models, graphs, threshold=0.5):
    """Compute binary node-level precision, recall, F1, and accuracy across `models` and `graphs`."""
    if not graphs:
        return {"graphs": 0, "positives": 0, "precision": 0.0, "recall": 0.0, "f1": 0.0, "accuracy": 0.0}
    tp = fp = tn = fn = 0
    for g in graphs:
        with torch.no_grad():
            probs = sum(torch.sigmoid(m(g.x, g.edge_index)) for m in models) / len(models)
        preds = (probs >= threshold).tolist()
        ys = (g.y >= 0.5).tolist()
        for p, y in zip(preds, ys):
            if p and y:
                tp += 1
            elif p and not y:
                fp += 1
            elif not p and y:
                fn += 1
            else:
                tn += 1
    total = tp + fp + tn + fn
    prec = tp / (tp + fp) if (tp + fp) else 0.0
    rec = tp / (tp + fn) if (tp + fn) else 0.0
    f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) else 0.0
    acc = (tp + tn) / total if total else 0.0
    return {
        "graphs": len(graphs),
        "positives": tp + fn,
        "precision": round(prec, 4),
        "recall": round(rec, 4),
        "f1": round(f1, 4),
        "accuracy": round(acc, 4),
    }


def _load_manifest_models(torch, RiskGNN, manifest_path):
    with open(manifest_path, encoding="utf-8") as f:
        m = json.load(f)
    base = os.path.dirname(os.path.abspath(manifest_path))
    models = []
    for seed in m["train_config"]["seeds"]:
        net = RiskGNN(m["model"]["num_node_features"], hidden_dim=m["model"]["hidden_dim"])
        state = torch.load(os.path.join(base, m["weights"][str(seed)]), map_location="cpu", weights_only=True)
        net.load_state_dict(state)
        net.eval()
        models.append(net)
    return models


def retrain_pipeline(
    snapshot_paths,
    out_dir,
    repo_root=".",
    audit_paths=(),
    seeds=(42, 7, 13),
    epochs=None,
    val_fraction=0.2,
    min_f1=0.50,
    compare_manifest=None,
    max_f1_drop=0.05,
    keep_rejected=False,
):
    """Train a candidate RiskGNN ensemble, evaluate on a chronological holdout, and emit a manifest."""
    torch, NODE_VOCAB, record_to_graph, RiskGNN, train_gnn, def_epochs, lr, num_features, pos_weight = _import_training(repo_root)
    use_epochs = int(epochs) if epochs is not None else def_epochs

    raw_records = []
    for sp in snapshot_paths:
        raw_records.extend(load_jsonl(sp))
    audit_events = []
    for ap in audit_paths:
        audit_events.extend(load_jsonl(ap))

    labeled = infer_labels(raw_records, audit_events, node_vocab=NODE_VOCAB)
    graphs = []
    for r in labeled:
        if r.get("phase") in ("lag", "recovery"):
            continue
        rec = {"phase": None, "episode_id": None, "fault_node": None, **r}
        g = record_to_graph(rec)
        if g is not None:
            graphs.append(g)

    if len(graphs) < 2:
        raise ValueError(f"need at least 2 valid graphs to retrain and validate, found {len(graphs)}")

    split = max(1, min(len(graphs) - 1, int(round(len(graphs) * (1.0 - val_fraction)))))
    train_graphs, val_graphs = graphs[:split], graphs[split:]

    os.makedirs(out_dir, exist_ok=True)
    models = []
    weights = {}
    for seed in seeds:
        if epochs is None:
            model = train_gnn(train_graphs, seed)
        else:
            model = _train_custom_epochs(torch, RiskGNN, train_graphs, seed, use_epochs, lr, num_features, pos_weight)
        models.append(model)
        fname = f"gnn_retrain_seed{seed}.pt"
        weights[str(seed)] = fname
        torch.save(model.state_dict(), os.path.join(out_dir, fname))

    val_metrics = eval_ensemble(torch, models, val_graphs)
    promoted = True
    gate_reasons = []
    if val_metrics["positives"] > 0 and val_metrics["f1"] < min_f1:
        promoted = False
        gate_reasons.append(f"f1={val_metrics['f1']:.3f} < min_f1={min_f1:.3f}")

    baseline_metrics = None
    if compare_manifest and os.path.exists(compare_manifest):
        base_models = _load_manifest_models(torch, RiskGNN, compare_manifest)
        baseline_metrics = eval_ensemble(torch, base_models, val_graphs)
        if val_metrics["positives"] > 0 and val_metrics["f1"] + max_f1_drop < baseline_metrics["f1"]:
            promoted = False
            gate_reasons.append(f"f1={val_metrics['f1']:.3f} dropped below baseline={baseline_metrics['f1']:.3f}")

    manifest_path = os.path.join(out_dir, "gnn_retrained_manifest.json")
    manifest = {
        "created_utc": datetime.now(timezone.utc).isoformat(),
        "promoted": promoted,
        "gate_reasons": gate_reasons,
        "model": {"class": "model.RiskGNN", "num_node_features": num_features, "hidden_dim": 16},
        "train_config": {"epochs": use_epochs, "lr": lr, "pos_weight": pos_weight, "seeds": list(seeds)},
        "features": {
            "builder": "build_dataset_v2.record_to_graph(scale=True)",
            "order": ["in_rate", "in_err", "in_lat", "out_rate", "out_err", "out_lat"],
            "scaling": "log1p on rates and latencies; error rates unscaled",
            "node_vocab": list(NODE_VOCAB),
        },
        "inference": "mean of sigmoid(logits) over seeds",
        "validation": val_metrics,
        "baseline_validation": baseline_metrics,
        "data": {
            "train_graphs": len(train_graphs),
            "val_graphs": len(val_graphs),
            "snapshots_sha256": [_sha256(p) for p in snapshot_paths if os.path.exists(p)],
        },
        "weights": weights,
    }
    if promoted or keep_rejected:
        with open(manifest_path, "w", encoding="utf-8") as f:
            json.dump(manifest, f, indent=2)
    return manifest, manifest_path


def _train_custom_epochs(torch, RiskGNN, train_graphs, seed, epochs, lr, num_features, pos_weight):
    torch.manual_seed(seed)
    model = RiskGNN(num_features, hidden_dim=16)
    opt = torch.optim.Adam(model.parameters(), lr=lr)
    loss_fn = torch.nn.BCEWithLogitsLoss(pos_weight=torch.tensor([pos_weight]))
    model.train()
    for _ in range(epochs):
        for g in train_graphs:
            opt.zero_grad()
            loss = loss_fn(model(g.x, g.edge_index), g.y)
            loss.backward()
            opt.step()
    model.eval()
    return model


def build_parser():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--snapshots", nargs="+", required=True, help="JSONL snapshot files")
    ap.add_argument("--audit", nargs="*", default=(), help="Optional JSONL audit logs for pseudo-labeling")
    ap.add_argument("--out-dir", required=True, help="Directory to write candidate weights and manifest")
    ap.add_argument("--repo-root", default=".", help="Repository root containing build_dataset_v2.py & model.py")
    ap.add_argument("--seeds", type=int, nargs="+", default=[42, 7, 13])
    ap.add_argument("--epochs", type=int, default=None)
    ap.add_argument("--val-fraction", type=float, default=0.2)
    ap.add_argument("--min-f1", type=float, default=0.50)
    ap.add_argument("--compare-manifest", default=None, help="Reject candidate if F1 regresses past max-f1-drop")
    ap.add_argument("--max-f1-drop", type=float, default=0.05)
    ap.add_argument("--keep-rejected", action="store_true")
    return ap


def main(argv=None):
    a = build_parser().parse_args(argv)
    manifest, path = retrain_pipeline(
        a.snapshots,
        a.out_dir,
        repo_root=a.repo_root,
        audit_paths=a.audit,
        seeds=a.seeds,
        epochs=a.epochs,
        val_fraction=a.val_fraction,
        min_f1=a.min_f1,
        compare_manifest=a.compare_manifest,
        max_f1_drop=a.max_f1_drop,
        keep_rejected=a.keep_rejected,
    )
    status = "PROMOTED" if manifest["promoted"] else f"REJECTED ({', '.join(manifest['gate_reasons'])})"
    print(f"{status}: val={manifest['validation']} manifest={path if (manifest['promoted'] or a.keep_rejected) else 'not written'}")
    if not manifest["promoted"]:
        raise SystemExit(2)


if __name__ == "__main__":
    main()
