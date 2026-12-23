import { arr, int, method, obj, opt, Server, SessionId, str, unknown } from "@earendil-works/pi-roam/v1";
import { statsPlugin } from "./plugin.ts";

export const StatsApp = statsPlugin.app("app");

export const StatsSink = statsPlugin.remote("sink", {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    ingest: method(obj({ cursor: int({ min: 0 }), entries: arr(unknown()), tasks: arr(unknown()) }), int({ min: 0 })),
  },
});

export const StatsData = statsPlugin.remote("data", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    timeline: method(obj({ window: str(), model: str() }), unknown()),
    inspect: method(obj({ conversation: int({ min: 1 }), scope: opt(str()), window: str(), runStart: opt(int({ min: 0 })) }), unknown()),
    breakdown: method(obj({ conversation: int({ min: 1 }), scope: opt(str()), window: str(), runStart: opt(int({ min: 0 })) }), unknown()),
    refreshPricing: method(obj({}), unknown()),
  },
});
