import type { EntryRecord } from '@earendil-works/pi-durable';
import { resolveTurnRates, type HostModelDescriptor, type PriceCatalog, } from './pricing.ts';
import type { AgentConvRow, AgentRoleRow, BranchBreakdownResult, BreakdownScope, ContextGrowth, CostGroupKey, CostGroupRow, CostPartKey, CostPartRow, CostliestOutput, FirstRequestBreakdown, FirstRequestItem, GrowthPoint, ToolBreakdownRow, UnusedToolRow, WindowName, } from './refs.ts';
const DEFAULT_CHARS_PER_TOKEN = 3.2;
const MIN_CHARS_PER_TOKEN = 1.0;
const CHARS_PER_TOKEN_MIN = 1.5;
const CHARS_PER_TOKEN_MAX = 6.0;
const CALIBRATION_MIN_TOKENS = 1000;
const EPS = 1e-9;
const IMAGE_PLACEHOLDER_CHARS = 1000;
const RUN_QUIET_GAP_MS = 20000;
const INSTRUCTION_SECTIONS = new Set([
    'project_context',
    'skills',
    'environment',
    'workspace_workflow',
    'automations',
    'building_blocks',
    'lineage',
]);
const GROUP_ORDER: readonly CostGroupKey[] = ['prefix', 'user', 'context', 'other', 'output'];
const GROUP_LABELS: Record<CostGroupKey, string> = {
    prefix: 'Prefix',
    user: 'User prompts',
    context: 'Accumulated context',
    other: 'Other',
    output: 'Output',
};
const PART_LABELS: Record<CostPartKey, string> = {
    tool_defs: 'Tool definitions',
    system: 'System prompt',
    instructions: 'Instructions',
    user: 'User prompts',
    tool_output: 'Tool outputs',
    agent_message: 'Messages between agents',
    response: 'Earlier responses',
    reasoning: 'Earlier reasoning',
    summary: 'Compaction summaries',
    compaction: 'Compaction requests',
    unlogged: 'Input not in the log',
    output: 'Output',
};
const GROUP_PARTS: Record<CostGroupKey, readonly CostPartKey[]> = {
    prefix: ['tool_defs', 'system', 'instructions'],
    user: ['user'],
    context: ['tool_output', 'agent_message', 'response', 'reasoning', 'summary'],
    other: ['compaction', 'unlogged'],
    output: ['output'],
};
const CONTEXT_SHRINK_PARTS = new Set<CostPartKey>([
    'tool_output',
    'agent_message',
    'response',
    'reasoning',
    'summary',
    'user',
    'instructions',
]);
export type AccountantConversationInput = {
    id: number;
    title: string;
    role: string;
    running: boolean;
    primaryModel?: string;
    entries: readonly EntryRecord[];
    toolMs: number;
};
export type TurnSpanInfo = {
    start: number;
    end: number;
    modelMs: number;
};
export type ComputeBreakdownOptions = {
    rootConversationId: number;
    scope: BreakdownScope;
    hasDescendants: boolean;
    descendantCount: number;
    parent?: number;
    parentFeature?: string;
    title: string;
    feature?: string;
    primaryModel: string;
    providerLabel: string;
    subscription: boolean;
    running: boolean;
    window: WindowName;
    since: number;
    until: number;
    runStart?: number;
    overheadCost: number;
    catalog: PriceCatalog | null;
    hostModels: readonly HostModelDescriptor[];
    turnSpan: (entry: EntryRecord) => TurnSpanInfo;
};
type Item = {
    part: Exclude<CostPartKey, 'output'>;
    chars: number;
    name: string;
    label: string;
    conversationId: number;
};
type ItemStats = {
    firstTokens: number;
    firstCall: number;
    inScopeSends: number;
    inScopeCost: number;
};
type ToolAgg = {
    displayName: string;
    calls: number;
    defCost: number;
    callCost: number;
    outCost: number;
    defTokens: number;
};
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
function roleDisplayLabel(role: string): string {
    switch (role) {
        case 'coordinator':
            return 'Coordinator';
        case 'worker':
            return 'Worker';
        case 'reviewer':
            return 'Reviewer';
        case 'scout':
            return 'Scout';
        case 'designer':
            return 'Designer';
        case 'watcher':
            return 'Watcher';
        case 'dream-pass':
            return 'Dream pass';
        case 'standing':
            return 'Standing';
        case 'branch':
            return 'Branch';
        case 'side-chat':
            return 'Side chat';
        case 'lander':
            return 'Lander';
        default:
            return role ? role.charAt(0).toUpperCase() + role.slice(1) : 'Agent';
    }
}
function formatShortLabel(args: unknown): string {
    if (!args || typeof args !== 'object' || Array.isArray(args))
        return '';
    const rec = args as Record<string, unknown>;
    for (const key of ['command', 'path', 'file_path', 'pattern', 'query', 'label', 'action', 'url']) {
        const val = rec[key];
        if (typeof val === 'string' && val.trim().length > 0) {
            const firstLine = val.trim().split(/\r?\n/, 1)[0] ?? '';
            return firstLine.length > 68 ? `${firstLine.slice(0, 67)}…` : firstLine;
        }
    }
    return '';
}
function extractContentChars(content: unknown): number {
    if (typeof content === 'string')
        return content.length;
    if (Array.isArray(content)) {
        let total = 0;
        for (const block of content) {
            if (!block || typeof block !== 'object') {
                total += String(block ?? '').length;
                continue;
            }
            const b = block as Record<string, unknown>;
            if (b.type === 'text') {
                total += str(b.text).length;
            }
            else if (b.type === 'thinking') {
                total += str(b.thinking).length;
            }
            else if (b.type === 'toolCall') {
                total += str(b.name).length + JSON.stringify(b.arguments ?? {}).length;
            }
            else if (b.type === 'image') {
                total += IMAGE_PLACEHOLDER_CHARS;
            }
            else {
                total += JSON.stringify(b).length;
            }
        }
        return total;
    }
    return content === null || content === undefined ? 0 : JSON.stringify(content).length;
}
function cacheHitPct(input: number, cacheRead: number, cacheWrite: number): number {
    const denom = input + cacheRead + cacheWrite;
    if (denom <= 0)
        return 0;
    return Math.round((cacheRead / denom) * 1000) / 10;
}
function resolveRunEntrySet(entries: readonly EntryRecord[], since: number, until: number, runStart: number, turnSpan: (entry: EntryRecord) => TurnSpanInfo): Set<number> | null {
    const inWindow: Array<{
        entryId: number;
        start: number;
        end: number;
    }> = [];
    for (const entry of entries) {
        if (entry.kind !== 'pi.assistant')
            continue;
        const span = turnSpan(entry);
        if (span.end >= since && span.start <= until) {
            inWindow.push({ entryId: entry.id, start: span.start, end: span.end });
        }
    }
    if (inWindow.length === 0)
        return null;
    inWindow.sort((a, b) => a.start - b.start || a.entryId - b.entryId);
    const runs: Array<typeof inWindow> = [];
    for (const item of inWindow) {
        const cur = runs.at(-1);
        if (cur && item.start - cur.at(-1)!.end <= RUN_QUIET_GAP_MS)
            cur.push(item);
        else
            runs.push([item]);
    }
    const match = runs.find((r) => Math.abs(r[0].start - runStart) <= 2000);
    if (!match)
        return null;
    return new Set(match.map((m) => m.entryId));
}
type PassResult = {
    result: BranchBreakdownResult;
    measuredCharsPerToken: number;
    calibrationTokens: number;
};
function executePass(conversations: readonly AccountantConversationInput[], options: ComputeBreakdownOptions, charsPerToken: number): PassResult {
    const { rootConversationId, scope, hasDescendants, descendantCount, parent, parentFeature, title, feature, primaryModel, providerLabel, subscription, running, window, since, until, runStart, overheadCost, catalog, hostModels, turnSpan, } = options;
    const partCost = new Map<CostPartKey, number>();
    const partCachedCost = new Map<CostPartKey, number>();
    const partFreshCost = new Map<CostPartKey, number>();
    const partTokens = new Map<CostPartKey, number>();
    let totalCalls = 0;
    let totalInput = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let totalOutput = 0;
    let totalReasoning = 0;
    let totalOutputCost = 0;
    let totalReasoningCost = 0;
    let totalModelMs = 0;
    let totalThinkMs = 0;
    let totalToolMs = 0;
    let totalExactCost = 0;
    const itemStats = new Map<Item, ItemStats>();
    const toolMap = new Map<string, ToolAgg>();
    const declaredTools = new Set<string>();
    const convRows: AgentConvRow[] = [];
    const growthByConv = new Map<number, {
        roleLabel: string;
        calls: number;
        crossoverCall?: number;
        firstInput: number;
        lastInput: number;
        maxInput: number;
        biggestCacheMiss?: {
            call: number;
            freshTokens: number;
            cost: number;
        };
        series: GrowthPoint[];
        firstRequest?: FirstRequestBreakdown;
        cost: number;
    }>();
    const getTool = (rawName: string): ToolAgg => {
        const key = (rawName || 'unknown').toLowerCase();
        let row = toolMap.get(key);
        if (!row) {
            row = {
                displayName: rawName || 'unknown',
                calls: 0,
                defCost: 0,
                callCost: 0,
                outCost: 0,
                defTokens: 0,
            };
            toolMap.set(key, row);
        }
        return row;
    };
    const addPart = (part: CostPartKey, cost: number, cachedCost: number, freshCost: number, tokens: number) => {
        partCost.set(part, (partCost.get(part) ?? 0) + cost);
        partCachedCost.set(part, (partCachedCost.get(part) ?? 0) + cachedCost);
        partFreshCost.set(part, (partFreshCost.get(part) ?? 0) + freshCost);
        partTokens.set(part, (partTokens.get(part) ?? 0) + tokens);
    };
    for (const conv of conversations) {
        const cid = conv.id;
        const sortedEntries = [...conv.entries].sort((a, b) => a.id - b.id);
        const runFilter = runStart !== undefined && cid === rootConversationId
            ? resolveRunEntrySet(sortedEntries, since, until, runStart, turnSpan)
            : null;
        let sysContentItem: Item | null = null;
        const activeSections = new Map<string, Item>();
        const activeTools = new Map<string, Item>();
        const contextMsgs: Item[] = [];
        const tok = new Map<Item, number>();
        const planned = new Map<Item, number>();
        const pendingToolCalls = new Map<string, {
            name: string;
            label: string;
        }>();
        let convAllCalls = 0;
        let convInScopeCalls = 0;
        let convCost = 0;
        let convPeakInput = 0;
        let convLastModel = conv.primaryModel ?? '';
        let cumPrefixCost = 0;
        let cumContextCost = 0;
        let crossoverCall: number | undefined;
        let firstInput = 0;
        let lastInput = 0;
        let biggestCacheMiss: {
            call: number;
            freshTokens: number;
            cost: number;
        } | undefined;
        const growthSeries: GrowthPoint[] = [];
        let firstRequest: FirstRequestBreakdown | undefined;
        totalToolMs += conv.toolMs;
        for (const entry of sortedEntries) {
            const kind = entry.kind;
            const models = Array.isArray(entry.model) ? entry.model : [];
            if (models.length === 0)
                continue;
            if (kind === 'pi.system') {
                const m0 = models[0] as Record<string, unknown>;
                const contentStr = str(m0.content);
                if (contentStr.length > 0) {
                    sysContentItem = {
                        part: 'system',
                        chars: contentStr.length,
                        name: 'system_content',
                        label: '',
                        conversationId: cid,
                    };
                }
                const sections = m0.sections;
                if (sections && typeof sections === 'object' && !Array.isArray(sections)) {
                    for (const [secName, secVal] of Object.entries(sections as Record<string, unknown>)) {
                        const chars = typeof secVal === 'string' ? secVal.length : JSON.stringify(secVal).length;
                        activeSections.set(secName, {
                            part: INSTRUCTION_SECTIONS.has(secName) ? 'instructions' : 'system',
                            chars: Math.max(1, chars),
                            name: secName,
                            label: '',
                            conversationId: cid,
                        });
                    }
                }
                if (Array.isArray(m0.toolsAdded)) {
                    for (const td of m0.toolsAdded) {
                        if (!td || typeof td !== 'object')
                            continue;
                        const tname = str((td as Record<string, unknown>).name) || 'unknown';
                        activeTools.set(tname, {
                            part: 'tool_defs',
                            chars: Math.max(1, JSON.stringify(td).length),
                            name: tname,
                            label: '',
                            conversationId: cid,
                        });
                    }
                }
                if (Array.isArray(m0.toolsRemoved)) {
                    for (const tr of m0.toolsRemoved) {
                        const tname = typeof tr === 'string'
                            ? tr
                            : tr && typeof tr === 'object'
                                ? str((tr as Record<string, unknown>).name)
                                : '';
                        if (tname)
                            activeTools.delete(tname);
                    }
                }
                continue;
            }
            if (kind === 'pi.reset') {
                contextMsgs.length = 0;
                const data = (entry.data && typeof entry.data === 'object' ? entry.data : {}) as Record<string, unknown>;
                const isLineage = Boolean(data.lineage);
                for (const m of models) {
                    const rec = m as Record<string, unknown>;
                    const ch = extractContentChars(rec.content);
                    if (ch > 0) {
                        contextMsgs.push({
                            part: isLineage ? 'instructions' : 'summary',
                            chars: ch,
                            name: isLineage ? 'lineage_brief' : 'compaction_summary',
                            label: '',
                            conversationId: cid,
                        });
                    }
                }
                continue;
            }
            if (kind === 'pi.compaction') {
                contextMsgs.length = 0;
                for (const m of models) {
                    const rec = m as Record<string, unknown>;
                    const ch = extractContentChars(rec.content);
                    if (ch > 0) {
                        contextMsgs.push({
                            part: 'summary',
                            chars: ch,
                            name: 'compaction_summary',
                            label: '',
                            conversationId: cid,
                        });
                    }
                }
                continue;
            }
            if (kind === 'pi.assistant') {
                const m0 = models[0] as Record<string, unknown>;
                const usage = (m0.usage && typeof m0.usage === 'object' ? m0.usage : {}) as Record<string, unknown>;
                const costObj = (usage.cost && typeof usage.cost === 'object' ? usage.cost : {}) as Record<string, unknown>;
                const freshInput = Math.max(0, num(usage.input));
                const cacheRead = Math.max(0, num(usage.cacheRead));
                const cacheWrite = Math.max(0, num(usage.cacheWrite));
                const cacheWrite1h = Math.min(cacheWrite, Math.max(0, num(usage.cacheWrite1h)));
                const cacheWrite5m = Math.max(0, cacheWrite - cacheWrite1h);
                const outTok = Math.max(0, num(usage.output));
                const reasTok = Math.max(0, num(usage.reasoning));
                const recordedCost = Math.max(0, num(costObj.total));
                const totIn = freshInput + cacheRead + cacheWrite;
                if (totIn === 0 && outTok === 0)
                    continue;
                convAllCalls += 1;
                const provider = str(m0.provider) || 'unknown';
                const modelId = str(m0.model) || 'unknown';
                convLastModel = modelId;
                const span = turnSpan(entry);
                const inScope = runFilter !== null
                    ? runFilter.has(entry.id)
                    : span.end >= since && span.start <= until;
                const resolved = resolveTurnRates(provider, modelId, totIn, catalog, hostModels);
                let tierRates: [
                    number,
                    number,
                    number,
                    number
                ];
                let outRate: number;
                let exactTurnCost: number;
                if (resolved) {
                    tierRates = [
                        resolved.cacheRead,
                        resolved.cacheWrite1h,
                        resolved.cacheWrite5m,
                        resolved.input,
                    ];
                    outRate = resolved.output;
                    exactTurnCost =
                        freshInput * resolved.input +
                            cacheRead * resolved.cacheRead +
                            cacheWrite5m * resolved.cacheWrite5m +
                            cacheWrite1h * resolved.cacheWrite1h +
                            outTok * resolved.output;
                }
                else if (recordedCost > 0) {
                    const allTok = totIn + outTok;
                    const uniform = allTok > 0 ? recordedCost / allTok : 0;
                    tierRates = [uniform, uniform, uniform, uniform];
                    outRate = uniform;
                    exactTurnCost = recordedCost;
                }
                else {
                    tierRates = [0, 0, 0, 0];
                    outRate = 0;
                    exactTurnCost = 0;
                }
                const content = Array.isArray(m0.content) ? m0.content : [];
                const respItems: Item[] = [];
                const respAnswers: Item[] = [];
                const respThoughts: Item[] = [];
                let thinkMs = 0;
                for (const rawBlock of content) {
                    if (!rawBlock || typeof rawBlock !== 'object')
                        continue;
                    const b = rawBlock as Record<string, unknown>;
                    if (b.type === 'thinking') {
                        thinkMs += num(b.durationMs);
                        const it: Item = {
                            part: 'reasoning',
                            chars: str(b.thinking).length,
                            name: '',
                            label: '',
                            conversationId: cid,
                        };
                        respThoughts.push(it);
                        respItems.push(it);
                    }
                    else if (b.type === 'text') {
                        const txt = str(b.text);
                        if (txt.length > 0) {
                            const it: Item = {
                                part: 'response',
                                chars: txt.length,
                                name: '',
                                label: '',
                                conversationId: cid,
                            };
                            respAnswers.push(it);
                            respItems.push(it);
                        }
                    }
                    else if (b.type === 'toolCall') {
                        const tname = str(b.name) || 'unknown';
                        const argsJson = JSON.stringify(b.arguments ?? {});
                        const lbl = formatShortLabel(b.arguments);
                        const it: Item = {
                            part: 'response',
                            chars: tname.length + argsJson.length,
                            name: tname,
                            label: lbl,
                            conversationId: cid,
                        };
                        respAnswers.push(it);
                        respItems.push(it);
                        const tcid = str(b.id);
                        if (tcid)
                            pendingToolCalls.set(tcid, { name: tname, label: lbl });
                        if (inScope)
                            getTool(tname).calls += 1;
                    }
                }
                let actualReas = reasTok > 0 ? Math.min(outTok, reasTok) : 0;
                if (actualReas === 0 && respThoughts.length > 0) {
                    const thoughtChars = respThoughts.reduce((s, it) => s + it.chars, 0);
                    const answerChars = respAnswers.reduce((s, it) => s + it.chars, 0);
                    if (thoughtChars > 0) {
                        actualReas = (outTok * thoughtChars) / (thoughtChars + answerChars);
                    }
                }
                const answerTok = Math.max(0, outTok - actualReas);
                const answerCharSum = respAnswers.reduce((s, it) => s + it.chars, 0);
                for (const it of respAnswers) {
                    planned.set(it, answerCharSum > 0
                        ? (answerTok * it.chars) / answerCharSum
                        : respAnswers.length > 0
                            ? answerTok / respAnswers.length
                            : 0);
                }
                const thoughtCharSum = respThoughts.reduce((s, it) => s + it.chars, 0);
                for (const it of respThoughts) {
                    planned.set(it, thoughtCharSum > 0
                        ? (actualReas * it.chars) / thoughtCharSum
                        : respThoughts.length > 0
                            ? actualReas / respThoughts.length
                            : 0);
                }
                if (inScope) {
                    for (const it of respItems) {
                        if (it.name) {
                            getTool(it.name).callCost += (planned.get(it) ?? 0) * outRate;
                        }
                    }
                }
                const prefixItems: Item[] = [];
                if (sysContentItem)
                    prefixItems.push(sysContentItem);
                for (const it of activeSections.values())
                    prefixItems.push(it);
                for (const it of activeTools.values()) {
                    prefixItems.push(it);
                    if (inScope) {
                        declaredTools.add(it.name.toLowerCase());
                        getTool(it.name);
                    }
                }
                const callContext = [...prefixItems, ...contextMsgs];
                let unlogged = 0;
                if (totIn > 0) {
                    const newItems: Item[] = [];
                    let prevSum = 0;
                    for (const it of callContext) {
                        const existing = tok.get(it);
                        if (existing === undefined)
                            newItems.push(it);
                        else
                            prevSum += existing;
                    }
                    let available = totIn - prevSum;
                    const answersNew: Item[] = [];
                    const thoughtsNew: Item[] = [];
                    const knownNew: Item[] = [];
                    let needAns = 0;
                    let needTho = 0;
                    let knownChars = 0;
                    for (const it of newItems) {
                        const plan = planned.get(it);
                        if (plan !== undefined && it.part !== 'reasoning') {
                            answersNew.push(it);
                            needAns += plan;
                        }
                        else if (plan !== undefined && it.part === 'reasoning') {
                            thoughtsNew.push(it);
                            needTho += plan;
                        }
                        else {
                            knownNew.push(it);
                            knownChars += it.chars;
                        }
                    }
                    const estKnown = knownChars / charsPerToken;
                    if (available < 0) {
                        const needShrink = needAns + needTho + estKnown - available;
                        let removed = 0;
                        for (const passParts of [new Set<CostPartKey>(['tool_output']), CONTEXT_SHRINK_PARTS]) {
                            for (const it of callContext) {
                                if (removed >= needShrink)
                                    break;
                                const cur = tok.get(it);
                                if (cur !== undefined && passParts.has(it.part)) {
                                    const d = Math.min(cur, needShrink - removed);
                                    tok.set(it, cur - d);
                                    removed += d;
                                }
                            }
                        }
                        available += removed;
                    }
                    if (available < 0) {
                        const scale = totIn / (totIn - available);
                        const scaled = new Set<Item>();
                        for (const it of callContext) {
                            if (scaled.has(it))
                                continue;
                            const cur = tok.get(it);
                            if (cur !== undefined) {
                                tok.set(it, cur * scale);
                                scaled.add(it);
                            }
                        }
                        available = 0;
                    }
                    let rest = available;
                    if (answersNew.length > 0) {
                        const amt = Math.max(0, Math.min(needAns, rest));
                        for (const it of answersNew) {
                            tok.set(it, needAns > 0 ? ((planned.get(it) ?? 0) * amt) / needAns : 0);
                        }
                        rest -= amt;
                    }
                    if (thoughtsNew.length > 0) {
                        const amt = Math.max(0, Math.min(needTho, Math.max(0, rest - estKnown)));
                        for (const it of thoughtsNew) {
                            tok.set(it, needTho > 0 ? ((planned.get(it) ?? 0) * amt) / needTho : 0);
                        }
                        rest -= amt;
                    }
                    if (knownNew.length > 0) {
                        if (rest > 0 && knownChars > 0 && knownChars / rest < MIN_CHARS_PER_TOKEN) {
                            const amt = Math.max(0, Math.min(estKnown, rest));
                            for (const it of knownNew) {
                                tok.set(it, (amt * it.chars) / knownChars);
                            }
                            rest -= amt;
                            unlogged = Math.max(0, rest);
                        }
                        else {
                            for (const it of knownNew) {
                                tok.set(it, knownChars > 0 ? (rest * it.chars) / knownChars : rest / knownNew.length);
                            }
                            rest = 0;
                        }
                    }
                    else {
                        unlogged = Math.max(0, rest);
                    }
                }
                const positions: Array<{
                    part: Exclude<CostPartKey, 'output'>;
                    item: Item | null;
                    tokens: number;
                }> = totIn > 0
                    ? callContext.map((it) => ({ part: it.part, item: it, tokens: tok.get(it) ?? 0 }))
                    : [];
                if (unlogged > EPS) {
                    positions.push({ part: 'unlogged', item: null, tokens: unlogged });
                }
                const tiers = [cacheRead, cacheWrite1h, cacheWrite5m, freshInput];
                let tierIdx = 0;
                let leftInTier = tiers[0];
                const callPartCosts = new Map<CostPartKey, number>();
                const callPartToks = new Map<CostPartKey, number>();
                for (const pos of positions) {
                    let costI = 0;
                    let cachedI = 0;
                    let freshI = 0;
                    let rem = pos.tokens;
                    while (rem > EPS && tierIdx < tiers.length) {
                        const take = Math.min(rem, leftInTier);
                        const stepCost = take * tierRates[tierIdx];
                        costI += stepCost;
                        if (tierIdx === 0)
                            cachedI += stepCost;
                        else
                            freshI += stepCost;
                        rem -= take;
                        leftInTier -= take;
                        if (leftInTier <= EPS) {
                            tierIdx += 1;
                            leftInTier = tierIdx < tiers.length ? tiers[tierIdx] : 0;
                        }
                    }
                    if (rem > EPS) {
                        const tailCost = rem * tierRates[3];
                        costI += tailCost;
                        freshI += tailCost;
                    }
                    if (pos.item) {
                        let st = itemStats.get(pos.item);
                        if (!st) {
                            st = {
                                firstTokens: pos.tokens,
                                firstCall: convAllCalls,
                                inScopeSends: 0,
                                inScopeCost: 0,
                            };
                            itemStats.set(pos.item, st);
                        }
                        if (inScope) {
                            st.inScopeSends += 1;
                            st.inScopeCost += costI;
                        }
                    }
                    if (inScope) {
                        addPart(pos.part, costI, cachedI, freshI, pos.tokens);
                        callPartCosts.set(pos.part, (callPartCosts.get(pos.part) ?? 0) + costI);
                        callPartToks.set(pos.part, (callPartToks.get(pos.part) ?? 0) + pos.tokens);
                    }
                }
                const outCost = outTok * outRate;
                const reasCost = actualReas * outRate;
                if (inScope) {
                    totalCalls += 1;
                    convInScopeCalls += 1;
                    totalInput += freshInput;
                    totalCacheRead += cacheRead;
                    totalCacheWrite += cacheWrite;
                    totalOutput += outTok;
                    totalReasoning += reasTok;
                    totalOutputCost += outCost;
                    totalReasoningCost += reasCost;
                    totalModelMs += span.modelMs;
                    totalThinkMs += thinkMs;
                    totalExactCost += exactTurnCost;
                    convCost += exactTurnCost;
                    if (totIn > convPeakInput)
                        convPeakInput = totIn;
                    if (convInScopeCalls === 1) {
                        firstInput = totIn;
                        const frItems: FirstRequestItem[] = [];
                        const tdTok = callPartToks.get('tool_defs') ?? 0;
                        const sysTok = callPartToks.get('system') ?? 0;
                        const insTok = callPartToks.get('instructions') ?? 0;
                        const taskTok = (callPartToks.get('agent_message') ?? 0) + (callPartToks.get('user') ?? 0);
                        const otherCtxTok = (callPartToks.get('tool_output') ?? 0) +
                            (callPartToks.get('response') ?? 0) +
                            (callPartToks.get('reasoning') ?? 0) +
                            (callPartToks.get('summary') ?? 0) +
                            (callPartToks.get('unlogged') ?? 0);
                        const pushFr = (key: string, label: string, group: CostGroupKey, tokens: number) => {
                            if (tokens > 0 && totIn > 0) {
                                frItems.push({ key, label, group, tokens, share: tokens / totIn });
                            }
                        };
                        pushFr('tool_defs', 'Tool definitions', 'prefix', tdTok);
                        pushFr('system', 'System prompt', 'prefix', sysTok);
                        pushFr('instructions', 'Instructions', 'prefix', insTok);
                        pushFr('task', 'Task', 'context', taskTok);
                        if (otherCtxTok > 0)
                            pushFr('prior_context', 'Prior context', 'context', otherCtxTok);
                        frItems.sort((a, b) => b.tokens - a.tokens);
                        firstRequest = {
                            tokens: totIn,
                            toolsDeclared: activeTools.size,
                            items: frItems,
                        };
                    }
                    lastInput = totIn;
                    const stepPrefix = (callPartCosts.get('tool_defs') ?? 0) +
                        (callPartCosts.get('system') ?? 0) +
                        (callPartCosts.get('instructions') ?? 0);
                    const stepContext = (callPartCosts.get('tool_output') ?? 0) +
                        (callPartCosts.get('agent_message') ?? 0) +
                        (callPartCosts.get('response') ?? 0) +
                        (callPartCosts.get('reasoning') ?? 0) +
                        (callPartCosts.get('summary') ?? 0);
                    cumPrefixCost += stepPrefix;
                    cumContextCost += stepContext;
                    if (crossoverCall === undefined && cumContextCost > cumPrefixCost) {
                        crossoverCall = convInScopeCalls;
                    }
                    const isCacheMiss = convAllCalls > 1 && cacheRead === 0 && freshInput > 0;
                    if (isCacheMiss &&
                        (!biggestCacheMiss || exactTurnCost > biggestCacheMiss.cost)) {
                        biggestCacheMiss = {
                            call: convInScopeCalls,
                            freshTokens: freshInput,
                            cost: exactTurnCost,
                        };
                    }
                    growthSeries.push({
                        call: convInScopeCalls,
                        inputTokens: totIn,
                        cacheRead,
                        freshInput,
                        cost: exactTurnCost,
                        cacheMiss: isCacheMiss,
                    });
                }
                for (const it of respItems)
                    contextMsgs.push(it);
                continue;
            }
            if (kind === 'pi.tool-result') {
                const m0 = models[0] as Record<string, unknown>;
                const tname = str(m0.toolName) || 'unknown';
                const tcid = str(m0.toolCallId);
                const pending = tcid ? pendingToolCalls.get(tcid) : undefined;
                const ch = extractContentChars(m0.content);
                contextMsgs.push({
                    part: 'tool_output',
                    chars: Math.max(1, ch),
                    name: tname,
                    label: pending?.label ?? '',
                    conversationId: cid,
                });
            }
            else if (kind === 'subagents.instruction' ||
                kind === 'subagents.report' ||
                kind === 'board.message' ||
                kind === 'workspaces.lander-report') {
                for (const m of models) {
                    const ch = extractContentChars((m as Record<string, unknown>).content);
                    contextMsgs.push({
                        part: 'agent_message',
                        chars: Math.max(1, ch),
                        name: kind,
                        label: '',
                        conversationId: cid,
                    });
                }
            }
            else if (kind === 'pi.user' || kind === 'pi.harness.input' || kind === 'board.answered') {
                for (const m of models) {
                    const ch = extractContentChars((m as Record<string, unknown>).content);
                    contextMsgs.push({
                        part: 'user',
                        chars: Math.max(1, ch),
                        name: kind,
                        label: '',
                        conversationId: cid,
                    });
                }
            }
            else if (kind === 'coding-tools.background-ended') {
                const data = (entry.data && typeof entry.data === 'object' ? entry.data : {}) as Record<string, unknown>;
                const cmd = str(data.command).trim().split(/\r?\n/, 1)[0] ?? '';
                const shortCmd = cmd.length > 62 ? `${cmd.slice(0, 61)}…` : cmd;
                for (const m of models) {
                    const ch = extractContentChars((m as Record<string, unknown>).content);
                    contextMsgs.push({
                        part: 'tool_output',
                        chars: Math.max(1, ch),
                        name: 'bash',
                        label: shortCmd ? `[bg] ${shortCmd}` : '[bg]',
                        conversationId: cid,
                    });
                }
            }
            else if (kind === 'tester.result') {
                for (const m of models) {
                    const ch = extractContentChars((m as Record<string, unknown>).content);
                    contextMsgs.push({
                        part: 'tool_output',
                        chars: Math.max(1, ch),
                        name: 'test',
                        label: 'test result',
                        conversationId: cid,
                    });
                }
            }
            else {
                for (const m of models) {
                    const ch = extractContentChars((m as Record<string, unknown>).content);
                    contextMsgs.push({
                        part: 'instructions',
                        chars: Math.max(1, ch),
                        name: kind,
                        label: '',
                        conversationId: cid,
                    });
                }
            }
        }
        if (convInScopeCalls > 0 || cid === rootConversationId) {
            convRows.push({
                conversationId: cid,
                title: conv.title,
                role: conv.role,
                roleLabel: roleDisplayLabel(conv.role),
                model: convLastModel,
                calls: convInScopeCalls,
                cost: convCost,
                share: 0,
                peakInput: convPeakInput,
                running: conv.running,
            });
        }
        if (convInScopeCalls > 0) {
            growthByConv.set(cid, {
                roleLabel: roleDisplayLabel(conv.role),
                calls: convInScopeCalls,
                ...(crossoverCall === undefined ? {} : { crossoverCall }),
                firstInput,
                lastInput,
                maxInput: convPeakInput,
                ...(biggestCacheMiss ? { biggestCacheMiss } : {}),
                series: growthSeries,
                ...(firstRequest ? { firstRequest } : {}),
                cost: convCost,
            });
        }
    }
    let calChars = 0;
    let calTokens = 0;
    const costliestOutputs: CostliestOutput[] = [];
    for (const [it, st] of itemStats) {
        if ((it.part === 'tool_output' || it.part === 'user' || it.part === 'instructions') &&
            it.chars > 0 &&
            st.firstTokens > 0 &&
            st.firstCall > 1) {
            calChars += it.chars;
            calTokens += st.firstTokens;
        }
        if (st.inScopeSends === 0)
            continue;
        if (it.part === 'tool_defs' && it.name) {
            const row = getTool(it.name);
            row.defCost += st.inScopeCost;
            if (st.firstTokens > row.defTokens)
                row.defTokens = st.firstTokens;
        }
        else if (it.part === 'tool_output') {
            const row = getTool(it.name || 'unknown');
            row.outCost += st.inScopeCost;
            costliestOutputs.push({
                tool: it.name || 'unknown',
                label: it.label || it.name || 'output',
                conversationId: it.conversationId,
                tokens: st.firstTokens,
                sends: st.inScopeSends,
                cost: st.inScopeCost,
            });
        }
        else if (it.part === 'response' && it.name) {
            getTool(it.name).callCost += st.inScopeCost;
        }
    }
    const measuredCharsPerToken = calTokens >= CALIBRATION_MIN_TOKENS
        ? Math.max(CHARS_PER_TOKEN_MIN, Math.min(CHARS_PER_TOKEN_MAX, calChars / calTokens))
        : DEFAULT_CHARS_PER_TOKEN;
    if (totalOutputCost > 0 || totalOutput > 0) {
        partCost.set('output', totalOutputCost);
        partCachedCost.set('output', 0);
        partFreshCost.set('output', 0);
        partTokens.set('output', totalOutput);
    }
    const denomCost = totalExactCost > 0 ? totalExactCost : 0;
    const shareOf = (c: number): number => (denomCost > 0 ? c / denomCost : 0);
    const groups: CostGroupRow[] = [];
    for (const gKey of GROUP_ORDER) {
        const children: CostPartRow[] = [];
        let gCost = 0;
        let gCached = 0;
        let gFresh = 0;
        let gTok = 0;
        for (const pKey of GROUP_PARTS[gKey]) {
            const c = partCost.get(pKey) ?? 0;
            const t = partTokens.get(pKey) ?? 0;
            if (c <= 0 && t <= 0)
                continue;
            const cc = partCachedCost.get(pKey) ?? 0;
            const fc = partFreshCost.get(pKey) ?? 0;
            gCost += c;
            gCached += cc;
            gFresh += fc;
            gTok += t;
            const row: CostPartRow = {
                part: pKey,
                label: PART_LABELS[pKey],
                group: gKey,
                cost: c,
                cachedCost: cc,
                freshCost: fc,
                tokens: t,
                share: shareOf(c),
                ...(pKey === 'output' && totalReasoningCost > 0
                    ? {
                        reasoningCost: totalReasoningCost,
                        reasoningShare: totalOutputCost > 0 ? totalReasoningCost / totalOutputCost : 0,
                    }
                    : {}),
            };
            if (gKey !== 'output' && gKey !== 'user')
                children.push(row);
        }
        if (gKey === 'context') {
            children.sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
        }
        if (gCost <= 0 && gTok <= 0)
            continue;
        groups.push({
            group: gKey,
            label: GROUP_LABELS[gKey],
            cost: gCost,
            cachedCost: gCached,
            freshCost: gFresh,
            tokens: gTok,
            share: shareOf(gCost),
            ...(gKey === 'output' && totalReasoningCost > 0
                ? {
                    reasoningCost: totalReasoningCost,
                    reasoningShare: totalOutputCost > 0 ? totalReasoningCost / totalOutputCost : 0,
                }
                : {}),
            children,
        });
    }
    const byTool: ToolBreakdownRow[] = [];
    const neverCalled: UnusedToolRow[] = [];
    let totalToolCalls = 0;
    let totalToolCost = 0;
    let neverCalledCost = 0;
    for (const [key, agg] of toolMap) {
        const tot = agg.defCost + agg.callCost + agg.outCost;
        totalToolCost += tot;
        totalToolCalls += agg.calls;
        if (agg.calls > 0 || agg.outCost > 0) {
            byTool.push({
                name: agg.displayName,
                calls: agg.calls,
                defCost: agg.defCost,
                callCost: agg.callCost,
                outCost: agg.outCost,
                totalCost: tot,
                share: shareOf(tot),
                defTokens: agg.defTokens,
            });
        }
        else if (declaredTools.has(key)) {
            neverCalledCost += agg.defCost;
            neverCalled.push({
                name: agg.displayName,
                defCost: agg.defCost,
                defTokens: agg.defTokens,
            });
        }
    }
    byTool.sort((a, b) => b.totalCost - a.totalCost || b.calls - a.calls || a.name.localeCompare(b.name));
    neverCalled.sort((a, b) => b.defCost - a.defCost || a.name.localeCompare(b.name));
    costliestOutputs.sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
    const roleMap = new Map<string, AgentRoleRow>();
    let subagentCount = 0;
    let subagentCost = 0;
    for (const c of convRows) {
        c.share = shareOf(c.cost);
        if (c.conversationId !== rootConversationId && c.calls > 0) {
            subagentCount += 1;
            subagentCost += c.cost;
        }
        if (c.calls === 0 && convRows.length > 1)
            continue;
        let r = roleMap.get(c.role);
        if (!r) {
            r = {
                role: c.role,
                label: c.roleLabel,
                count: 0,
                calls: 0,
                cost: 0,
                share: 0,
            };
            roleMap.set(c.role, r);
        }
        r.count += 1;
        r.calls += c.calls;
        r.cost += c.cost;
    }
    const byRole = [...roleMap.values()]
        .map((r) => ({ ...r, share: shareOf(r.cost) }))
        .sort((a, b) => b.cost - a.cost || b.calls - a.calls || a.label.localeCompare(b.label));
    convRows.sort((a, b) => b.cost - a.cost || b.calls - a.calls || a.conversationId - b.conversationId);
    let growthConvId = rootConversationId;
    if (!growthByConv.has(growthConvId)) {
        let bestCost = -1;
        for (const [cid, g] of growthByConv) {
            if (g.cost > bestCost) {
                bestCost = g.cost;
                growthConvId = cid;
            }
        }
    }
    const chosenGrowth = growthByConv.get(growthConvId);
    const growth: ContextGrowth | undefined = chosenGrowth
        ? {
            conversationId: growthConvId,
            roleLabel: chosenGrowth.roleLabel,
            calls: chosenGrowth.calls,
            ...(chosenGrowth.crossoverCall === undefined ? {} : { crossoverCall: chosenGrowth.crossoverCall }),
            firstInput: chosenGrowth.firstInput,
            lastInput: chosenGrowth.lastInput,
            maxInput: chosenGrowth.maxInput,
            growthMultiple: chosenGrowth.firstInput > 0
                ? Math.round((chosenGrowth.lastInput / chosenGrowth.firstInput) * 10) / 10
                : 1,
            ...(chosenGrowth.biggestCacheMiss ? { biggestCacheMiss: chosenGrowth.biggestCacheMiss } : {}),
            series: chosenGrowth.series,
        }
        : undefined;
    const unloggedCost = partCost.get('unlogged') ?? 0;
    const genMs = Math.max(0, totalModelMs - totalThinkMs);
    const activeConvs = convRows.filter((c) => c.calls > 0).length;
    return {
        measuredCharsPerToken,
        calibrationTokens: calTokens,
        result: {
            conversation: rootConversationId,
            scope,
            hasDescendants,
            descendantCount,
            ...(parent === undefined ? {} : { parent }),
            ...(parentFeature ? { parentFeature } : {}),
            title,
            ...(feature ? { feature } : {}),
            primaryModel,
            providerLabel,
            subscription,
            running,
            window,
            since,
            until,
            ...(runStart === undefined ? {} : { runStart }),
            conversationsCount: Math.max(activeConvs, conversations.length > 0 ? 1 : 0),
            calls: totalCalls,
            totalTokens: totalInput + totalCacheRead + totalCacheWrite + totalOutput,
            input: totalInput,
            cacheRead: totalCacheRead,
            cacheWrite: totalCacheWrite,
            output: totalOutput,
            reasoning: totalReasoning,
            cacheHitPct: cacheHitPct(totalInput, totalCacheRead, totalCacheWrite),
            modelMs: totalModelMs,
            thinkMs: totalThinkMs,
            genMs,
            toolMs: totalToolMs,
            cost: totalExactCost,
            overheadCost,
            charsPerToken: Math.round(charsPerToken * 100) / 100,
            unloggedCost,
            unloggedShare: shareOf(unloggedCost),
            groups,
            tools: {
                declared: declaredTools.size,
                called: byTool.filter((t) => t.calls > 0).length,
                totalCalls: totalToolCalls,
                totalCost: totalToolCost,
                share: shareOf(totalToolCost),
                byTool,
                neverCalled,
                neverCalledCost,
                neverCalledShare: shareOf(neverCalledCost),
                costliestOutputs: costliestOutputs.slice(0, 6),
            },
            ...(growth ? { growth } : {}),
            ...(chosenGrowth?.firstRequest ? { firstRequest: chosenGrowth.firstRequest } : {}),
            agents: {
                byRole,
                conversations: convRows,
                subagentCount,
                subagentCost,
                subagentShare: shareOf(subagentCost),
            },
        },
    };
}
export function computeBranchBreakdown(conversations: readonly AccountantConversationInput[], options: ComputeBreakdownOptions): BranchBreakdownResult {
    const pass1 = executePass(conversations, options, DEFAULT_CHARS_PER_TOKEN);
    if (pass1.calibrationTokens >= CALIBRATION_MIN_TOKENS &&
        Math.abs(pass1.measuredCharsPerToken - DEFAULT_CHARS_PER_TOKEN) > 0.05) {
        return executePass(conversations, options, pass1.measuredCharsPerToken).result;
    }
    return pass1.result;
}
