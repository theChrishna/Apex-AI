/** Dev-only test bench (#/lab): the 3D mesh fed by real recorded Boutique snapshots. Not linked from the app. */
import { useState } from "react";
import { boutiqueStory as st } from "../data/recorded";
import MeshView from "../mesh3d/MeshView";



export default function Lab() {
  const [i, setI] = useState(() => st.snapshots.findIndex((s) => s.t_s > 55));
  const [fps, setFps] = useState<number | null>(null);
  const s = st.snapshots[i];
  // focus only from a recorded controller decision at or before this snapshot
  const blocked = st.events.find((e) => e.event === "ACTION_BLOCKED" && e.t_s <= s.t_s);
  const focus = blocked?.node ?? null;
  const victims = focus ? st.topology.edges.filter((e) => e.destination === focus).map((e) => e.source) : [];
  return (
    <div className="lab">
      <MeshView
        label={`Online Boutique at ${s.ts.slice(11, 19)} UTC, ${s.t_s} s after the fault`}
        topology={st.topology} edges={s.edges} risk={s.rule} riskLabel="rule" refs={st.reference.edges}
        focus={focus} dimmed={victims} onFps={setFps}
        fallback={<p className="note">2D fallback (WebGL2 unavailable or reduced motion).</p>}
      />
      <div className="lab-ctl">
        <label>snapshot {i + 1}/{st.snapshots.length} · t = {s.t_s} s · {s.ts.slice(11, 19)}Z
          <input type="range" min={0} max={st.snapshots.length - 1} value={i} onChange={(e) => setI(Number(e.target.value))} />
        </label>
        <span>{fps === null ? "fps …" : `${fps.toFixed(0)} fps`}</span>
        <span>{focus ? `controller: ACTION_BLOCKED ${focus} at ${blocked!.t_s} s` : "controller: no decision yet"}</span>
        <span>{st.what}</span>
      </div>
    </div>
  );
}
