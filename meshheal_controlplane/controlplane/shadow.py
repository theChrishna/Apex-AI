"""Shadow scorer evaluation and drift tracking.

Runs a candidate scorer alongside the active scorer in read-only mode so model updates can be benchmarked
against live traffic without affecting cluster decisions.
"""
from .scorer import as_result


class ShadowEvaluator:
    def __init__(self, scorer, name="shadow", timeout_s=0.5, agree_delta=0.20, act_threshold=0.85):
        self.scorer = scorer
        self.name = name
        self.timeout_s = float(timeout_s)
        self.agree_delta = float(agree_delta)
        self.act_threshold = float(act_threshold)
        self.comparisons = 0
        self.agreements = 0
        self.drift_events = 0
        self.errors = 0
        self._abs_diff_sum = 0.0

    def evaluate(self, primary_res, stats, snap):
        """Compare shadow scorer against `primary_res`. Returns a drift dict on notable divergence, else None."""
        try:
            res = as_result(self.scorer, stats, snap)
        except Exception as e:
            self.errors += 1
            return {"shadow": self.name, "reason": "error", "error": repr(e)}

        if res.source == "fallback":
            self.errors += 1

        p_scores = primary_res.scores
        s_scores = res.scores
        if not p_scores or not s_scores:
            return None

        p_top = max(p_scores, key=p_scores.get)
        s_top = max(s_scores, key=s_scores.get)
        p_val = float(p_scores[p_top])
        s_val = float(s_scores[s_top])

        self.comparisons += 1
        same_top = p_top == s_top
        if same_top:
            self.agreements += 1
        top_diff = abs(float(p_scores[p_top]) - float(s_scores.get(p_top, 0.0)))
        self._abs_diff_sum += top_diff

        crossed = p_val >= self.act_threshold or s_val >= self.act_threshold
        if (not same_top and crossed) or top_diff >= self.agree_delta:
            self.drift_events += 1
            return {
                "shadow": self.name,
                "primary_top": p_top,
                "primary_risk": round(p_val, 3),
                "shadow_top": s_top,
                "shadow_risk": round(s_val, 3),
                "risk_diff": round(top_diff, 3),
                "shadow_source": res.source,
            }
        return None

    def stats(self):
        return {
            "comparisons": self.comparisons,
            "agreements": self.agreements,
            "agreement_ratio": (self.agreements / self.comparisons) if self.comparisons else 1.0,
            "drift_events": self.drift_events,
            "mean_abs_diff": (self._abs_diff_sum / self.comparisons) if self.comparisons else 0.0,
            "errors": self.errors,
        }
