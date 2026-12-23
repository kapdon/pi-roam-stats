import { statsPlugin } from "./plugin.ts";

export const messages = statsPlugin.messages({
  en: {
    app: "Pi Roam Stats",
    title: "Pi Roam Stats",
    loading: "Loading statistics…",
    noData: "No model calls in this window.",
    refresh: "Refresh",
    window: "Window",
    calls: "Calls",
    sessions: "Sessions",
    tokens: "Tokens",
    cost: "Cost",
    cache: "Cache hit",
    latency: "Avg latency",
    timeline: "Timeline",
    models: "Models",
    inspect: "Inspect",
  },
});
