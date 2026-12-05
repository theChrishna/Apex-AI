/** Presenter tour state (tiny, always loaded). The tour itself (steps, captions, driver) is lazy-loaded in tour/Tour.tsx. */
import { create } from "zustand";

export interface TourState {
  active: boolean; step: number; paused: boolean; count: number;
  start: () => void; stop: () => void; next: () => void; prev: () => void; togglePause: () => void; setCount: (n: number) => void;
}

export const useTour = create<TourState>((set, get) => ({
  active: false, step: 0, paused: false, count: 1,
  start: () => set({ active: true, step: 0, paused: false }),
  stop: () => set({ active: false, paused: false }),
  next: () => { const { step, count } = get(); if (step < count - 1) set({ step: step + 1 }); else set({ paused: true }); },
  prev: () => set({ step: Math.max(0, get().step - 1) }),
  togglePause: () => set({ paused: !get().paused }),
  setCount: (n) => set({ count: n }),
}));

/** Home registers its Lenis instance here so the tour can scroll smoothly through the story. */
export const smooth: { lenis: null | { scrollTo: (target: number, opts?: { duration?: number; immediate?: boolean }) => void } } = { lenis: null };
