import { useEffect, useState } from "react";

export type ThemeName = "dark" | "light";

const read = (): ThemeName => {
  const t = document.documentElement.getAttribute("data-theme");
  if (t === "dark" || t === "light") return t;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
};

/** Current theme, following the toggle (data-theme on <html>) and the system setting. */
export function useTheme(): ThemeName {
  const [theme, setTheme] = useState<ThemeName>(read);
  useEffect(() => {
    const on = () => setTheme(read());
    const mo = new MutationObserver(on);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", on);
    return () => { mo.disconnect(); mq.removeEventListener("change", on); };
  }, []);
  return theme;
}

/** prefers-reduced-motion, live. */
export function useReducedMotion(): boolean {
  const q = "(prefers-reduced-motion: reduce)";
  const [reduced, setReduced] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const mq = window.matchMedia(q);
    const on = () => setReduced(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return reduced;
}

/** WebGL2 available? Checked once; a context is created and released immediately. */
let webgl: boolean | null = null;
export function hasWebGL2(): boolean {
  if (webgl !== null) return webgl;
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl2");
    webgl = !!gl;
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  } catch { webgl = false; }
  return webgl;
}

/**
 * Resolves once the visitor shows intent (moves the pointer, scrolls, presses a key, touches) or after `fallbackMs`.
 * Heavy, purely visual work (the three.js scene, smooth scrolling) waits for it, so the first paint and the
 * page's first seconds stay light. Once seen in this session, later callers resolve at once.
 */
let intentSeen = false;
const intentWaiters = new Set<() => void>();
const INTENT_EVENTS = ["pointermove", "pointerdown", "wheel", "keydown", "touchstart", "scroll"] as const;
function onIntent() {
  intentSeen = true;
  for (const ev of INTENT_EVENTS) window.removeEventListener(ev, onIntent);
  intentWaiters.forEach((f) => f());
  intentWaiters.clear();
}
if (typeof window !== "undefined") for (const ev of INTENT_EVENTS) window.addEventListener(ev, onIntent, { passive: true });

export function useUserIntent(fallbackMs = 8000): boolean {
  const [ready, setReady] = useState(intentSeen);
  useEffect(() => {
    if (ready) return;
    const go = () => setReady(true);
    intentWaiters.add(go);
    const id = window.setTimeout(go, fallbackMs);
    return () => { intentWaiters.delete(go); window.clearTimeout(id); };
  }, [ready, fallbackMs]);
  return ready;
}
