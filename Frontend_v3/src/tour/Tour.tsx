/**
 * Presenter tour: one key starts a guided run through the story so the presenter never fumbles the scroll wheel.
 * Every number in a caption is computed from the same recorded files the pages use (story.ts, phase4.json).
 * Keys: Right / Space-bar = next, Left = back, P = pause, Esc = exit.
 */
import { ChevronLeft, ChevronRight, Pause, Play, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { bookinfoReroute as BI, boutiqueStory as BQ } from "../data/recorded";
import p4 from "../data/phase4.json";
import { caughtGrid, findTable } from "../evalData";
import { bookinfoFacts, boutiqueFacts, fmtMs, fmtT } from "../story";
import { smooth, useTour } from "../tourStore";

interface Step { route: string; seconds: number; title: string; text: string; run?: () => Promise<void> | void }

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
async function find(sel: string, ms = 5000): Promise<HTMLElement | null> {
  const t0 = performance.now();
  while (performance.now() - t0 < ms) { const el = document.querySelector<HTMLElement>(sel); if (el) return el; await wait(100); }
  return null;
}
const absTop = (el: HTMLElement) => el.getBoundingClientRect().top + window.scrollY;
function scrollToY(y: number, seconds = 1.6) {
  if (smooth.lenis) smooth.lenis.scrollTo(y, { duration: seconds, immediate: reduced() });
  else window.scrollTo({ top: y, behavior: reduced() ? "auto" : "smooth" });
}
async function scrollToSel(sel: string, offset = 0, seconds = 1.6) {
  const el = await find(sel);
  if (el) scrollToY(absTop(el) + offset, seconds);
}

function steps(): Step[] {
  const bq = boutiqueFacts(), bi = bookinfoFacts();
  const day = new Date(BQ.fault.start).toUTCString().slice(5, 16);
  const g = caughtGrid(findTable(p4.fresh_run3.tables, "What the controller would do", "fault type"));
  const lg = caughtGrid(findTable(p4.live_run3.tables, "Deployed", "fault type"));
  const sum = (x: Record<string, { n: number; d: number }> | undefined) => Object.values(x ?? {}).reduce((a, c) => ({ n: a.n + c.n, d: a.d + c.d }), { n: 0, d: 0 });
  const off = sum(g.edge), live = sum(lg.controller);
  const types = Object.keys(g.edge ?? {}).length;
  return [
    { route: "/", seconds: 8, title: "MeshHeal AI",
      text: `Online Boutique, ${BQ.topology.nodes.length} services, as recorded on ${day}. Everything on screen is replayed from real snapshots, not simulated.`,
      run: () => scrollToY(0, 1) },
    { route: "/", seconds: 9, title: "A fault appears",
      text: `A ${BQ.fault.delay_ms} ms delay is injected on ${bq.culprit}. Calls into it turn amber against their own normal latency.`,
      run: () => scrollToSel('[data-i="1"]') },
    { route: "/", seconds: 11, title: "The callers look guilty",
      text: `Its callers wait on it, so the page goes from ${fmtMs(bq.pagePre)} to ${fmtMs(bq.pagePeak)}. A latency-difference rule fails to put the culprit alone on top in ${bq.misses.wrong + bq.misses.tied} of ${bq.misses.snapshots} fault snapshots.`,
      run: () => scrollToSel('[data-i="2"]') },
    { route: "/", seconds: 10, title: "The controller names the culprit",
      text: `The deployed controller names ${bq.culprit} and logs ACTION_BLOCKED at ${bq.blocked ? fmtT(bq.blocked.t_s) : "n/a"}; its callers are dimmed. Shadow mode: nothing was changed.`,
      run: () => scrollToSel('[data-i="3"]') },
    { route: "/", seconds: 20, title: "Traffic moves",
      text: `A different recorded run, Bookinfo: the acting controller rerouted at ${bi.reroute ? fmtT(bi.reroute.t_s) : "n/a"}, calls to ratings drained, then probe and RELEASE. One run.`,
      run: async () => {
        const el = await find('[data-i="4"]');
        if (!el) return;
        scrollToY(absTop(el), 1.4);
        await wait(1800);
        scrollToY(absTop(el) + el.offsetHeight - window.innerHeight, reduced() ? 0 : 16);   // plays the run
      } },
    { route: "/overview", seconds: 14, title: "Mission control",
      text: "Every controller decision from the audit log; selecting one replays that moment on the mesh.",
      run: async () => { await find(".mc-stage"); await wait(800); window.dispatchEvent(new CustomEvent("meshheal:tour", { detail: "replay-reroute" })); } },
    { route: "/evaluation", seconds: 13, title: "The most honest test",
      text: `${types} fault types, 8 episodes each, scorers frozen beforehand: ${off.n} of ${off.d} caught offline, ${live.n} of ${live.d} by the deployed controller. Weaknesses are on this page too.`,
      run: () => scrollToSel("#run3", -24) },
    { route: "/how", seconds: 12, title: "The control loop",
      text: "Eight stages; every threshold on this page is read from the controller's own config.py when the site is built.",
      run: () => scrollToSel("#stage-persist", -160) },
    { route: "/fleet", seconds: 10, title: "One platform",
      text: "Each cluster's controller pushes to a fleet API with scoped tokens. Both clusters here are namespaces of one physical cluster, and the page says so.",
      run: () => scrollToY(0, 1) },
  ];
}

export default function Tour() {
  const { step, paused, next, prev, stop, togglePause, setCount } = useTour();
  const list = useMemo(steps, []);
  const s = list[step];
  const token = useRef(0);
  const [status, setStatus] = useState<string | null>(null);   // what the page reports it actually did (Overview replay)
  useEffect(() => {
    const on = (e: Event) => setStatus((e as CustomEvent<string>).detail);
    window.addEventListener("meshheal:tour-status", on);
    return () => window.removeEventListener("meshheal:tour-status", on);
  }, []);
  useEffect(() => { setStatus(null); }, [step]);
  useEffect(() => { setCount(list.length); }, [list.length, setCount]);
  // let the 3D scenes start straight away (they otherwise wait for the first pointer/scroll)
  useEffect(() => { window.dispatchEvent(new Event("pointermove")); }, []);

  // drive the step: route, then its action
  useEffect(() => {
    const my = ++token.current;
    (async () => {
      if ((window.location.hash.replace(/^#/, "").split("?")[0] || "/") !== s.route) {
        window.location.hash = s.route;
        await wait(900);
      }
      if (my === token.current) await s.run?.();
    })();
  }, [s]);

  // advance after the step's time unless paused
  useEffect(() => {
    if (paused) return;
    const id = window.setTimeout(next, s.seconds * 1000);
    return () => window.clearTimeout(id);
  }, [s, paused, next]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.target instanceof Element && e.target.closest("input, textarea")) return;
      if (e.key === "ArrowRight" || e.key === " ") { e.preventDefault(); next(); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); prev(); }
      else if (e.key === "Escape") stop();
      else if (e.key.toLowerCase() === "p") togglePause();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [next, prev, stop, togglePause]);

  return (
    <div className="tour" role="region" aria-label="Presenter tour" aria-live="polite">
      <div className="tour-bar glass">
        <span className="tour-n mono">{String(step + 1).padStart(2, "0")} / {String(list.length).padStart(2, "0")}</span>
        <AnimatePresence mode="wait">
          <motion.div key={step} className="tour-text" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.3 }}>
            <b>{s.title}</b><span>{s.text}{status ? ` ${status}` : ""}</span>
          </motion.div>
        </AnimatePresence>
        <div className="tour-ctl">
          <button type="button" onClick={prev} aria-label="Previous step" disabled={step === 0}><ChevronLeft size={16} /></button>
          <button type="button" onClick={togglePause} aria-label={paused ? "Resume tour" : "Pause tour"}>{paused ? <Play size={16} /> : <Pause size={16} />}</button>
          <button type="button" onClick={next} aria-label="Next step"><ChevronRight size={16} /></button>
          <button type="button" onClick={stop} aria-label="Exit tour"><X size={16} /></button>
        </div>
        <span className="tour-progress" aria-hidden="true">
          <motion.i key={`${step}-${paused}`} initial={{ scaleX: 0 }} animate={{ scaleX: paused ? 0 : 1 }} transition={{ duration: paused ? 0 : s.seconds, ease: "linear" }} />
        </span>
      </div>
    </div>
  );
}
