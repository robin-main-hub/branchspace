import { create } from "zustand";

type CanvasFilterState = {
  open: boolean;
  statusIds: readonly string[];
  tags: readonly string[];
  onlyOpenTasks: boolean;
  showRelevanceOverlay: boolean;
  setOpen: (open: boolean) => void;
  toggleOpen: () => void;
  toggleStatus: (statusId: string) => void;
  toggleTag: (tag: string) => void;
  toggleOpenTasks: () => void;
  pruneStatuses: (validIds: readonly string[]) => void;
  clear: () => void;
  toggleRelevanceOverlay: () => void;
  setShowRelevanceOverlay: (show: boolean) => void;
};

export const useCanvasFilterStore = create<CanvasFilterState>()((set) => ({
  open: false,
  statusIds: [],
  tags: [],
  onlyOpenTasks: false,
  showRelevanceOverlay: false,
  setOpen: (open) => set({ open }),
  toggleOpen: () => set((state) => ({ open: !state.open })),
  toggleStatus: (statusId) =>
    set((state) => ({
      statusIds: state.statusIds.includes(statusId)
        ? state.statusIds.filter((id) => id !== statusId)
        : [...state.statusIds, statusId],
    })),
  toggleTag: (tag) =>
    set((state) => ({
      tags: state.tags.includes(tag) ? state.tags.filter((item) => item !== tag) : [...state.tags, tag],
    })),
  toggleOpenTasks: () => set((state) => ({ onlyOpenTasks: !state.onlyOpenTasks })),
  pruneStatuses: (validIds) =>
    set((state) => ({
      statusIds: state.statusIds.filter((id) => validIds.includes(id)),
    })),
  clear: () => set({ statusIds: [], tags: [], onlyOpenTasks: false }),
  toggleRelevanceOverlay: () => set((state) => ({ showRelevanceOverlay: !state.showRelevanceOverlay })),
  setShowRelevanceOverlay: (show) => set({ showRelevanceOverlay: show }),
}));
