import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type AppProps, useAction, useHeld, DescriptionIcon } from "@earendil-works/pi-roam/v1/web";
import type { SidePartProps as TranscriptSidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { StatsData } from "./contract.ts";
import {
  buildTimelineRows,
  collapsibleParentIds,
  fmtCost,
  fmtDurationShort,
  fmtPct,
  fmtSeconds,
  fmtTokens,
  GROUP_MODES,
  modelTone,
  WINDOW_NAMES,
  type GroupMode,
  type TimelineRow,
} from "./format.ts";
import { AgentTimeline, type Selection } from "./timeline.tsx";
import { BranchDetailWorkspace } from "./breakdown.tsx";
import { RunInspector, TurnsAndPromptPanel, type CallFn } from "./inspector.tsx";
import type { BranchBreakdownResult, ModelStat, TimelineSnapshot, WindowName } from "./refs.ts";
import "./stats-app.css";

function ByModelTable({ models, window, activeFilter, onToggleFilter }: { models: ModelStat[]; window: WindowName; activeFilter: string | null; onToggleFilter: (key: string) => void }) {
  const maxCost = Math.max(0, ...models.map((m) => m.cost));
  const maxCalls = Math.max(0, ...models.map((m) => m.calls));
  return (
    <section className="st-card st-models">
      <div className="st-card-head">
        <div className="st-card-title"><span className="st-model-glyph">◈</span><b>By model</b><span className="st-muted">{models.length} {models.length === 1 ? "model" : "models"}</span></div>
        <span className="st-muted">{window === "all" ? "all history" : `${window} window`}</span>
      </div>
      {models.length === 0 ? <p className="st-empty">No model calls in this window.</p> : (
        <div className="st-table-scroll">
          <table className="st-table st-model-table">
            <thead>
              <tr><th className="st-left">Model</th><th className="st-hide-md">Share</th><th>Calls</th><th className="st-hide-sm">Uncached</th><th className="st-hide-sm">Cache read</th><th className="st-hide-sm">Output</th><th className="st-hide-lg">Reasoning</th><th className="st-hide-sm">Cache hit</th><th className="st-hide-xl">Avg. call</th><th>Cost</th></tr>
            </thead>
            <tbody>
              {models.map((model) => {
                const tone = modelTone(model.model);
                const share = maxCost > 0 ? Math.max(2, (model.cost / maxCost) * 100) : maxCalls > 0 ? Math.max(2, (model.calls / maxCalls) * 100) : 0;
                return (
                  <tr key={model.key} className={activeFilter === model.key ? "st-model-filtered" : ""} onClick={() => onToggleFilter(model.key)}>
                    <td className="st-left">
                      <div className="st-model-name"><span className={`st-dot ${tone.dot}`} /><b>{model.model}</b><span className={`st-provider-label ${model.subscription ? "st-sub-label" : ""}`}>{model.providerLabel}</span></div>
                    </td>
                    <td className="st-hide-md"><div className="st-share-bar"><i className={tone.fill} style={{ width: `${share}%` }} /></div></td>
                    <td>{model.calls}</td>
                    <td className="st-hide-sm">{fmtTokens(model.input)}</td>
                    <td className="st-hide-sm">{fmtTokens(model.cacheRead)}</td>
                    <td className="st-hide-sm">{fmtTokens(model.output)}</td>
                    <td className="st-hide-lg">{fmtTokens(model.reasoning)}</td>
                    <td className="st-hide-sm">{fmtPct(model.cacheHitPct)}</td>
                    <td className="st-hide-xl">{fmtSeconds(model.avgCallMs)}</td>
                    <td className="st-strong">{fmtCost(model.cost)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function StatsSide(props: TranscriptSidePartProps<undefined>) { void props; return <StatsDashboard />; }
export function StatsApp(_props: AppProps<undefined>) { return <StatsDashboard />; }

function StatsDashboard() {
  const [windowName, setWindow] = useState<WindowName>("2h");
  const [groupMode, setGroupMode] = useState<GroupMode>("recent");
  const [modelFilter, setModelFilter] = useState<string | null>(null);
  const [selected, setSelected] = useState<Selection>();
  const [expandedDetail, setExpandedDetail] = useState(false);
  const [expandedParents, setExpandedParents] = useState<Set<number>>(new Set());
  const [snapshot, setSnapshot] = useState<TimelineSnapshot>();
  const [allModels, setAllModels] = useState<ModelStat[]>([]);
  const [error, setError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [breakdown, setBreakdown] = useState<BranchBreakdownResult>();
  const [breakdownError, setBreakdownError] = useState<string>();
  const [breakdownLoading, setBreakdownLoading] = useState(false);
  const held = useHeld(StatsData, {}, []);
  const plain = held.kind === "ready" ? held.held.plain : undefined;
  const action = useAction(plain);
  const plainRef = useRef<typeof plain>(plain);
  plainRef.current = plain;
  const actionRef = useRef(action);
  actionRef.current = action;
  const call: CallFn = useCallback(async (method, args = {}) => {
    const current = plainRef.current;
    if (!current) throw new Error("Stats is not ready");
    const result = await actionRef.current.overlap((ctx) => (current as any)[method](args, ctx));
    if (result.kind === "done") return result.value;
    throw new Error(String((result.error as any)?.message ?? result.error ?? "Stats request failed"));
  }, []);

  useEffect(() => {
    if (held.kind !== "ready") return;
    let cancelled = false;
    const load = () => {
      void call("timeline", { window: windowName, model: modelFilter ?? "" }).then((result) => {
        if (cancelled) return;
        setSnapshot(result as TimelineSnapshot);
        setError(undefined);
      }).catch((err) => { if (!cancelled) setError(String(err?.message ?? err)); });
    };
    load();
    const timer = setInterval(load, 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [held.kind, windowName, modelFilter, reloadTick, call]);

  useEffect(() => {
    if (held.kind !== "ready") return;
    let cancelled = false;
    void call("timeline", { window: windowName, model: "" }).then((result) => {
      if (!cancelled) setAllModels((result as TimelineSnapshot).models);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [held.kind, windowName, reloadTick, call]);

  useEffect(() => {
    if (held.kind !== "ready" || !selected) { setBreakdown(undefined); return; }
    let cancelled = false;
    const load = () => {
      setBreakdownLoading(true);
      void call("breakdown", { conversation: selected.conversation, scope: selected.scope, window: windowName, ...(selected.runStart === undefined ? {} : { runStart: selected.runStart }) }).then((result) => {
        if (cancelled) return;
        setBreakdown(result as BranchBreakdownResult);
        setBreakdownError(undefined);
        setBreakdownLoading(false);
      }).catch((err) => { if (!cancelled) { setBreakdownError(String(err?.message ?? err)); setBreakdownLoading(false); } });
    };
    load();
    const timer = setInterval(load, 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [held.kind, selected?.conversation, selected?.scope, selected?.runStart, windowName, reloadTick, call]);

  useEffect(() => {
    if (!selected) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (expandedDetail) setExpandedDetail(false);
      else setSelected(undefined);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [selected, expandedDetail]);

  const collapsibleIds = useMemo(() => snapshot ? collapsibleParentIds(snapshot.lanes) : [], [snapshot]);
  const anyExpanded = useMemo(() => collapsibleIds.some((id) => expandedParents.has(id)), [collapsibleIds, expandedParents]);
  const rows = useMemo(() => snapshot ? buildTimelineRows(snapshot.lanes, expandedParents, groupMode) : [], [snapshot, expandedParents, groupMode]);
  const collapsedBranches = useMemo(() => snapshot ? buildTimelineRows(snapshot.lanes, new Set(), "recent") : [], [snapshot]);
  const toggleExpand = (parent: number) => {
    setExpandedParents((previous) => {
      const next = new Set(previous);
      if (!next.delete(parent)) next.add(parent);
      return next;
    });
  };
  const toggleAll = () => setExpandedParents(anyExpanded ? new Set() : new Set(collapsibleIds));
  const handleSelect = (next: Selection) => {
    setSelected((previous) => {
      if (previous && previous.conversation === next.conversation && previous.runStart === next.runStart && previous.scope === next.scope) {
        setExpandedDetail(false);
        return undefined;
      }
      return next;
    });
  };
  const selectSubagent = (conversationId: number) => {
    const parentRow = collapsedBranches.find((row) => row.lane.conversation === conversationId);
    setSelected({ conversation: conversationId, scope: parentRow && parentRow.descendantCount > 0 ? "branch" : "conversation" });
  };
  const refreshPricing = async () => {
    setRefreshing(true);
    try { await call("refreshPricing", {}); setReloadTick((tick) => tick + 1); }
    catch (err) { setError(String((err as any)?.message ?? err)); }
    finally { setRefreshing(false); }
  };

  if (held.kind === "failed") return <div className="st-root"><div className="st-error">Stats failed to connect: {held.error}</div></div>;
  if (held.kind === "unavailable") return <div className="st-root"><div className="st-error">Stats is unavailable for this account.</div></div>;
  const showingFullDetail = expandedDetail && selected !== undefined;
  const availableModels = modelFilter ? allModels : snapshot?.models ?? [];
  const activeModelLabel = modelFilter ? modelFilter.slice(modelFilter.indexOf("/") + 1 || 0) : "All models";
  const activeGroupLabel = GROUP_MODES.find((mode) => mode.value === groupMode)?.label ?? "Sort by recent";
  const pricingFootnote = (() => {
    const source = snapshot?.pricingSource;
    if (source === "models.dev") return "API costs via models.dev (live)";
    if (source === "models.dev-cache") return "API costs via models.dev (cached)";
    return snapshot?.summary.cost && snapshot.summary.cost > 0 ? "Pi Roam configured model costs" : "API costs via configured model rates";
  })();

  return (
    <div className="st-root">
      <header className="st-toolbar">
        <div className="st-toolbar-left">
          <span className="st-app-title"><DescriptionIcon /><b>Stats</b></span>
          <span className="st-divider" />
          <div className="st-segmented st-window-tabs" aria-label="Stats time window">
            {WINDOW_NAMES.map((name) => <button key={name} type="button" className={windowName === name ? "active" : ""} onClick={() => setWindow(name)}>{name}</button>)}
          </div>
          <span className="st-divider st-divider-sm" />
          <label className="st-select-button" title="Filter by model">
            <span className="st-select-icon">▽</span>
            <select aria-label={`Filter by model: ${activeModelLabel}`} value={modelFilter ?? ""} onChange={(event) => setModelFilter(event.target.value || null)}>
              <option value="">All models</option>
              {availableModels.map((model) => <option key={model.key} value={model.key}>{model.model} · {model.providerLabel}</option>)}
            </select>
          </label>
          <label className="st-select-button" title="Sort timeline">
            <span className="st-select-icon">▤</span>
            <select aria-label={`Timeline sort: ${activeGroupLabel}`} value={groupMode} onChange={(event) => setGroupMode(event.target.value as GroupMode)}>
              {GROUP_MODES.map((mode) => <option key={mode.value} value={mode.value}>{mode.label}</option>)}
            </select>
          </label>
          <button type="button" className={`st-icon-button ${refreshing ? "st-spinning" : ""}`} aria-label="Refresh models.dev pricing" title="Refresh API pricing from models.dev" disabled={refreshing} onClick={() => void refreshPricing()}>↻</button>
          {showingFullDetail ? <span className="st-detail-crumb">Σ Token Accountant <span>/</span> Session detail</span> : null}
        </div>
      </header>
      <div className="st-layout">
        {!showingFullDetail ? (
          <main className={`st-main ${selected ? "st-main-drawer" : ""}`}>
            <div className="st-main-inner">
              {!snapshot ? <p className="st-loading">{error ? `Stats failed: ${error}` : "Loading stats…"}</p> : (
                <>
                  <section className="st-summary-strip" aria-label="Window summary">
                    <div className="st-sum"><div className="st-sum-value"><b>{snapshot.summary.calls}</b><span>{snapshot.summary.calls === 1 ? "call" : "calls"}</span></div><div className="st-sum-sub">{snapshot.summary.conversations} {snapshot.summary.conversations === 1 ? "conversation" : "conversations"}</div></div>
                    <div className="st-sum"><div className="st-sum-value"><b>{fmtTokens(snapshot.summary.totalTokens)}</b><span>tokens</span></div><div className="st-sum-sub">{fmtTokens(snapshot.summary.input)} uncached · {fmtTokens(snapshot.summary.cacheRead)} cached · {fmtTokens(snapshot.summary.output)} out{snapshot.summary.reasoning > 0 ? ` (${fmtTokens(snapshot.summary.reasoning)} reasoning)` : ""}</div></div>
                    <div className="st-sum"><div className="st-sum-value"><b>{fmtPct(snapshot.summary.cacheHitPct)}</b><span>cache hit</span></div><div className="st-sum-sub">of input tokens</div></div>
                    <div className="st-sum"><div className="st-sum-value"><b>{fmtDurationShort(snapshot.summary.modelMs)}</b><span>model time</span></div><div className="st-sum-sub">{fmtSeconds(snapshot.summary.avgCallMs)} average call</div></div>
                    <div className="st-sum"><div className="st-sum-value"><b>{fmtCost(snapshot.summary.cost)}</b><span>API cost</span></div><div className="st-sum-sub">{pricingFootnote}{snapshot.summary.overheadCost > 0 ? ` (+${fmtCost(snapshot.summary.overheadCost)} ext)` : ""}</div></div>
                  </section>
                  {error ? <div className="st-error st-inline-error">Stats failed: {error}</div> : null}
                  <AgentTimeline
                    rows={rows}
                    window={snapshot.window}
                    since={snapshot.since}
                    until={snapshot.until}
                    compact={selected !== undefined}
                    showHierarchy={true}
                    canToggleAll={collapsibleIds.length > 0}
                    anyExpanded={anyExpanded}
                    selected={selected}
                    onToggleExpand={toggleExpand}
                    onToggleAll={toggleAll}
                    onSelect={handleSelect}
                  />
                  <ByModelTable models={snapshot.models} window={snapshot.window} activeFilter={modelFilter} onToggleFilter={(key) => setModelFilter((previous) => previous === key ? null : key)} />
                  <p className="st-footnote">{pricingFootnote} · Subscription providers are labeled <code>sub/&lt;provider&gt;</code> and priced at standard API rates · Uncached column excludes cacheRead · Reasoning is included in output.</p>
                </>
              )}
            </div>
          </main>
        ) : null}
        {selected && !showingFullDetail ? (
          <RunInspector
            conversation={selected.conversation}
            scope={selected.scope}
            runStart={selected.runStart}
            window={windowName}
            breakdown={breakdown}
            breakdownError={breakdownError}
            breakdownLoading={breakdownLoading}
            onChangeScope={(scope) => setSelected((previous) => previous ? { conversation: previous.conversation, scope } : undefined)}
            onClearRunFilter={() => setSelected((previous) => previous ? { conversation: previous.conversation, scope: previous.scope } : undefined)}
            onExpand={() => setExpandedDetail(true)}
            onClose={() => { setExpandedDetail(false); setSelected(undefined); }}
            onInspectConversation={selectSubagent}
            call={call}
          />
        ) : null}
        {selected && showingFullDetail ? (
          <BranchDetailWorkspace
            branches={collapsedBranches}
            selectedConversation={selected.conversation}
            scope={selected.scope}
            breakdown={breakdown}
            loading={breakdownLoading}
            error={breakdownError}
            onBackToTimeline={() => setExpandedDetail(false)}
            onSelectBranch={(conversationId, hasDescendants) => setSelected({ conversation: conversationId, scope: hasDescendants ? "branch" : "conversation" })}
            onSelectSubagent={selectSubagent}
            onChangeScope={(scope) => setSelected((previous) => previous ? { conversation: previous.conversation, scope } : undefined)}
            renderTurnsPanel={() => <TurnsAndPromptPanel conversation={selected.conversation} scope={selected.scope} runStart={selected.runStart} window={windowName} call={call} onInspectConversation={selectSubagent} />}
          />
        ) : null}
      </div>
    </div>
  );
}
