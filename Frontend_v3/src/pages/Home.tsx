import { ArrowRight, CircleAlert, ClipboardList, Radio, Route, Search, ShieldCheck, X } from "lucide-react";
import { AnimatePresence, motion, useMotionValueEvent, useScroll } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMesh } from "../App";
import { Evaluation as Ev, MdTable, usePoll } from "../api";
import { bookinfoReroute as BI, boutiqueStory as BQ, type Recording } from "../data/recorded";
import { scorerInUse } from "../derive";
import facts from "../generated/facts.json";
import Mesh2D from "../mesh3d/Mesh2D";
import MeshView from "../mesh3d/MeshView";
import { versionShares } from "../mesh3d/visual";
import { bookinfoFacts, boutiqueFacts, eventAt, fmtMs, fmtT, snapshotAt } from "../story";
import { useReducedMotion, useUserIntent } from "../theme";
import { smooth } from "../tourStore";
import { BlurText, CountUp, Magnet, Reveal, SourceTip, Spotlight, spotlight } from "../ui/fx";

type Facts = typeof facts;
const bq = boutiqueFacts(), bi = bookinfoFacts();
const day = (iso: string) => { const d = new Date(iso); return `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })} ${d.getUTCFullYear()}`; };
const clock = (iso: string) => iso.slice(11, 19);

/** One beat = which recording, which moment, what the scene highlights. Everything shown is from recorded.json. */
interface Beat { id: string; rec: Recording; t: number; risk?: "rule" | "controller"; focus?: string; dim?: string[] }
const BEATS: Beat[] = [
  { id: "normal", rec: BQ, t: -17 },
  { id: "fault", rec: BQ, t: 28 },
  { id: "victims", rec: BQ, t: 59, risk: "rule" },
  { id: "named", rec: BQ, t: 89, risk: "controller", focus: bq.culprit, dim: bq.callers },
  { id: "reroute", rec: BI, t: 60 },
];
const REROUTE_FROM = 60, REROUTE_TO = 300;
const r59 = snapshotAt(BQ, 59).rule;

function ablation(ev: Ev | null) {
  const t: MdTable | undefined = ev?.controls?.tables.find((x) => x.heading.startsWith("Average Precision"));
  const mlp = t?.header.indexOf("MLP") ?? -1, gnn = t?.header.indexOf("GNN") ?? -1;
  if (!t || mlp < 0 || gnn < 0) return null;
  const folds = t.rows.filter((r) => /^\d+$/.test(r[0]));
  const mean = t.rows.find((r) => r[0].includes("Mean"));
  if (!folds.length || !mean) return null;
  return { folds: folds.length, file: ev!.controls.file, mlpMean: mean[mlp].replace(/\*/g, ""), gnnMean: mean[gnn].replace(/\*/g, ""), mlpGeGnn: folds.filter((r) => parseFloat(r[mlp]) >= parseFloat(r[gnn])).length };
}

/* ---------------- the pinned stage ---------------- */
function Stage({ beat, t, narrow }: { beat: Beat; t: number; narrow: boolean }) {
  const rec = beat.rec, s = snapshotAt(rec, t);
  const isBI = rec === BI;
  const vs = isBI ? eventAt(BI.events, s.t_s, ["REROUTE", "PROBE_START", "RELEASE"]) : null;
  const rerouted = vs && vs.event !== "RELEASE";
  const risk = beat.risk === "rule" ? s.rule : beat.risk === "controller" && bq.blocked ? { [bq.culprit]: bq.blocked.risk ?? 1 } : undefined;
  const focus = isBI ? (rerouted ? bi.reroute?.culprit ?? null : null) : beat.focus ?? null;
  const label = `${rec.app}, ${day(s.ts)} ${clock(s.ts)} UTC, ${fmtT(s.t_s)} from the fault start`;
  const props = {
    topology: rec.topology, edges: s.edges, risk, refs: rec.reference.edges, focus, dimmed: beat.dim,
    riskLabel: beat.risk === "controller" ? "controller" : "rule",
  };
  return (
    <div className="story-stage">
      <MeshView {...props} label={label} autoRotate labels={beat.id !== "normal"} controls={narrow ? "none" : "rotate"} className={`story-mesh${beat.id !== "normal" && !narrow ? " shifted" : ""}`} fallback={<Mesh2D {...props} />} />
      <div className="hud glass" aria-hidden="true">
        <span className="hud-app">{rec.app}</span>
        <span className="mono">{day(s.ts)} · {clock(s.ts)} UTC</span>
        <span className="mono hud-t">{fmtT(s.t_s)}</span>
      </div>
      <AnimatePresence>
        {isBI && (
          <motion.div className="weights glass" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 12 }} transition={{ type: "spring", stiffness: 160, damping: 22 }}>
            <span className="eyebrow">VirtualService reviews</span>
            {["v1", "v2", "v3"].map((v) => {
              const w = vs?.weights ?? { v1: 34, v2: 33, v3: 33 };
              const share = versionShares(w).find((x) => x.version === v)?.share ?? 0;
              return (
                <div key={v} className="wrow">
                  <span className="mono">{v}</span>
                  <span className="wbar"><motion.i animate={{ width: `${share * 100}%` }} transition={{ type: "spring", stiffness: 90, damping: 20 }} className={v === "v1" ? "v1" : ""} /></span>
                  <span className="mono">{w[v] ?? 0}</span>
                </div>
              );
            })}
            <small>{vs ? `${vs.event} at ${fmtT(vs.t_s)} (audit log)` : "before the fault: reviews-normal.yaml"} · v1 does not call ratings</small>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/* ---------------- beat cards ---------------- */
function Card({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <motion.div className="beat-card glass spot" onPointerMove={spotlight}
      initial={{ opacity: 0, y: 40, filter: "blur(6px)" }} whileInView={{ opacity: 1, y: 0, filter: "blur(0px)" }}
      viewport={{ amount: 0.4 }} transition={{ type: "spring", stiffness: 110, damping: 20 }} data-beat={k}>
      {children}
    </motion.div>
  );
}

const Stamp = ({ rec, t }: { rec: Recording; t: number }) => {
  const s = snapshotAt(rec, t);
  return <span className="stamp mono">{clock(s.ts)} UTC · {fmtT(s.t_s)}</span>;
};

function Story({ onBeat, onReroute }: { onBeat: (i: number) => void; onReroute: (t: number) => void }) {
  const refs = useRef<(HTMLElement | null)[]>([]);
  const tall = useRef<HTMLElement>(null);
  useEffect(() => {
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) onBeat(Number((e.target as HTMLElement).dataset.i));
    }, { rootMargin: "-50% 0px -50% 0px" });
    refs.current.forEach((el) => el && io.observe(el));
    return () => io.disconnect();
  }, [onBeat]);
  const { scrollYProgress } = useScroll({ target: tall, offset: ["start start", "end end"] });
  useMotionValueEvent(scrollYProgress, "change", (p) => onReroute(REROUTE_FROM + Math.min(1, Math.max(0, p)) * (REROUTE_TO - REROUTE_FROM)));
  const set = (i: number) => (el: HTMLElement | null) => { refs.current[i] = el; if (i === 4) (tall as React.MutableRefObject<HTMLElement | null>).current = el; };
  const misses = bq.misses;
  const blockedAt = bq.blocked ? fmtT(bq.blocked.t_s) : "n/a";
  return (
    <div className="story-beats">
      <section ref={set(0)} data-i={0} className="beat hero" aria-labelledby="home-title">
        <Spotlight />
        <div className="hero-copy">
          <span className="eyebrow shiny"><i className="dot" aria-hidden="true" /> Service-mesh reliability controller</span>
          <BlurText text="MeshHeal AI" className="hero-title" />
          <motion.p className="hero-lead" initial={{ y: 10 }} animate={{ y: 0 }} transition={{ delay: 0.35, duration: 0.6 }}>
            Finds the service that is really slow, not the ones waiting on it, and moves traffic away from it.
          </motion.p>
          <motion.div className="hero-cta" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.5, duration: 0.6 }}>
            <Magnet><a className="btn-x primary moving" href="#/overview">Open mission control <ArrowRight size={16} aria-hidden="true" /></a></Magnet>
            <Magnet><a className="btn-x" href="#/evaluation">See the evidence</a></Magnet>
          </motion.div>
          <p className="hero-note">Behind this text: Online Boutique ({BQ.topology.nodes.length} services) as recorded on {day(BQ.fault.start)}, not a simulation. Scroll to follow one fault. <SourceTip files={BQ.sources} /></p>
        </div>
      </section>

      <section ref={set(1)} data-i={1} className="beat" aria-labelledby="b1">
        <Card k="fault">
          <Stamp rec={BQ} t={28} />
          <span className="eyebrow">01 · A fault appears</span>
          <h2 id="b1">{BQ.fault.delay_ms} ms delay on <em>{bq.culprit}</em></h2>
          <p>Injected at {clock(BQ.fault.start)} UTC for {Math.round(BQ.fault.duration_s / 60)} minutes (run3, episode 13). Calls into it warm from cyan to amber as they slow down against their own normal.</p>
          <div className="kv"><span>edge colour</span><b className="mono">p95 above the edge's median in the 60 s before</b></div>
          <SourceTip files={BQ.sources} note={BQ.reference.what} />
        </Card>
      </section>

      <section ref={set(2)} data-i={2} className="beat" aria-labelledby="b2">
        <Card k="victims">
          <Stamp rec={BQ} t={59} />
          <span className="eyebrow">02 · The callers look guilty</span>
          <h2 id="b2">The page goes from <span className="mono">{fmtMs(bq.pagePre)}</span> to <span className="mono">{fmtMs(bq.pagePeak)}</span></h2>
          <p>Every service that calls {bq.culprit} ({bq.callers.join(", ")}) waits on it, so their latency rises too. A latency-difference rule scores each service in-minus-out latency:</p>
          <div className="verdict"><X size={14} aria-hidden="true" /><span>hand-set rule: <b>frontend {r59.frontend?.toFixed(2)}</b>, {r59.frontend === r59[bq.culprit] ? "tied with the culprit" : r59.frontend > (r59[bq.culprit] ?? 0) ? `above the culprit (${r59[bq.culprit]?.toFixed(2)})` : `culprit ${r59[bq.culprit]?.toFixed(2)}`}</span></div>
          <p className="small">In {misses.wrong + misses.tied} of {misses.snapshots} fault snapshots it did not put {bq.culprit} alone on top ({misses.wrong} wrong, {misses.tied} tied{misses.tied ? "; the rule caps at 1.00, so a saturated caller ties with the culprit" : ""}). It already scored frontend {bq.ruleFrontendPre?.toFixed(2)} before the fault: its documented false-alarm problem on this app.</p>
          <SourceTip files={BQ.sources} note="rule risk computed with the control plane's own node_stats + RuleScorer" />
        </Card>
      </section>

      <section ref={set(3)} data-i={3} className="beat" aria-labelledby="b3">
        <Card k="named">
          <Stamp rec={BQ} t={89} />
          <span className="eyebrow">03 · The controller names the culprit</span>
          <h2 id="b3"><em>{bq.culprit}</em>, at {blockedAt}</h2>
          <p>The deployed controller (per-edge scorer) put {bq.culprit} on top from {bq.firstTop ? fmtT(bq.firstTop.t_s) : "n/a"}; once that persisted it logged <code>ACTION_BLOCKED {bq.blocked?.reason}</code>. Its callers are dimmed: they only inherit the delay.</p>
          <p className="small">Shadow mode, and Boutique has no reroute playbook: nothing was changed in this run. To see a reroute, the next beat switches to the one recorded closed-loop run.</p>
          <SourceTip files={BQ.sources} note="controller decisions copied from its recorded events; only its top service and risk are recorded" />
        </Card>
      </section>

      <section ref={set(4)} data-i={4} className="beat tall" aria-labelledby="b4">
        <Card k="reroute">
          <span className="stamp mono">{day(BI.snapshots[0].ts)} · a different recorded run</span>
          <span className="eyebrow">04 · Traffic moves</span>
          <h2 id="b4">Bookinfo: reviews → v1, which does not call <em>ratings</em></h2>
          <p>150 ms delay on ratings; the acting controller rerouted at {bi.reroute ? fmtT(bi.reroute.t_s) : "n/a"}. Calls reviews → ratings drain to zero by {bi.drained ? fmtT(bi.drained.t_s) : "n/a"} (Prometheus uses a 1-minute rate window). Probe {bi.probe ? versionShares(bi.probe.weights ?? {}).map((x) => `${x.version} ${bi.probe!.weights![x.version]}`).join(" / ") : ""} at {bi.probe ? fmtT(bi.probe.t_s) : ""}, RELEASE at {bi.release ? fmtT(bi.release.t_s) : ""}.</p>
          <p className="small">One run (run A, GNN scores). The fault was removed at {bi.removedAt !== null ? fmtT(bi.removedAt) : "n/a"}, before the probe, so this shows the release logic, not that a probe catches a fault still present. {BI.weights_note.charAt(0).toUpperCase() + BI.weights_note.slice(1)}.</p>
          <SourceTip files={BI.sources} />
          <span className="scrub-hint mono" aria-hidden="true">keep scrolling to play the run →</span>
        </Card>
      </section>
    </div>
  );
}

/* ---------------- below the story ---------------- */
function Evidence({ f }: { f: Facts }) {
  const sh = f.shadow, lv = f.live;
  const per = sh ? Object.entries(sh.perScorer) : [];
  const same = per.length > 0 && per.every(([, x]) => x.correct === per[0][1].correct && x.faults === per[0][1].faults);
  const soakFalse = sh ? Object.values(sh.falseEvents).reduce((a, x) => a + x.soak, 0) : null;
  const cards: { k: string; v: React.ReactNode; line: string; files: string[] }[] = [];
  if (sh && same) cards.push({ k: "Faults blamed correctly", v: <><CountUp value={per[0][1].correct} /><span className="of"> of {per[0][1].faults}</span></>, line: "shadow run, rule and GNN alike, dry-run (nothing moved)", files: [sh.file] });
  if (sh && soakFalse !== null) cards.push({ k: `False decisions, ${sh.soakMinutes}-minute soak`, v: <CountUp value={soakFalse} />, line: "no fault injected; a short window, not a rate", files: [sh.file] });
  for (const r of lv ?? []) cards.push({ k: `Live run ${r.scenario}: reroute after`, v: <CountUp value={r.detectS} decimals={1} suffix=" s" />, line: `${r.scoredViaFallback > 0 ? "rule-fallback scores" : "GNN scores"}, one run, set by the persistence rule`, files: [r.file] });
  return (
    <section className="ev" aria-labelledby="ev">
      <Reveal><span className="eyebrow">Evidence</span><h2 id="ev" className="sec-title">What was measured</h2></Reveal>
      {cards.length ? (
        <div className="ev-grid">
          {cards.map((c, i) => (
            <Reveal key={c.k} delay={i * 0.06} as="article">
              <div className="ev-card glass spot" onPointerMove={spotlight}>
                <span className="k">{c.k}</span>
                <span className="v">{c.v}</span>
                <span className="line">{c.line}</span>
                <SourceTip files={c.files} />
              </div>
            </Reveal>
          ))}
        </div>
      ) : <p className="note">Result files could not be read when this page was built.</p>}
      <p className="ev-built">Read from the result files when this page was built ({f.generated.slice(0, 16).replace("T", " ")} UTC). The full tables are on <a href="#/evaluation">Evaluation</a>.</p>
    </section>
  );
}

const STEPS = [
  { icon: Radio, title: "Read", text: "Istio telemetry every 15 s: per call, rate, errors, p95 latency." },
  { icon: Search, title: "Score", text: "The latency a service adds itself; callers cancel out." },
  { icon: ShieldCheck, title: "Check", text: "Top risk above 0.85 in 3 of the last 4 checks, then safety checks." },
  { icon: Route, title: "Act", text: "Patch the VirtualService, probe 70/15/15, release below 0.60." },
];

export default function Home() {
  const { state } = useMesh();
  const { data: ev } = usePoll<Ev>("/api/evaluation", 0);
  const { label } = scorerInUse(state);
  const ab = ablation(ev);
  const reduced = useReducedMotion();
  const [beat, setBeat] = useState(0);
  const [rt, setRt] = useState(REROUTE_FROM);
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width: 760px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 760px)");
    const on = () => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  // Lenis smooth scrolling, Home only, never with reduced motion
  const intent = useUserIntent();
  useEffect(() => {
    if (reduced || !intent) return;
    let lenis: { destroy: () => void } | null = null, dead = false;
    import("lenis").then(({ default: Lenis }) => { if (dead) return; const l = new Lenis({ autoRaf: true, lerp: 0.11 }); lenis = l; smooth.lenis = l; if (import.meta.env.DEV) (window as unknown as { __lenis?: unknown }).__lenis = l; });
    return () => { dead = true; lenis?.destroy(); smooth.lenis = null; };
  }, [reduced, intent]);
  const b = BEATS[beat];
  const t = b.id === "reroute" ? rt : b.t;
  const snapT = useMemo(() => snapshotAt(b.rec, t).t_s, [b, t]);   // re-render the scene only when the snapshot changes

  return (
    <div className="home">
      <section className="story" aria-label="One recorded fault, step by step">
        <Stage beat={b} t={snapT} narrow={narrow} />
        <Story onBeat={setBeat} onReroute={setRt} />
      </section>

      <div className="home-below">
        <section className="problem" aria-labelledby="problem">
          <Reveal>
            <span className="eyebrow">The problem</span>
            <h2 id="problem" className="sec-title big">One slow service makes every service that calls it look slow.</h2>
            <p className="sec-lead">So alerts page the wrong team. MeshHeal scores the latency a service adds itself, not the latency it is waiting on, and acts only when that verdict persists.</p>
          </Reveal>
        </section>

        <section className="flow4" aria-labelledby="how">
          <Reveal><span className="eyebrow">How it works</span><h2 id="how" className="sec-title">Four steps, every 15 seconds</h2></Reveal>
          <ol>
            {STEPS.map((s, i) => (
              <Reveal key={s.title} as="li" delay={i * 0.07}>
                <div className="step glass spot" onPointerMove={spotlight}>
                  <span className="step-n mono">0{i + 1}</span>
                  <s.icon size={22} aria-hidden="true" />
                  <b>{s.title}</b>
                  <span>{s.text}</span>
                </div>
              </Reveal>
            ))}
          </ol>
          <p className="flow-links"><ClipboardList size={16} aria-hidden="true" /> Every decision is written to an audit log: <a href="#/incidents">Incidents</a> · the exact rules: <a href="#/how">How it works</a></p>
        </section>

        <Evidence f={facts} />

        <section className="limits4" aria-labelledby="not">
          <Reveal>
            <span className="eyebrow"><CircleAlert size={14} aria-hidden="true" /> Honest limits</span>
            <h2 id="not" className="sec-title">What this does not claim</h2>
          </Reveal>
          <ul className="caveats">
            {[
              ["Two apps, one laptop cluster", "Bookinfo and Online Boutique; injected faults, load-generated traffic."],
              ["8 episodes per fault type", "Run3 on Boutique: delay, abort, CPU starvation, crash."],
              ["One live closed-loop run each", "Scenarios A and B; no rates or averages."],
              ["The probe never faced a live fault", "The fault was removed before the probe started in both runs."],
              [ab ? `MLP ≥ GNN on ${ab.mlpGeGnn} of ${ab.folds} folds` : "A plain MLP matches the GNN", ab ? `Mean AP ${ab.mlpMean} vs ${ab.gnnMean}; message passing adds nothing measurable on 4 nodes.` : "Message passing adds nothing measurable on 4 nodes."],
              ["Not production-ready", "Under an hour of fault-free time per measurement; one fleet replica; both fleet 'clusters' are namespaces of one physical cluster."],
            ].map(([k, v], i) => (
              <Reveal key={k} as="li" delay={i * 0.05}><div className="caveat glass"><b>{k}</b><span>{v}</span></div></Reveal>
            ))}
          </ul>
        </section>

        <section className="cta4" aria-labelledby="cta">
          <Reveal>
            <h2 id="cta" className="sec-title big">See it run.</h2>
            <p className="sec-lead">{state ? `Scorer in use now: ${label}.` : "Mission control reads the local API; start it to see live or replayed data."}</p>
            <div className="hero-cta center">
              <Magnet><a className="btn-x primary" href="#/overview">Open mission control <ArrowRight size={16} aria-hidden="true" /></a></Magnet>
              <Magnet><a className="btn-x" href="#/evaluation">See the evidence</a></Magnet>
            </div>
          </Reveal>
        </section>
        <footer className="l-footer">MeshHeal AI · final-year project · every number on this page links to the file it came from</footer>
      </div>
    </div>
  );
}
