/** Typed view of recorded.json (written by scripts/extract_recorded.py from the repo's result files). */
import raw from "./recorded.json";
import type { EdgeIn } from "../mesh3d/visual";

export interface Source { file: string; sha256: string }
export interface RecSnapshot { ts: string; t_s: number; nodes: string[]; edges: EdgeIn[]; rule: Record<string, number>; in_lat: Record<string, number> }
export interface RecEvent {
  ts: string; t_s: number; event: string; top?: string; node?: string; culprit?: string; risk?: number; reason?: string; source?: string;
  dry_run?: boolean; virtual_service?: string; weights?: Record<string, number>; why?: string;
}
export interface Recording {
  app: string; namespace: string; what: string;
  topology: { nodes: string[]; edges: { source: string; destination: string }[] };
  reference: { what: string; edges: Record<string, number> };
  snapshots: RecSnapshot[]; events: RecEvent[]; sources: Source[];
}
export interface BoutiqueStory extends Recording {
  fault: { node: string; type: string; delay_ms: number; start: string; end: string; duration_s: number };
  controller: string;
}
export interface BookinfoReroute extends Recording {
  result: Record<string, string | number | null>;
  versions: { reviews: string[]; note: string };
  weights_note: string;
}

const rec = raw as unknown as { generated_by: string; boutique_story: BoutiqueStory; bookinfo_reroute: BookinfoReroute };
export const boutiqueStory = rec.boutique_story;
export const bookinfoReroute = rec.bookinfo_reroute;
export const generatedBy = rec.generated_by;
