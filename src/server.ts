import { join } from "node:path";
import { allow, arr, constant, defineFacet, deny, int, json, method, obj, opt, query, type PiRoamPrincipal, type WorkspaceId, SessionId, str, unknown, Workspace } from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { computeBranchBreakdown, type AccountantConversationInput } from "./accountant.ts";
import { StatsData, StatsSink } from "./contract.ts";
import { countCatalogModels, PricingService, type HostModelDescriptor } from "./pricing.ts";
import type { BranchBreakdownResult, BreakdownScope, WindowName } from "./refs.ts";
import { StatsIndex, type ConversationMeta } from "./store.ts";
import { statsPlugin } from "./plugin.ts";

const Entries = statsPlugin.table("entries", {
  version: 1,
  columns: {
    session: SessionId,
    entryId: int(),
    conversation: str(),
    timestamp: int(),
    value: json(unknown(), { version: 1 }),
  },
  key: ["session", "entryId"],
  indexes: { by_time: ["timestamp", "session", "entryId"], by_conversation: ["session", "conversation", "entryId"] },
});

const Tasks = statsPlugin.table("tasks", {
  version: 1,
  columns: {
    session: SessionId,
    taskId: int(),
    conversation: str(),
    kind: str(),
    status: str(),
    startedAt: int(),
    endedAt: int(),
    value: json(unknown(), { version: 1 }),
  },
  key: ["session", "taskId"],
});

const Store = statsPlugin.local("store", {
  version: 1,
  params: {},
  members: {
    ingest: method(obj({ session: SessionId, entries: arr(unknown()), tasks: arr(unknown()) }), int({ min: 0 })),
    timeline: method(obj({ window: str(), model: str() }), unknown()),
    inspect: method(obj({ conversation: int({ min: 1 }), scope: opt(str()), window: str(), runStart: opt(int({ min: 0 })) }), unknown()),
    breakdown: method(obj({ conversation: int({ min: 1 }), scope: opt(str()), window: str(), runStart: opt(int({ min: 0 })) }), unknown()),
    refreshPricing: method(obj({}), unknown()),
  },
});

type AnyRecord = Record<string, any>;
type RawRow = { session: string; entryId: number; conversation: string; timestamp: number; value: unknown };
type RawTaskRow = { session: string; taskId: number; conversation: string; kind: string; status: string; startedAt: number; endedAt: number; value: unknown };

export default defineFacet((host) => {
  host.serve(Store, (_params, self) => {
    const table = self.table(Entries);
    const tasksTable = self.table(Tasks);
    const runtime = self.registry(ServerRuntime);
    const pricing = new PricingService(join(runtime.value.dataDir, "server", "stats-models-dev.json"));
    const load = (ctx: AnyRecord) => loadState(self, table, tasksTable, ctx);
    return {
      ingest: async ({ session, entries, tasks }, ctx) => self.tx(async (tx) => {
        let count = 0;
        for (const raw of entries) {
          const value = asRecord(raw);
          const entryId = numberOf(value.id);
          if (entryId <= 0) continue;
          if (value.kind === "pi.generation" || value.kind === "pi.tool") continue;
          tx.put(table, { session, entryId, conversation: String(value.conversationId ?? "1"), timestamp: timestampOf(value), value: raw });
          count++;
        }
        for (const raw of tasks) {
          const value = asRecord(raw);
          const taskId = numberOf(value.id);
          if (taskId <= 0) continue;
          const state = asRecord(value.state);
          tx.put(tasksTable, {
            session,
            taskId,
            conversation: String(value.conversationId ?? "1"),
            kind: String(value.kind ?? ""),
            status: String(state.status ?? "terminal"),
            startedAt: numberOf(value.startedAt),
            endedAt: numberOf(value.endedAt),
            value: raw,
          });
          count++;
        }
        return count;
      }, ctx),
      timeline: async (args, ctx) => {
        const state = await load(ctx);
        void pricing.ensureFresh();
        const { catalog, source, updatedAt } = pricing.state;
        const window = parseWindow(args.window);
        return state.index.timeline({
          window,
          ...(args.model ? { modelFilter: args.model } : {}),
          now: Date.now(),
          conversations: state.meta,
          catalog,
          pricingSource: source,
          ...(updatedAt === undefined ? {} : { pricingUpdatedAt: updatedAt }),
          hostModels: [],
        });
      },
      inspect: async (args, ctx) => {
        const state = await load(ctx);
        const { catalog } = pricing.state;
        return state.index.inspect({
          conversation: args.conversation,
          ...(args.scope ? { scope: parseScope(args.scope) } : {}),
          window: parseWindow(args.window),
          ...(args.runStart ? { runStart: args.runStart } : {}),
          now: Date.now(),
          conversations: state.meta,
          catalog,
          hostModels: [],
        });
      },
      breakdown: async (args, ctx) => {
        const state = await load(ctx);
        const { catalog } = pricing.state;
        const window = parseWindow(args.window);
        const requestedScope = args.scope ? parseScope(args.scope) : undefined;
        const runStart = args.runStart || undefined;
        const now = Date.now();
        const subtreeIds = state.index.resolveSubtreeIds(args.conversation, state.meta);
        const descendantCount = Math.max(0, subtreeIds.length - 1);
        const hasDescendants = descendantCount > 0;
        const scope: BreakdownScope = runStart !== undefined ? "conversation" : requestedScope === "conversation" ? "conversation" : hasDescendants ? "branch" : "conversation";
        const targetIds = scope === "branch" ? subtreeIds : [args.conversation];
        const { since, until } = state.index.resolveWindowBounds(window, now);
        const rootMeta = state.index.conversationMetaSummary(args.conversation, since, until, state.meta);
        const inputs: AccountantConversationInput[] = targetIds.map((cid) => {
          const m = cid === args.conversation ? rootMeta : state.index.conversationMetaSummary(cid, since, until, state.meta);
          return {
            id: cid,
            title: m.title,
            role: m.role,
            running: m.running,
            primaryModel: m.primaryModel,
            entries: state.entriesByConv.get(cid) ?? [],
            toolMs: m.toolMs,
          };
        });
        const result: BranchBreakdownResult = computeBranchBreakdown(inputs, {
          rootConversationId: args.conversation,
          scope,
          hasDescendants,
          descendantCount,
          ...(rootMeta.parent === undefined ? {} : { parent: rootMeta.parent }),
          ...(rootMeta.parentFeature ? { parentFeature: rootMeta.parentFeature } : {}),
          title: rootMeta.title,
          ...(rootMeta.feature ? { feature: rootMeta.feature } : {}),
          primaryModel: rootMeta.primaryModel,
          providerLabel: rootMeta.providerLabel,
          subscription: rootMeta.subscription,
          running: inputs.some((input) => input.running),
          window,
          since,
          until,
          ...(runStart === undefined ? {} : { runStart }),
          overheadCost: 0,
          catalog,
          hostModels: [],
          turnSpan: (entry) => state.index.turnTimingForEntry(entry),
        });
        return result;
      },
      refreshPricing: async () => {
        await pricing.refresh();
        const { catalog, source, updatedAt } = pricing.state;
        return { pricingSource: source, ...(updatedAt === undefined ? {} : { updatedAt }), modelCount: countCatalogModels(catalog) };
      },
    };
  });

  host.serve(StatsSink, (_params, principal, _admitted, self) => {
    const store = self.get(Store, {});
    return { ingest: ({ entries, tasks }, ctx) => store.ingest({ session: principalSession(principal), entries, tasks }, ctx) };
  }, { admit: workerOnly });

  host.serve(StatsData, (_params, _principal, _admitted, self) => {
    const store = self.get(Store, {});
    return {
      timeline: (args, ctx) => store.timeline(args, ctx),
      inspect: (args, ctx) => store.inspect(args, ctx),
      breakdown: (args, ctx) => store.breakdown(args, ctx),
      refreshPricing: (_args, ctx) => store.refreshPricing({}, ctx),
    };
  }, { admit: personOnly });
});

function workerOnly(_params: object, principal: PiRoamPrincipal) {
  return constant(principal.kind === "worker" ? allow({}) : deny("stats: workers only"));
}

function personOnly(_params: object, principal: PiRoamPrincipal) {
  return constant(principal.kind === "person" ? allow({}) : deny("stats: people only"));
}

function principalSession(principal: PiRoamPrincipal): SessionId {
  if (principal.kind !== "worker") throw new Error("stats: worker required");
  return principal.session;
}

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === "object" ? value as AnyRecord : {};
}

function numberOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function timestampOf(value: AnyRecord): number {
  const model = Array.isArray(value.model) ? asRecord(value.model[0]) : value;
  return numberOf(model.timestamp) || numberOf(value.timestamp) || Date.now();
}

function parseWindow(value: unknown): WindowName {
  return value === "30m" || value === "2h" || value === "24h" || value === "all" ? value : "2h";
}

function parseScope(value: unknown): BreakdownScope | undefined {
  return value === "branch" || value === "conversation" ? value : undefined;
}

async function readWorkspace(ctx: AnyRecord, workspace: string) {
  try {
    const ref = await ctx.get(Workspace, { workspace: workspace as WorkspaceId });
    try {
      const info = ref.info.value;
      return { name: String(info?.name ?? ""), kind: String(info?.kind ?? ""), parent: info?.parent ? String(info.parent) : undefined };
    } finally {
      ref.release?.();
    }
  } catch {
    return undefined;
  }
}

async function sessionDisplay(ctx: AnyRecord, session: string): Promise<{ title: string; project: string }> {
  const own = await readWorkspace(ctx, session);
  let title = own?.name || session.slice(0, 8);
  let project = "Global";
  let parent = own?.parent;
  for (let depth = 0; depth < 8 && parent; depth++) {
    const info = await readWorkspace(ctx, parent);
    if (!info) break;
    if (info.kind === "pi.coding.project" || info.kind.endsWith(".project")) {
      project = info.name || project;
      break;
    }
    if (info.kind === "pi.things.pi") {
      project = "Global";
      break;
    }
    if (info.name) project = info.name;
    parent = info.parent;
  }
  return { title, project };
}

async function loadRows(self: AnyRecord, table: unknown, ctx: AnyRecord): Promise<RawRow[]> {
  return self.tx(async (tx: AnyRecord) => {
    const rows: RawRow[] = [];
    for await (const row of tx.rows(table, query(Entries))) {
      rows.push({
        session: String(row.session),
        entryId: Number(row.entryId),
        conversation: String(row.conversation ?? "1"),
        timestamp: Number(row.timestamp ?? 0),
        value: typeof row.value === "string" ? JSON.parse(row.value) : row.value,
      });
    }
    return rows;
  }, ctx);
}

async function loadTaskRows(self: AnyRecord, table: unknown, ctx: AnyRecord): Promise<RawTaskRow[]> {
  return self.tx(async (tx: AnyRecord) => {
    const rows: RawTaskRow[] = [];
    for await (const row of tx.rows(table, query(Tasks))) {
      rows.push({
        session: String(row.session),
        taskId: Number(row.taskId),
        conversation: String(row.conversation ?? "1"),
        kind: String(row.kind ?? ""),
        status: String(row.status ?? ""),
        startedAt: Number(row.startedAt ?? 0),
        endedAt: Number(row.endedAt ?? 0),
        value: typeof row.value === "string" ? JSON.parse(row.value) : row.value,
      });
    }
    return rows;
  }, ctx);
}

async function loadState(self: AnyRecord, table: unknown, tasksTable: unknown, ctx: AnyRecord) {
  const allEntries = await loadRows(self, table, ctx);
  const rows = allEntries.filter((row) => {
    const value = asRecord(row.value);
    return value.kind !== "pi.generation" && value.kind !== "pi.tool";
  });
  const tasks = await loadTaskRows(self, tasksTable, ctx);
  const keyRows = [...rows.map((row) => ({ session: row.session, conversation: row.conversation })), ...tasks.map((task) => ({ session: task.session, conversation: task.conversation }))];
  const keys = [...new Set(keyRows.map((row) => `${row.session}\u0000${row.conversation}`))].sort((a, b) => a.localeCompare(b));
  const convByKey = new Map<string, number>();
  keys.forEach((key, index) => convByKey.set(key, index + 1));
  const sessions = [...new Set([...rows.map((row) => row.session), ...tasks.map((task) => task.session)])];
  const names = new Map<string, { title: string; project: string }>();
  await Promise.all(sessions.map(async (session) => names.set(session, await sessionDisplay(ctx, session))));
  const meta: ConversationMeta[] = [];
  const rootBySession = new Map<string, number>();
  for (const key of keys) {
    const [session, conversation] = key.split("\u0000");
    const id = convByKey.get(key)!;
    const display = names.get(session) ?? { title: session.slice(0, 8), project: "Global" };
    if (conversation === "1") rootBySession.set(session, id);
    meta.push({
      id,
      session,
      project: display.project,
      title: conversation === "1" ? display.title : `#${conversation}`,
      ...(conversation !== "1" ? { label: "subagent" } : {}),
    });
  }
  for (const m of meta) {
    if (m.label === "subagent" && m.session) {
      const root = rootBySession.get(m.session);
      if (root !== undefined && root !== m.id) m.parentConversationId = root;
    }
  }
  const index = new StatsIndex();
  const entriesByConv = new Map<number, EntryRecord[]>();
  const idMap = new Map<string, Map<number, number>>();
  const originalIds = new Map<string, Set<number>>();
  for (const row of rows) {
    const value = asRecord(row.value);
    const id = numberOf(value.id) || row.entryId;
    if (!originalIds.has(row.session)) originalIds.set(row.session, new Set());
    originalIds.get(row.session)!.add(id);
  }
  for (const task of tasks) {
    const id = numberOf(asRecord(task.value).id) || task.taskId;
    if (!originalIds.has(task.session)) originalIds.set(task.session, new Set());
    originalIds.get(task.session)!.add(id);
  }
  let globalId = 0;
  for (const session of [...originalIds.keys()].sort((a, b) => a.localeCompare(b))) {
    const ids = [...originalIds.get(session)!].sort((a, b) => a - b);
    const map = new Map<number, number>();
    for (const id of ids) map.set(id, ++globalId);
    idMap.set(session, map);
  }
  for (const task of tasks) {
    const value = asRecord(task.value);
    const originalId = numberOf(value.id) || task.taskId;
    const id = idMap.get(task.session)?.get(originalId) ?? originalId;
    const convId = convByKey.get(`${task.session}\u0000${task.conversation}`) ?? 1;
    const rawInput = asRecord(value.input);
    const originalAssistant = typeof rawInput.assistant === "number" ? rawInput.assistant : undefined;
    const assistantEntryId = originalAssistant === undefined ? undefined : (idMap.get(task.session)?.get(originalAssistant) ?? originalAssistant);
    index.ingestTask({
      id,
      conversationId: convId,
      kind: task.kind,
      state: { status: task.status || String(asRecord(value.state).status ?? "terminal") },
      ...(task.startedAt > 0 ? { startedAt: task.startedAt } : {}),
      ...(task.endedAt > 0 ? { endedAt: task.endedAt } : {}),
      ...(assistantEntryId === undefined ? {} : { assistantEntryId }),
    } as unknown as any);
  }
  const sorted = [...rows].sort((a, b) => a.session.localeCompare(b.session) || a.entryId - b.entryId);
  for (const row of sorted) {
    const value = asRecord(row.value);
    const originalId = numberOf(value.id) || row.entryId;
    const map = idMap.get(row.session);
    const id = map?.get(originalId) ?? originalId;
    const byTask = typeof value.byTaskId === "number" ? map?.get(value.byTaskId) ?? value.byTaskId : undefined;
    const convId = convByKey.get(`${row.session}\u0000${row.conversation}`) ?? 1;
    const entry = { ...value, id, ...(byTask === undefined ? {} : { byTaskId: byTask }), conversationId: convId } as unknown as EntryRecord;
    const list = entriesByConv.get(convId);
    if (list) list.push(entry);
    else entriesByConv.set(convId, [entry]);
    index.ingestEntry(entry);
  }
  return { index, meta, entriesByConv };
}
