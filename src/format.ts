import type { AgentConvRow, StatsLane, StatsRun, WindowName } from './refs.ts';
export const WINDOW_NAMES: readonly WindowName[] = ['30m', '2h', '24h', 'all'];
export type GroupMode = 'recent' | 'cost' | 'time';
export const GROUP_MODES: readonly {
    value: GroupMode;
    label: string;
}[] = [
    { value: 'recent', label: 'Sort by recent' },
    { value: 'cost', label: 'Sort by cost' },
    { value: 'time', label: 'Sort by model time' },
];
export type ModelTone = {
    bar: string;
    barSelected: string;
    dot: string;
    fill: string;
    text: string;
};
const MODEL_TONES: Record<string, ModelTone> = {
    violet: { bar: 'tone-violet-bar', barSelected: 'tone-violet-selected', dot: 'tone-violet-dot', fill: 'tone-violet-fill', text: 'tone-violet-text' },
    sky: { bar: 'tone-sky-bar', barSelected: 'tone-sky-selected', dot: 'tone-sky-dot', fill: 'tone-sky-fill', text: 'tone-sky-text' },
    amber: { bar: 'tone-amber-bar', barSelected: 'tone-amber-selected', dot: 'tone-amber-dot', fill: 'tone-amber-fill', text: 'tone-amber-text' },
    emerald: { bar: 'tone-emerald-bar', barSelected: 'tone-emerald-selected', dot: 'tone-emerald-dot', fill: 'tone-emerald-fill', text: 'tone-emerald-text' },
    rose: { bar: 'tone-rose-bar', barSelected: 'tone-rose-selected', dot: 'tone-rose-dot', fill: 'tone-rose-fill', text: 'tone-rose-text' },
    indigo: { bar: 'tone-indigo-bar', barSelected: 'tone-indigo-selected', dot: 'tone-indigo-dot', fill: 'tone-indigo-fill', text: 'tone-indigo-text' },
};
const TONE_KEYS = Object.keys(MODEL_TONES);
export function modelTone(model: string): ModelTone {
    const lower = model.toLowerCase();
    if (lower.includes('gemini'))
        return MODEL_TONES.violet;
    if (lower.includes('sol'))
        return MODEL_TONES.sky;
    if (lower.includes('astra'))
        return MODEL_TONES.amber;
    if (lower.includes('luna') || lower.includes('flash') || lower.includes('haiku')) {
        return MODEL_TONES.emerald;
    }
    if (lower.includes('opus') || lower.includes('claude') || lower.includes('sonnet')) {
        return MODEL_TONES.rose;
    }
    let hash = 0;
    for (const ch of lower)
        hash = (Math.imul(hash, 31) + ch.codePointAt(0)!) | 0;
    return MODEL_TONES[TONE_KEYS[(hash >>> 0) % TONE_KEYS.length]];
}
const FEATURE_HUES = [
    'feature-hue-0',
    'feature-hue-1',
    'feature-hue-2',
    'feature-hue-3',
    'feature-hue-4',
    'feature-hue-5',
    'feature-hue-6',
    'feature-hue-7',
];
export function featureHue(feature: string): string {
    let hash = 0;
    for (const char of feature)
        hash = (Math.imul(hash, 31) + char.codePointAt(0)!) | 0;
    return FEATURE_HUES[(hash >>> 0) % FEATURE_HUES.length];
}
const ROLE_COLOR_PAIRS: Record<string, readonly [string, string]> = {
    coordinator: ['role-color-0-a', 'role-color-0-b'],
    worker: ['role-color-1-a', 'role-color-1-b'],
    reviewer: ['role-color-2-a', 'role-color-2-b'],
    scout: ['role-color-3-a', 'role-color-3-b'],
    designer: ['role-color-4-a', 'role-color-4-b'],
};
const FALLBACK_ROLE_PAIRS: readonly (readonly [string, string])[] = [
    ['role-color-5-a', 'role-color-5-b'],
    ['role-color-6-a', 'role-color-6-b'],
    ['role-color-7-a', 'role-color-7-b'],
];
export function agentRoleColor(role: string, alt = false): string {
    const key = role.toLowerCase();
    const known = ROLE_COLOR_PAIRS[key];
    if (known)
        return known[alt ? 1 : 0];
    let hash = 0;
    for (const ch of key)
        hash = (Math.imul(hash, 31) + ch.codePointAt(0)!) | 0;
    const pair = FALLBACK_ROLE_PAIRS[(hash >>> 0) % FALLBACK_ROLE_PAIRS.length];
    return pair[alt ? 1 : 0];
}
export type SubagentBarSegment = {
    key: string;
    kind: 'subagent' | 'other' | 'root';
    label: string;
    sublabel?: string;
    conversationId?: number;
    role: string;
    model?: string;
    count: number;
    calls: number;
    cost: number;
    share: number;
    weight: number;
    colorClass: string;
};
const SUBAGENT_BAR_FOLD_AFTER = 10;
const SUBAGENT_BAR_MIN_SHARE = 0.005;
export function buildSubagentBarSegments(rootConversationId: number, conversations: readonly AgentConvRow[], totalCost: number): SubagentBarSegment[] {
    const active = conversations.filter((c) => c.calls > 0 || c.cost > 0);
    if (active.length === 0)
        return [];
    const root = active.find((c) => c.conversationId === rootConversationId);
    const subagents = active
        .filter((c) => c.conversationId !== rootConversationId)
        .sort((a, b) => b.cost - a.cost || b.calls - a.calls || a.conversationId - b.conversationId);
    if (subagents.length === 0)
        return [];
    const useCost = totalCost > 0;
    const weightOf = (c: AgentConvRow) => (useCost ? Math.max(0, c.cost) : Math.max(0, c.calls));
    const summedWeight = subagents.reduce((s, c) => s + weightOf(c), 0) + (root ? weightOf(root) : 0);
    const denom = useCost ? Math.max(totalCost, summedWeight) : Math.max(1, summedWeight);
    if (denom <= 0)
        return [];
    let major = subagents;
    let tail: AgentConvRow[] = [];
    if (subagents.length > SUBAGENT_BAR_FOLD_AFTER) {
        const keep: AgentConvRow[] = [];
        const small: AgentConvRow[] = [];
        for (const c of subagents) {
            if (weightOf(c) / denom >= SUBAGENT_BAR_MIN_SHARE)
                keep.push(c);
            else
                small.push(c);
        }
        if (small.length >= 2) {
            major = keep;
            tail = small;
        }
    }
    const segments: SubagentBarSegment[] = [];
    let prevRole = '';
    let alt = false;
    for (const c of major) {
        const w = weightOf(c);
        if (w <= 0)
            continue;
        const roleKey = c.role === 'coordinator' ? 'subagent' : c.role;
        if (roleKey === prevRole)
            alt = !alt;
        else {
            prevRole = roleKey;
            alt = false;
        }
        segments.push({
            key: `conv-${c.conversationId}`,
            kind: 'subagent',
            label: `${c.roleLabel} #${c.conversationId}`,
            sublabel: c.title,
            conversationId: c.conversationId,
            role: c.role,
            model: c.model,
            count: 1,
            calls: c.calls,
            cost: c.cost,
            share: useCost ? c.cost / denom : w / denom,
            weight: w,
            colorClass: agentRoleColor(roleKey, alt),
        });
    }
    if (tail.length > 0) {
        const tailWeight = tail.reduce((s, c) => s + weightOf(c), 0);
        const tailCost = tail.reduce((s, c) => s + c.cost, 0);
        const tailCalls = tail.reduce((s, c) => s + c.calls, 0);
        if (tailWeight > 0) {
            segments.push({
                key: 'tail-other',
                kind: 'other',
                label: `${tail.length} smaller subagents`,
                role: 'other',
                count: tail.length,
                calls: tailCalls,
                cost: tailCost,
                share: useCost ? tailCost / denom : tailWeight / denom,
                weight: tailWeight,
                colorClass: 'role-color-other',
            });
        }
    }
    if (root) {
        const rootWeight = weightOf(root);
        if (rootWeight > 0) {
            segments.push({
                key: `root-${root.conversationId}`,
                kind: 'root',
                label: `${root.roleLabel} #${root.conversationId}`,
                sublabel: 'Branch root',
                conversationId: root.conversationId,
                role: root.role,
                model: root.model,
                count: 1,
                calls: root.calls,
                cost: root.cost,
                share: useCost ? root.cost / denom : rootWeight / denom,
                weight: rootWeight,
                colorClass: 'role-color-root',
            });
        }
    }
    return segments;
}
const intFmt = new Intl.NumberFormat('en-US');
const clockFmt = new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
});
const shortDateFmt = new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
});
export const fmtInt = (n: number): string => intFmt.format(Math.round(n));
export const fmtClock = (ms: number): string => (ms > 0 ? clockFmt.format(ms) : '—');
export const fmtDateShort = (ms: number): string => (ms > 0 ? shortDateFmt.format(ms) : '—');
export function fmtTokens(n: number): string {
    if (!Number.isFinite(n) || n <= 0)
        return '0';
    if (n < 1000)
        return String(Math.round(n));
    if (n < 1000000) {
        const k = n / 1000;
        return k >= 100 ? `${k.toFixed(1)}k` : k >= 10 ? `${k.toFixed(1)}k` : `${k.toFixed(1)}k`;
    }
    const m = n / 1000000;
    return m >= 100 ? `${m.toFixed(1)}M` : `${m.toFixed(2)}M`;
}
export function fmtCost(cost: number, precision?: 'full'): string {
    if (!Number.isFinite(cost) || cost <= 0)
        return '$0.00';
    if (precision === 'full')
        return `$${cost.toFixed(4)}`;
    if (cost < 0.01)
        return `$${cost.toFixed(4)}`;
    if (cost < 0.1)
        return `$${cost.toFixed(3)}`;
    return `$${cost.toFixed(2)}`;
}
export function fmtCostCompact(cost: number): string {
    if (!Number.isFinite(cost) || cost <= 0)
        return '$0.00';
    if (cost < 0.005)
        return '<$0.01';
    return `$${cost.toFixed(2)}`;
}
export function fmtSharePct(share: number): string {
    if (!Number.isFinite(share) || share <= 0)
        return '0.0%';
    return `${(share * 100).toFixed(1)}%`;
}
export function fmtDurationShort(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0)
        return '0s';
    if (ms < 1000)
        return `${Math.round(ms)}ms`;
    const totalSec = Math.round(ms / 1000);
    if (totalSec < 60)
        return `${totalSec}s`;
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0)
        return s > 0 && h < 3 ? `${h}h ${m}m ${s}s` : `${h}h ${m}m`;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
}
export function fmtSeconds(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0)
        return '0.0s';
    return `${(ms / 1000).toFixed(1)}s`;
}
export function fmtPct(pct: number): string {
    if (!Number.isFinite(pct) || pct <= 0)
        return '0.0%';
    return `${pct.toFixed(1)}%`;
}
export type AxisTick = {
    at: number;
    label: string;
    isNow?: boolean;
};
export function axisTicks(window: WindowName, since: number, until: number): AxisTick[] {
    if (window === '30m') {
        return [
            { at: 0, label: '-30m' },
            { at: 1 / 3, label: '-20m' },
            { at: 2 / 3, label: '-10m' },
            { at: 1, label: 'now', isNow: true },
        ];
    }
    if (window === '2h') {
        return [
            { at: 0, label: '-2h' },
            { at: 0.25, label: '-1h 30m' },
            { at: 0.5, label: '-1h' },
            { at: 0.75, label: '-30m' },
            { at: 1, label: 'now', isNow: true },
        ];
    }
    if (window === '24h') {
        return [
            { at: 0, label: '-24h' },
            { at: 0.25, label: '-18h' },
            { at: 0.5, label: '-12h' },
            { at: 0.75, label: '-6h' },
            { at: 1, label: 'now', isNow: true },
        ];
    }
    const span = Math.max(1, until - since);
    const fmt = span > 36 * 3600000 ? fmtDateShort : fmtClock;
    return [
        { at: 0, label: fmt(since) },
        { at: 0.5, label: fmt(since + span / 2) },
        { at: 1, label: 'now', isNow: true },
    ];
}
export function runPlacement(run: Pick<StatsRun, 'start' | 'end'>, since: number, until: number): {
    leftPct: number;
    widthPct: number;
} | null {
    const span = until - since;
    if (span <= 0)
        return null;
    const clampedStart = Math.max(since, run.start);
    const clampedEnd = Math.min(until, Math.max(run.end, run.start));
    if (clampedEnd < since || clampedStart > until)
        return null;
    const left = (clampedStart - since) / span;
    const right = (clampedEnd - since) / span;
    return {
        leftPct: Math.max(0, Math.min(99.7, left * 100)),
        widthPct: Math.max(0.3, (right - left) * 100),
    };
}
export type RolledMetrics = {
    calls: number;
    modelMs: number;
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
    cacheHitPct: number;
    cost: number;
};
export type DescendantRun = {
    conversation: number;
    run: StatsRun;
};
export type TimelineRow = {
    key: string;
    group?: string;
    lane: StatsLane;
    depth: number;
    last: boolean;
    through: boolean[];
    descendantCount: number;
    descendantLabel: string;
    collapsed: boolean;
    hasRunningDescendant: boolean;
    display: RolledMetrics;
    descendantRuns: DescendantRun[];
};
function ownMetrics(lane: StatsLane): RolledMetrics {
    return {
        calls: lane.calls,
        modelMs: lane.modelMs,
        input: lane.input,
        cacheRead: lane.cacheRead,
        cacheWrite: lane.cacheWrite,
        output: lane.output,
        cacheHitPct: lane.cacheHitPct,
        cost: lane.cost,
    };
}
function computeCacheHitPct(input: number, cacheRead: number, cacheWrite: number): number {
    const denom = input + cacheRead + cacheWrite;
    if (denom <= 0)
        return 0;
    return Math.round((cacheRead / denom) * 1000) / 10;
}
function descendantLabelWord(descendants: readonly StatsLane[]): string {
    const count = descendants.length;
    const kinds = new Set<string>();
    for (const lane of descendants) {
        kinds.add(lane.agent ?? '');
    }
    if (kinds.size === 1) {
        const only = [...kinds][0];
        if (only === 'worker')
            return count === 1 ? 'worker' : 'workers';
        if (only === 'scout')
            return count === 1 ? 'scout' : 'scouts';
        if (only === 'reviewer')
            return count === 1 ? 'reviewer' : 'reviewers';
        if (only === 'designer')
            return count === 1 ? 'designer' : 'designers';
    }
    return count === 1 ? 'subagent' : 'subagents';
}
function buildHierarchy(lanes: readonly StatsLane[]): {
    childrenOf: Map<number, StatsLane[]>;
    roots: StatsLane[];
} {
    const byId = new Map<number, StatsLane>(lanes.map((l) => [l.conversation, l]));
    const childrenOf = new Map<number, StatsLane[]>();
    const roots: StatsLane[] = [];
    const createsCycle = (id: number, parentId: number): boolean => {
        let cur: number | undefined = parentId;
        const seen = new Set<number>([id]);
        while (cur !== undefined) {
            if (seen.has(cur))
                return true;
            seen.add(cur);
            cur = byId.get(cur)?.parent;
        }
        return false;
    };
    for (const lane of lanes) {
        if (lane.parent !== undefined &&
            byId.has(lane.parent) &&
            lane.parent !== lane.conversation &&
            !createsCycle(lane.conversation, lane.parent)) {
            const list = childrenOf.get(lane.parent);
            if (list)
                list.push(lane);
            else
                childrenOf.set(lane.parent, [lane]);
        }
        else {
            roots.push(lane);
        }
    }
    return { childrenOf, roots };
}
export function collapsibleParentIds(lanes: readonly StatsLane[]): number[] {
    const { childrenOf } = buildHierarchy(lanes);
    const ids: number[] = [];
    for (const [parentId, kids] of childrenOf) {
        if (kids.length > 0)
            ids.push(parentId);
    }
    return ids;
}
type SubtreeSummary = {
    descendants: StatsLane[];
    descendantLabel: string;
    rolled: RolledMetrics;
    descendantRuns: DescendantRun[];
    hasRunningDescendant: boolean;
    subtreeRunning: boolean;
    subtreeLastEnd: number;
};
export function buildTimelineRows(lanes: readonly StatsLane[], expanded: ReadonlySet<number>, mode: GroupMode): TimelineRow[] {
    const { childrenOf, roots } = buildHierarchy(lanes);
    const summaries = new Map<number, SubtreeSummary>();
    const summarize = (lane: StatsLane): SubtreeSummary => {
        const existing = summaries.get(lane.conversation);
        if (existing)
            return existing;
        const kids = childrenOf.get(lane.conversation) ?? [];
        const descendants: StatsLane[] = [];
        const descendantRuns: DescendantRun[] = [];
        let calls = lane.calls;
        let modelMs = lane.modelMs;
        let input = lane.input;
        let cacheRead = lane.cacheRead;
        let cacheWrite = lane.cacheWrite;
        let output = lane.output;
        let cost = lane.cost;
        let hasRunningDescendant = false;
        let subtreeLastEnd = lane.runs.at(-1)?.end ?? 0;
        for (const child of kids) {
            const childSummary = summarize(child);
            descendants.push(child, ...childSummary.descendants);
            calls += childSummary.rolled.calls;
            modelMs += childSummary.rolled.modelMs;
            input += childSummary.rolled.input;
            cacheRead += childSummary.rolled.cacheRead;
            cacheWrite += childSummary.rolled.cacheWrite;
            output += childSummary.rolled.output;
            cost += childSummary.rolled.cost;
            if (childSummary.subtreeRunning)
                hasRunningDescendant = true;
            if (childSummary.subtreeLastEnd > subtreeLastEnd)
                subtreeLastEnd = childSummary.subtreeLastEnd;
            for (const r of child.runs)
                descendantRuns.push({ conversation: child.conversation, run: r });
            for (const dr of childSummary.descendantRuns)
                descendantRuns.push(dr);
        }
        descendantRuns.sort((a, b) => a.run.start - b.run.start || a.conversation - b.conversation);
        const summary: SubtreeSummary = {
            descendants,
            descendantLabel: descendants.length > 0 ? descendantLabelWord(descendants) : '',
            rolled: {
                calls,
                modelMs,
                input,
                cacheRead,
                cacheWrite,
                output,
                cacheHitPct: computeCacheHitPct(input, cacheRead, cacheWrite),
                cost,
            },
            descendantRuns,
            hasRunningDescendant,
            subtreeRunning: lane.running || hasRunningDescendant,
            subtreeLastEnd,
        };
        summaries.set(lane.conversation, summary);
        return summary;
    };
    for (const root of roots)
        summarize(root);
    const sortSiblings = (items: StatsLane[]) => items.sort((a, b) => {
        const aSum = summaries.get(a.conversation)!;
        const bSum = summaries.get(b.conversation)!;
        if (mode === 'cost')
            return bSum.rolled.cost - aSum.rolled.cost || bSum.subtreeLastEnd - aSum.subtreeLastEnd || b.conversation - a.conversation;
        if (mode === 'time')
            return bSum.rolled.modelMs - aSum.rolled.modelMs || bSum.subtreeLastEnd - aSum.subtreeLastEnd || b.conversation - a.conversation;
        return ((bSum.subtreeRunning ? 1 : 0) - (aSum.subtreeRunning ? 1 : 0) ||
            bSum.subtreeLastEnd - aSum.subtreeLastEnd ||
            b.conversation - a.conversation);
    });
    // Projects are the top-level grouping. Within each project, sessions follow the selected sort.
    const projectGroups = new Map<string, StatsLane[]>();
    for (const root of roots) {
        const key = root.project ?? 'Global';
        const group = projectGroups.get(key);
        if (group) group.push(root);
        else projectGroups.set(key, [root]);
    }
    const orderedRoots: StatsLane[] = [];
    for (const group of [...projectGroups.keys()].sort((a, b) => a.localeCompare(b))) {
        const items = projectGroups.get(group)!;
        sortSiblings(items);
        orderedRoots.push(...items);
    }
    roots.splice(0, roots.length, ...orderedRoots);
    for (const list of childrenOf.values())
        sortSiblings(list);
    const rows: TimelineRow[] = [];
    const visit = (lane: StatsLane, depth: number, last: boolean, through: boolean[]) => {
        const kids = childrenOf.get(lane.conversation) ?? [];
        const summary = summaries.get(lane.conversation)!;
        const hasChildren = kids.length > 0;
        const collapsed = hasChildren && !expanded.has(lane.conversation);
        rows.push({
            key: `lane-${lane.conversation}`,
            ...(depth === 0 ? { group: lane.project ?? 'Global' } : {}),
            lane,
            depth,
            last,
            through,
            descendantCount: summary.descendants.length,
            descendantLabel: summary.descendantLabel,
            collapsed,
            hasRunningDescendant: collapsed && summary.hasRunningDescendant,
            display: collapsed ? summary.rolled : ownMetrics(lane),
            descendantRuns: collapsed ? summary.descendantRuns : [],
        });
        if (!hasChildren || collapsed)
            return;
        const childThrough = depth > 0 ? [...through, !last] : through;
        kids.forEach((child, idx) => visit(child, depth + 1, idx === kids.length - 1, childThrough));
    };
    roots.forEach((root, idx) => visit(root, 0, idx === roots.length - 1, []));
    return rows;
}
