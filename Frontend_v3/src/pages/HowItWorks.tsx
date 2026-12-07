import { ChevronDown } from "lucide-react";
import { AnimatePresence, motion, useScroll, useSpring } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { CodeBlock } from "../components/common";
import facts from "../generated/facts.json";
import { stages } from "../pipeline";
import { Lamp, Reveal, SourceTip, spotlight } from "../ui/fx";

const CFG = facts.config?.fields as Parameters<typeof stages>[0];
const STAGES = stages(CFG);
const CFG_FILE = facts.config?.file ?? "meshheal_controlplane/controlplane/config.py";

/** Isometric exploded stack: one plate per stage, the active one lifts and glows. Buttons jump to the stage's card. */
function Stack({ active, onPick }: { active: number; onPick: (i: number) => void }) {
  return (
    <div className="iso-wrap">
      <div className="iso" role="group" aria-label="Pipeline stages, top to bottom">
        {STAGES.map((s, i) => (
          <button key={s.id} type="button" className={`plate${i === active ? " on" : ""}${i < active ? " done" : ""}`}
            style={{ "--i": i } as React.CSSProperties} onClick={() => onPick(i)} aria-label={`Stage ${i + 1}: ${s.title}`} aria-current={i === active ? "step" : undefined}>
            <span className="plate-face"><span className="plate-n mono">0{i + 1}</span><span className="plate-t">{s.title}</span><span className="plate-s mono">{s.short}</span></span>
          </button>
        ))}
      </div>
      <p className="iso-cap mono">data flows top to bottom, every {CFG?.interval_s?.value ?? "?"} s</p>
    </div>
  );
}

function StageCard({ i, open, onToggle, setActive }: { i: number; open: boolean; onToggle: () => void; setActive: (i: number) => void }) {
  const s = STAGES[i];
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) setActive(i); }, { rootMargin: "-45% 0px -45% 0px" });
    if (ref.current) io.observe(ref.current);
    return () => io.disconnect();
  }, [i, setActive]);
  return (
    <li ref={ref} id={`stage-${s.id}`} className="hw-li" onPointerEnter={() => setActive(i)}>
      <span className="hw-node" aria-hidden="true" />
      <article className={`hw-card glass spot${open ? " open" : ""}`} onPointerMove={spotlight} aria-labelledby={`h-${s.id}`}>
        <div className="hw-card-top">
          <span className="mono hw-n">0{i + 1}</span>
          <h2 id={`h-${s.id}`}>{s.title}</h2>
          <span className="mono hw-short">{s.short}</span>
        </div>
        <p className="hw-rule">{s.rule}</p>
        <button type="button" className="hw-more" aria-expanded={open} aria-controls={`d-${s.id}`} onClick={onToggle} onFocus={() => setActive(i)}>
          {open ? "Less" : "Details, events and source"} <ChevronDown size={14} aria-hidden="true" style={{ transform: open ? "rotate(180deg)" : undefined, transition: "transform .25s" }} />
        </button>
        <AnimatePresence initial={false}>
          {open && (
            <motion.div id={`d-${s.id}`} className="hw-detail" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ type: "spring", stiffness: 260, damping: 30 }}>
              <ul>{s.details.map((d) => <li key={d}>{d}</li>)}</ul>
              <div className="hw-meta">
                {s.events.length > 0 && <span><small>audit events</small>{s.events.map((e) => <code key={e}>{e}</code>)}</span>}
                <span><small>code</small><code>{s.where}</code></span>
                {s.keys.length > 0 && <span><small>config</small>{s.keys.map((k) => <code key={k}>{k} = {String(CFG?.[k]?.value ?? "?")}</code>)}<SourceTip files={[CFG_FILE]} note="read at build time by scripts/extract-facts.mjs" /></span>}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </article>
    </li>
  );
}

export default function HowItWorks() {
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState<Set<number>>(new Set([3]));
  const list = useRef<HTMLOListElement>(null);
  const { scrollYProgress } = useScroll({ target: list, offset: ["start 60%", "end 60%"] });
  const beam = useSpring(scrollYProgress, { stiffness: 120, damping: 24 });
  const pick = (i: number) => { setActive(i); document.getElementById(`stage-${STAGES[i].id}`)?.scrollIntoView({ behavior: "smooth", block: "center" }); };
  const toggle = (i: number) => setOpen((p) => { const n = new Set(p); n.has(i) ? n.delete(i) : n.add(i); return n; });
  return (
    <div className="hw">
      <Lamp>
        <span className="eyebrow">How it works</span>
        <h1 className="ev-title">The control loop, stage by stage</h1>
        <p className="sec-lead center">Eight stages, the same loop for every mesh. Every threshold below is read from the controller's own settings ({CFG_FILE.split("/").pop()}) when this page is built, so the page cannot drift from the code.</p>
      </Lamp>

      <div className="hw-grid">
        <Stack active={active} onPick={pick} />
        <div className="hw-steps-wrap">
          <div className="beam" aria-hidden="true"><motion.span style={{ scaleY: beam }} /></div>
          <ol className="hw-steps" ref={list}>
            {STAGES.map((_, i) => <StageCard key={i} i={i} open={open.has(i)} onToggle={() => toggle(i)} setActive={setActive} />)}
          </ol>
        </div>
      </div>

      <section className="hw-run" aria-labelledby="run">
        <Reveal><span className="eyebrow">Run it</span><h2 id="run" className="sec-title">This dashboard and the control plane</h2>
          <p className="sec-lead">From the project root with the Python venv active (on Windows the venv's Python is <code>.venv\Scripts\python</code>). Commands marked read-only never write to the cluster.</p></Reveal>
        <div className="hw-cmds">
          <div className="glass hw-cmd"><h3>Replay of the shadow run (labelled REPLAY)</h3><CodeBlock code={".venv/bin/python Frontend_v3/api/meshheal_api.py --mode replay --speed 10\n# open http://127.0.0.1:8765"} /></div>
          <div className="glass hw-cmd"><h3>Live (reads the files in the repo)</h3><CodeBlock code={"cd Frontend_v3 && npm install && npm run build && cd ..\n.venv/bin/python Frontend_v3/api/meshheal_api.py --mode live\n# open http://127.0.0.1:8765"} /></div>
          <div className="glass hw-cmd"><h3>Development server</h3><CodeBlock code={".venv/bin/python Frontend_v3/api/meshheal_api.py --mode live &\ncd Frontend_v3 && npm run dev"} /></div>
          <div className="glass hw-cmd"><h3>Tests and replay (no cluster)</h3><CodeBlock code={"cd meshheal_controlplane\n../.venv/bin/python -m pytest -q\n../.venv/bin/python -m controlplane.run --snapshots ../snapshots.jsonl --replay"} /></div>
          <div className="glass hw-cmd"><h3>Shadow run against the cluster (read-only)</h3><CodeBlock code={"cd meshheal_controlplane\n../.venv/bin/python -m controlplane.run --scorer gnn --dry-run \\\n  --snapshots ../shadow_run/snapshots.jsonl --audit ../shadow_run/audit_gnn.jsonl"} /></div>
          <div className="glass hw-cmd"><h3>GNN kill switch for the demo</h3><CodeBlock code={"# add --gnn-kill-file /tmp/gnn.off to the command above, then:\ntouch /tmp/gnn.off   # GNN raises, rule fallback scores\nrm /tmp/gnn.off      # GNN is back"} /></div>
        </div>
        <div className="glass hw-safe">
          <h3>Before you inject faults</h3>
          <ul>
            <li><b>Always delete fault VirtualServices afterwards</b> and check with <code>kubectl get virtualservice -n aws-us-east</code>. Only the normal <code>reviews</code> rule should remain.</li>
            <li><b>Never delete the reviews VirtualService.</b> Restore it with <code>kubectl apply -f reviews-normal.yaml</code>.</li>
            <li>Keep the laptop plugged in and awake for any timed run; memory pressure on a 16 GB machine causes flaky errors.</li>
          </ul>
        </div>
      </section>
    </div>
  );
}
