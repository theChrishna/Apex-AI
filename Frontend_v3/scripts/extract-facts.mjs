// Reads the result files that the API does not expose (it only passes markdown tables through) and writes
// src/generated/facts.json for the Home page. Read-only on everything outside Frontend_v3. A fact that cannot be
// parsed is written as null and the page says it is unavailable; nothing is filled in by hand.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const warn = (msg) => console.warn(`extract-facts: ${msg}`);
const read = (rel) => {
  const p = join(root, rel);
  if (!existsSync(p)) { warn(`${rel} not found`); return null; }
  return readFileSync(p, "utf8");
};
const cells = (line) => line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
const secs = (hms) => { const [h, m, s] = hms.split(":").map(Number); return h * 3600 + m * 60 + s; };

function shadow() {
  const file = "shadow_run/results_shadow.md";
  const text = read(file);
  if (!text) return null;
  const lines = text.split("\n");

  const start = lines.findIndex((l) => l.startsWith("## Fault windows"));
  const rows = [];
  let header = null;
  for (const l of lines.slice(start + 1)) {
    if (l.startsWith("## ")) break;
    if (!l.startsWith("|")) continue;
    const c = cells(l);
    if (!header) header = c;
    else if (!c.every((x) => /^:?-{2,}:?$/.test(x))) rows.push(Object.fromEntries(header.map((h, i) => [h, c[i]])));
  }
  const scorers = {};
  for (const r of rows) {
    const s = (scorers[r.scorer] ??= { faults: new Set(), correct: new Set() });
    s.faults.add(r.fault);
    if (r.correct === "yes") s.correct.add(r.fault);
  }
  const perScorer = Object.fromEntries(Object.entries(scorers).map(([k, v]) => [k, { faults: v.faults.size, correct: v.correct.size }]));

  const soak = text.match(/Soak (\d\d:\d\d:\d\d)-(\d\d:\d\d:\d\d)/);
  const soakMinutes = soak ? (secs(soak[2]) - secs(soak[1])) / 60 : null;
  const falseEv = {};
  for (const m of text.matchAll(/\*\*(\w+)\*\*: soak false events (\d+); rest-period false events (\d+); decision events inside a (\d+) s decay (\d+)/g)) {
    falseEv[m[1]] = { soak: Number(m[2]), rest: Number(m[3]), decaySeconds: Number(m[4]), decayEvents: Number(m[5]) };
  }
  if (!Object.keys(perScorer).length || !Object.keys(falseEv).length || soakMinutes === null) { warn(`could not parse ${file}`); return null; }
  return { file, perScorer, soakMinutes, falseEvents: falseEv };
}

function live() {
  const dir = join(root, "live_demo");
  if (!existsSync(dir)) { warn("live_demo/ not found"); return null; }
  const runs = readdirSync(dir).filter((f) => /^result_[A-Z]_.*\.json$/.test(f)).sort().map((f) => {
    const j = JSON.parse(readFileSync(join(dir, f), "utf8"));
    return { file: `live_demo/${f}`, scenario: j.scenario, scorer: j.scorer, culprit: j.reroute_culprit, detectS: j.detect_s_after_fault, scoredViaFallback: j.scored_via_fallback, firstSource: j.first_scored?.source ?? null };
  });
  if (!runs.length || runs.some((r) => typeof r.detectS !== "number")) { warn("could not parse live_demo/result_*.json"); return null; }
  return runs;
}

function namespace() {
  const m = read("meshheal_controlplane/controlplane/config.py")?.match(/namespace:\s*str\s*=\s*"([^"]+)"/);
  if (!m) warn("namespace not found in config.py");
  return m ? { value: m[1], file: "meshheal_controlplane/controlplane/config.py" } : null;
}

/** Every scalar field of the controller's Config dataclass (value + the comment written next to it). */
function config() {
  const file = "meshheal_controlplane/controlplane/config.py";
  const text = read(file);
  if (!text) return null;
  const fields = {};
  for (const m of text.matchAll(/^ {4}(\w+): *(float|int|str|bool) *= *([^#\n]+?) *(?:# *(.*))?$/gm)) {
    const [, name, type, raw, comment] = m;
    const value = type === "str" ? (raw === "None" ? null : raw.replace(/^"|"$/g, "")) : type === "bool" ? raw === "True" : Number(raw);
    if (typeof value === "number" && Number.isNaN(value)) continue;
    fields[name] = { value, comment: comment ?? null };
  }
  if (!fields.act_threshold) { warn(`could not parse ${file}`); return null; }
  return { file, fields };
}

const factsOut = join(here, "..", "src", "generated", "facts.json");
const evalOut = join(here, "..", "src", "generated", "evaluation.json");

function mdTables(text) {
  const tables = [];
  let heading = "";
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("#")) {
      heading = line.replace(/^#+/, "").trim();
      cur = null;
    } else if (line.startsWith("|")) {
      const cellsList = line.trim().replace(/^\|+|\|+$/g, "").split("|").map((c) => c.trim());
      if (!cur) {
        cur = { heading, header: cellsList, rows: [] };
        tables.push(cur);
      } else if (cellsList.every((c) => /^:?-{2,}:?$/.test(c))) {
        continue;
      } else {
        cur.rows.push(cellsList);
      }
    } else {
      cur = null;
    }
  }
  return tables;
}

function evaluation() {
  const files = { loeo: "results_loeo.md", controls: "results_controls.md", shadow: "shadow_run/results_shadow.md", policy: "results_policy.md" };
  const out = {};
  for (const [k, rel] of Object.entries(files)) {
    const text = read(rel);
    out[k] = { file: rel, tables: text ? mdTables(text) : [], missing: !text };
  }
  return out;
}

const hasRepo = existsSync(join(root, "meshheal_controlplane", "controlplane", "config.py"));
if (!hasRepo && existsSync(factsOut) && existsSync(evalOut)) {
  console.log("extract-facts: repo parent files absent; keeping existing src/generated/*.json");
} else {
  const facts = { generated: new Date().toISOString(), shadow: shadow(), live: live(), namespace: namespace(), config: config() };
  const evalData = evaluation();
  mkdirSync(join(here, "..", "src", "generated"), { recursive: true });
  writeFileSync(factsOut, JSON.stringify(facts, null, 2) + "\n");
  writeFileSync(evalOut, JSON.stringify(evalData, null, 2) + "\n");
  console.log("extract-facts: wrote src/generated/facts.json & evaluation.json", JSON.stringify({ shadow: !!facts.shadow, live: facts.live?.length ?? null, namespace: !!facts.namespace }));
}
