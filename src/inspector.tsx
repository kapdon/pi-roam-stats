import { useEffect, useState } from "react";
import { CheckIcon, ChevronRightIcon, ExpandLessIcon, ExpandMoreIcon, OpenInFullIcon, CloseIcon, DescriptionIcon } from "@earendil-works/pi-roam/v1/web";
import {
  agentRoleColor,
  featureHue,
  fmtClock,
  fmtCost,
  fmtDurationShort,
  fmtInt,
  fmtPct,
  fmtSeconds,
  fmtSharePct,
  fmtTokens,
  modelTone,
} from "./format.ts";
import {
  ContextGrowthPanel,
  CostBar,
  CostBreakdownTable,
  SubagentsCollapsible,
  ToolsBreakdownPanel,
} from "./breakdown.tsx";
import type { BranchBreakdownResult, BreakdownScope, InspectResult, WindowName } from "./refs.ts";

export type CallFn = (method: "timeline" | "inspect" | "breakdown" | "refreshPricing", args?: Record<string, unknown>) => Promise<any>;

export function TurnsAndPromptPanel({ conversation, scope, runStart, window, call, onInspectConversation }: {
  conversation: number;
  scope: BreakdownScope;
  runStart?: number;
  window: WindowName;
  call: CallFn;
  onInspectConversation?: (conversationId: number) => void;
}) {
  const [data, setData] = useState<InspectResult>();
  const [error, setError] = useState<string>();
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [promptIndex, setPromptIndex] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);
  const key = `${conversation}:${scope}:${runStart ?? ""}`;
  useEffect(() => { setPromptExpanded(false); setPromptIndex(null); }, [key]);
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      void call("inspect", { conversation, scope, window, ...(runStart === undefined ? {} : { runStart }) }).then((result) => {
        if (cancelled) return;
        setData(result as InspectResult);
        setError(undefined);
      }).catch((err) => { if (!cancelled) setError(String(err?.message ?? err)); });
    };
    load();
    const timer = setInterval(load, 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [conversation, scope, window, runStart, call]);
  if (!data) return <p className="st-loading">{error ? `Failed to load turns: ${error}` : "Loading turns & prompt…"}</p>;
  const prompts = data.prompts;
  const selectedPromptIndex = promptIndex === null || prompts.length === 0 ? null : Math.min(promptIndex, prompts.length - 1);
  const selectedPrompt = selectedPromptIndex === null ? undefined : prompts[selectedPromptIndex];
  const activePrompt = selectedPrompt ?? prompts[0];
  const visibleTurns = selectedPrompt
    ? data.turns.filter((turn) => turn.promptEntryId === selectedPrompt.entryId)
    : data.turns;
  const filteredTotals = (() => {
    let input = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let output = 0;
    let reasoning = 0;
    let modelMs = 0;
    let thinkMs = 0;
    let toolMs = 0;
    let cost = 0;
    let toolCalls = 0;
    for (const turn of visibleTurns) {
      input += turn.input;
      cacheRead += turn.cacheRead;
      cacheWrite += turn.cacheWrite;
      output += turn.output;
      reasoning += turn.reasoning;
      modelMs += turn.modelMs;
      thinkMs += turn.thinkMs;
      toolMs += turn.toolMs;
      cost += turn.cost;
      toolCalls += turn.tools.length;
    }
    const ordered = [...visibleTurns].sort((a, b) => a.at - b.at || a.entryId - b.entryId);
    const denom = input + cacheRead + cacheWrite;
    const cacheHitPct = denom > 0 ? Math.round((cacheRead / denom) * 1000) / 10 : 0;
    const last = ordered.at(-1);
    const first = ordered[0];
    const spanMs = last && first ? Math.max(0, last.at + last.modelMs - first.at) : 0;
    return {
      calls: visibleTurns.length,
      tools: toolCalls,
      input,
      cacheRead,
      cacheWrite,
      output,
      reasoning,
      cacheHitPct,
      modelMs,
      thinkMs,
      genMs: Math.max(0, modelMs - thinkMs),
      toolMs,
      wallMs: Math.max(modelMs, spanMs),
      cost,
    };
  })();
  const t = selectedPrompt ? filteredTotals : data.totals;
  const totalActive = t.thinkMs + t.genMs + t.toolMs;
  const thinkPct = totalActive > 0 ? (t.thinkMs / totalActive) * 100 : 0;
  const genPct = totalActive > 0 ? (t.genMs / totalActive) * 100 : 0;
  const toolPct = totalActive > 0 ? (t.toolMs / totalActive) * 100 : 0;
  const multi = data.scope === "branch" && data.hasDescendants;
  const copyPrompt = () => {
    if (!activePrompt) return;
    void navigator.clipboard?.writeText(activePrompt.text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); });
  };
  return (
    <div className="st-turns-panel">
      <section>
        <div className="st-section-head">
          <b>Prompt</b>
          {activePrompt ? (
            <div className="st-prompt-meta">
              <span>{activePrompt.kind}{activePrompt.sender ? ` · from ${activePrompt.sender}` : ""}</span>
              <button type="button" className="st-icon-link" aria-label="Copy prompt text" onClick={copyPrompt}>{copied ? <CheckIcon /> : "⧉"}</button>
            </div>
          ) : null}
        </div>
        {prompts.length > 0 ? (
          <div className="st-prompt-tabs">
            <button type="button" className={promptIndex === null ? "active" : ""} onClick={() => { setPromptIndex(null); setPromptExpanded(false); }}>All</button>
            {prompts.slice(0, 8).map((prompt, idx) => (
              <button key={prompt.entryId} type="button" className={selectedPromptIndex === idx ? "active" : ""} onClick={() => { setPromptIndex(idx); setPromptExpanded(false); }}>#{idx + 1} · e{prompt.entryId}</button>
            ))}
          </div>
        ) : null}
        {activePrompt ? (
          <div className="st-prompt-box">
            <p className={promptExpanded ? "" : "st-clamp-5"}>{activePrompt.text}</p>
            {activePrompt.text.length > 260 || activePrompt.text.includes("\n") ? (
              <button type="button" className="st-link-button st-small" onClick={() => setPromptExpanded(!promptExpanded)}>{promptExpanded ? <ExpandLessIcon /> : <ChevronRightIcon />}{promptExpanded ? "Collapse prompt" : "Expand prompt"}</button>
            ) : null}
          </div>
        ) : <p className="st-prompt-empty">No user or instruction prompt recorded in this conversation.</p>}
      </section>
      <section className="st-turns-section">
        <div className="st-section-head">
          <b>Time breakdown</b>
          <span>{fmtDurationShort(totalActive)} active{t.wallMs > totalActive * 1.15 ? ` · ${fmtDurationShort(t.wallMs)} span` : ""}</span>
        </div>
        <div className="st-time-bar">
          {thinkPct > 0 ? <i className="st-time-think" style={{ width: `${thinkPct}%` }} title={`Thinking: ${fmtDurationShort(t.thinkMs)}`} /> : null}
          {genPct > 0 ? <i className="st-time-gen" style={{ width: `${genPct}%` }} title={`Generation: ${fmtDurationShort(t.genMs)}`} /> : null}
          {toolPct > 0 ? <i className="st-time-tool" style={{ width: `${toolPct}%` }} title={`Tools: ${fmtDurationShort(t.toolMs)}`} /> : null}
        </div>
        <div className="st-time-legend">
          <span><i className="st-time-think" />Thinking <b>{fmtDurationShort(t.thinkMs)}</b></span>
          <span><i className="st-time-gen" />Generation <b>{fmtDurationShort(t.genMs)}</b></span>
          <span><i className="st-time-tool" />Tools <b>{fmtDurationShort(t.toolMs)}</b></span>
        </div>
      </section>
      <section className="st-turns-section">
        <div className="st-section-head"><b>Tokens &amp; cache</b><span>{fmtCost(t.cost, "full")} API cost</span></div>
        <div className="st-token-grid">
          <div><span>Uncached in</span><b>{fmtInt(t.input)}</b></div>
          <div><span>Cache read</span><b>{fmtInt(t.cacheRead)}</b></div>
          <div><span>Cache hit</span><b>{fmtPct(t.cacheHitPct)}</b></div>
          <div><span>Output</span><b>{fmtInt(t.output)}</b></div>
          <div><span>Reasoning</span><b>{fmtInt(t.reasoning)}</b></div>
          <div><span>Cache write</span><b>{fmtInt(t.cacheWrite)}</b></div>
        </div>
      </section>
      <section className="st-turns-section">
        <div className="st-section-head"><b>Turns</b><span>{selectedPrompt ? `${visibleTurns.length} ${visibleTurns.length === 1 ? "turn" : "turns"} for prompt #${selectedPromptIndex! + 1}` : data.turns.length < data.totalTurnsInWindow ? `Latest ${data.turns.length} of ${data.totalTurnsInWindow}` : `${data.turns.length} ${data.turns.length === 1 ? "turn" : "turns"}`}</span></div>
        {visibleTurns.length === 0 ? <p className="st-empty">{selectedPrompt ? "No turns for this prompt in the current window." : "No turns in this window."}</p> : (
          <div className="st-table-scroll">
            <table className="st-table st-turns-table">
              <thead>
                <tr>
                  <th className="st-left">Start<div>{multi ? "Agent · tool · stop" : "Tool · stop"}</div></th>
                  <th>Model<div>Think</div></th>
                  <th>Uncached<div>Cached</div></th>
                  <th>Out</th><th>Hit</th><th>Cost</th>
                </tr>
              </thead>
              <tbody>
                {visibleTurns.map((turn) => (
                  <tr key={`${turn.conversationId}:${turn.entryId}`} className={turn.stopReason === "error" || turn.errorMessage ? "st-turn-error" : ""}>
                    <td className="st-left">
                      <div className="st-turn-start"><span>{fmtClock(turn.at)}</span>{multi ? <button type="button" className="st-brand st-inline-link" onClick={() => onInspectConversation?.(turn.conversationId)}>#{turn.conversationId}</button> : null}</div>
                      <div className="st-turn-tools">{turn.tools.length > 0 ? turn.tools.join(", ") : "—"} · {turn.stopReason}</div>
                      {turn.errorMessage ? <div className="st-turn-error-text">{turn.errorMessage}</div> : null}
                    </td>
                    <td><div>{fmtSeconds(turn.modelMs)}</div><div className="st-turn-sub">{fmtSeconds(turn.thinkMs)}</div></td>
                    <td><div>{fmtTokens(turn.input)}</div><div className="st-turn-sub">{fmtTokens(turn.cacheRead)}</div></td>
                    <td>{fmtTokens(turn.output)}</td><td>{fmtPct(turn.cacheHitPct)}</td><td>{fmtCost(turn.cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function InspectorBreakdown({ detail, scope, onInspectConversation, call }: { detail: BranchBreakdownResult; scope: BreakdownScope; onInspectConversation: (id: number) => void; call: CallFn }) {
  const [subagentsOpen, setSubagentsOpen] = useState(false);
  const isBranchScope = detail.scope === "branch" || scope === "branch";
  if (detail.calls === 0) return <p className="st-empty">No model calls in this window.</p>;
  return (
    <div className="st-inspector-breakdown">
      <section>
        <div className="st-section-head"><h3>Where the cost goes</h3><span>Share of API cost</span></div>
        <CostBar groups={detail.groups} total={detail.cost} variant="compact" />
        <CostBreakdownTable groups={detail.groups} overheadCost={detail.overheadCost} unloggedCost={detail.unloggedCost} unloggedShare={detail.unloggedShare} variant="compact" />
      </section>
      {isBranchScope && detail.agents.subagentCount > 0 ? (
        <section aria-label="Subagents">
          <SubagentsCollapsible data={detail} open={subagentsOpen} onOpenChange={setSubagentsOpen} onInspectConversation={onInspectConversation} />
        </section>
      ) : null}
      <section className="st-breakdown-rule">
        <div className="st-section-head"><h3>Tools <span>({detail.tools.called}/{detail.tools.declared})</span></h3><span>{detail.tools.totalCalls} {detail.tools.totalCalls === 1 ? "call" : "calls"} · {fmtCost(detail.tools.totalCost)} ({fmtSharePct(detail.tools.share)})</span></div>
        <ToolsBreakdownPanel data={detail} />
      </section>
      {detail.growth ? (
        <section className="st-breakdown-rule">
          <div className="st-section-head"><h3>Context growth &amp; first request</h3><span>{detail.growth.calls} {detail.growth.calls === 1 ? "call" : "calls"}</span></div>
          <div className="st-growth-box"><ContextGrowthPanel compact firstRequest={detail.firstRequest} growth={detail.growth} /></div>
        </section>
      ) : null}
    </div>
  );
}

export function RunInspector({ conversation, scope, runStart, window, breakdown, breakdownError, breakdownLoading, onExpand, onClearRunFilter, onClose, onChangeScope, onInspectConversation, call }: {
  conversation: number;
  scope: BreakdownScope;
  runStart?: number;
  window: WindowName;
  breakdown?: BranchBreakdownResult;
  breakdownError?: string;
  breakdownLoading: boolean;
  onExpand: () => void;
  onClearRunFilter: () => void;
  onClose: () => void;
  onChangeScope: (scope: BreakdownScope) => void;
  onInspectConversation: (id: number) => void;
  call: CallFn;
}) {
  const [tab, setTab] = useState<"breakdown" | "turns">(runStart !== undefined ? "turns" : "breakdown");
  useEffect(() => { setTab(runStart !== undefined ? "turns" : "breakdown"); }, [conversation, runStart]);
  const bd = breakdown;
  const isBranchScope = runStart === undefined && (bd?.scope === "branch" || scope === "branch");
  const title = runStart !== undefined ? "Run inspector" : bd?.hasDescendants ? "Session inspector" : "Agent inspector";
  const costLabel = runStart !== undefined ? "Run cost" : bd?.scope === "branch" && bd.hasDescendants ? "Session cost" : "Agent cost";
  return (
    <aside className="st-inspector" aria-label="Run inspector">
      <div className="st-inspector-head">
        <div className="st-inspector-title"><DescriptionIcon /><b>{title}</b>{runStart !== undefined ? <button type="button" className="st-pill-button" onClick={onClearRunFilter}>Show all runs</button> : null}</div>
        <div className="st-inspector-actions">
          <button type="button" className="st-icon-button" aria-label="Expand branch detail" onClick={onExpand} title="Expand to full branch detail"><OpenInFullIcon /></button>
          <button type="button" className="st-icon-button" aria-label="Close inspector" onClick={onClose}><CloseIcon /></button>
        </div>
      </div>
      {!bd ? <p className="st-loading st-inspector-loading">{breakdownError ? `Failed to compute breakdown: ${breakdownError}` : breakdownLoading ? "Computing Token Accountant breakdown…" : "Loading…"}</p> : (
        <>
          <div className="st-inspector-summary">
            <div className="st-inspector-top">
              <div className="st-inspector-id">
                <div className="st-inspector-name-row"><b className="st-inspector-name">{bd.title}</b><span>#{bd.conversation}</span>{bd.running ? <em className="st-running">● running</em> : null}</div>
                {bd.parent !== undefined ? <button type="button" className="st-parent-link" onClick={() => onInspectConversation(bd.parent!)}>← {bd.parentFeature ?? `#${bd.parent}`}</button> : null}
                <div className="st-inspector-stats">
                  {bd.scope === "branch" && bd.hasDescendants ? <><span>{bd.conversationsCount} conversations</span><span>·</span><span>{bd.calls} {bd.calls === 1 ? "call" : "calls"}</span></> : <><span><i className={`st-dot ${modelTone(bd.primaryModel).dot}`} />{bd.primaryModel}</span><span>·</span><span>{bd.calls} {bd.calls === 1 ? "call" : "calls"}</span></>}
                  <span>·</span><span>{fmtPct(bd.cacheHitPct)} cache hit</span>
                </div>
              </div>
              <div className="st-inspector-cost"><b>{fmtCost(bd.cost)}</b><span>{costLabel}</span></div>
            </div>
            <div className="st-inspector-scope">
              {bd.hasDescendants && runStart === undefined ? (
                <div className="st-segmented">
                  <button type="button" className={scope === "branch" ? "active" : ""} onClick={() => onChangeScope("branch")}>Session ({bd.descendantCount + 1})</button>
                  <button type="button" className={scope === "conversation" ? "active" : ""} onClick={() => onChangeScope("conversation")}>#{bd.conversation} only</button>
                </div>
              ) : <span className="st-provider-label">{bd.providerLabel}</span>}
              <span className="st-accountant-label"><i>Σ</i> Token Accountant</span>
            </div>
          </div>
          <div className="st-inspector-tabs">
            <button type="button" className={tab === "breakdown" ? "active" : ""} onClick={() => setTab("breakdown")}>Breakdown</button>
            <button type="button" className={tab === "turns" ? "active" : ""} onClick={() => setTab("turns")}>Turns <span>({bd.calls})</span></button>
          </div>
          <div className="st-inspector-body">
            {tab === "breakdown" ? <InspectorBreakdown detail={bd} scope={scope} onInspectConversation={onInspectConversation} call={call} /> : <TurnsAndPromptPanel conversation={conversation} scope={scope} runStart={runStart} window={window} call={call} onInspectConversation={onInspectConversation} />}
          </div>
        </>
      )}
    </aside>
  );
}
