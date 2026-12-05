/**
 * Motion primitives. Patterns inspired by React Bits (reactbits.dev: BlurText, CountUp, Magnet, SpotlightCard,
 * ShinyText); written here from scratch on `motion`, no React Bits code copied, no GSAP/OGL dependency.
 * All respect prefers-reduced-motion through <MotionConfig reducedMotion="user"> (App) and useReducedMotion.
 */
import { animate, motion, useInView, useMotionValue, useReducedMotion, useSpring } from "motion/react";
import { ReactNode, useEffect, useId, useRef, useState } from "react";

/** Headline whose words blur in one after another. The full text stays in the DOM for screen readers. */
export function BlurText({ text, as: Tag = "h1", className, delay = 0 }: { text: string; as?: "h1" | "h2" | "p"; className?: string; delay?: number }) {
  const reduced = useReducedMotion();
  const words = text.split(" ");
  const M = motion[Tag];
  return (
    <M className={className} aria-label={text}>
      {words.map((w, i) => (
        <motion.span key={i} aria-hidden="true" style={{ display: "inline-block", whiteSpace: "pre" }}
          initial={reduced ? false : { opacity: 0, filter: "blur(12px)", y: 14 }}
          whileInView={{ opacity: 1, filter: "blur(0px)", y: 0 }} viewport={{ once: true }}
          transition={{ duration: 0.6, delay: delay + i * 0.07, ease: [0.22, 1, 0.36, 1] }}>
          {w}{i < words.length - 1 ? " " : ""}
        </motion.span>
      ))}
    </M>
  );
}

/** Number that rolls to its value once, when it scrolls into view. Renders the final value for reduced motion. */
export function CountUp({ value, decimals = 0, suffix = "", className }: { value: number; decimals?: number; suffix?: string; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const inView = useInView(ref, { once: true, margin: "-10% 0px" });
  const reduced = useReducedMotion();
  const [shown, setShown] = useState(reduced ? value : 0);
  useEffect(() => {
    if (reduced) { setShown(value); return; }
    if (!inView) return;
    const c = animate(0, value, { duration: 1.2, ease: [0.16, 1, 0.3, 1], onUpdate: setShown });
    return () => c.stop();
  }, [inView, value, reduced]);
  const text = shown.toLocaleString("en-GB", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  const final = value.toLocaleString("en-GB", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return (
    <span ref={ref} className={`num ${className ?? ""}`}>
      <span className="sr-only">{final}{suffix}</span>
      <span aria-hidden="true">{text}{suffix}</span>
    </span>
  );
}

/** Wrapper that leans toward the pointer (magnetic button). Pointer only; keyboard focus is unaffected. */
export function Magnet({ children, strength = 0.25 }: { children: ReactNode; strength?: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const reduced = useReducedMotion();
  const x = useSpring(useMotionValue(0), { stiffness: 260, damping: 18, mass: 0.4 });
  const y = useSpring(useMotionValue(0), { stiffness: 260, damping: 18, mass: 0.4 });
  const move = (e: React.PointerEvent) => {
    if (reduced || e.pointerType !== "mouse" || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    x.set((e.clientX - (r.left + r.width / 2)) * strength);
    y.set((e.clientY - (r.top + r.height / 2)) * strength);
  };
  const leave = () => { x.set(0); y.set(0); };
  return <motion.span ref={ref} className="magnet" style={{ x, y }} onPointerMove={move} onPointerLeave={leave}>{children}</motion.span>;
}

/** Sets --mx/--my on the element so `.spot::after` can draw a glow under the cursor. */
export const spotlight = (e: React.PointerEvent<HTMLElement>) => {
  const r = e.currentTarget.getBoundingClientRect();
  e.currentTarget.style.setProperty("--mx", `${e.clientX - r.left}px`);
  e.currentTarget.style.setProperty("--my", `${e.clientY - r.top}px`);
};

/** Reveal on scroll: fade and rise once. */
export function Reveal({ children, delay = 0, className, as = "div" }: { children: ReactNode; delay?: number; className?: string; as?: "div" | "section" | "li" | "article" }) {
  const M = motion[as];
  return (
    <M className={className} initial={{ opacity: 0, y: 24 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true, margin: "-12% 0px" }}
      transition={{ type: "spring", stiffness: 120, damping: 22, delay }}>
      {children}
    </M>
  );
}

/** "source" pill: hover or focus shows which file a number comes from. */
export function SourceTip({ files, note }: { files: { file: string; sha256?: string }[] | string[]; note?: string }) {
  const id = useId();
  const list = (files as (string | { file: string; sha256?: string })[]).map((f) => (typeof f === "string" ? { file: f } : f));
  return (
    <span className="src-tip">
      <button type="button" aria-describedby={id}>source</button>
      <span role="tooltip" id={id}>
        {list.map((f) => <span key={f.file} style={{ display: "block" }}>{f.file}{f.sha256 ? <em>sha256 {f.sha256.slice(0, 12)}…</em> : null}</span>)}
        {note ? <em>{note}</em> : null}
      </span>
    </span>
  );
}

/* ---- Aceternity UI / Skiper UI style effects, rebuilt here on motion + CSS (no code copied from either) ---- */

/** Aceternity-style "Spotlight": a soft light cone that fades in once behind a hero. Decorative, aria-hidden.
 *  Drawn with a CSS gradient (not an SVG blur filter) so it costs almost nothing to paint. */
export function Spotlight({ className = "" }: { className?: string }) {
  return <span className={`spotlight ${className}`} aria-hidden="true" />;
}

/** Aceternity-style "Lamp": a glowing line with a light cone above a section title. */
export function Lamp({ children }: { children: ReactNode }) {
  return (
    <div className="lamp">
      <motion.span className="lamp-cone" aria-hidden="true" initial={{ opacity: 0, scaleX: 0.4 }} whileInView={{ opacity: 1, scaleX: 1 }} viewport={{ once: true }} transition={{ duration: 0.9, ease: [0.22, 1, 0.36, 1] }} />
      <motion.span className="lamp-line" aria-hidden="true" initial={{ scaleX: 0.3 }} whileInView={{ scaleX: 1 }} viewport={{ once: true }} transition={{ duration: 0.9, ease: [0.22, 1, 0.36, 1] }} />
      <div className="lamp-body">{children}</div>
    </div>
  );
}

/** Skiper-style animated tabs: a pill slides under the selected tab (shared layout). Arrow keys move between tabs. */
export function Tabs<T extends string>({ value, options, onChange, label, id }: { value: T; options: { v: T; label: string }[]; onChange: (v: T) => void; label: string; id: string }) {
  const keys = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const n = options[(i + d + options.length) % options.length];
    onChange(n.v);
    (e.currentTarget.parentElement?.querySelector(`[data-v="${n.v}"]`) as HTMLElement | null)?.focus();
  };
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {options.map((o, i) => (
        <button key={o.v} type="button" role="tab" data-v={o.v} aria-selected={value === o.v} tabIndex={value === o.v ? 0 : -1} onClick={() => onChange(o.v)} onKeyDown={(e) => keys(e, i)}>
          {value === o.v && <motion.span layoutId={`tab-pill-${id}`} className="tab-pill" transition={{ type: "spring", stiffness: 380, damping: 32 }} />}
          <span className="tab-label">{o.label}</span>
        </button>
      ))}
    </div>
  );
}
