import { useMemo } from "react";
import { ExpandLessIcon, ExpandMoreIcon, LayersIcon } from "@earendil-works/pi-roam/v1/web";
import {
  axisTicks,
  fmtClock,
  fmtCost,
  fmtDurationShort,
  fmtPct,
  fmtTokens,
  modelTone,
  runPlacement,
  type TimelineRow,
} from "./format.ts";
import type { BreakdownScope, StatsLane, StatsRun, WindowName } from "./refs.ts";

export type Selection = {
  conversation: number;
  scope: BreakdownScope;
  runStart?: number;
};

const TREE_INDENT_PX = 16;

function TreeGuide({ depth, last, through }: { depth: number; last: boolean; through: boolean[] }) {
  if (depth <= 0) return null;
  return (
    <span className="st-tree-guide" aria-hidden="true">
      {through.map((on, index) => on ? <span key={index} className="st-tree-line" style={{ left: `${(index + 0.5) * TREE_INDENT_PX}px` }} /> : null)}
      <span className="st-tree-elbow" style={{ left: `${(depth - 0.5) * TREE_INDENT_PX}px` }} />
      {!last ? <span className="st-tree-tail" style={{ left: `${(depth - 0.5) * TREE_INDENT_PX}px` }} /> : null}
    </span>
  );
}

function Axis({ window, since, until }: { window: WindowName; since: number; until: number }) {
  const ticks = useMemo(() => axisTicks(window, since, until), [window, since, until]);
  return (
    <div className="st-axis">
      {ticks.map((tick) => (
        <span
          key={`${tick.at}-${tick.label}`}
          className={`st-axis-tick ${tick.isNow ? "st-axis-now" : ""}`}
          style={{ left: `${tick.at * 100}%` }}
        >
          {tick.label}
        </span>
      ))}
    </div>
  );
}

function GridLines({ window, since, until }: { window: WindowName; since: number; until: number }) {
  const ticks = useMemo(() => axisTicks(window, since, until), [window, since, until]);
  return (
    <>
      {ticks.map((tick) => (
        <span key={`${tick.at}-${tick.label}`} aria-hidden="true" className={`st-grid-line ${tick.isNow ? "st-grid-now" : ""}`} style={{ left: `${tick.at * 100}%` }} />
      ))}
    </>
  );
}

function RunBar({ run, conversation, since, until, selected, compactBand, onSelect }: {
  run: StatsRun;
  conversation: number;
  since: number;
  until: number;
  selected: boolean;
  compactBand: boolean;
  onSelect: () => void;
}) {
  const place = runPlacement(run, since, until);
  if (!place) return null;
  const tone = modelTone(run.model);
  const denom = run.input + run.cacheRead + run.cacheWrite;
  const hit = denom > 0 ? Math.round((run.cacheRead / denom) * 1000) / 10 : 0;
  const atRightEdge = place.leftPct + place.widthPct >= 99.5;
  const title = `${run.model} · ${run.providerLabel}\n${fmtClock(run.start)}–${fmtClock(run.end)} · ${run.calls} ${run.calls === 1 ? "call" : "calls"} · ${fmtDurationShort(run.modelMs)} · ${fmtTokens(run.input)} uncached · ${fmtTokens(run.cacheRead)} cached (${fmtPct(hit)}) · ${fmtTokens(run.output)} out · ${fmtCost(run.cost)}${run.promptPreview ? `\n“${run.promptPreview}”` : ""}`;
  const style = atRightEdge
    ? { right: `${Math.max(0, 100 - (place.leftPct + place.widthPct))}%`, width: `${place.widthPct}%` }
    : { left: `${place.leftPct}%`, width: `${place.widthPct}%` };
  return (
    <button
      type="button"
      className={`st-run-bar ${compactBand ? "st-run-compact" : ""} ${selected ? tone.barSelected : tone.bar} ${run.open ? "st-run-open" : ""} ${run.errors > 0 ? "st-run-error" : ""}`}
      style={style}
      title={title}
      aria-label={`Inspect run in #${conversation}: ${run.calls} calls, ${run.model}, ${fmtCost(run.cost)}`}
      aria-pressed={selected}
      onClick={(event) => { event.stopPropagation(); onSelect(); }}
    >
      <span className={tone.text}>{run.calls > 1 ? `${run.calls} calls` : "1 call"}</span>
    </button>
  );
}

function LaneTitleCell({ lane, collapsed, descendantCount, descendantLabel, hasRunningDescendant, onExpandCollapsed }: {
  lane: StatsLane;
  collapsed: boolean;
  descendantCount: number;
  descendantLabel: string;
  hasRunningDescendant: boolean;
  onExpandCollapsed: () => void;
}) {
  const tone = modelTone(lane.primaryModel);
  const active = lane.running || hasRunningDescendant;
  const prompt = lane.runs.find((run) => run.promptPreview)?.promptPreview ?? lane.title;
  const hasCalls = lane.calls > 0;
  return (
    <div className="st-lane-title">
      <span className="st-lane-icon" aria-hidden="true">◇{active ? <i className="st-pulse" /> : null}</span>
      <div className="st-lane-text">
        <div className="st-lane-name-row">
          <span className="st-lane-name" title={prompt}>{prompt}</span>
          <span className="st-lane-id">#{lane.conversation}</span>
          {collapsed && descendantCount > 0 ? (
            <span className={`st-lane-more ${hasRunningDescendant ? "st-lane-more-running" : ""}`} title={`${descendantCount} collapsed ${descendantLabel}`} onClick={(event) => { event.stopPropagation(); onExpandCollapsed(); }}>+{descendantCount}</span>
          ) : null}
        </div>
        {lane.primaryModel ? (
          <div className="st-lane-model-block">
            <span className={`st-dot st-lane-model-dot ${tone.dot}`} />
            <div className="st-lane-model-lines">
              {lane.providerLabel ? <span className="st-lane-provider" title={lane.providerLabel}>{lane.providerLabel}</span> : null}
              <span className="st-lane-model-name" title={lane.primaryModel}>{lane.primaryModel}</span>
            </div>
          </div>
        ) : null}
        <div className="st-lane-statline" aria-label="Session metrics">
          <span title="Model time"><b>time</b> {hasCalls ? fmtDurationShort(lane.modelMs) : "—"}</span>
          <span title="Uncached input tokens"><b>in</b> {hasCalls ? fmtTokens(lane.input) : "—"}</span>
          <span title="Output tokens"><b>out</b> {hasCalls ? fmtTokens(lane.output) : "—"}</span>
          <span title="Cache hit rate"><b>hit</b> {hasCalls ? fmtPct(lane.cacheHitPct) : "—"}</span>
          <span className="st-lane-stat-cost" title="API cost"><b>cost</b> {hasCalls ? fmtCost(lane.cost) : "—"}</span>
        </div>
      </div>
    </div>
  );
}

function TimelineLaneRow({ row, window, since, until, compact, showHierarchy, selected, onToggleExpand, onSelect, groupHeader }: {
  row: TimelineRow;
  window: WindowName;
  since: number;
  until: number;
  compact: boolean;
  showHierarchy: boolean;
  selected?: Selection;
  onToggleExpand: () => void;
  onSelect: (selection: Selection) => void;
  groupHeader?: string;
}) {
  const lane = row.lane;
  const isSelected = selected?.conversation === lane.conversation;
  const hasChildren = row.descendantCount > 0;
  const hasDescendantRuns = row.collapsed && row.descendantRuns.length > 0;
  const compactBand = hasDescendantRuns && lane.runs.length > 0;
  const rowScope: BreakdownScope = row.collapsed && row.descendantCount > 0 ? "branch" : "conversation";
  return (
    <>
      {groupHeader ? <li className="st-group-row">{groupHeader}</li> : null}
      <li className={`st-lane-row ${isSelected ? "st-lane-selected" : ""}`}>
        <div
          role="button"
          tabIndex={0}
          className="st-lane-row-inner"
          aria-label={`Inspect ${lane.title} #${lane.conversation}`}
          aria-pressed={isSelected}
          onClick={() => onSelect({ conversation: lane.conversation, scope: rowScope })}
          onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onSelect({ conversation: lane.conversation, scope: rowScope }); } }}
        >
          <div className={`st-lane-cell ${compact ? "st-lane-cell-compact" : ""}`} style={{ paddingLeft: `${row.depth * TREE_INDENT_PX}px` }}>
            <TreeGuide depth={row.depth} last={row.last} through={row.through} />
            {showHierarchy ? (
              hasChildren ? (
                <button type="button" className="st-chevron" aria-expanded={!row.collapsed} aria-label={`${row.collapsed ? "Expand" : "Collapse"} ${row.descendantCount} ${row.descendantLabel}`} onClick={(event) => { event.stopPropagation(); onToggleExpand(); }}>
                  {row.collapsed ? <ExpandMoreIcon /> : <ExpandLessIcon />}
                </button>
              ) : row.depth === 0 ? <span className="st-chevron-space" /> : null
            ) : null}
            <LaneTitleCell lane={lane} collapsed={row.collapsed} descendantCount={row.descendantCount} descendantLabel={row.descendantLabel} hasRunningDescendant={row.hasRunningDescendant} onExpandCollapsed={onToggleExpand} />
          </div>
          <div className="st-track">
            <GridLines since={since} until={until} window={window} />
            {lane.runs.map((run) => (
              <RunBar key={run.start} run={run} conversation={lane.conversation} since={since} until={until} compactBand={compactBand} selected={isSelected && (selected?.runStart === undefined || selected.runStart === run.start)} onSelect={() => onSelect({ conversation: lane.conversation, scope: "conversation", runStart: run.start })} />
            ))}
            {hasDescendantRuns ? row.descendantRuns.map((item, idx) => {
              const place = runPlacement(item.run, since, until);
              if (!place) return null;
              const tone = modelTone(item.run.model);
              const atRightEdge = place.leftPct + place.widthPct >= 99.5;
              const top = lane.runs.length > 0 ? 23 + (idx % 2) * 4 : 9 + (idx % 3) * 5;
              const style = atRightEdge
                ? { right: `${Math.max(0, 100 - (place.leftPct + place.widthPct))}%`, width: `${place.widthPct}%`, top: `${top}px` }
                : { left: `${place.leftPct}%`, width: `${place.widthPct}%`, top: `${top}px` };
              return <span key={`${item.conversation}-${item.run.start}`} aria-hidden="true" className={`st-desc-run ${tone.fill}`} style={style} />;
            }) : null}
          </div>
        </div>
      </li>
    </>
  );
}

export function AgentTimeline({ rows, window, since, until, compact, showHierarchy, canToggleAll, anyExpanded, selected, onToggleExpand, onToggleAll, onSelect }: {
  rows: TimelineRow[];
  window: WindowName;
  since: number;
  until: number;
  compact: boolean;
  showHierarchy: boolean;
  canToggleAll: boolean;
  anyExpanded: boolean;
  selected?: Selection;
  onToggleExpand: (parent: number) => void;
  onToggleAll: () => void;
  onSelect: (selection: Selection) => void;
}) {
  let lastGroup: string | undefined;
  return (
    <section className="st-card st-timeline">
      <div className="st-card-head">
        <div className="st-card-title"><LayersIcon /><span>Agent timeline</span><span className="st-muted">calls grouped into runs</span></div>
        <div className="st-card-tools">
          {canToggleAll ? <button type="button" className="st-link-button" onClick={onToggleAll}>{anyExpanded ? "Collapse all" : "Expand all"}</button> : null}
          <span className="st-muted">{fmtClock(since)} – {fmtClock(until)}</span>
        </div>
      </div>
      <div className={`st-table-head ${compact ? "st-compact" : ""}`}>
        <span>Session / prompt</span>
        <div className="st-axis-wrap"><Axis window={window} since={since} until={until} /></div>
      </div>
      {rows.length === 0 ? <p className="st-empty">No model calls in this window.</p> : (
        <ul className="st-lane-list">
          {rows.map((row) => {
            const showGroup = row.group && row.group !== lastGroup;
            if (row.group) lastGroup = row.group;
            return (
              <TimelineLaneRow
                key={row.key}
                row={row}
                window={window}
                since={since}
                until={until}
                compact={compact}
                showHierarchy={showHierarchy}
                selected={selected}
                groupHeader={showGroup ? row.group : undefined}
                onToggleExpand={() => onToggleExpand(row.lane.conversation)}
                onSelect={onSelect}
              />
            );
          })}
        </ul>
      )}
    </section>
  );
}
