import { useState } from "react";
import { useMesh } from "../App";
import { fmtMonthDay, fmtTime, localTzName } from "../api";
import { ModeBanner } from "../components/common";
import { ACTION, EVENT_TONE, describe, outcome, scorerLabel } from "../derive";
import { TIMELINE_KINDS } from "../replay";

const tz = localTzName();

export default function Incidents() {
  const { state, error } = useMesh();
  const [stream, setStream] = useState("all");
  const [kinds, setKinds] = useState<Set<string>>(new Set(TIMELINE_KINDS));
  const events = (state?.events ?? []).filter((e) => (stream === "all" || e.stream === stream) && kinds.has(e.event)).slice().reverse();
  const toggle = (k: string) => setKinds((p) => { const n = new Set(p); n.has(k) ? n.delete(k) : n.add(k); return n; });
  return (
    <div className="mc">
      <div className="mc-head">
        <div>
          <span className="eyebrow">Mission control</span>
          <h1>Audit timeline</h1>
          <p>One row per decision, newest first, read from the controllers' audit files. “Dry-run” means the controller logged the write but never changed the cluster. Select a row to replay that moment on Overview.</p>
        </div>
      </div>
      <ModeBanner s={state} error={error} />
      <section className="mc-panel glass" aria-label="Filters and events">
        <div className="kchips" role="group" aria-label="Filter by controller">
          {["all", ...(state?.streams.map((s) => s.name) ?? [])].map((s) => (
            <button key={s} type="button" className="kchip" aria-pressed={stream === s} onClick={() => setStream(s)}>{s === "all" ? "all controllers" : s}</button>
          ))}
        </div>
        <div className="kchips" role="group" aria-label="Filter by event type">
          {TIMELINE_KINDS.map((k) => <button key={k} type="button" className={`kchip ${EVENT_TONE[k] ?? ""}`} aria-pressed={kinds.has(k)} onClick={() => toggle(k)}>{ACTION[k] ?? k.replace("_", " ")}</button>)}
        </div>
        <p className="mc-note">
          {events.length} events shown{state && state.events.length >= 300 ? " (the API returns the latest 300)" : ""}.
          {state ? ` Streams: ${state.streams.map((s) => `${s.name} = ${s.path}, ${s.scored_total} SCORED, ${s.fallback_scored} via fallback`).join("; ")}.` : ""}
        </p>
        {events.length === 0 ? <p className="mc-note">Nothing matches the filters, or the audit files have no events yet.</p> : (
          <ol className="tl full">
            {events.map((e, i) => {
              const [label] = outcome(e);
              return (
                <li key={e.stream + e.ts + e.event + i}>
                  <a className={`tl-item ${EVENT_TONE[e.event] ?? ""}`} href={`#/overview?t=${encodeURIComponent(e.ts)}`} aria-label={`${e.event} at ${fmtTime(e.ts)} ${tz}, ${describe(e)}. Replay on Overview.`}>
                    <time className="mono" dateTime={e.ts}>{fmtMonthDay(e.ts)}<br />{fmtTime(e.ts)}</time>
                    <span className="tl-body">
                      <span className="tl-top">
                        <b>{ACTION[e.event] ?? e.event}</b><span className="tl-tag">{label}</span><span className="tl-tag">{e.stream}</span>
                        {e.dry_run && <span className="tl-tag">dry-run</span>}
                        {e.scorer_source && <span className="tl-tag">scoring: {scorerLabel(e)}</span>}
                      </span>
                      <span className="tl-desc">{describe(e) || "(no detail)"}</span>
                      {e.scorer_note && <span className="tl-desc">fallback note: {e.scorer_note}</span>}
                    </span>
                  </a>
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}
