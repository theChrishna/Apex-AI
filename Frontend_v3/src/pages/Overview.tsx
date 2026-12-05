import { Pause, Play, Radio } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMesh } from "../App";
import { AuditEvent, NODES, SnapshotView, State, fmtAge, fmtClock, fmtLocalDate, fmtTime, isoMs, localTzName } from "../api";
import { EdgeChart, RiskChart } from "../components/charts";
import { ModeBanner } from "../components/common";
import { ACTION, EVENT_TONE, describe, isDecision, outcome, scorerInUse, scorerLabel } from "../derive";
import Mesh2D from "../mesh3d/Mesh2D";
import MeshView from "../mesh3d/MeshView";
import { ACT_RISK, RELEASE_RISK, riskTone } from "../mesh3d/visual";
import { SPEEDS, Speed, TIMELINE_KINDS, expandBookinfoSubsets, focusAt, indexAt, riskAt, stepMs, timeline, topologyOf, victimsAt, weightsAt } from "../replay";
import { spotlight } from "../ui/fx";
import { useHistory } from "../historyStore";

const tz = localTzName();
/** `#/overview?t=<iso>` opens the replay at that moment (links from Incidents). */
const tFromHash = () => { const q = window.location.hash.split("?")[1]; const v = q ? new URLSearchParams(q).get("t") : null; return v ? isoMs(v) : null; };


/* ---------------- replay state ---------------- */
function useReplay(s: State | null) {
  const history = useHistory((x) => x.h);   // collected app-wide since the page opened
  const times = useMemo(() => timeline(s, history), [s, history]);
  const [live, setLive] = useState(() => tFromHash() === null);
  const [t, setT] = useState<number>(() => tFromHash() ?? 0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<Speed>(4);
  const latest = times[times.length - 1] ?? 0;
  const at = live ? latest : t;
  const idx = indexAt(times, at);
  // the timeline grows with every poll; a ref keeps the play timer from restarting each time it does
  const timesRef = useRef(times);
  timesRef.current = times;
  useEffect(() => {
    if (!playing || live) return;
    const id = window.setInterval(() => {
      setT((cur) => {
        const ts = timesRef.current, i = indexAt(ts, cur);
        if (i >= ts.length - 1) { setPlaying(false); setLive(true); return cur; }
        return ts[i + 1];
      });
    }, stepMs(speed));
    return () => window.clearInterval(id);
  }, [playing, live, speed]);
  const seek = useCallback((to: number) => { setLive(false); setT(to); }, []);
  const goLive = useCallback(() => { setLive(true); setPlaying(false); }, []);
  return { history, times, at, idx, live, playing, setPlaying, speed, setSpeed, seek, goLive, setLive, setT };
}

/* ---------------- panels ---------------- */
function RiskTable({ risk, snap, focus }: { risk?: Record<string, number>; snap?: SnapshotView; focus: string | null }) {
  const rows = NODES.map((n) => ({ n, r: risk?.[n], st: snap?.nodes[n] })).sort((a, b) => (b.r ?? -1) - (a.r ?? -1));
  return (
    <section className="mc-panel glass" aria-labelledby="risk-h">
      <div className="mc-panel-head"><h2 id="risk-h">Risk per service</h2><span className="mono faint">rule score</span></div>
      <table className="risk-t">
        <thead><tr><th scope="col">Service</th><th scope="col">Rule risk</th><th scope="col" className="r">in / out p95</th></tr></thead>
        <tbody>
          {rows.map(({ n, r, st }) => (
            <tr key={n} className={focus === n ? "focus" : ""}>
              <th scope="row">{n}</th>
              <td>
                <span className="rbar" aria-hidden="true"><i className={riskTone(r)} style={{ width: `${Math.min(1, r ?? 0) * 100}%` }} /><b style={{ left: `${ACT_RISK * 100}%` }} /></span>
                <span className="mono">{r === undefined ? "n/a" : r.toFixed(2)}</span>
              </td>
              <td className="r mono">{st ? `${st.in_rate > 0 ? Math.round(st.in_lat) : "–"} / ${st.out_lat > 0 ? Math.round(st.out_lat) : "–"} ms` : "not received"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mc-note">Rule score (in − out latency) / 100 ms, from the API's series. Act at {ACT_RISK}, release below {RELEASE_RISK.toFixed(2)}. Per-service GNN risk is not in the audit files.</p>
    </section>
  );
}

function Timeline({ events, at, onPick }: { events: AuditEvent[]; at: number; onPick: (e: AuditEvent) => void }) {
  const [kinds, setKinds] = useState<Set<string>>(new Set(TIMELINE_KINDS.filter((k) => k !== "SUPPRESSED_VICTIM")));
  const rows = events.filter((e) => kinds.has(e.event)).slice().reverse().slice(0, 80);
  const toggle = (k: string) => setKinds((p) => { const n = new Set(p); n.has(k) ? n.delete(k) : n.add(k); return n; });
  return (
    <section className="mc-panel glass mc-tl" aria-labelledby="tl-h">
      <div className="mc-panel-head"><h2 id="tl-h">Audit timeline</h2><a href="#/incidents" className="mono faint">all events →</a></div>
      <div className="kchips" role="group" aria-label="Show event types">
        {TIMELINE_KINDS.map((k) => (
          <button key={k} type="button" className={`kchip ${EVENT_TONE[k] ?? ""}`} aria-pressed={kinds.has(k)} onClick={() => toggle(k)}>{ACTION[k] ?? k.replace("_", " ")}</button>
        ))}
      </div>
      {rows.length === 0 ? <p className="mc-note">No events match, or the audit files have none yet.</p> : (
        <ol className="tl">
          <AnimatePresence initial={false}>
            {rows.map((e) => {
              const [label] = outcome(e);
              const et = isoMs(e.ts), current = Math.abs(et - at) < 15000;
              return (
                <motion.li key={e.stream + e.ts + e.event + (e.node ?? "")} layout initial={{ opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0 }} transition={{ type: "spring", stiffness: 260, damping: 26 }}>
                  <button type="button" className={`tl-item ${EVENT_TONE[e.event] ?? ""}${current ? " current" : ""}`} onClick={() => onPick(e)} aria-label={`Replay ${e.event} at ${fmtTime(e.ts)} ${tz}: ${describe(e)}`}>
                    <time className="mono" dateTime={e.ts}>{fmtTime(e.ts)}</time>
                    <span className="tl-body">
                      <span className="tl-top"><b>{ACTION[e.event] ?? e.event}</b><span className="tl-tag">{label}</span><span className="tl-tag">{e.stream}</span>{e.dry_run && <span className="tl-tag">dry-run</span>}</span>
                      <span className="tl-desc">{describe(e) || "(no detail)"}{e.scorer_source ? ` · scoring: ${scorerLabel(e)}` : ""}</span>
                    </span>
                  </button>
                </motion.li>
              );
            })}
          </AnimatePresence>
        </ol>
      )}
    </section>
  );
}

function Scrubber({ r, events }: { r: ReturnType<typeof useReplay>; events: AuditEvent[] }) {
  const { times, idx, live, playing, speed } = r;
  const first = times[0] ?? 0, last = times[times.length - 1] ?? 0, span = Math.max(1, last - first);
  const marks = events.filter((e) => isDecision(e) || e.event === "RELEASE" || e.event === "PROBE_START").map((e) => ({ e, x: (isoMs(e.ts) - first) / span })).filter((m) => m.x >= 0 && m.x <= 1);
  const play = () => { if (live) { r.setLive(false); r.setT(times[Math.max(0, times.length - 20)] ?? first); } r.setPlaying(!playing); };
  return (
    <div className="scrub glass" role="group" aria-label="Replay controls">
      <button type="button" className="sbtn" onClick={play} aria-label={playing ? "Pause replay" : "Play replay"} disabled={times.length < 2}>{playing ? <Pause size={16} /> : <Play size={16} />}</button>
      <div className="speeds" role="group" aria-label="Replay speed">
        {SPEEDS.map((v) => <button key={v} type="button" className="sbtn small" aria-pressed={speed === v} onClick={() => r.setSpeed(v)}>{v}×</button>)}
      </div>
      <div className="track">
        <input type="range" min={0} max={Math.max(0, times.length - 1)} value={idx} disabled={times.length < 2}
          onChange={(ev) => { r.setPlaying(false); r.seek(times[Number(ev.target.value)]); }}
          aria-label="Moment to show" aria-valuetext={times.length ? `${fmtClock(times[idx])} ${tz}` : "no data"} />
        <span className="marks" aria-hidden="true">{marks.map((m, i) => <i key={i} className={EVENT_TONE[m.e.event] ?? ""} style={{ left: `${m.x * 100}%` }} />)}</span>
      </div>
      <span className="mono when">{times.length ? `${fmtClock(times[idx])} ${tz}` : "no data"}</span>
      <button type="button" className={`sbtn live${live ? " on" : ""}`} onClick={r.goLive} aria-pressed={live}><Radio size={14} aria-hidden="true" /> Latest</button>
    </div>
  );
}

export default function Overview() {
  const { state: s, error } = useMesh();
  const r = useReplay(s);
  const [showSubsets, setShowSubsets] = useState(true);
  const [view3d, setView3d] = useState(true);
  const events = s?.events ?? [];
  const tKey = r.times[r.idx];
  const snap = tKey !== undefined ? r.history.get(tKey) : undefined;
  const nodes = useMemo(() => [...NODES], []);
  const topology = useMemo(() => topologyOf(r.history, nodes), [r.history, nodes]);
  const risk = riskAt(s, r.at);
  const f = focusAt(events, r.at);
  const vs = weightsAt(events, r.at);
  const victims = useMemo(() => victimsAt(events, r.at), [events, r.at]);
  const view = useMemo(() => (showSubsets
    ? expandBookinfoSubsets({ topology, edges: snap?.edges ?? [], risk, weights: vs?.weights, dimmed: victims })
    : { topology, edges: snap?.edges ?? [], risk, dimmed: victims, nodeLabel: undefined }),
    [showSubsets, topology, snap, risk, vs, victims]);
  const edgeLabel = useMemo(() => {
    if (!snap) return undefined;
    const wv1 = vs?.weights.v1 ?? 34;
    const wv23 = (vs?.weights.v2 ?? 33) + (vs?.weights.v3 ?? 33);
    const out: Record<string, { text: string; tone?: "cool" | "warn" | "crit" | "idle" }> = {};
    for (const e of view.edges) {
      const k = `${e.source}>${e.destination}`;
      const ms = Math.round(e.latency_p95);
      if (showSubsets && k === "productpage>reviews-v1") {
        out[k] = e.request_rate > 0
          ? { text: `${wv1}% · ${ms} ms`, tone: wv1 === 100 ? "cool" : ms >= 100 ? "warn" : "cool" }
          : { text: `${wv1}% · idle`, tone: "idle" };
      } else if (showSubsets && k === "productpage>reviews-v2/v3") {
        out[k] = wv23 === 0 || e.request_rate <= 0
          ? { text: "0% · bypassed", tone: "idle" }
          : { text: `${wv23}% · ${ms} ms`, tone: ms >= 100 ? "warn" : "cool" };
      } else if (e.request_rate <= 0) {
        out[k] = { text: showSubsets && e.destination === "ratings" ? "bypassed" : "0 req/s", tone: "idle" };
      } else {
        out[k] = { text: `${ms} ms`, tone: e.destination === f?.culprit && ms >= 100 ? "crit" : ms >= 100 ? "warn" : "cool" };
      }
    }
    return out;
  }, [snap, view.edges, vs, showSubsets, f]);
  const story = useMemo(() => {
    const v1 = vs?.weights.v1 ?? 34;
    const v23 = (vs?.weights.v2 ?? 33) + (vs?.weights.v3 ?? 33);
    if (vs && v1 === 100 && v23 === 0) {
      return { tone: "crit", text: `Rerouted: ${f?.culprit ?? "ratings"} fault bypassed — 100% traffic shifted to reviews-v1` };
    }
    if (vs && vs.event === "PROBE_START") {
      return { tone: "warn", text: `Canary probe: testing ${v23}% on reviews-v2/v3 → ${f?.culprit ?? "ratings"} (${v1}% safe on v1)` };
    }
    if (f?.culprit) {
      const lat = Math.round(snap?.nodes[f.culprit as (typeof NODES)[number]]?.in_lat ?? 0);
      return { tone: EVENT_TONE[f.event.event] ?? "warn", text: `${ACTION[f.event.event] ?? f.event.event}: ${f.culprit}${lat > 0 ? ` (${lat} ms p95)` : ""}` };
    }
    if (showSubsets && snap) {
      return { tone: "ok", text: `Healthy mesh: ${v1}% via reviews-v1 (bypass) · ${v23}% via reviews-v2/v3 → ratings` };
    }
    return null;
  }, [vs, f, snap, showSubsets]);
  const { stream, label: scorer } = scorerInUse(s);
  const decisions = events.filter(isDecision).length;
  const shadowDrifts = events.filter((e) => e.event === "SHADOW_DRIFT").length;
  const onPick = (e: AuditEvent) => { r.setPlaying(false); r.seek(isoMs(e.ts)); };
  // presenter tour: replay the latest reroute from 45 s before it, at 4x
  const eventsRef = useRef(events);
  eventsRef.current = events;
  useEffect(() => {
    const on = (ev: Event) => {
      if ((ev as CustomEvent).detail !== "replay-reroute") return;
      const last = [...eventsRef.current].reverse().find((e) => e.event === "REROUTE") ?? [...eventsRef.current].reverse().find(isDecision);
      const say = (detail: string) => window.dispatchEvent(new CustomEvent("meshheal:tour-status", { detail }));
      if (!last) { say("No decision has been logged yet at this point of the replay, so the mesh shows the latest snapshot."); return; }
      r.setSpeed(4); r.seek(isoMs(last.ts) - 45_000); r.setPlaying(true);
      say(`Replaying the ${last.event} of ${last.culprit ?? last.node} at ${fmtTime(last.ts)} ${tz}, from 45 s before it, at 4×.`);
    };
    window.addEventListener("meshheal:tour", on);
    return () => window.removeEventListener("meshheal:tour", on);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const label = `Bookinfo service mesh at ${tKey ? fmtClock(tKey) : "no data"} ${tz}${r.live ? ", latest" : ", replay"}`;
  const props = {
    topology: view.topology, edges: view.edges, edgesKnown: !!snap, risk: view.risk, riskLabel: "rule",
    focus: f?.culprit ?? null, dimmed: view.dimmed, nodeLabel: view.nodeLabel, edgeLabel,
  };
  return (
    <div className="mc">
      <div className="mc-head">
        <div>
          <span className="eyebrow">Mission control</span>
          <h1>Overview</h1>
        </div>
        <div className="mc-stats" aria-live="polite">
          <span className={`mstat ${s ? (s.mode === "REPLAY" ? "warn" : "ok") : ""}`}><i />{s?.mode ?? "…"}</span>
          <span className="mstat"><small>scorer</small>{scorer}{stream ? <small> · {stream.fallback_scored}/{stream.scored_total} via fallback</small> : null}</span>
          <span className={`mstat ${s?.status.snapshot_stale ? "crit" : ""}`}><small>snapshot</small>{s ? fmtAge(s.status.snapshot_age_s) : "…"}</span>
          <span className="mstat"><small>decisions</small>{s ? decisions : "…"}{s && events.length >= 300 ? <small> (latest 300 events)</small> : null}</span>
          {shadowDrifts > 0 && <span className="mstat warn"><i /><small>shadow drift</small>{shadowDrifts}</span>}
        </div>
      </div>
      <ModeBanner s={s} error={error} />

      <div className="mc-grid">
        <section className="mc-stage glass" aria-label="Service graph">
          <MeshView {...props} label={label} controls="full" autoRotate={false} force2d={!view3d} className="mc-mesh" fallback={<Mesh2D {...props} />} />
          <div className="mc-hud">
            <span className={`badge ${r.live ? "ok" : "warn"}`}>{r.live ? "LATEST" : r.playing ? `REPLAY ${r.speed}×` : "REPLAY · paused"}</span>
            <span className="mono">{tKey ? `${fmtLocalDate(tKey)} ${fmtClock(tKey)} ${tz}` : "no data"}</span>
            {f && <span className={`badge ${EVENT_TONE[f.event.event] ?? ""}`}>{f.event.event} {f.culprit}{f.event.dry_run ? " · dry-run" : ""}</span>}
            {vs && <span className={`badge ${EVENT_TONE[vs.event] ?? "ok"}`}>{vs.virtualService}: {Object.entries(vs.weights).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k} ${v}%`).join(" · ")}</span>}
            <button type="button" className="btn small" aria-pressed={showSubsets} onClick={() => setShowSubsets((v) => !v)} title="Show reviews-v1 (bypass) vs reviews-v2/v3 (calls ratings)">
              {showSubsets ? "Subsets: v1 / v2·v3" : "Services only"}
            </button>
            <button type="button" className="btn small" aria-pressed={!view3d} onClick={() => setView3d((v) => !v)} title="Switch between 3D live mesh and 2D diagram">
              {view3d ? "View: 3D" : "View: 2D"}
            </button>
            {!snap && tKey !== undefined && <span className="badge">edges not received for this moment</span>}
            {story && <span className={`mc-story ${story.tone}`}>{story.text}</span>}
          </div>
          <div className="mc-legend" aria-hidden="true">
            <span><i className="lg cool" />p95 near normal</span><span><i className="lg warm" />slower</span><span><i className="lg idle" />no traffic</span><span className="mono">node colour = rule risk</span>
          </div>
        </section>
        <aside className="mc-side">
          <RiskTable risk={risk} snap={snap} focus={f?.culprit ?? null} />
          <Timeline events={events} at={r.at} onPick={onPick} />
        </aside>
      </div>
      <Scrubber r={r} events={events} />
      <p className="mc-note wide">
        The scrubber moves over the API's last {s?.series.length ?? 0} risk points; edges and latencies exist only for snapshots this browser tab received since the site was opened ({r.history.size}), so older moments show risk without traffic. The pulse marks the culprit of a REROUTE / PROBE (until RELEASE) or of an ACTION_BLOCKED in the last 60 s; dimmed services are ones the controller logged as SUPPRESSED_VICTIM. Edge colour here is absolute p95 (no per-edge baseline in this API).
      </p>

      <div className="mc-charts">
        <section className="mc-panel glass spot" onPointerMove={spotlight} aria-labelledby="risk-c"><div className="mc-panel-head"><h2 id="risk-c">Risk per service over time</h2></div><RiskChart state={s} /></section>
        <section className="mc-panel glass spot" onPointerMove={spotlight} aria-labelledby="edge-c"><div className="mc-panel-head"><h2 id="edge-c">Latency per call, latest snapshot</h2></div><EdgeChart state={s} /></section>
      </div>
    </div>
  );
}
