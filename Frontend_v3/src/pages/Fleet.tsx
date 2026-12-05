import { LogOut } from "lucide-react";
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { fmtTime } from "../api";
import FleetGraph from "../components/FleetGraph";
import { FleetCluster, FleetState, getToken, riskTone, setToken, useFleet } from "../fleet";
import { PLATFORM_FACT, fleetCulprits, platform } from "../fleet3d";
import MeshView from "../mesh3d/MeshView";
import { SourceTip, spotlight } from "../ui/fx";

const COLORS = ["#22d3ee", "#f5a524", "#34d399", "#a78bfa", "#f472b6", "#ff5d6c"];
const DECISION_TEXT: Record<string, string> = {
  REROUTE: "rerouted", PROBE_START: "probing", PROBE_FAILED: "probe failed", PROBE_ABORTED: "probe aborted", RELEASE: "released",
  SCALE_OUT: "scaled out", SCALE_RELEASE: "scale restored", RECONCILED_SCALE: "scale taken over",
  SHADOW_DRIFT: "shadow drift", ACTION_BLOCKED: "blocked", ACTION_FAILED: "write refused", SUPPRESSED_VICTIM: "victim, not acted on",
  RECONCILED: "taken over after restart", RECONCILE_ORPHAN: "state needs a human",
  SNAPSHOT_REJECTED: "snapshot rejected", LOOP_ERROR: "loop error", PAUSE_CHECK_FAILED: "pause check failed",
};
const TONE: Record<string, string> = {
  REROUTE: "crit", SCALE_OUT: "warn", SCALE_RELEASE: "ok", ACTION_BLOCKED: "warn",
  PROBE_START: "warn", PROBE_FAILED: "crit", PROBE_ABORTED: "crit", RELEASE: "ok", SUPPRESSED_VICTIM: "accent", SHADOW_DRIFT: "warn",
};

/* Sign-in: unchanged behaviour (read token, kept for this browser tab only, sent as a bearer token). */
function SignIn({ onToken, problem }: { onToken: (t: string) => void; problem: string | null }) {
  const [value, setValue] = useState("");
  const submit = (e: FormEvent) => { e.preventDefault(); if (value.trim()) onToken(value.trim()); };
  return (
    <div className="fl-signin-wrap">
      <section className="fl-signin glass spot" onPointerMove={spotlight} aria-labelledby="signin">
        <span className="eyebrow">Fleet</span>
        <h1 id="signin">Sign in to the fleet API</h1>
        <p className="mc-note">The fleet API needs a read token (<code>python -m dashboard.tokens add-read</code>). It is kept in this browser tab only and sent as a bearer token.</p>
        {problem && <div className="banner problem" role="alert">{problem}</div>}
        <form onSubmit={submit} className="fl-form">
          <label htmlFor="tok">Read token</label>
          <input id="tok" type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} />
          <button className="btn-x primary" type="submit">Sign in</button>
        </form>
      </section>
    </div>
  );
}

/** Poll every cluster's state (the same endpoint the page always used), so each island has its graph. */
function useAllStates(names: string[], token: string, everyMs: number) {
  const [states, setStates] = useState<Record<string, FleetState>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const key = names.join("|");
  const load = useCallback(async () => {
    if (!token) return;
    await Promise.all(names.map(async (c) => {
      try {
        const r = await fetch(`/api/v1/clusters/${encodeURIComponent(c)}/state?minutes=30`, { cache: "no-store", headers: { Authorization: `Bearer ${token}` } });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
        setStates((p) => ({ ...p, [c]: j as FleetState }));
        setErrors((p) => { const n = { ...p }; delete n[c]; return n; });
      } catch (e) { setErrors((p) => ({ ...p, [c]: e instanceof Error ? e.message : String(e) })); }
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, token]);
  useEffect(() => {
    load();
    const id = window.setInterval(load, everyMs);
    return () => window.clearInterval(id);
  }, [load, everyMs]);
  return { states, errors };
}

function RiskHistory({ state }: { state: FleetState }) {
  const top = useMemo(() => {
    const peak: Record<string, number> = {};
    for (const p of state.series) for (const [n, v] of Object.entries(p.risk)) peak[n] = Math.max(peak[n] ?? 0, v);
    return Object.entries(peak).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([n]) => n);
  }, [state.series]);
  const data = state.series.map((p) => ({ t: fmtTime(p.ts), ...Object.fromEntries(top.map((n) => [n, p.risk[n] ?? 0])) }));
  return (
    <section className="mc-panel glass" aria-labelledby="hist">
      <div className="mc-panel-head"><h2 id="hist">Risk over the last 30 minutes (6 highest services)</h2></div>
      {data.length < 2 ? <p className="mc-note">Not enough history yet.</p> : (
        <div style={{ width: "100%", height: 240 }}>
          <ResponsiveContainer>
            <LineChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: -12 }}>
              <CartesianGrid stroke="var(--grid)" vertical={false} />
              <XAxis dataKey="t" tick={{ fontSize: 11, fill: "var(--muted)" }} minTickGap={40} />
              <YAxis domain={[0, 1]} tick={{ fontSize: 11, fill: "var(--muted)" }} />
              <Tooltip contentStyle={{ background: "var(--glass-strong)", border: "1px solid var(--glass-border)", borderRadius: 12 }} />
              {top.map((n, i) => <Line key={n} type="stepAfter" dataKey={n} stroke={COLORS[i % COLORS.length]} dot={false} strokeWidth={1.8} isAnimationActive={false} />)}
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
      <p className="mc-note">Risk is computed by the fleet API with this cluster's <b>{state.scorer}</b> scorer (a learned baseline when one is configured, else the hand-set rule). The controller acts at 0.85 held for 3 of 4 checks.</p>
    </section>
  );
}

function Platform({ states, current, pick }: { states: FleetState[]; current: string | null; pick: (c: string) => void }) {
  const p = useMemo(() => platform(states), [states]);
  const culprits = fleetCulprits(states);
  const cur = states.find((s) => s.cluster === current) ?? states[0];
  const label = `Fleet platform: ${states.length} clusters (${PLATFORM_FACT.text}). ${states.map((s) => `${s.cluster}: ${s.graph?.nodes.length ?? 0} services, ${s.mesh.state}`).join("; ")}.`;
  return (
    <section className="fl-stage glass" aria-label="Fleet platform">
      <MeshView label={label} view="above" topology={p.topology} edges={p.edges} risk={p.risk} riskLabel="risk" positions={p.positions} nodeLabel={p.label}
        islands={p.islands} platformLabel={`one platform · ${states.length} ${PLATFORM_FACT.text}`} focus={culprits[0] ?? null} autoRotate={false} controls="full" className="fl-mesh"
        fallback={cur ? <div className="fl-fallback"><FleetGraph state={cur} /></div> : <p className="mc-note">No cluster data yet.</p>} />
      <div className="fl-hud">
        <span className="badge accent">{states.length} clusters · {PLATFORM_FACT.text}</span>
        <SourceTip files={[PLATFORM_FACT.source]} note="Limits: both 'clusters' are namespaces of one physical cluster; transport, tokens and isolation are real" />
      </div>
      <div className="fl-pick" role="tablist" aria-label="Clusters">
        {states.map((s) => (
          <button key={s.cluster} role="tab" type="button" aria-selected={s.cluster === current} className={`fl-chip${s.cluster === current ? " on" : ""}`} onClick={() => pick(s.cluster)}>
            <i className={s.mesh.state === "NORMAL" ? "ok" : s.mesh.state === "REROUTED" ? "crit" : "warn"} />{s.cluster}<small>{s.mesh.state}</small>
          </button>
        ))}
      </div>
    </section>
  );
}

function ClusterDetail({ s }: { s: FleetState }) {
  const top = s.graph ? [...s.graph.nodes].sort((a, b) => b.risk - a.risk).slice(0, 8) : [];
  return (
    <>
      <div className="mc-stats fl-state">
        <span className={`mstat ${s.mesh.state === "NORMAL" ? "ok" : "warn"}`}><i />{s.mesh.state}</span>
        {Object.entries(s.mesh.culprits).map(([c, m]) => <span key={c} className="mstat crit">{c}: {m}</span>)}
        <span className={`mstat ${s.controller.running ? "ok" : ""}`}><i />{s.controller.running ? "controller running" : "controller not reporting"}</span>
        {s.controller.shadow !== null && <span className="mstat">{s.controller.shadow ? "shadow mode (reads only)" : "acting"}</span>}
        {s.graph && <span className={`mstat ${s.graph.stale ? "crit" : ""}`}><small>snapshot</small>{Math.round(s.graph.age_s)} s old</span>}
      </div>
      <div className="fl-grid">
        <section className="mc-panel glass" aria-labelledby="top">
          <div className="mc-panel-head"><h2 id="top">Highest risk now</h2><span className="mono faint">{s.scorer} scorer</span></div>
          <table className="risk-t">
            <thead><tr><th scope="col">Service</th><th scope="col">Risk</th><th scope="col" className="r">in p95 · req/s</th></tr></thead>
            <tbody>{top.map((n) => (
              <tr key={n.id}><th scope="row">{n.id}</th>
                <td><span className="rbar" aria-hidden="true"><i className={riskTone(n.risk)} style={{ width: `${Math.min(1, n.risk) * 100}%` }} /><b style={{ left: "85%" }} /></span><span className="mono">{n.risk.toFixed(2)}</span></td>
                <td className="r mono">{n.in_lat} ms · {n.in_rate}</td></tr>
            ))}</tbody>
          </table>
          {s.graph?.subsets && Object.entries(s.graph.subsets).map(([svc, vers]) => (
            <p key={svc} className="mc-note"><b>{svc}</b> versions: {Object.entries(vers).map(([v, d]) => `${v} ${d.p95 === null ? "–" : d.p95.toFixed(0) + " ms"} at ${d.rate.toFixed(2)} req/s${d.err ? `, ${(d.err * 100).toFixed(0)}% failed` : ""}`).join(" · ")}</p>
          ))}
        </section>
        <section className="mc-panel glass" aria-labelledby="dec">
          <div className="mc-panel-head"><h2 id="dec">Controller decisions (last 30 minutes)</h2></div>
          {s.decisions.length === 0 ? <p className="mc-note">None: no service stayed above the action threshold.</p> : (
            <ol className="tl">{[...s.decisions].reverse().slice(0, 40).map((e, i) => (
              <li key={i}><div className={`tl-item ${TONE[e.event] ?? ""}`} style={{ cursor: "default" }}>
                <time className="mono" dateTime={e.ts}>{fmtTime(e.ts)}</time>
                <span className="tl-body"><span className="tl-top"><b>{e.culprit ?? e.node ?? ""}</b><span className="tl-tag">{DECISION_TEXT[e.event] ?? e.event}</span>{e.dry_run && <span className="tl-tag">shadow</span>}</span>
                  {(e.reason || e.why) && <span className="tl-desc">{e.reason ?? e.why}</span>}</span>
              </div></li>
            ))}</ol>
          )}
        </section>
      </div>
      <RiskHistory state={s} />
    </>
  );
}

/** DEV only (`#/fleet?fixture`): fills the page from recorded snapshots so the layout can be checked without a token. */
function useFixture(): FleetState[] | null {
  const want = import.meta.env.DEV && window.location.hash.includes("fixture");
  const [f, setF] = useState<FleetState[] | null>(null);
  useEffect(() => { if (want) import("../dev/fleetFixture").then((m) => setF(m.fleetFixture())); }, [want]);
  return f;
}

export default function Fleet() {
  const fixture = useFixture();
  const [token, setTok] = useState(getToken);
  const [cluster, setCluster] = useState<string | null>(() => new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("c"));
  const clusters = useFleet<FleetCluster[]>("/api/v1/clusters", token, 10000);
  const names = useMemo(() => (clusters.data ?? []).map((c) => c.name), [clusters.data]);
  const all = useAllStates(names, token, 5000);
  useEffect(() => { if (!cluster && clusters.data?.length) setCluster(clusters.data[0].name); }, [cluster, clusters.data]);
  useEffect(() => { if (fixture && !cluster) setCluster(fixture[0].cluster); }, [fixture, cluster]);
  const authProblem = clusters.error && (clusters.error.status === 401 || clusters.error.status === 403) ? "That token was refused. Use a read token." : null;
  if (!fixture && (!token || authProblem)) return <SignIn problem={authProblem} onToken={(t) => { setToken(t); setTok(t); }} />;

  const list = fixture ?? names.map((n) => all.states[n]).filter((x): x is FleetState => !!x);
  const s = list.find((x) => x.cluster === cluster) ?? null;
  return (
    <div className="mc fleet">
      <div className="mc-head">
        <div><span className="eyebrow">Fleet</span><h1>Every cluster, one platform</h1></div>
        {!fixture && <button className="btn-x" type="button" onClick={() => { setToken(""); setTok(""); }}><LogOut size={15} aria-hidden="true" /> Sign out</button>}
      </div>
      {fixture && <div className="banner problem" role="status">DEV FIXTURE: built from recorded snapshots in recorded.json, not from the fleet API. Not available in production builds.</div>}
      {clusters.error && !fixture && <div className="banner problem" role="alert">Fleet API not reachable: {clusters.error.message}</div>}
      {!fixture && clusters.data && clusters.data.length === 0 && <p className="mc-note">No cluster has pushed data yet. Start an agent: <code>python -m dashboard.agent --url … --cluster NAME --token-file … --snapshots … --audit …</code></p>}
      {list.length > 0 && <Platform states={list} current={cluster} pick={setCluster} />}
      {s && <ClusterDetail s={s} />}
      {cluster && all.errors[cluster] && !fixture && <div className="banner problem" role="alert">Cluster {cluster}: {all.errors[cluster]}</div>}
    </div>
  );
}
