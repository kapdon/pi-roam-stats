<div align="center">

# Pi Roam Stats

**Understand the cost and behavior of your coding-agent sessions.**

A local-first Pi Roam plugin for model usage, context growth, cache efficiency, latency, and tool-level cost analysis.

</div>

<p align="center">
  <img src="docs/stats-breakdown.png" alt="Pi Roam Stats token accountant showing API cost attribution across context, tools, prompts, and output" width="100%">
</p>

<p align="center"><sub>Token accountant view · cost attribution across a real session</sub></p>

## Why this exists

A model call tells you what happened once. A project needs to tell you what happened over time.

Pi Roam Stats turns the usage data Pi Roam already records into an operational view of your sessions. It helps answer the questions that matter when a run becomes slow or expensive:

- Which project, session, or model is driving spend?
- Is the cost in the response—or in accumulated context and tool output?
- Where are cache misses and context growth occurring?
- Which tools or agents account for the work?
- What exactly happened in the turn behind an outlier?

The analysis runs locally and makes no model calls. Model pricing can optionally be refreshed from [`models.dev`](https://models.dev/).

## What you get

| Area | Included |
| --- | --- |
| **Overview** | 30m, 2h, 24h, and all-history windows; project-grouped timelines; recent, cost, and model-time sorting |
| **Models** | Calls, input/output/cache/reasoning tokens, cache-hit rate, latency, and estimated API cost |
| **Context** | Context growth, first-request composition, cache misses, and unlogged input attribution |
| **Tools** | Tool-definition, invocation, and output costs; call counts; never-called tools |
| **Agents** | Agent and subagent rollups, roles, activity, and cost contribution |
| **Inspection** | Prompts, turns, stop reasons, errors, model timing, tool timing, and per-turn cost |
| **Pricing** | `models.dev` catalog with a 24-hour local cache; recorded-cost support where available |

## Install

Pi Roam Stats requires Pi Roam **1.10.0 or newer**.

```sh
pi-roam plugin install https://github.com/kapdon/pi-roam-stats.git
```

Reload Pi Roam, open a session, and choose **Pi Roam Stats** from the session pane menu. The dashboard opens beside the transcript, so you stay in the Coding workspace.

### Install from a checkout

```sh
git clone https://github.com/kapdon/pi-roam-stats.git
pi-roam plugin install ./pi-roam-stats
```

## Screenshots

### Turn inspection

Move from an aggregate to the exact prompt and model activity behind it: timing, cache behavior, tokens, tools, and cost are visible together.

<p align="center">
  <img src="docs/stats-turns.png" alt="Pi Roam Stats turn inspector showing timing, token counts, cache behavior, and model calls" width="100%">
</p>

<p align="center"><sub>Turn inspector · prompt, timing, tokens, cache, and model calls in one view</sub></p>

## How it works

Pi Roam Stats is split into focused layers:

1. **Collector** — watches Pi Roam session entries plus generation and tool tasks.
2. **Server store** — persists collected records and rebuilds usage indexes across sessions.
3. **Pricing service** — resolves recorded or catalog-based rates and maintains the local pricing cache.
4. **Dashboard** — renders the timeline, model summary, turn inspector, and token accountant in the session pane.

The plugin is independent from the Pi Roam source tree and communicates through Pi Roam's plugin contracts.

## Development

```sh
npm install
npx tsc --noEmit
pi-roam apply
```

The project is written in TypeScript and TSX. The repository intentionally remains separate from the Pi Roam source tree so it can be installed, iterated on, and applied as an independent plugin.
