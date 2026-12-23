import { useState, type ReactNode } from "react";
import { ArrowBackIcon, ChevronRightIcon, ExpandLessIcon, ExpandMoreIcon, OpenInNewIcon } from "@earendil-works/pi-roam/v1/web";
import {
  agentRoleColor,
  buildSubagentBarSegments,
  fmtCost,
  fmtCostCompact,
  fmtDurationShort,
  fmtInt,
  fmtPct,
  fmtSharePct,
  fmtTokens,
  type TimelineRow,
} from "./format.ts";
import type {
  AgentConvRow,
  BranchBreakdownResult,
  BreakdownScope,
  ContextGrowth,
  CostGroupKey,
  CostGroupRow,
  FirstRequestBreakdown,
} from "./refs.ts";

const UNLOGGED_HIDE_SHARE = 0.001;
const UNLOGGED_HIDE_COST = 0.005;

function visibleGroups(groups: readonly CostGroupRow[]): CostGroupRow[] {
  return groups.filter((group) => {
    if (group.cost <= 0) return false;
    if (group.group === "other" && group.share < UNLOGGED_HIDE_SHARE && group.cost < UNLOGGED_HIDE_COST) return false;
    return true;
  });
}

export function CostBar({ groups, total, variant }: { groups: readonly CostGroupRow[]; total: number; variant: "compact" | "hero" | "rail" }) {
  const shown = visibleGroups(groups);
  return (
    <div className={`st-cost-bar st-cost-${variant}`} aria-label={`Cost breakdown bar: ${fmtCost(total)}`}>
      {shown.map((group) => {
        const share = total > 0 ? group.cost / total : 0;
        const showFull = variant === "hero" ? share >= 0.14 : variant === "compact" ? share >= 0.28 : false;
        const showPct = !showFull && ((variant === "hero" && share >= 0.035) || (variant === "compact" && share >= 0.12));
        const style = { flex: `${Math.max(group.cost, 1e-6)} 1 0px` };
        if (variant === "rail") return <span key={group.group} aria-hidden="true" className={`st-cost-segment group-${group.group}`} style={style} />;
        return (
          <span key={group.group} className={`st-cost-segment group-${group.group}`} style={style} title={`${group.label}: ${fmtCost(group.cost, "full")} (${fmtSharePct(share)})`}>
            {showFull ? <span>{fmtSharePct(share)}<span className="st-cost-label">{group.label}</span></span> : showPct ? <span>{fmtSharePct(share)}</span> : null}
          </span>
        );
      })}
    </div>
  );
}

export function CostLegend({ groups }: { groups: readonly CostGroupRow[] }) {
  const desc: Record<CostGroupKey, string> = {
    prefix: "re-sent every call",
    user: "what you typed",
    context: "grows every call",
    other: "compaction or unlogged",
    output: "generated + reasoning",
  };
  return (
    <div className="st-cost-legend">
      {visibleGroups(groups).map((group) => (
        <span key={group.group} className="st-legend-item">
          <i className={`st-swatch group-${group.group}`} />
          <b>{group.label}</b>
          <span>{desc[group.group]}</span>
        </span>
      ))}
    </div>
  );
}

export function CostBreakdownTable({ groups, variant, overheadCost }: { groups: readonly CostGroupRow[]; variant: "compact" | "wide"; overheadCost: number; unloggedCost?: number; unloggedShare?: number }) {
  const shown = visibleGroups(groups);
  let dominant: CostGroupKey | null = null;
  let max = 0;
  for (const group of shown) if (group.cost > max) { max = group.cost; dominant = group.group; }
  return (
    <div className="st-cost-table-wrap">
      <table className="st-table">
        <thead>
          <tr>
            <th className="st-left">Part</th>
            {variant === "wide" ? <><th>Cached</th><th>Fresh</th></> : null}
            <th>Cost</th>
            <th>Share</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((group) => (
            <>
              <tr key={group.group} className={`st-cost-group-row ${dominant === group.group ? `st-dominant-${group.group}` : ""}`}>
                <td className="st-left st-part-name"><i className={`st-swatch group-${group.group}`} />{group.label}{group.group === "output" && (group.reasoningCost ?? 0) > 0 ? <small> {fmtSharePct(group.reasoningShare ?? 0)} reasoning · {fmtCostCompact(group.reasoningCost!)}</small> : null}</td>
                {variant === "wide" ? <><td>{group.group === "output" ? "—" : fmtCostCompact(group.cachedCost)}</td><td>{group.group === "output" ? "—" : fmtCostCompact(group.freshCost)}</td></> : null}
                <td>{fmtCostCompact(group.cost)}</td>
                <td>{fmtSharePct(group.share)}</td>
              </tr>
              {group.children.map((child) => (
                <tr key={`${group.group}-${child.part}`} className={`st-cost-child ${child.part === "tool_output" && child.share >= 0.25 ? "st-emphasis" : ""}`}>
                  <td className="st-left">{child.label}</td>
                  {variant === "wide" ? <><td>{fmtCostCompact(child.cachedCost)}</td><td>{fmtCostCompact(child.freshCost)}</td></> : null}
                  <td>{fmtCostCompact(child.cost)}</td>
                  <td>{fmtSharePct(child.share)}</td>
                </tr>
              ))}
            </>
          ))}
        </tbody>
      </table>
      {overheadCost >= 0.05 ? <p className="st-footnote-inline">+{fmtCostCompact(overheadCost)} extension summarizer overhead</p> : null}
    </div>
  );
}

export function ToolsBreakdownPanel({ data, maxRows, padded }: { data: BranchBreakdownResult; maxRows?: number; padded?: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const [unusedOpen, setUnusedOpen] = useState(false);
  const all = data.tools.byTool;
  const rows = showAll || !maxRows || all.length <= maxRows ? all : all.slice(0, maxRows);
  const hidden = maxRows && !showAll ? Math.max(0, all.length - maxRows) : 0;
  const unused = data.tools.neverCalled;
  return (
    <div className={padded ? "st-padded" : ""}>
      {rows.length === 0 ? <p className="st-empty">No tool calls recorded in this window.</p> : (
        <div className="st-table-scroll">
          <table className="st-table st-tool-table">
            <thead><tr><th className="st-left">Tool</th><th>Calls</th><th>Def</th><th>Call</th><th>Output</th><th>Total</th><th>Share</th></tr></thead>
            <tbody>
              {rows.map((tool, index) => (
                <tr key={tool.name} className={index === 0 && tool.share >= 0.2 ? "st-tool-lead" : ""}>
                  <td className="st-left st-truncate" title={tool.name}>{tool.name}</td>
                  <td>{tool.calls}</td><td>{fmtCostCompact(tool.defCost)}</td><td>{fmtCostCompact(tool.callCost)}</td><td>{fmtCostCompact(tool.outCost)}</td><td className="st-strong">{fmtCostCompact(tool.totalCost)}</td><td>{fmtSharePct(tool.share)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {hidden > 0 ? <button type="button" className="st-link-button st-small" onClick={() => setShowAll(!showAll)}>Show {hidden} more tools</button> : null}
          {showAll && maxRows && all.length > maxRows ? <button type="button" className="st-link-button st-small" onClick={() => setShowAll(false)}>Show fewer tools</button> : null}
        </div>
      )}
      {unused.length > 0 ? (
        <div className="st-unused-wrap">
          <button type="button" className="st-unused-toggle" onClick={() => setUnusedOpen(!unusedOpen)}>
            {unusedOpen ? <ExpandLessIcon /> : <ChevronRightIcon />}
            <b>{unused.length} {unused.length === 1 ? "never-called tool" : "never-called tools"}</b>
            <span>{fmtCostCompact(data.tools.neverCalledCost)} · {fmtSharePct(data.tools.neverCalledShare)}</span>
            <span className="st-unused-preview">{unused.slice(0, 3).map((item) => `${item.name} ${fmtCostCompact(item.defCost)}`).join(" · ")}{unused.length > 3 ? " …" : ""}</span>
          </button>
          {unusedOpen ? <div className="st-unused-list">{unused.map((item) => <span key={item.name}><b>{item.name}</b> {fmtCostCompact(item.defCost)}</span>)}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

export function ContextGrowthPanel({ growth, firstRequest, compact }: { growth?: ContextGrowth; firstRequest?: FirstRequestBreakdown; compact?: boolean }) {
  if (!growth) return <p className="st-empty">No model calls in this window.</p>;
  const W = 300, H = 66, padX = 2, padTop = 5, padBottom = 2;
  const plotW = W - padX * 2, plotH = H - padTop - padBottom;
  const maxY = Math.max(1, growth.maxInput), n = growth.series.length;
  const ptX = (idx: number) => n === 1 ? padX + plotW / 2 : padX + (idx / (n - 1)) * plotW;
  const ptY = (value: number) => padTop + plotH - (value / maxY) * plotH;
  const pts = growth.series.map((s, i) => ({ ...s, x: ptX(i), y: ptY(s.inputTokens) }));
  const linePoints = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const areaPoints = `${padX},${H} ${linePoints} ${(pts.at(-1)?.x ?? padX).toFixed(1)},${H}`;
  const cross = growth.crossoverCall !== undefined ? pts.find((p) => p.call === growth.crossoverCall) : undefined;
  const miss = growth.biggestCacheMiss ? pts.find((p) => p.call === growth.biggestCacheMiss!.call) : undefined;
  const last = pts.at(-1);
  const firstColor = (key: string) => key === "tool_defs" ? "st-first-tool" : key === "system" ? "st-first-system" : key === "instructions" ? "st-first-instructions" : "st-first-other";
  return (
    <div className={`st-growth ${compact ? "st-growth-compact" : ""}`}>
      <div className="st-growth-chart">
        <div className="st-growth-head">
          <b>{fmtTokens(growth.firstInput)} → {fmtTokens(growth.lastInput)}</b>
          <span className="st-growth-badge">{growth.growthMultiple.toFixed(1)}×</span>
        </div>
        <svg aria-label={`Input tokens across ${growth.calls} calls`} className="st-growth-svg" preserveAspectRatio="none" viewBox={`0 0 ${W} ${H}`}>
          <defs><linearGradient id="stats-ctx-growth-fill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor="#c3a065" stopOpacity="0.22" /><stop offset="100%" stopColor="#c3a065" stopOpacity="0.03" /></linearGradient></defs>
          <path d="M2 5H298 M2 34H298 M2 64H298" fill="none" stroke="currentColor" strokeDasharray="2 3" className="st-chart-grid" />
          <polygon fill="url(#stats-ctx-growth-fill)" points={areaPoints} />
          <polyline fill="none" points={linePoints} stroke="#c3a065" strokeWidth="1.7" vectorEffect="non-scaling-stroke" />
          {cross ? <circle cx={cross.x} cy={cross.y} fill="#c3a065" r="2.6" stroke="var(--background)" strokeWidth="1" /> : null}
          {miss ? <circle cx={miss.x} cy={miss.y} fill="#d97757" r="2.6" stroke="var(--background)" strokeWidth="1" /> : null}
          {last ? <circle cx={last.x} cy={last.y} fill="#c3a065" r="2.4" stroke="var(--background)" strokeWidth="1" /> : null}
        </svg>
        <div className="st-growth-axis"><span>Call 1</span><span>Input tokens</span><span>{growth.calls}</span></div>
        <div className="st-growth-notes">
          {growth.crossoverCall !== undefined ? <span><b>Call {growth.crossoverCall}</b> context &gt; prefix</span> : null}
          {growth.biggestCacheMiss ? <span><b>Call {growth.biggestCacheMiss.call}</b> cache miss · {fmtCostCompact(growth.biggestCacheMiss.cost)}</span> : null}
        </div>
      </div>
      {firstRequest ? (
        <div className="st-first-request">
          <div className="st-first-head"><b>First request</b><span>{fmtInt(firstRequest.tokens)} tok</span></div>
          <div className="st-first-bars">
            {firstRequest.items.slice(0, 4).map((item) => (
              <div key={item.key}>
                <div className="st-first-label"><span>{item.label}</span><b>{fmtSharePct(item.share)}</b></div>
                <div className="st-first-bar"><i className={firstColor(item.key)} style={{ width: `${Math.max(2, Math.min(100, item.share * 100))}%` }} /></div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function AgentsBreakdownPanel({ data, onInspectConversation, maxSubagents, padded }: { data: BranchBreakdownResult; onInspectConversation: (id: number) => void; maxSubagents?: number; padded?: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const allSubs = data.agents.conversations.filter((c) => c.conversationId !== data.conversation && c.calls > 0);
  const subs = showAll || !maxSubagents || allSubs.length <= maxSubagents ? allSubs : allSubs.slice(0, maxSubagents);
  return (
    <div className={padded ? "st-padded" : ""}>
      <div className="st-role-list">
        {data.agents.byRole.map((role) => (
          <div key={role.role} className="st-role-row">
            <span>{role.label}</span><span>{role.count}</span>
            <div className="st-role-bar"><i className={agentRoleColor(role.role)} style={{ width: `${Math.max(2, Math.min(100, role.share * 100))}%` }} /></div>
            <b>{fmtCostCompact(role.cost)}</b><span>{fmtSharePct(role.share)}</span>
          </div>
        ))}
      </div>
      {subs.length > 0 ? (
        <div className="st-subagent-list-wrap">
          <div className="st-subagent-list-head"><span>{subs.length < allSubs.length ? "Top subagents" : "Subagents in branch"}</span>{allSubs.length > subs.length ? <button type="button" className="st-link-button st-small" onClick={() => setShowAll(!showAll)}>All {allSubs.length}</button> : null}</div>
          <div className="st-subagent-list">
            {subs.map((conv) => (
              <button key={conv.conversationId} type="button" className="st-subagent-row" onClick={() => onInspectConversation(conv.conversationId)}>
                <i className={agentRoleColor(conv.role === "coordinator" ? "subagent" : conv.role)} />
                <span className="st-brand">#{conv.conversationId}</span>
                <b>{conv.title}</b>
                <span>{conv.calls} {conv.calls === 1 ? "call" : "calls"}{conv.peakInput > 0 ? ` · ${fmtTokens(conv.peakInput)} peak` : ""}</span>
                <strong>{fmtCostCompact(conv.cost)}</strong>
                <ChevronRightIcon />
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function SubagentsCollapsible({ data, open, onOpenChange, onInspectConversation }: { data: BranchBreakdownResult; open: boolean; onOpenChange: (open: boolean) => void; onInspectConversation: (id: number) => void }) {
  const segments = buildSubagentBarSegments(data.conversation, data.agents.conversations, data.cost);
  return (
    <div className="st-subagents-box">
      <div className="st-subagents-head">
        <button type="button" className="st-collapsible-trigger" aria-expanded={open} onClick={() => onOpenChange(!open)}>
          {open ? <ExpandLessIcon /> : <ChevronRightIcon />}
          <b>Subagents</b><span>({data.agents.subagentCount})</span>
        </button>
        <div className="st-subagent-bar">
          {segments.map((seg) => (
            <span key={seg.key} className={seg.colorClass} style={{ flex: `${Math.max(seg.weight, 1e-6)} 1 0px` }} title={`${seg.label}${seg.sublabel ? ` · ${seg.sublabel}` : ""}: ${fmtCost(seg.cost, "full")} · ${fmtSharePct(seg.share)} · ${seg.calls} calls`} onClick={() => onOpenChange(!open)} />
          ))}
        </div>
        <span className="st-subagent-total"><b>{fmtCostCompact(data.agents.subagentCost)}</b> · {fmtSharePct(data.agents.subagentShare)}</span>
      </div>
      {open ? <div className="st-subagents-body"><AgentsBreakdownPanel data={data} maxSubagents={6} onInspectConversation={onInspectConversation} /></div> : null}
    </div>
  );
}

export function BranchDetailWorkspace(props: {
  branches: readonly TimelineRow[];
  selectedConversation: number;
  scope: BreakdownScope;
  breakdown?: BranchBreakdownResult;
  loading: boolean;
  error?: string;
  onBackToTimeline: () => void;
  onSelectBranch: (conversationId: number, hasDescendants: boolean) => void;
  onSelectSubagent: (conversationId: number) => void;
  onChangeScope: (scope: BreakdownScope) => void;
  renderTurnsPanel: () => ReactNode;
}) {
  const [showTurns, setShowTurns] = useState(false);
  const maxBranchCost = Math.max(0, ...props.branches.map((row) => row.display.cost));
  const bd = props.breakdown;
  const scopeLabel = !bd ? "Whole branch" : bd.scope === "branch" ? `Whole branch · ${bd.conversationsCount} ${bd.conversationsCount === 1 ? "agent" : "agents"}` : `#${bd.conversation} only`;
  return (
    <div className="st-workspace">
      <aside className="st-branch-rail">
        <div className="st-rail-head">
          <button type="button" className="st-link-button st-back-button" onClick={props.onBackToTimeline}><ArrowBackIcon /> Back to timeline</button>
          <div className="st-rail-labels"><span>Sessions</span><span>API cost</span></div>
        </div>
        <div className="st-rail-list">
          {props.branches.map((row) => {
            const selected = row.lane.conversation === props.selectedConversation;
            const width = maxBranchCost > 0 ? Math.max(3, (row.display.cost / maxBranchCost) * 100) : 0;
            return (
              <button key={row.lane.conversation} type="button" className={`st-rail-item ${selected ? "st-rail-selected" : ""}`} aria-pressed={selected} onClick={() => { setShowTurns(false); props.onSelectBranch(row.lane.conversation, row.descendantCount > 0); }}>
                <div className="st-rail-item-top"><b>{row.lane.title}</b><span>{fmtCost(row.display.cost)}</span></div>
                <div className="st-rail-item-meta"><span>#{row.lane.conversation}</span>{row.descendantCount > 0 ? <em>+{row.descendantCount}</em> : null}</div>
                <div className="st-rail-bar">{selected && bd && bd.cost > 0 ? <div style={{ width: `${width}%` }}><CostBar groups={bd.groups} total={bd.cost} variant="rail" /></div> : <i style={{ width: `${width}%` }} />}</div>
              </button>
            );
          })}
        </div>
      </aside>
      <main className="st-workspace-main">
        <div className="st-workspace-inner">
          <button type="button" className="st-link-button st-back-mobile" onClick={props.onBackToTimeline}><ArrowBackIcon /> Back to timeline</button>
          {!bd ? <p className="st-loading">{props.error ? `Failed to compute breakdown: ${props.error}` : "Computing Token Accountant breakdown…"}</p> : (
            <>
              <div className="st-workspace-top">
                <div className="st-workspace-title">
                  <h1>{bd.title}</h1><span>#{bd.conversation}</span>
                  {bd.parent !== undefined ? <button type="button" className="st-pill-button" onClick={() => { setShowTurns(false); props.onSelectBranch(bd.parent!, true); }}>← Parent #{bd.parent}</button> : null}
                </div>
                <div className="st-workspace-actions">
                  {bd.hasDescendants ? (
                    <div className="st-segmented">
                      <button type="button" className={props.scope === "branch" ? "active" : ""} onClick={() => props.onChangeScope("branch")}>Whole session · {bd.descendantCount + 1} conversations</button>
                      <button type="button" className={props.scope === "conversation" ? "active" : ""} onClick={() => props.onChangeScope("conversation")}>#{bd.conversation} only</button>
                    </div>
                  ) : null}
                  <button type="button" className="st-outline-button" onClick={() => setShowTurns(!showTurns)}>{showTurns ? "Back to breakdown" : "Turns & Prompt"}</button>
                </div>
              </div>
              <section className="st-kpi-strip">
                <div><span>API cost</span><b>{fmtCost(bd.cost)}</b></div>
                <div><span>Model calls</span><b>{fmtInt(bd.calls)}</b></div>
                <div><span>Total tokens</span><b>{fmtTokens(bd.totalTokens)}</b></div>
                <div><span>Cache hit</span><b>{fmtPct(bd.cacheHitPct)}</b></div>
                <div><span>Model time</span><b>{fmtDurationShort(bd.modelMs)}</b></div>
              </section>
              {showTurns ? <div className="st-workspace-turns">{props.renderTurnsPanel()}</div> : (
                <>
                  <section className="st-workspace-section">
                    <div className="st-section-head"><h2>Where the cost goes</h2><span>{scopeLabel} · USD</span></div>
                    <CostBar groups={bd.groups} total={bd.cost} variant="hero" />
                    <CostLegend groups={bd.groups} />
                  </section>
                  <div className="st-workspace-grid">
                    <section className="st-card">
                      <div className="st-card-head"><h3>Cost breakdown</h3><span>Cached vs. fresh input</span></div>
                      <CostBreakdownTable groups={bd.groups} overheadCost={bd.overheadCost} unloggedCost={bd.unloggedCost} unloggedShare={bd.unloggedShare} variant="wide" />
                    </section>
                    <section className="st-card">
                      <div className="st-card-head"><h3>Tools</h3><span>{bd.tools.called} called · {bd.tools.neverCalled.length} unused</span></div>
                      <ToolsBreakdownPanel data={bd} maxRows={7} padded />
                    </section>
                    <section className="st-card">
                      <div className="st-card-head"><h3>Context growth</h3>{bd.growth ? <span>{bd.growth.calls} calls</span> : null}</div>
                      <ContextGrowthPanel firstRequest={bd.firstRequest} growth={bd.growth} />
                    </section>
                    <section className="st-card">
                      <div className="st-card-head"><h3>{bd.scope === "branch" ? "Agents in session" : "Agent role"}</h3><span>{bd.conversationsCount} conversations</span></div>
                      <AgentsBreakdownPanel data={bd} maxSubagents={2} onInspectConversation={(cid) => { setShowTurns(false); props.onSelectSubagent(cid); }} padded />
                    </section>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </main>
    </div>
  );
}
