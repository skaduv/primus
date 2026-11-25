import type { UsageCallsPage, UsageHeatmapData, UsageRange } from "@primus/protocol";
import { create } from "zustand";
import { getPlatform } from "@/lib/platform";
import type { HeatmapViewMode } from "./heatmap-engine";

interface UsageStoreState {
  range: UsageRange;
  viewMode: HeatmapViewMode;
  selectedDate: string;
  data: UsageHeatmapData | null;
  calls: UsageCallsPage | null;
  heatmapLoading: boolean;
  callsLoading: boolean;
  heatmapError: boolean;
  callsError: boolean;
  setRange: (range: UsageRange) => Promise<void>;
  setViewMode: (mode: HeatmapViewMode) => void;
  setSelectedDate: (date: string) => Promise<void>;
  loadHeatmap: (page?: number) => Promise<void>;
  loadCalls: (page?: number) => Promise<void>;
  loadAll: () => Promise<void>;
}

const initialState = {
  range: "month",
  viewMode: "3d",
  selectedDate: "",
  data: null,
  calls: null,
  heatmapLoading: false,
  callsLoading: false,
  heatmapError: false,
  callsError: false,
} as const;

// 热力图和列表各自防止旧请求覆盖，切换日期或明细页不打断总览请求。
let heatmapRequestId = 0;
let callsRequestId = 0;

function currentTzOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

export const useUsageStore = create<UsageStoreState>((set, get) => ({
  ...initialState,

  setViewMode: (viewMode) => set({ viewMode }),

  setSelectedDate: async (selectedDate) => {
    if (get().selectedDate === selectedDate) return;
    set({ selectedDate, calls: null });
    await get().loadCalls(0);
  },

  setRange: async (range) => {
    if (get().range === range) return;
    set({ range, selectedDate: "", calls: null });
    await Promise.all([get().loadHeatmap(0), get().loadCalls(0)]);
  },

  loadHeatmap: async (page = get().data?.page ?? 0) => {
    const requestId = ++heatmapRequestId;
    const { range } = get();
    set({ heatmapLoading: true, heatmapError: false });
    try {
      const platform = await getPlatform();
      const data = await platform.usageHeatmap({
        range,
        page,
        tzOffsetMinutes: currentTzOffsetMinutes(),
      });
      if (requestId === heatmapRequestId) set({ data, heatmapLoading: false });
    } catch {
      if (requestId === heatmapRequestId) set({ heatmapLoading: false, heatmapError: true });
    }
  },

  loadCalls: async (page = get().calls?.page ?? 0) => {
    const requestId = ++callsRequestId;
    const { range, selectedDate } = get();
    set({ callsLoading: true, callsError: false });
    try {
      const platform = await getPlatform();
      const calls = await platform.usageStats({
        range,
        page,
        tzOffsetMinutes: currentTzOffsetMinutes(),
        ...(selectedDate ? { date: selectedDate } : {}),
      });
      if (requestId === callsRequestId) set({ calls, callsLoading: false });
    } catch {
      if (requestId === callsRequestId) set({ callsLoading: false, callsError: true });
    }
  },

  loadAll: async () => {
    await Promise.all([get().loadHeatmap(), get().loadCalls()]);
  },
}));

export function resetUsageStoreForTesting(): void {
  heatmapRequestId += 1;
  callsRequestId += 1;
  useUsageStore.setState(initialState);
}
