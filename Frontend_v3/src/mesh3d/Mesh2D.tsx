/** Static 2D twin of the 3D mesh (no WebGL, or prefers-reduced-motion): same layout, same colour mapping, numbers as text. */
import { layout } from "../fleet";
import { useTheme } from "../theme";
import type { MeshSceneProps } from "./MeshScene";
import { ERR_SHOW, PALETTE, RGB, errorShare, latencyColor, rateToWidth, riskColor } from "./visual";

const css = (c: RGB) => `rgb(${c.map((x) => Math.round(x * 255)).join(" ")})`;
const W = 178, H = 56, GX = 68, GY = 24, PAD = 16;

export default function Mesh2D(p: Omit<MeshSceneProps, "theme">) {
  const theme = useTheme();
  const { nodes, edges: topo } = p.topology;
  const { level, row, columns, rows } = layout(nodes, topo);
  const pos = (n: string) => ({ x: PAD + level[n] * (W + GX), y: PAD + row[n] * (H + GY) });
  const width = PAD * 2 + columns * W + (columns - 1) * GX, height = PAD * 2 + rows * H + (rows - 1) * GY;
  const known = p.edgesKnown !== false;
  const byKey = known ? Object.fromEntries(p.edges.map((e) => [`${e.source}>${e.destination}`, e])) : {};
  const present = known ? new Set(p.edges.filter((e) => e.request_rate > 0).flatMap((e) => [e.source, e.destination])) : new Set(nodes);
  const dim = new Set(p.dimmed ?? []);
  return (
    <div className="m2">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-hidden="true" style={{ width: "100%", height: "auto", maxHeight: "100%" }}>
        {topo.map((t) => {
          const e = byKey[`${t.source}>${t.destination}`], a = pos(t.source), b = pos(t.destination);
          if (!(t.source in level) || !(t.destination in level)) return null;
          const k = `${t.source}>${t.destination}`, rate = e?.request_rate ?? 0;
          const c = known ? latencyColor(e?.latency_p95 ?? 0, p.refs?.[k] ?? 0, rate, theme) : PALETTE[theme].neutral;
          const x1 = a.x + W, y1 = a.y + H / 2, x2 = b.x, y2 = b.y + H / 2, mx = (x1 + x2) / 2;
          const failing = e && errorShare(e) >= ERR_SHOW;
          const lbl = p.edgeLabel?.[k]?.text ?? (e && rate > 0 ? `${Math.round(e.latency_p95)} ms` : "");
          return (
            <g key={k} opacity={dim.has(t.source) || dim.has(t.destination) ? 0.4 : 1}>
              <title>{e ? `${t.source} → ${t.destination}: p95 ${e.latency_p95} ms, ${rate} req/s${failing ? `, ${(errorShare(e) * 100).toFixed(0)}% failed` : ""}` : known ? `${t.source} → ${t.destination}: no traffic in this snapshot` : `${t.source} → ${t.destination}: not received for this moment`}</title>
              <path d={`M${x1} ${y1}C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`} fill="none" stroke={failing ? css(PALETTE[theme].crit) : css(c)}
                strokeWidth={Math.max(1.6, rateToWidth(rate) * 40)} strokeDasharray={rate > 0 || !known ? undefined : "4 4"} opacity={known ? (rate > 0 ? 1 : 0.72) : 0.5} />
              {lbl && <text x={mx} y={(y1 + y2) / 2 - 5} textAnchor="middle" className="m2-edge">{lbl}</text>}
            </g>
          );
        })}
        {nodes.map((n) => {
          const { x, y } = pos(n);
          const r = p.risk?.[n];
          const c = !present.has(n) ? PALETTE[theme].idle : p.risk ? (r === undefined ? PALETTE[theme].neutral : riskColor(r, theme)) : PALETTE[theme].cool;
          return (
            <g key={n} opacity={dim.has(n) ? 0.4 : 1}>
              <rect x={x} y={y} width={W} height={H} rx="12" className="m2-node" style={{ stroke: css(c), strokeWidth: p.focus === n ? 3 : 1.5 }} />
              <circle cx={x + 14} cy={y + 18} r="5" fill={css(c)} />
              <text x={x + 26} y={y + 22} className="m2-title">{(p.nodeLabel?.[n] ?? n).length > 22 ? (p.nodeLabel?.[n] ?? n).slice(0, 21) + "…" : (p.nodeLabel?.[n] ?? n)}</text>
              <text x={x + 14} y={y + 42} className="m2-sub">{!present.has(n) ? "no traffic in snapshot" : r !== undefined ? `${p.riskLabel ?? "risk"} ${r.toFixed(2)}` : p.focus === n ? "named by the controller" : ""}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
