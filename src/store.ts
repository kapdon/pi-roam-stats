import type { CommitChange, ConversationId, ConversationRecord, EntryRecord, JsonObject, TaskRecord, UsageState, } from '@earendil-works/pi-durable';
import type { BreakdownScope, CostSource, InspectResult, ModelStat, PricingSource, PromptItem, StatsLane, StatsRun, StatsSummary, TimelineSnapshot, TurnStat, WindowName, } from './refs.ts';
import { calculateTurnCost, providerInfo, type HostModelDescriptor, type PriceCatalog, } from './pricing.ts';
export const RUN_QUIET_GAP_MS = 20000;
const MAX_PROMPT_TEXT = 12000;
const PROMPT_PREVIEW_CHARS = 180;
const MAX_INSPECT_TURNS = 200;
export const WINDOW_MS: Record<Exclude<WindowName, 'all'>, number> = {
    '30m': 30 * 60000,
    '2h': 2 * 60 * 60000,
    '24h': 24 * 60 * 60000,
};
export type ConversationMeta = {
    id: number;
    session?: string;
    project?: string;
    parentConversationId?: number;
    branchOf?: {
        conversationId: number;
        at: number;
    };
    forkOf?: {
        conversationId: number;
        at: number;
    };
    ownerTaskId?: number;
    label?: string;
    title?: string;
    busy?: boolean;
};
export type RawTurn = {
    entryId: number;
    conversationId: number;
    byTaskId?: number;
    timestamp: number;
    durationMs: number;
    thinkMs: number;
    provider: string;
    model: string;
    thinkingLevel?: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cacheWrite1h: number;
    reasoning: number;
    recordedCost: number;
    stopReason: string;
    errorMessage?: string;
    tools: string[];
};
export type RawTaskTiming = {
    id: number;
    conversationId: number;
    kind: 'pi.generation' | 'pi.tool';
    status: string;
    startedAt?: number;
    endedAt?: number;
    assistantEntryId?: number;
};
export type RawPrompt = PromptItem & {
    conversationId: number;
};
export type OverviewEntry = {
    feature?: string;
    runState?: string;
};
const num = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0;
const str = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;
function extractPromptText(entry: EntryRecord): RawPrompt | undefined {
    const kind = entry.kind;
    if (kind !== 'pi.user' && kind !== 'pi.harness.input' && kind !== 'subagents.instruction' && kind !== 'board.message') {
        return undefined;
    }
    let text = '';
    let sender: string | undefined;
    if (kind === 'pi.user' || kind === 'pi.harness.input') {
        const data = entry.data as Record<string, unknown> | undefined;
        const author = data?.author && typeof data.author === 'object' ? data.author as Record<string, unknown> : undefined;
        if (typeof author?.name === 'string')
            sender = author.name;
        const first = entry.model?.[0] as {
            content?: unknown;
        } | undefined;
        if (typeof first?.content === 'string') {
            text = first.content;
        }
        else if (Array.isArray(first?.content)) {
            text = first.content
                .map((block) => block && typeof block === 'object' && typeof (block as {
                text?: unknown;
            }).text === 'string'
                ? (block as {
                    text: string;
                }).text
                : '')
                .filter(Boolean)
                .join('\n');
        }
        if (!sender)
            sender = 'user';
        text = text.replace(/<sender\b[^>]*\/>/g, '').trim();
    }
    else if (kind === 'subagents.instruction') {
        const data = entry.data as Record<string, unknown> | undefined;
        if (typeof data?.body === 'string')
            text = data.body;
        if (typeof data?.sender === 'number')
            sender = `#${data.sender}`;
    }
    else if (kind === 'board.message') {
        const data = entry.data as Record<string, unknown> | undefined;
        if (typeof data?.text === 'string')
            text = data.text;
        if (typeof data?.from === 'number')
            sender = `#${data.from}`;
    }
    const trimmed = text.trim();
    if (!trimmed)
        return undefined;
    return {
        entryId: entry.id,
        conversationId: entry.conversationId,
        kind: kind === 'pi.harness.input' ? 'pi.user' : kind,
        ...(sender ? { sender } : {}),
        text: trimmed.length > MAX_PROMPT_TEXT ? `${trimmed.slice(0, MAX_PROMPT_TEXT - 1)}…` : trimmed,
    };
}
export function extractAssistantTurn(entry: EntryRecord): RawTurn | undefined {
    if (entry.kind !== 'pi.assistant')
        return undefined;
    const msg = entry.model?.[0] as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object')
        return undefined;
    const provider = str(msg.provider) ?? 'unknown';
    const model = str(msg.model) ?? 'unknown';
    const usage = (msg.usage && typeof msg.usage === 'object' ? msg.usage : {}) as Record<string, unknown>;
    const cost = (usage.cost && typeof usage.cost === 'object' ? usage.cost : {}) as Record<string, unknown>;
    const content = Array.isArray(msg.content) ? msg.content : [];
    let thinkMs = 0;
    let hasThinkingBlock = false;
    let thinkingChars = 0;
    let generatedChars = 0;
    const tools: string[] = [];
    for (const block of content) {
        if (!block || typeof block !== 'object')
            continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'thinking') {
            hasThinkingBlock = true;
            thinkMs += num(b.durationMs);
            const chars = typeof b.thinking === 'string' ? b.thinking.length : 0;
            thinkingChars += chars;
            generatedChars += chars;
        }
        else if (b.type === 'text') {
            generatedChars += typeof b.text === 'string' ? b.text.length : 0;
        }
        else if (b.type === 'toolCall') {
            generatedChars += (typeof b.name === 'string' ? b.name.length : 0) + JSON.stringify(b.arguments ?? {}).length;
        }
        if (b.type === 'toolCall' && typeof b.name === 'string')
            tools.push(b.name);
    }
    const timestamp = num(msg.timestamp);
    const durationMs = num(msg.durationMs);
    // Provider thinking blocks don't carry a duration in Pi Roam entries.
    // Prefer reported reasoning tokens; otherwise estimate from the thinking share of generated content.
    if (hasThinkingBlock && thinkMs === 0 && durationMs > 0) {
        const reasoning = num(usage.reasoning);
        const output = num(usage.output);
        let share = 0;
        if (output > 0 && reasoning > 0)
            share = reasoning / output;
        else if (generatedChars > 0 && thinkingChars > 0)
            share = thinkingChars / generatedChars;
        if (share > 0)
            thinkMs = Math.max(1, Math.min(durationMs, Math.round(durationMs * share)));
    }
    const stopReason = str(msg.stopReason) ?? 'stop';
    const errorMessage = str(msg.errorMessage);
    const thinkingLevel = str(msg.thinkingLevel) ?? str(msg.providerThinkingLevel);
    return {
        entryId: entry.id,
        conversationId: entry.conversationId,
        ...(entry.byTaskId === undefined ? {} : { byTaskId: entry.byTaskId }),
        timestamp,
        durationMs,
        thinkMs,
        provider,
        model,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        input: num(usage.input),
        output: num(usage.output),
        cacheRead: num(usage.cacheRead),
        cacheWrite: num(usage.cacheWrite),
        cacheWrite1h: num(usage.cacheWrite1h),
        reasoning: num(usage.reasoning),
        recordedCost: num(cost.total),
        stopReason,
        ...(errorMessage ? { errorMessage } : {}),
        tools,
    };
}
export function cacheHitPct(input: number, cacheRead: number, cacheWrite: number): number {
    const denom = input + cacheRead + cacheWrite;
    if (denom <= 0)
        return 0;
    return Math.round((cacheRead / denom) * 1000) / 10;
}
const previewText = (text: string): string => {
    const compact = text.replace(/\s+/g, ' ').trim();
    return compact.length > PROMPT_PREVIEW_CHARS
        ? `${compact.slice(0, PROMPT_PREVIEW_CHARS - 1)}…`
        : compact;
};
const GENERIC_LABELS = new Set([
    'agent',
    'coordinator',
    'worker',
    'scout',
    'reviewer',
    'designer',
    'watcher',
    'dream-pass',
    'side-chat',
    'lander',
]);
function displayTitleFor(convId: number, kind: 'standing' | 'branch' | 'child', meta: ConversationMeta | undefined, feature: string | undefined): string {
    if (kind === 'child' && meta?.label && !GENERIC_LABELS.has(meta.label))
        return meta.label;
    return meta?.title ?? meta?.label ?? feature ?? `#${convId}`;
}
export class StatsIndex {
    private readonly turnsByEntry = new Map<number, RawTurn>();
    private readonly turnsByConv = new Map<number, RawTurn[]>();
    private readonly promptsByEntry = new Map<number, RawPrompt>();
    private readonly promptsByConv = new Map<number, RawPrompt[]>();
    private readonly genTasks = new Map<number, RawTaskTiming>();
    private readonly toolTasks = new Map<number, RawTaskTiming>();
    private readonly toolTasksByConv = new Map<number, Map<number, RawTaskTiming>>();
    private readonly convRecords = new Map<number, ConversationRecord>();
    private readonly agentProfiles = new Map<number, string>();
    private readonly modelFamilies = new Map<number, string>();
    private readonly usageDocs = new Map<number, UsageState>();
    private readonly lastEntryIdByConv = new Map<number, number>();
    private overview: Record<string, OverviewEntry> = {};
    clear() {
        this.turnsByEntry.clear();
        this.turnsByConv.clear();
        this.promptsByEntry.clear();
        this.promptsByConv.clear();
        this.genTasks.clear();
        this.toolTasks.clear();
        this.toolTasksByConv.clear();
        this.convRecords.clear();
        this.agentProfiles.clear();
        this.modelFamilies.clear();
        this.usageDocs.clear();
        this.lastEntryIdByConv.clear();
        this.overview = {};
    }
    ingestConversation(record: ConversationRecord) {
        this.convRecords.set(record.id, record);
    }
    ingestEntry(entry: EntryRecord) {
        const prevMax = this.lastEntryIdByConv.get(entry.conversationId) ?? 0;
        if (entry.id > prevMax)
            this.lastEntryIdByConv.set(entry.conversationId, entry.id);
        const raw = entry as unknown as Record<string, unknown>;
        if (entry.kind === 'pi.generation' || entry.kind === 'pi.tool') {
            const state = raw.state && typeof raw.state === 'object' ? raw.state as Record<string, unknown> : {};
            this.ingestTask({
                id: entry.id,
                conversationId: entry.conversationId,
                kind: entry.kind,
                state: { status: typeof state.status === 'string' ? state.status : 'terminal' },
                ...(typeof raw.startedAt === 'number' ? { startedAt: raw.startedAt } : {}),
                ...(typeof raw.endedAt === 'number' ? { endedAt: raw.endedAt } : {}),
            } as unknown as TaskRecord<unknown, unknown, unknown>);
        }
        if (entry.kind === 'pi.tool-result') {
            const msg = Array.isArray(raw.model) ? raw.model[0] as Record<string, unknown> | undefined : undefined;
            const duration = num(msg?.durationMs);
            const at = num(msg?.timestamp);
            const taskId = typeof entry.byTaskId === 'number' ? entry.byTaskId : entry.id;
            const current = this.toolTasks.get(taskId);
            if (current?.endedAt === undefined && at > 0) {
                this.ingestTask({
                    id: taskId,
                    conversationId: entry.conversationId,
                    kind: 'pi.tool',
                    state: { status: 'terminal' },
                    startedAt: Math.max(0, at - duration),
                    endedAt: at,
                } as unknown as TaskRecord<unknown, unknown, unknown>);
            }
        }
        const turn = extractAssistantTurn(entry);
        if (turn) {
            if (this.turnsByEntry.has(turn.entryId))
                return;
            this.turnsByEntry.set(turn.entryId, turn);
            let list = this.turnsByConv.get(turn.conversationId);
            if (!list) {
                list = [];
                this.turnsByConv.set(turn.conversationId, list);
            }
            list.push(turn);
            if (list.length > 1 && list[list.length - 2].entryId > turn.entryId) {
                list.sort((a, b) => a.entryId - b.entryId);
            }
            return;
        }
        const prompt = extractPromptText(entry);
        if (prompt) {
            if (this.promptsByEntry.has(prompt.entryId))
                return;
            this.promptsByEntry.set(prompt.entryId, prompt);
            let list = this.promptsByConv.get(prompt.conversationId);
            if (!list) {
                list = [];
                this.promptsByConv.set(prompt.conversationId, list);
            }
            list.push(prompt);
            if (list.length > 1 && list[list.length - 2].entryId > prompt.entryId) {
                list.sort((a, b) => a.entryId - b.entryId);
            }
        }
    }
    ingestTask(task: TaskRecord<unknown, unknown, unknown>) {
        if (task.kind !== 'pi.generation' && task.kind !== 'pi.tool')
            return;
        const raw = task as unknown as Record<string, unknown>;
        const input = raw.input && typeof raw.input === 'object' ? raw.input as Record<string, unknown> : undefined;
        const assistantEntryId = typeof raw.assistantEntryId === 'number'
            ? raw.assistantEntryId
            : typeof input?.assistant === 'number' ? input.assistant : undefined;
        const timing: RawTaskTiming = {
            id: task.id,
            conversationId: task.conversationId,
            kind: task.kind,
            status: task.state.status,
            ...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }),
            ...(task.endedAt === undefined ? {} : { endedAt: task.endedAt }),
            ...(assistantEntryId === undefined ? {} : { assistantEntryId }),
        };
        if (task.kind === 'pi.generation') {
            this.genTasks.set(task.id, timing);
        }
        else {
            this.toolTasks.set(task.id, timing);
            let bucket = this.toolTasksByConv.get(task.conversationId);
            if (!bucket) {
                bucket = new Map();
                this.toolTasksByConv.set(task.conversationId, bucket);
            }
            bucket.set(task.id, timing);
        }
    }
    ingestDocument(kind: string, conversationId: number | undefined, value: JsonObject | null) {
        if (conversationId === undefined)
            return;
        if (kind === 'pi.agent-profile') {
            const def = value ? str((value as Record<string, unknown>).definition) : undefined;
            if (def)
                this.agentProfiles.set(conversationId, def);
            else
                this.agentProfiles.delete(conversationId);
        }
        else if (kind === 'models.family') {
            const name = value ? str((value as Record<string, unknown>).name) : undefined;
            if (name)
                this.modelFamilies.set(conversationId, name);
            else
                this.modelFamilies.delete(conversationId);
        }
        else if (kind === 'pi.usage') {
            if (value)
                this.usageDocs.set(conversationId, value as unknown as UsageState);
            else
                this.usageDocs.delete(conversationId);
        }
    }
    applyCommitChanges(changes: readonly CommitChange[]) {
        for (const change of changes) {
            if (change.type === 'conversation') {
                this.ingestConversation(change.value);
            }
            else if (change.type === 'entry') {
                this.ingestEntry(change.value);
            }
            else if (change.type === 'task') {
                this.ingestTask(change.value);
            }
            else if (change.type === 'document') {
                if (change.kind === 'change') {
                    this.ingestDocument(change.record.kind, change.conversationId, change.value);
                }
                else if (change.kind === 'retire') {
                    this.ingestDocument(change.record.kind, change.conversationId, null);
                }
            }
        }
    }
    private turnSpan(turn: RawTurn): {
        start: number;
        end: number;
        modelMs: number;
    } {
        const gt = turn.byTaskId !== undefined ? this.genTasks.get(turn.byTaskId) : undefined;
        const modelMs = turn.durationMs > 0
            ? turn.durationMs
            : gt?.startedAt !== undefined && gt.endedAt !== undefined
                ? Math.max(0, gt.endedAt - gt.startedAt)
                : 0;
        const end = gt?.endedAt !== undefined
            ? gt.endedAt
            : turn.timestamp > 0
                ? turn.timestamp
                : gt?.startedAt !== undefined
                    ? gt.startedAt + modelMs
                    : 0;
        const start = gt?.startedAt !== undefined
            ? gt.startedAt
            : end > 0
                ? Math.max(0, end - modelMs)
                : 0;
        return { start, end, modelMs };
    }
    private isConversationRunning(convId: number, meta?: ConversationMeta): boolean {
        if (meta?.busy)
            return true;
        for (const task of this.genTasks.values()) {
            if (task.conversationId === convId && task.status !== 'terminal')
                return true;
        }
        const tools = this.toolTasksByConv.get(convId);
        if (tools) {
            for (const task of tools.values()) {
                if (task.status !== 'terminal')
                    return true;
            }
        }
        return false;
    }
    private promptBefore(convId: number, entryId: number): RawPrompt | undefined {
        const prompts = this.promptsByConv.get(convId);
        if (!prompts || prompts.length === 0)
            return undefined;
        let chosen: RawPrompt | undefined;
        for (const p of prompts) {
            if (p.entryId <= entryId)
                chosen = p;
            else
                break;
        }
        return chosen;
    }
    private resolveParent(convId: number, metaById: Map<number, ConversationMeta>): {
        parent?: number;
        kind: 'standing' | 'branch' | 'child';
    } {
        const meta = metaById.get(convId);
        const rec = this.convRecords.get(convId);
        const owner = meta?.parentConversationId ?? rec?.owner?.conversationId;
        if (meta?.label === 'lander' || (meta?.label === 'agent' && owner === undefined)) {
            return { kind: 'standing' };
        }
        if (owner !== undefined && owner !== convId) {
            return { parent: owner, kind: 'child' };
        }
        if (meta?.label === 'side-chat') {
            const forkOf = meta?.forkOf?.conversationId ?? rec?.parent?.conversationId;
            if (forkOf !== undefined && forkOf !== convId && forkOf !== 1) {
                return { parent: forkOf, kind: 'child' };
            }
        }
        return { kind: 'branch' };
    }
    resolveWindowBounds(window: WindowName, now: number): {
        since: number;
        until: number;
    } {
        if (window === 'all') {
            let earliest = now;
            for (const turn of this.turnsByEntry.values()) {
                const { start } = this.turnSpan(turn);
                if (start > 0 && start < earliest)
                    earliest = start;
            }
            if (earliest >= now)
                earliest = now - WINDOW_MS['2h'];
            return { since: earliest, until: now };
        }
        const ms = WINDOW_MS[window];
        const since = Math.floor((now - ms) / 60000) * 60000;
        return { since, until: now };
    }
    private toolTimingInWindow(convId: number, since: number, until: number, runStart?: number, runEnd?: number): {
        count: number;
        ms: number;
    } {
        const tools = this.toolTasksByConv.get(convId);
        if (!tools)
            return { count: 0, ms: 0 };
        const lo = runStart ?? since;
        const hi = runEnd ?? until;
        let count = 0;
        let ms = 0;
        for (const t of tools.values()) {
            const start = t.startedAt ?? 0;
            const end = t.endedAt ?? (t.status !== 'terminal' ? until : 0);
            if (end === 0 || end < lo || start > hi)
                continue;
            count += 1;
            if (start > 0 && end > start)
                ms += end - start;
        }
        return { count, ms };
    }
    private computeExtensionOverhead(catalog: PriceCatalog | null, hostModels: readonly HostModelDescriptor[]): {
        input: number;
        output: number;
        cost: number;
    } {
        const assistantByModel = new Map<string, {
            input: number;
            output: number;
            cacheRead: number;
            cacheWrite: number;
        }>();
        for (const t of this.turnsByEntry.values()) {
            const key = `${t.provider}/${t.model}`;
            const cur = assistantByModel.get(key) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
            cur.input += t.input;
            cur.output += t.output;
            cur.cacheRead += t.cacheRead;
            cur.cacheWrite += t.cacheWrite;
            assistantByModel.set(key, cur);
        }
        const docByModel = new Map<string, {
            input: number;
            output: number;
            cacheRead: number;
            cacheWrite: number;
            recordedCost: number;
        }>();
        for (const usage of this.usageDocs.values()) {
            for (const [key, bucket] of Object.entries(usage?.models ?? {})) {
                const cur = docByModel.get(key) ?? {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    recordedCost: 0,
                };
                cur.input += num(bucket.input);
                cur.output += num(bucket.output);
                cur.cacheRead += num(bucket.cacheRead);
                cur.cacheWrite += num(bucket.cacheWrite);
                cur.recordedCost += num(bucket.cost?.total);
                docByModel.set(key, cur);
            }
        }
        let overheadInput = 0;
        let overheadOutput = 0;
        let overheadCost = 0;
        for (const [key, docTotals] of docByModel) {
            const a = assistantByModel.get(key) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
            const dIn = Math.max(0, docTotals.input - a.input);
            const dOut = Math.max(0, docTotals.output - a.output);
            const dCr = Math.max(0, docTotals.cacheRead - a.cacheRead);
            const dCw = Math.max(0, docTotals.cacheWrite - a.cacheWrite);
            if (dIn === 0 && dOut === 0 && dCr === 0 && dCw === 0)
                continue;
            overheadInput += dIn;
            overheadOutput += dOut;
            const slash = key.indexOf('/');
            const provider = slash >= 0 ? key.slice(0, slash) : 'unknown';
            const model = slash >= 0 ? key.slice(slash + 1) : key;
            const priced = calculateTurnCost(provider, model, { input: dIn, output: dOut, cacheRead: dCr, cacheWrite: dCw }, catalog, hostModels);
            overheadCost += priced.cost;
        }
        return { input: overheadInput, output: overheadOutput, cost: overheadCost };
    }
    timeline(options: {
        window: WindowName;
        modelFilter?: string;
        now: number;
        conversations: readonly ConversationMeta[];
        catalog: PriceCatalog | null;
        pricingSource: PricingSource;
        pricingUpdatedAt?: number;
        hostModels: readonly HostModelDescriptor[];
    }): TimelineSnapshot {
        const { window, modelFilter, now, conversations, catalog, pricingSource, pricingUpdatedAt, hostModels } = options;
        const { since, until } = this.resolveWindowBounds(window, now);
        const metaById = new Map<number, ConversationMeta>(conversations.map((c) => [c.id, c]));
        const modelBuckets = new Map<string, {
            key: string;
            provider: string;
            model: string;
            providerLabel: string;
            subscription: boolean;
            calls: number;
            input: number;
            cacheRead: number;
            cacheWrite: number;
            output: number;
            reasoning: number;
            modelMs: number;
            cost: number;
            costSource: CostSource;
        }>();
        const lanesMap = new Map<number, StatsLane>();
        let sumCalls = 0;
        let sumIn = 0;
        let sumCr = 0;
        let sumCw = 0;
        let sumOut = 0;
        let sumReas = 0;
        let sumModelMs = 0;
        let sumThinkMs = 0;
        let sumToolMs = 0;
        let sumCost = 0;
        for (const [convId, rawTurns] of this.turnsByConv) {
            const matched: Array<{
                turn: RawTurn;
                start: number;
                end: number;
                modelMs: number;
                cost: number;
                costSource: CostSource;
            }> = [];
            for (const turn of rawTurns) {
                const key = `${turn.provider}/${turn.model}`;
                if (modelFilter && key !== modelFilter)
                    continue;
                const span = this.turnSpan(turn);
                if (span.end < since || span.start > until)
                    continue;
                const priced = calculateTurnCost(turn.provider, turn.model, {
                    input: turn.input,
                    output: turn.output,
                    cacheRead: turn.cacheRead,
                    cacheWrite: turn.cacheWrite,
                    cacheWrite1h: turn.cacheWrite1h,
                    recordedCost: turn.recordedCost,
                }, catalog, hostModels);
                matched.push({ turn, ...span, cost: priced.cost, costSource: priced.source });
            }
            if (matched.length === 0)
                continue;
            matched.sort((a, b) => a.start - b.start || a.turn.entryId - b.turn.entryId);
            const runs: StatsRun[] = [];
            for (const item of matched) {
                const t = item.turn;
                const pInfo = providerInfo(t.provider);
                const prompt = this.promptBefore(convId, t.entryId);
                const prev = runs.at(-1);
                if (prev && item.start - prev.end <= RUN_QUIET_GAP_MS) {
                    prev.end = Math.max(prev.end, item.end);
                    prev.calls += 1;
                    if (t.stopReason === 'error' || t.errorMessage)
                        prev.errors += 1;
                    prev.input += t.input;
                    prev.cacheRead += t.cacheRead;
                    prev.cacheWrite += t.cacheWrite;
                    prev.output += t.output;
                    prev.reasoning += t.reasoning;
                    prev.modelMs += item.modelMs;
                    prev.thinkMs += t.thinkMs;
                    prev.cost += item.cost;
                }
                else {
                    runs.push({
                        start: item.start,
                        end: item.end,
                        calls: 1,
                        errors: t.stopReason === 'error' || t.errorMessage ? 1 : 0,
                        model: t.model,
                        provider: t.provider,
                        providerLabel: pInfo.providerLabel,
                        subscription: pInfo.subscription,
                        input: t.input,
                        cacheRead: t.cacheRead,
                        cacheWrite: t.cacheWrite,
                        output: t.output,
                        reasoning: t.reasoning,
                        modelMs: item.modelMs,
                        thinkMs: t.thinkMs,
                        cost: item.cost,
                        ...(prompt
                            ? { promptEntryId: prompt.entryId, promptPreview: previewText(prompt.text) }
                            : {}),
                    });
                }
            }
            const meta = metaById.get(convId);
            const running = this.isConversationRunning(convId, meta);
            const lastRun = runs.at(-1);
            if (lastRun && running && now - lastRun.end < RUN_QUIET_GAP_MS * 3) {
                lastRun.open = true;
                lastRun.end = Math.max(lastRun.end, now);
            }
            let laneIn = 0;
            let laneCr = 0;
            let laneCw = 0;
            let laneOut = 0;
            let laneReas = 0;
            let laneModelMs = 0;
            let laneThinkMs = 0;
            let laneCost = 0;
            const modelCounts = new Map<string, number>();
            for (const item of matched) {
                const t = item.turn;
                const key = `${t.provider}/${t.model}`;
                const pInfo = providerInfo(t.provider);
                laneIn += t.input;
                laneCr += t.cacheRead;
                laneCw += t.cacheWrite;
                laneOut += t.output;
                laneReas += t.reasoning;
                laneModelMs += item.modelMs;
                laneThinkMs += t.thinkMs;
                laneCost += item.cost;
                modelCounts.set(key, (modelCounts.get(key) ?? 0) + 1);
                const mb = modelBuckets.get(key);
                if (mb) {
                    mb.calls += 1;
                    mb.input += t.input;
                    mb.cacheRead += t.cacheRead;
                    mb.cacheWrite += t.cacheWrite;
                    mb.output += t.output;
                    mb.reasoning += t.reasoning;
                    mb.modelMs += item.modelMs;
                    mb.cost += item.cost;
                    if (mb.costSource === 'none' && item.costSource !== 'none')
                        mb.costSource = item.costSource;
                }
                else {
                    modelBuckets.set(key, {
                        key,
                        provider: t.provider,
                        model: t.model,
                        providerLabel: pInfo.providerLabel,
                        subscription: pInfo.subscription,
                        calls: 1,
                        input: t.input,
                        cacheRead: t.cacheRead,
                        cacheWrite: t.cacheWrite,
                        output: t.output,
                        reasoning: t.reasoning,
                        modelMs: item.modelMs,
                        cost: item.cost,
                        costSource: item.costSource,
                    });
                }
            }
            const sortedModels = [...modelCounts.entries()].sort((a, b) => b[1] - a[1]);
            const primaryKey = sortedModels[0][0];
            const slash = primaryKey.indexOf('/');
            const primaryProvider = primaryKey.slice(0, slash);
            const primaryModel = primaryKey.slice(slash + 1);
            const pInfo = providerInfo(primaryProvider);
            const toolTiming = this.toolTimingInWindow(convId, since, until);
            const { parent, kind } = this.resolveParent(convId, metaById);
            const feature = this.overview[String(convId)]?.feature;
            const title = displayTitleFor(convId, kind, meta, feature);
            lanesMap.set(convId, {
                conversation: convId,
                ...(meta?.session ? { session: meta.session } : {}),
                ...(meta?.project ? { project: meta.project } : {}),
                ...(parent === undefined ? {} : { parent }),
                title,
                ...(meta?.label ? { label: meta.label } : {}),
                ...(feature ? { feature } : {}),
                ...(this.agentProfiles.get(convId) ? { agent: this.agentProfiles.get(convId) } : {}),
                ...(this.modelFamilies.get(convId) ? { family: this.modelFamilies.get(convId) } : {}),
                kind,
                running,
                models: sortedModels.map(([k]) => k),
                primaryModel,
                provider: primaryProvider,
                providerLabel: pInfo.providerLabel,
                subscription: pInfo.subscription,
                calls: matched.length,
                tools: toolTiming.count,
                input: laneIn,
                cacheRead: laneCr,
                cacheWrite: laneCw,
                output: laneOut,
                reasoning: laneReas,
                cacheHitPct: cacheHitPct(laneIn, laneCr, laneCw),
                modelMs: laneModelMs,
                thinkMs: laneThinkMs,
                toolMs: toolTiming.ms,
                cost: laneCost,
                runs,
            });
            sumCalls += matched.length;
            sumIn += laneIn;
            sumCr += laneCr;
            sumCw += laneCw;
            sumOut += laneOut;
            sumReas += laneReas;
            sumModelMs += laneModelMs;
            sumThinkMs += laneThinkMs;
            sumToolMs += toolTiming.ms;
            sumCost += laneCost;
        }
        for (const lane of [...lanesMap.values()]) {
            let curParent = lane.parent;
            const visited = new Set<number>([lane.conversation]);
            while (curParent !== undefined && !visited.has(curParent)) {
                visited.add(curParent);
                if (lanesMap.has(curParent))
                    break;
                const meta = metaById.get(curParent);
                const { parent: grandParent, kind } = this.resolveParent(curParent, metaById);
                const feature = this.overview[String(curParent)]?.feature;
                const title = displayTitleFor(curParent, kind, meta, feature);
                const lastTurn = this.turnsByConv.get(curParent)?.at(-1);
                const prov = lastTurn?.provider ?? '';
                const pInfo = providerInfo(prov);
                lanesMap.set(curParent, {
                    conversation: curParent,
                    ...(meta?.session ? { session: meta.session } : {}),
                    ...(meta?.project ? { project: meta.project } : {}),
                    ...(grandParent === undefined ? {} : { parent: grandParent }),
                    title,
                    ...(meta?.label ? { label: meta.label } : {}),
                    ...(feature ? { feature } : {}),
                    ...(this.agentProfiles.get(curParent) ? { agent: this.agentProfiles.get(curParent) } : {}),
                    ...(this.modelFamilies.get(curParent) ? { family: this.modelFamilies.get(curParent) } : {}),
                    kind,
                    running: this.isConversationRunning(curParent, meta),
                    models: lastTurn ? [`${lastTurn.provider}/${lastTurn.model}`] : [],
                    primaryModel: lastTurn?.model ?? '',
                    provider: prov,
                    providerLabel: prov ? pInfo.providerLabel : '',
                    subscription: pInfo.subscription,
                    calls: 0,
                    tools: 0,
                    input: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    output: 0,
                    reasoning: 0,
                    cacheHitPct: 0,
                    modelMs: 0,
                    thinkMs: 0,
                    toolMs: 0,
                    cost: 0,
                    runs: [],
                });
                curParent = grandParent;
            }
        }
        const lanes = [...lanesMap.values()].sort((a, b) => {
            const aLast = a.runs.at(-1)?.end ?? 0;
            const bLast = b.runs.at(-1)?.end ?? 0;
            return (b.running ? 1 : 0) - (a.running ? 1 : 0) || bLast - aLast || b.conversation - a.conversation;
        });
        const models: ModelStat[] = [...modelBuckets.values()]
            .map((m) => ({
            ...m,
            cacheHitPct: cacheHitPct(m.input, m.cacheRead, m.cacheWrite),
            avgCallMs: m.calls > 0 ? Math.round(m.modelMs / m.calls) : 0,
        }))
            .sort((a, b) => b.cost - a.cost || b.calls - a.calls || a.key.localeCompare(b.key));
        const overhead = window === 'all' && !modelFilter
            ? this.computeExtensionOverhead(catalog, hostModels)
            : { input: 0, output: 0, cost: 0 };
        const summary: StatsSummary = {
            calls: sumCalls,
            conversations: [...lanesMap.values()].filter((l) => l.calls > 0).length,
            input: sumIn,
            cacheRead: sumCr,
            cacheWrite: sumCw,
            output: sumOut,
            reasoning: sumReas,
            totalTokens: sumIn + sumCr + sumCw + sumOut,
            cacheHitPct: cacheHitPct(sumIn, sumCr, sumCw),
            modelMs: sumModelMs,
            thinkMs: sumThinkMs,
            toolMs: sumToolMs,
            avgCallMs: sumCalls > 0 ? Math.round(sumModelMs / sumCalls) : 0,
            cost: sumCost,
            overheadCalls: 0,
            overheadInput: overhead.input,
            overheadOutput: overhead.output,
            overheadCost: overhead.cost,
        };
        return {
            now,
            since,
            until,
            window,
            pricingSource,
            ...(pricingUpdatedAt === undefined ? {} : { pricingUpdatedAt }),
            summary,
            models,
            lanes,
        };
    }
    resolveSubtreeIds(rootConversationId: number, conversations: readonly ConversationMeta[]): number[] {
        const metaById = new Map<number, ConversationMeta>(conversations.map((c) => [c.id, c]));
        const allIds = new Set<number>([
            rootConversationId,
            ...this.convRecords.keys(),
            ...this.turnsByConv.keys(),
            ...metaById.keys(),
        ]);
        const childrenOf = new Map<number, number[]>();
        for (const cid of allIds) {
            const { parent } = this.resolveParent(cid, metaById);
            if (parent !== undefined && parent !== cid) {
                const list = childrenOf.get(parent);
                if (list)
                    list.push(cid);
                else
                    childrenOf.set(parent, [cid]);
            }
        }
        const visited = new Set<number>();
        const result: number[] = [];
        const walk = (id: number) => {
            if (visited.has(id))
                return;
            visited.add(id);
            result.push(id);
            const kids = childrenOf.get(id);
            if (!kids)
                return;
            kids.sort((a, b) => a - b);
            for (const kid of kids)
                walk(kid);
        };
        walk(rootConversationId);
        return result;
    }
    branchCacheSignature(convIds: readonly number[]): string {
        return convIds.map((id) => `${id}:${this.lastEntryIdByConv.get(id) ?? 0}`).join(',');
    }
    turnTimingForEntry(entry: EntryRecord): {
        start: number;
        end: number;
        modelMs: number;
    } {
        const existing = this.turnsByEntry.get(entry.id);
        if (existing)
            return this.turnSpan(existing);
        const extracted = extractAssistantTurn(entry);
        if (extracted)
            return this.turnSpan(extracted);
        return { start: 0, end: 0, modelMs: 0 };
    }
    conversationMetaSummary(convId: number, since: number, until: number, conversations: readonly ConversationMeta[]): {
        id: number;
        parent?: number;
        parentFeature?: string;
        title: string;
        feature?: string;
        role: string;
        primaryModel: string;
        provider: string;
        providerLabel: string;
        subscription: boolean;
        running: boolean;
        toolMs: number;
    } {
        const metaById = new Map<number, ConversationMeta>(conversations.map((c) => [c.id, c]));
        const meta = metaById.get(convId);
        const { parent, kind } = this.resolveParent(convId, metaById);
        const feature = this.overview[String(convId)]?.feature;
        const parentFeature = parent !== undefined
            ? (this.overview[String(parent)]?.feature ?? metaById.get(parent)?.title)
            : undefined;
        const title = displayTitleFor(convId, kind, meta, feature);
        const profile = this.agentProfiles.get(convId);
        const role = profile ??
            (meta?.label && GENERIC_LABELS.has(meta.label)
                ? meta.label
                : kind === 'standing'
                    ? 'standing'
                    : kind === 'branch'
                        ? 'coordinator'
                        : 'subagent');
        const rawTurns = this.turnsByConv.get(convId) ?? [];
        const lastTurn = rawTurns.at(-1);
        const primaryProvider = lastTurn?.provider ?? 'unknown';
        const primaryModel = lastTurn?.model ?? 'unknown';
        const pInfo = providerInfo(primaryProvider);
        const toolTiming = this.toolTimingInWindow(convId, since, until);
        return {
            id: convId,
            ...(parent === undefined ? {} : { parent }),
            ...(parentFeature ? { parentFeature } : {}),
            title,
            ...(feature ? { feature } : {}),
            role,
            primaryModel,
            provider: primaryProvider,
            providerLabel: pInfo.providerLabel,
            subscription: pInfo.subscription,
            running: this.isConversationRunning(convId, meta),
            toolMs: toolTiming.ms,
        };
    }
    overheadCostForConversations(convIds: readonly number[], catalog: PriceCatalog | null, hostModels: readonly HostModelDescriptor[]): number {
        const assistantByModel = new Map<string, {
            input: number;
            output: number;
            cacheRead: number;
            cacheWrite: number;
        }>();
        for (const cid of convIds) {
            for (const t of this.turnsByConv.get(cid) ?? []) {
                const key = `${t.provider}/${t.model}`;
                const cur = assistantByModel.get(key) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
                cur.input += t.input;
                cur.output += t.output;
                cur.cacheRead += t.cacheRead;
                cur.cacheWrite += t.cacheWrite;
                assistantByModel.set(key, cur);
            }
        }
        const docByModel = new Map<string, {
            input: number;
            output: number;
            cacheRead: number;
            cacheWrite: number;
        }>();
        for (const cid of convIds) {
            const usage = this.usageDocs.get(cid);
            if (!usage?.models)
                continue;
            for (const [key, bucket] of Object.entries(usage.models)) {
                const cur = docByModel.get(key) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
                cur.input += num(bucket.input);
                cur.output += num(bucket.output);
                cur.cacheRead += num(bucket.cacheRead);
                cur.cacheWrite += num(bucket.cacheWrite);
                docByModel.set(key, cur);
            }
        }
        let cost = 0;
        for (const [key, docTotals] of docByModel) {
            const a = assistantByModel.get(key) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
            const dIn = Math.max(0, docTotals.input - a.input);
            const dOut = Math.max(0, docTotals.output - a.output);
            const dCr = Math.max(0, docTotals.cacheRead - a.cacheRead);
            const dCw = Math.max(0, docTotals.cacheWrite - a.cacheWrite);
            if (dIn === 0 && dOut === 0 && dCr === 0 && dCw === 0)
                continue;
            const slash = key.indexOf('/');
            const provider = slash >= 0 ? key.slice(0, slash) : 'unknown';
            const model = slash >= 0 ? key.slice(slash + 1) : key;
            cost += calculateTurnCost(provider, model, { input: dIn, output: dOut, cacheRead: dCr, cacheWrite: dCw }, catalog, hostModels).cost;
        }
        return cost;
    }
    inspect(options: {
        conversation: number;
        scope?: BreakdownScope;
        window: WindowName;
        runStart?: number;
        now: number;
        conversations: readonly ConversationMeta[];
        catalog: PriceCatalog | null;
        hostModels: readonly HostModelDescriptor[];
    }): InspectResult {
        const { conversation, window, runStart, now, conversations, catalog, hostModels } = options;
        const { since, until } = this.resolveWindowBounds(window, now);
        const metaById = new Map<number, ConversationMeta>(conversations.map((c) => [c.id, c]));
        const meta = metaById.get(conversation);
        const { parent, kind } = this.resolveParent(conversation, metaById);
        const feature = this.overview[String(conversation)]?.feature;
        const parentFeature = parent !== undefined
            ? (this.overview[String(parent)]?.feature ?? metaById.get(parent)?.title)
            : undefined;
        const title = displayTitleFor(conversation, kind, meta, feature);
        const subtreeIds = this.resolveSubtreeIds(conversation, conversations);
        const descendantCount = Math.max(0, subtreeIds.length - 1);
        const hasDescendants = descendantCount > 0;
        const scope: BreakdownScope = options.scope === 'branch' && hasDescendants && runStart === undefined
            ? 'branch'
            : 'conversation';
        const targetIds = scope === 'branch' ? subtreeIds : [conversation];
        const rawTurns: RawTurn[] = [];
        for (const cid of targetIds) {
            for (const turn of this.turnsByConv.get(cid) ?? [])
                rawTurns.push(turn);
        }
        const inWindow = rawTurns
            .map((turn) => ({ turn, ...this.turnSpan(turn) }))
            .filter((item) => item.end >= since && item.start <= until)
            .sort((a, b) => a.start - b.start || a.turn.entryId - b.turn.entryId);
        let scoped = inWindow;
        let runEnd: number | undefined;
        if (runStart !== undefined && inWindow.length > 0) {
            const grouped: typeof inWindow[] = [];
            for (const item of inWindow) {
                const cur = grouped.at(-1);
                if (cur && item.start - cur.at(-1)!.end <= RUN_QUIET_GAP_MS)
                    cur.push(item);
                else
                    grouped.push([item]);
            }
            const match = grouped.find((g) => Math.abs(g[0].start - runStart) <= 2000);
            if (match) {
                scoped = match;
                runEnd = match.at(-1)!.end;
            }
        }
        const toolMsByTurn = new Map<string, number>();
        for (const task of this.toolTasks.values()) {
            if (task.assistantEntryId === undefined || task.startedAt === undefined || task.endedAt === undefined || task.endedAt <= task.startedAt)
                continue;
            const key = `${task.conversationId}:${task.assistantEntryId}`;
            toolMsByTurn.set(key, (toolMsByTurn.get(key) ?? 0) + (task.endedAt - task.startedAt));
        }
        let sumIn = 0;
        let sumCr = 0;
        let sumCw = 0;
        let sumOut = 0;
        let sumReas = 0;
        let sumModelMs = 0;
        let sumThinkMs = 0;
        let sumCost = 0;
        const modelCounts = new Map<string, number>();
        const turns: TurnStat[] = scoped.map((item) => {
            const t = item.turn;
            const pInfo = providerInfo(t.provider);
            const priced = calculateTurnCost(t.provider, t.model, {
                input: t.input,
                output: t.output,
                cacheRead: t.cacheRead,
                cacheWrite: t.cacheWrite,
                cacheWrite1h: t.cacheWrite1h,
                recordedCost: t.recordedCost,
            }, catalog, hostModels);
            sumIn += t.input;
            sumCr += t.cacheRead;
            sumCw += t.cacheWrite;
            sumOut += t.output;
            sumReas += t.reasoning;
            sumModelMs += item.modelMs;
            sumThinkMs += t.thinkMs;
            sumCost += priced.cost;
            const mk = `${t.provider}/${t.model}`;
            modelCounts.set(mk, (modelCounts.get(mk) ?? 0) + 1);
            const prompt = this.promptBefore(t.conversationId, t.entryId);
            return {
                entryId: t.entryId,
                conversationId: t.conversationId,
                ...(prompt === undefined ? {} : { promptEntryId: prompt.entryId }),
                at: item.start,
                modelMs: item.modelMs,
                thinkMs: t.thinkMs,
                toolMs: toolMsByTurn.get(`${t.conversationId}:${t.entryId}`) ?? 0,
                model: t.model,
                provider: t.provider,
                providerLabel: pInfo.providerLabel,
                subscription: pInfo.subscription,
                ...(t.thinkingLevel ? { thinkingLevel: t.thinkingLevel } : {}),
                input: t.input,
                cacheRead: t.cacheRead,
                cacheWrite: t.cacheWrite,
                output: t.output,
                reasoning: t.reasoning,
                cacheHitPct: cacheHitPct(t.input, t.cacheRead, t.cacheWrite),
                cost: priced.cost,
                costSource: priced.source,
                stopReason: t.stopReason,
                ...(t.errorMessage ? { errorMessage: t.errorMessage } : {}),
                tools: t.tools,
            };
        });
        let toolCount = 0;
        let toolMs = 0;
        for (const cid of targetIds) {
            const tt = this.toolTimingInWindow(cid, since, until, runStart !== undefined && scoped.length > 0 ? scoped[0].start : undefined, runEnd);
            toolCount += tt.count;
            toolMs += tt.ms;
        }
        const ownRawTurns = this.turnsByConv.get(conversation) ?? [];
        const primaryKey = [...modelCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
        const fallbackTurn = ownRawTurns.at(-1) ?? rawTurns.at(-1);
        const primaryProvider = primaryKey
            ? primaryKey.slice(0, primaryKey.indexOf('/'))
            : (fallbackTurn?.provider ?? 'unknown');
        const primaryModel = primaryKey
            ? primaryKey.slice(primaryKey.indexOf('/') + 1)
            : (fallbackTurn?.model ?? 'unknown');
        const pInfo = providerInfo(primaryProvider);
        const allPrompts = this.promptsByConv.get(conversation) ?? [];
        const rootScoped = scoped.filter((item) => item.turn.conversationId === conversation);
        let prompts: PromptItem[];
        if (rootScoped.length > 0) {
            const firstId = rootScoped[0].turn.entryId;
            const lastId = rootScoped.at(-1)!.turn.entryId;
            const leading = this.promptBefore(conversation, firstId);
            const inside = allPrompts.filter((p) => p.entryId > firstId && p.entryId <= lastId);
            const picked = leading ? [leading, ...inside] : inside;
            prompts = (picked.length > 0 ? picked : allPrompts.slice(-3)).map(({ conversationId: _cid, ...rest }) => rest);
        }
        else {
            prompts = allPrompts.slice(-5).map(({ conversationId: _cid, ...rest }) => rest);
        }
        const genMs = Math.max(0, sumModelMs - sumThinkMs);
        const wallMs = scoped.length > 0 ? Math.max(sumModelMs, scoped.at(-1)!.end - scoped[0].start) : 0;
        const anyRunning = targetIds.some((cid) => this.isConversationRunning(cid, metaById.get(cid)));
        return {
            conversation,
            scope,
            hasDescendants,
            descendantCount,
            ...(parent === undefined ? {} : { parent }),
            ...(parentFeature ? { parentFeature } : {}),
            title,
            ...(feature ? { feature } : {}),
            ...(this.agentProfiles.get(conversation) ? { agent: this.agentProfiles.get(conversation) } : {}),
            ...(this.modelFamilies.get(conversation) ? { family: this.modelFamilies.get(conversation) } : {}),
            primaryModel,
            provider: primaryProvider,
            providerLabel: pInfo.providerLabel,
            subscription: pInfo.subscription,
            running: anyRunning,
            window,
            since,
            until,
            ...(runStart === undefined ? {} : { runStart }),
            prompts,
            totals: {
                calls: turns.length,
                tools: toolCount,
                input: sumIn,
                cacheRead: sumCr,
                cacheWrite: sumCw,
                output: sumOut,
                reasoning: sumReas,
                cacheHitPct: cacheHitPct(sumIn, sumCr, sumCw),
                modelMs: sumModelMs,
                thinkMs: sumThinkMs,
                genMs,
                toolMs,
                wallMs,
                cost: sumCost,
            },
            turns: turns.toReversed().slice(0, MAX_INSPECT_TURNS),
            totalTurnsInWindow: turns.length,
        };
    }
}
export function isConversationId(value: unknown): value is ConversationId {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
