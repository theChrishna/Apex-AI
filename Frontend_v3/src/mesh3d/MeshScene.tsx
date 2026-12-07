/**
 * The living mesh: services as glowing nodes, calls as flowing tubes carrying particles.
 * Loaded lazily (React.lazy) so three.js never touches the first paint. Every visual channel maps to a snapshot field:
 *   node colour      <- risk (labelled by the caller: rule, fleet scorer...), controller thresholds 0.60 / 0.85
 *   edge colour      <- latency_p95 above that edge's normal (refs), cyan -> amber (visual.ts latencyColor)
 *   edge width       <- request_rate (log)
 *   dash + particle speed <- request_rate (log, capped); 0 req/s -> no motion, no particles
 *   red particles    <- error share; the share of red particles equals the failed share, only shown from 5%
 *   pulse ring + camera glide <- `focus`, which callers set only from a recorded controller event
 */
import { Html, OrbitControls, PerformanceMonitor } from "@react-three/drei";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Bloom, ChromaticAberration, EffectComposer, Vignette } from "@react-three/postprocessing";
import { BlendFunction } from "postprocessing";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import {
  ERR_SHOW, EdgeIn, Pos3, PALETTE, RGB, Theme, errorShare, latencyColor, layout3d, particleCounts, rateToSpeed, rateToWidth, riskColor,
} from "./visual";

export interface MeshSceneProps {
  topology: { nodes: string[]; edges: { source: string; destination: string }[] };
  edges: EdgeIn[];
  risk?: Record<string, number>;
  riskLabel?: string;
  refs?: Record<string, number>;
  focus?: string | null;
  dimmed?: string[];
  theme: Theme;
  autoRotate?: boolean;
  /** full: drag to orbit + wheel zoom; rotate: drag only (the wheel scrolls the page); none: camera follows focus only */
  controls?: "full" | "rotate" | "none";
  /** false when this moment's edge data was not received: edges are drawn faint and still, nothing claims "no traffic" */
  edgesKnown?: boolean;
  /** fixed node positions (e.g. fleet islands); when given, the call-depth layout is not used */
  positions?: Record<string, Pos3>;
  /** display name per node id (fleet ids are "cluster/service") */
  nodeLabel?: Record<string, string>;
  /** optional compact pill per edge key ("src>dst"), e.g. weight % or latency ms */
  edgeLabel?: Record<string, { text: string; tone?: "cool" | "warn" | "crit" | "idle" }>;
  /** flat island bases under groups of nodes, all standing on one platform (fleet view) */
  islands?: { label: string; sub: string; x: number; z: number; r: number }[];
  platformLabel?: string;
  /** "above": the camera starts high, looking down on a horizontal layout */
  view?: "front" | "above";
  /** service name labels (off behind a hero headline) */
  labels?: boolean;
  /** called about once a second with the measured frame rate (for the fps report) */
  onFps?: (fps: number) => void;
}

const key = (s: string, d: string) => `${s}>${d}`;
const NODE_R = 0.24;
const MAX_NODES = 64;

function rng(seed: number) {                         // mulberry32: deterministic particle phases
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const hash = (a: number, b: number) => { const x = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return x - Math.floor(x); };

interface Live { curve: THREE.QuadraticBezierCurve3; e?: EdgeIn; color: RGB; speed: number; width: number; err: number; dim: boolean; k: string }

function useLive(p: MeshSceneProps, portrait: boolean) {
  // on a portrait screen the call depth runs top to bottom instead of left to right
  const pos = useMemo(() => {
    if (p.positions) return p.positions;
    const l = layout3d(p.topology.nodes, p.topology.edges);
    if (!portrait) return l;
    return Object.fromEntries(Object.entries(l).map(([n, q]) => [n, { x: -q.y * 0.85, y: -q.x * 0.95, z: q.z }]));
  }, [p.topology, portrait, p.positions]);
  const curves = useMemo(() => p.topology.edges.map((t, i) => {
    const a = pos[t.source], b = pos[t.destination];
    if (!a || !b) return null;
    const A = new THREE.Vector3(a.x, a.y, a.z), B = new THREE.Vector3(b.x, b.y, b.z);
    const back = b.x <= a.x;
    const mid = A.clone().lerp(B, 0.5).add(new THREE.Vector3(0, back ? 1.4 : 0.18, (i % 2 ? 1 : -1) * (back ? 1.2 : 0.45)));
    // start and end on the sphere surfaces, not inside them
    const s = A.clone().add(mid.clone().sub(A).setLength(NODE_R)), e = B.clone().add(mid.clone().sub(B).setLength(NODE_R));
    return { k: key(t.source, t.destination), curve: new THREE.QuadraticBezierCurve3(s, mid, e), t };
  }).filter((x): x is NonNullable<typeof x> => !!x), [p.topology, pos]);
  const byKey = useMemo(() => Object.fromEntries(p.edges.map((e) => [key(e.source, e.destination), e])), [p.edges]);
  const dim = useMemo(() => new Set(p.dimmed ?? []), [p.dimmed]);
  const live: Live[] = useMemo(() => curves.map(({ k, curve, t }) => {
    const known = p.edgesKnown !== false;
    const e = known ? byKey[k] : undefined;
    const rate = e?.request_rate ?? 0;
    return {
      k, curve, e, speed: rateToSpeed(rate), width: known ? rateToWidth(rate) : 0.016, err: e ? errorShare(e) : 0,
      color: known ? latencyColor(e?.latency_p95 ?? 0, p.refs?.[k] ?? 0, rate, p.theme) : PALETTE[p.theme].neutral,
      dim: dim.has(t.source) || dim.has(t.destination),
    };
  }), [curves, byKey, p.refs, p.theme, dim, p.edgesKnown]);
  return { pos, live };
}

/* ---------- edges: one merged tube geometry, one shader, one draw call ---------- */
const edgeVert = /* glsl */`
  attribute vec3 aColor; attribute float aSpeed; attribute float aDim;
  varying vec2 vUv; varying vec3 vColor; varying float vSpeed; varying float vDim;
  void main() { vUv = uv; vColor = aColor; vSpeed = aSpeed; vDim = aDim;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const edgeFrag = /* glsl */`
  uniform float uTime; uniform float uGlow; uniform float uDashes;
  varying vec2 vUv; varying vec3 vColor; varying float vSpeed; varying float vDim;
  void main() {
    float moving = step(0.0001, vSpeed);
    float f = fract((vUv.x - uTime * vSpeed) * uDashes);
    float dash = smoothstep(0.0, 0.12, f) * (1.0 - smoothstep(0.38, 0.55, f)) * moving;
    float idleDash = step(0.42, fract(vUv.x * 16.0)) * (1.0 - moving);
    vec3 col = vColor * mix(mix(0.9, 0.55, moving), uGlow, dash);
    float a = mix(0.1 + 0.38 * idleDash, 0.95, dash) * mix(0.85, 1.0, moving);
    float d = 1.0 - 0.55 * vDim;
    gl_FragColor = vec4(col * d, a * d);
  }`;

function Edges({ live, theme }: { live: Live[]; theme: Theme }) {
  const geom = useMemo(() => {
    const parts = live.map((l) => {
      const g = new THREE.TubeGeometry(l.curve, 40, l.width, 6, false);
      const n = g.attributes.position.count;
      const col = new Float32Array(n * 3), sp = new Float32Array(n).fill(l.speed), dm = new Float32Array(n).fill(l.dim ? 1 : 0);
      for (let i = 0; i < n; i++) col.set(l.color, i * 3);
      g.setAttribute("aColor", new THREE.BufferAttribute(col, 3));
      g.setAttribute("aSpeed", new THREE.BufferAttribute(sp, 1));
      g.setAttribute("aDim", new THREE.BufferAttribute(dm, 1));
      g.deleteAttribute("normal");
      return g;
    });
    return parts.length ? mergeGeometries(parts) : null;
  }, [live]);
  useEffect(() => () => geom?.dispose(), [geom]);
  const mat = useMemo(() => new THREE.ShaderMaterial({
    vertexShader: edgeVert, fragmentShader: edgeFrag, transparent: true, depthWrite: false, toneMapped: false,
    blending: theme === "dark" ? THREE.AdditiveBlending : THREE.NormalBlending,
    uniforms: { uTime: { value: 0 }, uGlow: { value: theme === "dark" ? 1.3 : 1.0 }, uDashes: { value: 3 } },
  }), [theme]);
  useEffect(() => () => mat.dispose(), [mat]);
  useFrame((_, dt) => { mat.uniforms.uTime.value += dt; });
  return geom ? <mesh geometry={geom} material={mat} frustumCulled={false} /> : null;
}

/* ---------- particles: one instanced mesh ---------- */
function Particles({ live, budget, theme }: { live: Live[]; budget: number; theme: Theme }) {
  const ref = useRef<THREE.InstancedMesh>(null);
  const plan = useMemo(() => {
    const counts = particleCounts(live.map((l) => (l.e?.request_rate ?? 0)), budget);
    const r = rng(7), items: { edge: number; phase: number }[] = [];
    counts.forEach((c, edge) => { for (let i = 0; i < c; i++) items.push({ edge, phase: r() }); });
    return items;
  }, [live, budget]);
  const max = Math.max(1, budget + live.length * 2);
  const tmp = useMemo(() => new THREE.Object3D(), []);
  const col = useMemo(() => new THREE.Color(), []);
  const pt = useMemo(() => new THREE.Vector3(), []);
  const time = useRef(0);
  const red = PALETTE[theme].crit, gain = theme === "dark" ? 2.4 : 1;
  useFrame((_, dt) => {
    const m = ref.current;
    if (!m) return;
    time.current += dt;
    const t = time.current, tick = Math.floor(t * 5);
    let i = 0;
    for (const p of plan) {
      if (i >= max) break;
      const l = live[p.edge];
      const u = (p.phase + t * l.speed) % 1;
      l.curve.getPoint(u, pt);
      tmp.position.copy(pt);
      const s = (l.dim ? 0.6 : 1) * (0.75 + 0.5 * Math.sin(Math.PI * u));   // swell mid-flight, shrink into nodes
      tmp.scale.setScalar(s);
      tmp.updateMatrix();
      m.setMatrixAt(i, tmp.matrix);
      // a particle shows red with probability = the edge's failed share (re-drawn 5x a second: the flicker)
      const failing = l.err >= ERR_SHOW && hash(i, tick) < l.err;
      const c = failing ? red : l.color, g = (l.dim ? 0.35 : 1) * gain;
      col.setRGB(c[0] * g, c[1] * g, c[2] * g);
      m.setColorAt(i, col);
      i++;
    }
    m.count = i;
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
  });
  return (
    <instancedMesh ref={ref} args={[undefined, undefined, max]} frustumCulled={false}>
      <sphereGeometry args={[0.05, 8, 6]} />
      <meshBasicMaterial toneMapped={false} transparent opacity={0.95} />
    </instancedMesh>
  );
}

/* ---------- nodes: instanced core + instanced fresnel halo ---------- */
const haloVert = /* glsl */`
  varying vec3 vN; varying vec3 vV; varying vec3 vC;
  void main() {
    vec4 mv = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
    vN = normalize(normalMatrix * mat3(instanceMatrix) * normal); vV = normalize(-mv.xyz);
    #ifdef USE_INSTANCING_COLOR
      vC = instanceColor;
    #else
      vC = vec3(1.0);
    #endif
    gl_Position = projectionMatrix * mv; }`;
const haloFrag = /* glsl */`
  uniform float uGain; varying vec3 vN; varying vec3 vV; varying vec3 vC;
  void main() { float f = pow(1.0 - abs(dot(vN, vV)), 2.2); gl_FragColor = vec4(vC * uGain, f * 0.9); }`;

function Nodes({ nodes, pos, colors, dim, theme }: { nodes: string[]; pos: Record<string, { x: number; y: number; z: number }>; colors: RGB[]; dim: boolean[]; theme: Theme }) {
  const core = useRef<THREE.InstancedMesh>(null), halo = useRef<THREE.InstancedMesh>(null);
  const haloMat = useMemo(() => new THREE.ShaderMaterial({
    vertexShader: haloVert, fragmentShader: haloFrag, transparent: true, depthWrite: false, toneMapped: false,
    blending: theme === "dark" ? THREE.AdditiveBlending : THREE.NormalBlending, uniforms: { uGain: { value: theme === "dark" ? 1.5 : 0.9 } },
  }), [theme]);
  useEffect(() => () => haloMat.dispose(), [haloMat]);
  // Instances are written inside the render loop whenever the inputs change: robust across remounts and HMR,
  // and capacity is fixed (MAX_NODES), so switching between an 11- and a 4-service mesh needs no reallocation.
  const applied = useRef<unknown>(null);
  const inputs = useMemo(() => ({ nodes, pos, colors, dim, theme }), [nodes, pos, colors, dim, theme]);
  useFrame(() => {
    const cm = core.current, hm = halo.current;
    if (!cm || !hm || applied.current === inputs) return;
    const o = new THREE.Object3D(), c = new THREE.Color();
    const gain = theme === "dark" ? 1.12 : 1;
    nodes.slice(0, MAX_NODES).forEach((n, i) => {
      const p = pos[n];
      o.position.set(p.x, p.y, p.z);
      o.scale.setScalar(1); o.updateMatrix(); cm.setMatrixAt(i, o.matrix);
      o.scale.setScalar(1.9); o.updateMatrix(); hm.setMatrixAt(i, o.matrix);
      const g = (dim[i] ? 0.3 : 1) * gain;
      c.setRGB(colors[i][0] * g, colors[i][1] * g, colors[i][2] * g);
      cm.setColorAt(i, c); hm.setColorAt(i, c);
    });
    for (const m of [cm, hm]) {
      m.count = Math.min(nodes.length, MAX_NODES);
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
      m.computeBoundingSphere();
    }
    applied.current = inputs;
  });
  return (
    <>
      <instancedMesh ref={core} args={[undefined, undefined, MAX_NODES]} frustumCulled={false}>
        <sphereGeometry args={[NODE_R, 32, 24]} />
        <meshBasicMaterial toneMapped={false} />
      </instancedMesh>
      <instancedMesh ref={halo} args={[undefined, undefined, MAX_NODES]} material={haloMat} frustumCulled={false}>
        <sphereGeometry args={[NODE_R, 32, 24]} />
      </instancedMesh>
    </>
  );
}

/* ---------- focus: pulse ring and camera glide ---------- */
function Pulse({ at, color }: { at: THREE.Vector3; color: RGB }) {
  const refs = [useRef<THREE.Mesh>(null), useRef<THREE.Mesh>(null)];
  const { camera } = useThree();
  useFrame(({ clock }) => {
    refs.forEach((r, i) => {
      const m = r.current;
      if (!m) return;
      const k = ((clock.elapsedTime / 1.8) + i * 0.5) % 1;
      m.position.copy(at);
      m.quaternion.copy(camera.quaternion);
      m.scale.setScalar(1 + k * 3);
      (m.material as THREE.MeshBasicMaterial).opacity = 0.55 * (1 - k) * (1 - k);
    });
  });
  return (
    <>
      {refs.map((r, i) => (
        <mesh key={i} ref={r}>
          <ringGeometry args={[NODE_R * 1.1, NODE_R * 1.18, 64]} />
          <meshBasicMaterial color={new THREE.Color(...color).multiplyScalar(2)} transparent depthWrite={false} toneMapped={false} />
        </mesh>
      ))}
    </>
  );
}

function CameraRig({ target, autoRotate, controls: mode, fitDist, above }: { target: THREE.Vector3 | null; autoRotate: boolean; controls: "full" | "rotate" | "none"; fitDist: number; above?: boolean }) {
  const controls = useRef<React.ElementRef<typeof OrbitControls>>(null);
  const goal = useRef<THREE.Vector3 | null>(null);
  const { camera } = useThree();
  // a horizontal layout (fleet platform) is seen from above and in front instead of head-on
  useEffect(() => { if (above) camera.position.set(0, 7, 9); }, [above, camera]);
  const fit = useRef(fitDist);
  useEffect(() => { fit.current = fitDist; }, [fitDist]);
  // glide part of the way: the culprit comes toward the centre while the whole mesh stays in frame
  useEffect(() => { goal.current = target ? target.clone().multiplyScalar(0.15) : new THREE.Vector3(0, 0, 0); }, [target, fitDist]);
  useFrame((_, dt) => {
    const c = controls.current, g = goal.current;
    if (!c || !g) return;
    const k = 1 - Math.exp(-dt * 2.4);                           // critically damped feel, frame-rate independent
    c.target.lerp(g, k);
    const want = g.clone().add(camera.position.clone().sub(c.target).setLength(fit.current));
    camera.position.lerp(want, k * 0.6);
    if (c.target.distanceTo(g) < 0.01 && camera.position.distanceTo(want) < 0.05) goal.current = null;
    c.update();
  });
  return <OrbitControls ref={controls} makeDefault enablePan={false} enableZoom={mode === "full"} enableRotate={mode !== "none"} minDistance={6} maxDistance={60} autoRotate={autoRotate && !target} autoRotateSpeed={0.35} enableDamping dampingFactor={0.08} />;
}

function DevHandle() {
  const { camera, controls } = useThree();
  useEffect(() => { (window as unknown as { __three?: unknown }).__three = { camera, controls }; }, [camera, controls]);
  return null;
}

function FpsProbe({ onFps }: { onFps: (fps: number) => void }) {
  const acc = useRef({ n: 0, t: 0 });
  useFrame((_, dt) => {
    const a = acc.current;
    a.n++; a.t += dt;
    if (a.t >= 1) { onFps(a.n / a.t); a.n = 0; a.t = 0; }
  });
  return null;
}

function Labels({ nodes, pos, risk, riskLabel, dim, present, scale, label }: { nodes: string[]; pos: Record<string, { x: number; y: number; z: number }>; risk?: Record<string, number>; riskLabel: string; dim: boolean[]; present: Set<string>; scale: number; label?: Record<string, string> }) {
  return (
    <>
      {nodes.map((n, i) => (
        <Html key={n} position={[pos[n].x, pos[n].y - NODE_R - 0.34, pos[n].z]} center distanceFactor={scale} zIndexRange={[10, 0]} style={{ pointerEvents: "none" }}>
          <div className={`m3-label${dim[i] ? " dim" : ""}${present.has(n) ? "" : " absent"}`} aria-hidden="true">
            <b>{label?.[n] ?? n}</b>
            {risk && present.has(n) && risk[n] !== undefined && <span>{riskLabel} {risk[n].toFixed(2)}</span>}
            {!present.has(n) && <span>no traffic in this snapshot</span>}
          </div>
        </Html>
      ))}
    </>
  );
}

function EdgeLabels({ live, edgeLabel, scale }: { live: Live[]; edgeLabel?: MeshSceneProps["edgeLabel"]; scale: number }) {
  if (!edgeLabel) return null;
  return (
    <>
      {live.map((l) => {
        const info = edgeLabel[l.k];
        if (!info?.text) return null;
        const p = l.curve.getPoint(l.k.endsWith(">reviews-v2/v3") ? 0.56 : 0.5);
        const dy = l.k.endsWith(">reviews-v2/v3") ? -0.14 : 0.14;
        return (
          <Html key={l.k} position={[p.x, p.y + dy, p.z]} center distanceFactor={scale * 0.95} zIndexRange={[8, 0]} style={{ pointerEvents: "none" }}>
            <div className={`m3-edge ${info.tone ?? "idle"}${l.dim ? " dim" : ""}`} aria-hidden="true">{info.text}</div>
          </Html>
        );
      })}
    </>
  );
}

const CA_OFFSET = new THREE.Vector2(0.0004, 0.0004);

/** Fleet view: one flat platform, one island base per cluster, labelled. Purely structural (no data encoded). */
function Islands({ islands, label, theme, scale }: { islands: NonNullable<MeshSceneProps["islands"]>; label?: string; theme: Theme; scale: number }) {
  const xs = islands.map((i) => i.x), rmax = Math.max(...islands.map((i) => i.r));
  const w = Math.max(...xs) - Math.min(...xs) + rmax * 2 + 1.6, d = rmax * 2 + 1.6;
  const plat = theme === "dark" ? "#0d1729" : "#e6edf6", edge = theme === "dark" ? "#22d3ee" : "#0e7490", isl = theme === "dark" ? "#13213a" : "#f8fbff";
  return (
    <group position={[0, -0.45, 0]}>
      <mesh position={[0, -0.12, 0]}>
        <boxGeometry args={[w, 0.16, d]} />
        <meshBasicMaterial color={plat} transparent opacity={0.92} />
      </mesh>
      <lineSegments position={[0, -0.03, 0]}>
        <edgesGeometry args={[new THREE.BoxGeometry(w, 0.001, d)]} />
        <lineBasicMaterial color={edge} transparent opacity={0.5} />
      </lineSegments>
      {islands.map((i) => (
        <group key={i.label} position={[i.x, 0, i.z]}>
          <mesh>
            <cylinderGeometry args={[i.r, i.r * 1.04, 0.1, 64]} />
            <meshBasicMaterial color={isl} />
          </mesh>
          <mesh position={[0, 0.052, 0]} rotation={[-Math.PI / 2, 0, 0]}>
            <ringGeometry args={[i.r * 0.995, i.r * 1.02, 96]} />
            <meshBasicMaterial color={edge} transparent opacity={0.7} toneMapped={false} />
          </mesh>
          <Html position={[0, 0.1, -i.r - 0.35]} center distanceFactor={scale} zIndexRange={[9, 0]} style={{ pointerEvents: "none" }}>
            <div className="m3-island" aria-hidden="true"><b>{i.label}</b><span>{i.sub}</span></div>
          </Html>
        </group>
      ))}
      {label && (
        <Html position={[0, 0, -d / 2 - 0.3]} center distanceFactor={scale} zIndexRange={[9, 0]} style={{ pointerEvents: "none" }}>
          <div className="m3-platform" aria-hidden="true">{label}</div>
        </Html>
      )}
    </group>
  );
}

function Scene(p: MeshSceneProps & { budget: number; bloom: boolean; tier: Tier }) {
  const { size } = useThree();
  const aspect = size.width / Math.max(1, size.height);
  const { pos, live } = useLive(p, aspect < 0.8);
  const nodes = p.topology.nodes;
  const present = useMemo(() => (p.edgesKnown === false ? new Set(nodes)
    : new Set(p.edges.filter((e) => e.request_rate > 0).flatMap((e) => [e.source, e.destination]))), [p.edges, p.edgesKnown, nodes]);
  const colors = useMemo(() => nodes.map((n) => (!present.has(n) ? PALETTE[p.theme].idle : p.risk ? (p.risk[n] === undefined ? PALETTE[p.theme].neutral : riskColor(p.risk[n], p.theme)) : PALETTE[p.theme].cool)), [nodes, present, p.risk, p.theme]);
  const dimSet = useMemo(() => new Set(p.dimmed ?? []), [p.dimmed]);
  const dim = useMemo(() => nodes.map((n) => dimSet.has(n)), [nodes, dimSet]);
  // camera distance that keeps the whole layout (plus a margin for labels) inside both the width and the height
  const fitDist = useMemo(() => {
    const qs = Object.values(pos);
    let hw = Math.max(1, ...qs.map((q) => Math.abs(q.x) + Math.abs(q.z) * 0.5)) + 1.4;
    let hh = Math.max(1, ...qs.map((q) => Math.abs(q.y))) + 1.35;
    if (p.islands?.length) {                       // seen from above: frame the islands (x) and their depth (z)
      hw = (Math.max(...p.islands.map((i) => Math.abs(i.x) + i.r)) + 1.2) * 1.45;
      hh = Math.max(...p.islands.map((i) => i.r)) * 0.9 + 1.2;
    }
    const tan = Math.tan((40 / 2) * Math.PI / 180);
    return Math.max(9, Math.min(60, Math.max(hh / tan, hw / (tan * aspect)) * 1.05));
  }, [pos, aspect, p.islands]);
  const focusPos = useMemo(() => (p.focus && pos[p.focus] ? new THREE.Vector3(pos[p.focus].x, pos[p.focus].y, pos[p.focus].z) : null), [p.focus, pos]);
  const focusColor = p.focus ? colors[nodes.indexOf(p.focus)] ?? PALETTE[p.theme].crit : PALETTE[p.theme].crit;
  return (
    <>
      <Edges live={live} theme={p.theme} />
      <Particles live={live} budget={p.budget} theme={p.theme} />
      <Nodes nodes={nodes} pos={pos} colors={colors} dim={dim} theme={p.theme} />
      {p.labels !== false && <Labels nodes={nodes} pos={pos} risk={p.risk} riskLabel={p.riskLabel ?? "risk"} dim={dim} present={present} scale={Math.min(18, fitDist) * (p.view === "above" ? 0.5 : 0.95)} label={p.nodeLabel} />}
      {p.labels !== false && p.edgeLabel && <EdgeLabels live={live} edgeLabel={p.edgeLabel} scale={Math.min(18, fitDist) * (p.view === "above" ? 0.5 : 0.95)} />}
      {p.islands && <Islands islands={p.islands} label={p.platformLabel} theme={p.theme} scale={Math.min(18, fitDist) * 0.5} />}
      {focusPos && <Pulse at={focusPos} color={focusColor} />}
      <CameraRig target={focusPos} autoRotate={p.autoRotate ?? true} controls={p.controls ?? "full"} fitDist={fitDist} above={p.view === "above"} />
      {p.onFps && <FpsProbe onFps={p.onFps} />}
      {import.meta.env.DEV && <DevHandle />}
      {p.theme === "dark" && p.bloom && (
        <EffectComposer multisampling={0} enableNormalPass={false}>
          <Bloom mipmapBlur levels={p.tier === 2 ? 6 : 4} resolutionScale={p.tier === 2 ? 0.5 : 0.35} intensity={0.75} luminanceThreshold={0.7} luminanceSmoothing={0.2} radius={0.7} />
          <ChromaticAberration offset={CA_OFFSET} radialModulation={false} modulationOffset={0} blendFunction={p.tier === 2 ? BlendFunction.NORMAL : BlendFunction.SKIP} />
          <Vignette eskil={false} offset={0.25} darkness={0.55} />
        </EffectComposer>
      )}
    </>
  );
}

/** Quality tiers, stepped by drei's PerformanceMonitor: 2 = DPR up to 1.5, full bloom, aberration, 520 particles;
 *  1 = DPR 1.25, cheaper bloom, 360 particles; 0 = DPR 1, no post-processing, 220 particles. */
type Tier = 0 | 1 | 2;
const TIER = [{ dpr: 1, budget: 220 }, { dpr: 1.25, budget: 360 }, { dpr: 1.5, budget: 520 }] as const;

export default function MeshScene(p: MeshSceneProps) {
  const [tier, setTier] = useState<Tier>(2);
  const t = TIER[tier];
  return (
    <Canvas
      className="m3-canvas"
      dpr={Math.min(t.dpr, window.devicePixelRatio || 1)}
      gl={{ antialias: true, alpha: true, powerPreference: "high-performance" }}
      camera={{ position: [0, 0.85, 16], fov: 40, near: 0.1, far: 100 }}
      aria-hidden="true"
    >
      <PerformanceMonitor
        bounds={() => [52, 58]} flipflops={4}
        onDecline={() => setTier((x) => Math.max(0, x - 1) as Tier)}
        onIncline={() => setTier((x) => Math.min(2, x + 1) as Tier)}
        onFallback={() => setTier(0)}
      />
      <Scene {...p} budget={t.budget} bloom={tier > 0} tier={tier} />
    </Canvas>
  );
}
