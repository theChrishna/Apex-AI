/** Every snapshot the app receives, kept for the whole visit (not only while Overview is open), so a replay on
 *  Overview has call data for moments the visitor spent on other pages. Fed by App's 2 s poll of /api/state. */
import { create } from "zustand";
import type { SnapshotView, State } from "./api";
import { isoMs } from "./api";
import { remember } from "./replay";

export const useHistory = create<{ h: Map<number, SnapshotView>; add: (s: State | null) => void; seed: (snaps: SnapshotView[]) => void }>((set, get) => ({
  h: new Map(),
  add: (s) => { const next = remember(get().h, s); if (next !== get().h) set({ h: next }); },
  seed: (snaps) => {
    const cur = get().h;
    if (snaps.every((s) => cur.has(isoMs(s.ts)))) return;
    const next = new Map(cur);
    for (const s of snaps) next.set(isoMs(s.ts), s);
    set({ h: next });
  },
}));
