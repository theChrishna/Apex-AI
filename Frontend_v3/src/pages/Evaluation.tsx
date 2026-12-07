import { CircleAlert } from "lucide-react";
import { motion } from "motion/react";
import { useState } from "react";
import { Evaluation as Ev, MdTable, usePoll } from "../api";
import p4 from "../data/phase4.json";
import { staticEvaluation } from "../staticFallback";
import { caughtGrid, column, findTable, meanRow, parseNum, scorerName } from "../evalData";
import { CountUp, Lamp, Reveal, SourceTip, Tabs, spotlight } from "../ui/fx";

type P4 = typeof p4.fresh_run3;
const src = (b: P4) => [{ file: b.file, sha256: b.sha256 }];

/* ---------------- building blocks ---------------- */
function Caveats({ items }: { items: string[] }) {
  return <ul className="caveat-chips" aria-label="Caveats">{items.map((c) => <li key={c}><CircleAlert size={12} aria-hidden="true" />{c}</li>)}</ul>;
}

interface RaceRow { key: string; label: string; v: number; sd: number | null; note?: string }
/** Horizontal bars that grow once when scrolled into view and re-sort (layout animation) when the metric changes. */
function BarRace({ rows, max = 1, lowerBetter = false, label }: { rows: RaceRow[]; max?: number; lowerBetter?: boolean; label: string }) {
  const sorted = [...rows].sort((a, b) => (lowerBetter ? a.v - b.v : b.v - a.v));
  return (
    <figure className="race" aria-label={label}>
      <table className="sr-only"><caption>{label}</caption><tbody>{sorted.map((r) => <tr key={r.key}><th scope="row">{r.label}</th><td>{r.v.toFixed(3)}{r.sd !== null ? ` ± ${r.sd.toFixed(3)} (seed std)` : ""}</td></tr>)}</tbody></table>
      <ol aria-hidden="true">
        {sorted.map((r, i) => (
          <motion.li key={r.key} layout transition={{ type: "spring", stiffness: 220, damping: 28 }}>
            <span className="race-label">{r.label}{r.note ? <small>{r.note}</small> : null}</span>
            <span className="race-track">
              <motion.i className={i === 0 ? "lead" : ""} initial={{ width: 0 }} whileInView={{ width: `${(r.v / max) * 100}%` }} animate={{ width: `${(r.v / max) * 100}%` }} viewport={{ once: true }} transition={{ type: "spring", stiffness: 70, damping: 18, delay: i * 0.05 }} />
              {r.sd !== null && <b className="race-sd" style={{ left: `${(Math.max(0, r.v - r.sd) / max) * 100}%`, width: `${((Math.min(max, r.v + r.sd) - Math.max(0, r.v - r.sd)) / max) * 100}%` }} />}
            </span>
            <span className="race-v num"><CountUp value={r.v} decimals={3} />{r.sd !== null ? <small> ± {r.sd.toFixed(3)}</small> : null}</span>
          </motion.li>
        ))}
      </ol>
      {lowerBetter && <figcaption className="race-cap">lower is better</figcaption>}
    </figure>
  );
}

/** One row per scorer, one cell per fault type, one dot per episode: filled = caught. */
function CaughtGrid({ rows }: { rows: { label: string; note?: string; cells: Record<string, { n: number; d: number; wrong: number | null; delay: string }> }[] }) {
  const types = ["abort", "cpu", "crash", "delay"];
  return (
    <div className="cgrid" role="table" aria-label="Faults caught per scorer and fault type">
      <div role="row" className="cg-head"><span role="columnheader">scorer</span>{types.map((t) => <span role="columnheader" key={t}>{t === "cpu" ? "CPU starvation" : t}</span>)}<span role="columnheader">total</span></div>
      {rows.map((r, ri) => {
        const tot = types.reduce((a, t) => a + (r.cells[t]?.n ?? 0), 0), all = types.reduce((a, t) => a + (r.cells[t]?.d ?? 0), 0);
        return (
          <Reveal key={r.label} delay={ri * 0.06}>
            <div role="row" className="cg-row">
              <span role="rowheader" className="cg-name">{r.label}{r.note ? <small>{r.note}</small> : null}</span>
              {types.map((t) => {
                const c = r.cells[t];
                return (
                  <span role="cell" key={t} className="cg-cell" data-t={t === "cpu" ? "CPU" : t} aria-label={c ? `${c.n} of ${c.d} caught${c.wrong !== null ? `, wrong service first ${c.wrong}` : ""}${c.delay ? `, median delay ${c.delay}` : ""}` : "not in the file"}>
                    <span className="dots" aria-hidden="true">{c ? Array.from({ length: c.d }, (_, i) => <i key={i} className={i < c.n ? "on" : ""} style={{ animationDelay: `${ri * 0.1 + i * 0.04}s` }} />) : "n/a"}</span>
                    {c && <small className="num">{c.n}/{c.d}{c.delay ? ` · ${c.delay}` : ""}</small>}
                  </span>
                );
              })}
              <span role="cell" className="cg-tot num">{tot}/{all}</span>
            </div>
          </Reveal>
        );
      })}
    </div>
  );
}

function Table({ t, title, files }: { t: MdTable | undefined; title: string; files: { file: string; sha256?: string }[] | string[] }) {
  return (
    <div className="ev-table glass">
      <div className="ev-table-head"><h3>{title}</h3><SourceTip files={files} note={t ? `table: ${t.heading}` : undefined} /></div>
      {!t ? <p className="mc-note">Table not found in the file.</p> : (
        <div className="table-scroll" tabIndex={0} role="region" aria-label={title}>
          <table className="data-t">
            <thead><tr>{t.header.map((h, i) => <th key={i} scope="col">{h}</th>)}</tr></thead>
            <tbody>{t.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className={c.startsWith("**") ? "b" : ""}>{c.replace(/\*\*/g, "")}</td>)}</tr>)}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Section({ id, eyebrow, title, lead, caveats, children }: { id: string; eyebrow: string; title: string; lead: string; caveats: string[]; children: React.ReactNode }) {
  return (
    <section className="ev-sec" aria-labelledby={id}>
      <Reveal>
        <span className="eyebrow">{eyebrow}</span>
        <h2 id={id} className="sec-title">{title}</h2>
        <p className="sec-lead">{lead}</p>
        <Caveats items={caveats} />
      </Reveal>
      {children}
    </section>
  );
}

/* ---------------- sections ---------------- */
function Run3() {
  const fresh = findTable(p4.fresh_run3.tables, "What the controller would do", "fault type");
  const fa = findTable(p4.fresh_run3.tables, "What the controller would do", "false-alarm onsets");
  const perSnap = findTable(p4.fresh_run3.tables, "Per snapshot", "AP");
  const live = findTable(p4.live_run3.tables, "Deployed", "fault type");
  const g = caughtGrid(fresh), lg = caughtGrid(live);
  const onsets = column(fa, "false-alarm onsets"), hours = column(fa, "normal hours");
  const order = ["edge", "baseline", "mlp", "rule"].map((p) => Object.keys(g).find((k) => k === p || k.startsWith(`${p} `))).filter((k): k is string => !!k);
  const [m, setM] = useState<"AP" | "root cause ranked first">("root cause ranked first");
  const race = (perSnap?.rows ?? []).filter((r) => r[1] === "all").map((r) => ({ key: r[0], label: scorerName(r[0]), v: parseNum(r[perSnap!.header.indexOf(m)])?.v ?? 0, sd: null }));
  return (
    <Section id="run3" eyebrow="Online Boutique · run3 · the most honest test" title="Four fault types, scorers frozen beforehand"
      lead="32 episodes (delay, abort, CPU starvation, crash), 8 each, on 11 services. Offline: baselines learned only from fault-free traffic before the run, replayed through the controller's own persistence rule. Live: the deployed shadow controller's own decisions during the run."
      caveats={["8 episodes per fault type", "one physical laptop cluster", `fault-free time ${hours.edge ?? "0.69"} h: 0 onsets only bounds the rate at about 4 per hour`, "delay detection dropped from run2 (cause not established)"]}>
      <Reveal>
        <div className="ev-card-wide glass spot" onPointerMove={spotlight}>
          <div className="ev-table-head"><h3>Faults caught (filled dot = caught)</h3><SourceTip files={[...src(p4.fresh_run3), ...src(p4.live_run3)]} /></div>
          <CaughtGrid rows={[
            ...(lg.controller ? [{ label: "Deployed controller", note: "live, shadow mode, per edge", cells: lg.controller }] : []),
            ...order.map((k) => ({ label: scorerName(k), note: `offline · false-alarm onsets ${onsets[k] ?? "n/a"}`, cells: g[k] })),
          ]} />
        </div>
      </Reveal>
      <Reveal>
        <div className="ev-card-wide glass">
          <div className="ev-table-head">
            <h3>Per snapshot, all 314 steady fault snapshots</h3>
            <Tabs id="run3" label="Metric" value={m} onChange={setM} options={[{ v: "root cause ranked first", label: "Root cause first" }, { v: "AP", label: "AP" }]} />
            <SourceTip files={src(p4.fresh_run3)} />
          </div>
          <BarRace rows={race} label={`${m} per scorer, run3`} />
          <p className="mc-note">Per snapshot the per-edge scorer is far ahead, but CPU starvation ranks poorly (the starved service and its callers slow down together). Full per-type numbers are in the file.</p>
        </div>
      </Reveal>
    </Section>
  );
}

function Bookinfo({ ev }: { ev: Ev | null }) {
  const apT = findTable(ev?.controls?.tables, "Average Precision"), rcT = findTable(ev?.controls?.tables, "Root-Cause Top-1");
  const [m, setM] = useState<"ap" | "rc">("ap");
  const mean = meanRow(m === "ap" ? apT : rcT);
  const cols = ["p95-BL", "CS(raw)", "MLP", "GNN"];
  const rows = mean ? cols.map((c) => ({ key: c, label: scorerName(c), v: parseNum(mean[c])?.v ?? 0, sd: null, note: c === "CS(raw)" ? "what the controller runs" : undefined })) : [];
  const file = ev?.controls?.file ?? "results_controls.md";
  return (
    <Section id="bookinfo" eyebrow="Bookinfo · leave-one-episode-out" title="The GNN ties a latency baseline; a plain MLP is better"
      lead="8 folds, each fault episode held out in turn, distinct-threshold AP. The learned models' clearest advantage is one fold: a 100 ms ratings fault where the rules blame the victim reviews (root cause first 0.071)."
      caveats={["8 episodes", "4 hardcoded services", "13 to 14 positive snapshots per fold", "message passing adds nothing measurable on 4 nodes"]}>
      {!ev ? <p className="mc-note">The Bookinfo tables come from the local API (results_controls.md); it is not reachable, so they are not shown.</p> : (
        <>
          <Reveal>
            <div className="ev-card-wide glass spot" onPointerMove={spotlight}>
              <div className="ev-table-head">
                <h3>Mean over 8 folds</h3>
                <Tabs id="bi" label="Metric" value={m} onChange={setM} options={[{ v: "ap", label: "AP" }, { v: "rc", label: "Root cause first" }]} />
                <SourceTip files={[file]} note={m === "ap" ? "table: Average Precision" : "table: Root-Cause Top-1"} />
              </div>
              {rows.length ? <BarRace rows={rows} label={`Bookinfo ${m === "ap" ? "AP" : "root cause top-1"}, mean of 8 folds`} /> : <p className="mc-note">Mean row not found.</p>}
            </div>
          </Reveal>
          <div className="ev-tables">
            <Table t={apT} title="AP by fold (distinct-threshold)" files={[file]} />
            <Table t={rcT} title="Root cause first, by fold" files={[file]} />
          </div>
        </>
      )}
    </Section>
  );
}

function Run2() {
  const t = findTable(p4.boutique_run2.tables, "boutique", "model");
  const [m, setM] = useState<"AP" | "RC@1" | "FPR@0.85">("AP");
  const cells = column(t, m);
  const rows = Object.entries(cells).map(([k, c]) => ({ key: k, label: scorerName(k), ...(parseNum(c) ?? { v: NaN, sd: null }) }))
    .filter((r) => Number.isFinite(r.v)).map((r) => ({ ...r, sd: r.sd || null }));
  return (
    <Section id="run2" eyebrow="Online Boutique · run2 · optimistic" title="A learned envelope with no training is level with the MLP"
      lead="10 delay episodes. Models trained on simulated data only (5 seeds, ± is the seed std); the envelope learned from about 17 minutes of normal traffic, no labels. The envelope design was iterated twice on this data, so read it as comparable, not better."
      caveats={["design iterated on this test data", "10 episodes, one fault type", "± = seed std (models only)"]}>
      <Reveal>
        <div className="ev-card-wide glass spot" onPointerMove={spotlight}>
          <div className="ev-table-head">
            <h3>Per snapshot</h3>
            <Tabs id="r2" label="Metric" value={m} onChange={setM} options={[{ v: "AP", label: "AP" }, { v: "RC@1", label: "Root cause first" }, { v: "FPR@0.85", label: "False alarms" }]} />
            <SourceTip files={src(p4.boutique_run2)} />
          </div>
          <BarRace rows={rows} lowerBetter={m === "FPR@0.85"} label={`Boutique run2 ${m}`} />
        </div>
      </Reveal>
      <div className="ev-tables">
        <Table t={findTable(p4.persistence_run2.tables, "Online Boutique", "faults caught")} title="What the controller would do (persistence replay)" files={src(p4.persistence_run2)} />
        <Table t={findTable(p4.bookinfo_v3clean.tables, "Learned baseline", "AP")} title="Bookinfo check, not used to shape the design" files={src(p4.bookinfo_v3clean)} />
      </div>
    </Section>
  );
}

function ShadowLive({ ev }: { ev: Ev | null }) {
  const f = ev?.shadow?.file ?? "shadow_run/results_shadow.md";
  return (
    <Section id="runs" eyebrow="Bookinfo · shadow run and live runs" title="Detection in about 60 to 80 seconds, set by the persistence rule"
      lead="Shadow run (26 Oct, dry-run, both scorers side by side): 4 faults after a 30-minute soak. Live closed-loop runs (29 Oct): one run per scenario, a 150 ms fault on ratings, the acting controller rerouted to reviews v1."
      caveats={["dry-run: nothing moved in the shadow run", "one live run per scenario: no rates or averages", "the fault was removed before the probe started", "do not read B as 'the fallback is faster'"]}>
      {ev ? (
        <div className="ev-tables">
          <Table t={findTable(ev.shadow?.tables, "Fault windows")} title="First decision per fault window" files={[f]} />
          <Table t={findTable(ev.shadow?.tables, "Scorer health")} title="Scorer health" files={[f]} />
        </div>
      ) : <p className="mc-note">These tables come from the local API; it is not reachable.</p>}
    </Section>
  );
}


function MoreCaveats({ ev }: { ev: Ev | null }) {
  const items: [string, string][] = [
    ["Two AP methods", "GNN mean AP is 0.923 with the trapezoidal method (results_loeo.md) and 0.928 with the distinct-threshold method (results_controls.md); the p95 baseline 0.898 vs 0.930. Distinct-threshold is the correct one: the baseline has many tied zero scores and the trapezoidal result depends on sort order among ties."],
    ["The final model is in-sample", "The deployed GNN (5 seeds) is trained on all 8 Bookinfo episodes, so replaying them through it is not an accuracy result. Leave-one-episode-out is the evaluation."],
    ["Label noise in the normal data", "50 of the 70 Oct 6 holdout snapshots show details p95 above 50 ms (10:45-10:58 UTC), consistent with an unlogged fault; 129 of the 367 Sep 16 non-holdout snapshots show productpage to reviews p95 of about 242 ms, labelled normal (docs/VIVA_QA.md, question 19). The v3 check (REPORT_V3.md) removes 215 snapshots: baseline and culprit rule unchanged; GNN AP 0.928 to 0.898, MLP 0.983 to 0.955, about the size of seed noise."],
    ["GNN false alarms are unstable across seeds", "3 to 20% in the policy simulation, with per-seed thresholds; so the GNN must be seed-averaged and gated by the rule detector. The control plane does not gate it yet."],
    ["Dry-run is not recovery", "In the shadow run nothing was written, so PROBE and RELEASE only show when the score fell. Only ratings has a Bookinfo reroute; other culprits end as ACTION_BLOCKED by design."],
    ["Live runs: one each", "A (GNN scores) rerouted 78.2 s after the fault, B (rule fallback) 63.7 s; the 14 s gap is unexplained and probably one extra controller cycle. Latency back to baseline within about 2 s of the reroute. The fault was removed before the probe started in both runs."],
  ];
  return (
    <section className="ev-sec" aria-labelledby="more">
      <Reveal><span className="eyebrow">Read this before quoting anything</span><h2 id="more" className="sec-title">What else is weak</h2></Reveal>
      <div className="weak-grid">
        {items.map(([k, v], i) => <Reveal key={k} delay={i * 0.04}><div className="weak glass"><b>{k}</b><p>{v}</p></div></Reveal>)}
      </div>
      {ev && (
        <details className="more-tables glass">
          <summary>More tables from the result files</summary>
          <div className="ev-tables">
            <Table t={findTable(ev.loeo?.tables, "1. Threshold-Free Metrics")} title="AP and AUROC, trapezoidal (older method)" files={[ev.loeo?.file ?? "results_loeo.md"]} />
            <Table t={findTable(ev.controls?.tables, "Control 4")} title="AP: trapezoidal vs distinct-threshold" files={[ev.controls?.file ?? "results_controls.md"]} />
            <Table t={findTable(ev.shadow?.tables, "Telemetry continuity")} title="Shadow run telemetry continuity" files={[ev.shadow?.file ?? "shadow_run/results_shadow.md"]} />
          </div>
        </details>
      )}
    </section>
  );
}

export default function Evaluation() {
  const { data: ev, error } = usePoll<Ev>("/api/evaluation", 0, staticEvaluation);
  return (
    <div className="ev-page">
      <Lamp>
        <span className="eyebrow">Evaluation</span>
        <h1 className="ev-title">What the numbers say, and what they do not</h1>
        <p className="sec-lead center">Every bar and table below is read from a result file in the repository; hover <i>source</i> for the file (and its SHA-256 where it was extracted at build time). Nothing is recomputed or rounded here.</p>
        <Caveats items={["two applications on one laptop cluster", "8 episodes per fault type", "injected faults, load-generated traffic", "in-sample replays are not accuracy"]} />
      </Lamp>
      {error && <div className="banner problem" role="alert">Cannot reach the local API ({error}): the Bookinfo tables are not shown. The Online Boutique results below come from files extracted at build time.</div>}
      <Run3 />
      <Bookinfo ev={ev} />
      <Run2 />
      <ShadowLive ev={ev} />
      <MoreCaveats ev={ev} />
    </div>
  );
}
