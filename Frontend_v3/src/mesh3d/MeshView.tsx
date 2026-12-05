import { ReactNode, Suspense, lazy, useEffect, useMemo, useState } from "react";
import { hasWebGL2, useReducedMotion, useTheme, useUserIntent } from "../theme";
import type { MeshSceneProps } from "./MeshScene";
import { sceneSummary } from "./visual";

const MeshScene = lazy(() => import("./MeshScene"));

export type MeshViewProps = Omit<MeshSceneProps, "theme"> & {
  /** accessible name of the picture, e.g. "Online Boutique service mesh at 05:44:59 UTC" */
  label: string;
  /** rendered instead of the 3D scene when WebGL2 is missing or reduced motion is requested */
  fallback: ReactNode;
  /** optional user toggle to render the 2D twin even when WebGL2 is available */
  force2d?: boolean;
  className?: string;
};

/** 3D mesh with a text twin. The canvas is a picture (role img + label); the live summary is the same state in words. */
export default function MeshView({ label, fallback, force2d, className, ...p }: MeshViewProps) {
  const theme = useTheme();
  const reduced = useReducedMotion();
  const forced2d = force2d || (import.meta.env.DEV && window.location.search.includes("force2d"));   // dev/toggle check of the 2D path
  const use3d = !reduced && !forced2d && hasWebGL2();
  // three.js is fetched once the visitor shows intent (or after 8 s); until then the static 2D graph is shown,
  // so nothing is missing and the first seconds of the page stay light
  const intent = useUserIntent();
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    if (!use3d || !intent) return;
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    if (w.requestIdleCallback) { const id = w.requestIdleCallback(() => setIdle(true), { timeout: 600 }); return () => w.cancelIdleCallback?.(id); }
    const id = window.setTimeout(() => setIdle(true), 100);
    return () => window.clearTimeout(id);
  }, [use3d, intent]);
  const summary = useMemo(
    () => sceneSummary({ nodes: p.topology.nodes, edges: p.edges, risk: p.risk, riskLabel: p.riskLabel, focus: p.focus, refs: p.refs, edgesKnown: p.edgesKnown }),
    [p.topology, p.edges, p.risk, p.riskLabel, p.focus, p.refs, p.edgesKnown],
  );
  return (
    <figure className={`m3 ${className ?? ""}`} role="group" aria-label={label}>
      {use3d ? (
        <div className="m3-stage" role="img" aria-label={`${label}. ${summary}`}>
          {idle ? (
            <Suspense fallback={<div className="m3-loading" aria-hidden="true"><span />Loading the 3D mesh…</div>}>
              <MeshScene {...p} theme={theme} />
            </Suspense>
          ) : <div className="m3-wait" aria-hidden="true">{fallback}</div>}
        </div>
      ) : fallback}
      <p className="sr-only" aria-live="polite">{summary}</p>
    </figure>
  );
}
