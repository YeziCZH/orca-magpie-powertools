# Orca Magpie Speed (`magpie-powertools`)

A lightweight native **Orca** (`>= 1.4.248`) `trusted-worker` plugin that reads local **Magpie** gateway logs to display live generation speed (`tok/s`), `TTFT`, cache hit rate, upstream routing, request-body breakdown, and per-model speed comparisons — with **zero network access** and **no app patching**.

## Features

- **Live Status Bar**: Updates every 3s (and immediately on `agent.status.changed`) showing `tok/s · TTFT · cache%` with semantic tone indicators for errors or slow TTFT. Click to toggle the right sidebar panel.
- **Exact Session Binding**: Matches the active Orca agent's `sessionId` via `agents.list` directly against Magpie `usage.jsonl` (falls back gracefully to matching agent family or latest active session).
- **Smooth Trend Charts**: Separate, gradient-filled Bezier area sparklines for generation speed (`tok/s`) and cache hit rate (`%`) across recent turns.
- **Routing & Limits**: Shows `agent`, `provider`, requested vs served model (`group/` routes handled cleanly without false rewrite warnings), endpoint path, `effort` / `asked_effort`, compaction & output limits from `settings.json`, and upstream freshness from `served.json`.
- **Context Breakdown**: Stacked bar for `System`, `Tools`, `Images`, and conversation/other payload bytes.
- **Daily Model Comparison & Request Log**: Summarizes today's models side-by-side (`reqs`, `P50 t/s`, `P50 TTFT`, `cache%`) plus the latest 10 requests with anomaly tags (`HTTP error`, `slow TTFT`, `cache drop`, `model rewrite`, `effort change`).
- **Theme-Aware**: Adapts automatically to Orca dark and light themes via `--orca-*` CSS variables.

## Security & Privacy

- **Zero network requests**: Reads local files only.
- **Read-only**: Never modifies Orca binaries, agent configs, or Magpie files.
- **Credential-safe**: Only reads `usage.jsonl`, `served.json`, and the `agentCompacts` / `modelCompacts` / `modelOutputs` fields of `settings.json`. Strips `providerKeyId`, `providerAccount`, and `rid`, and redacts `Bearer` / `sk-...` / token-like strings from error messages.

## Install

```bash
orca plugin install YeziCZH/orca-magpie-powertools
```

Review the displayed permission fingerprint and re-run with `--approve <fingerprint>` as prompted by Orca.

## Settings

Under **Settings → Plugins → Magpie Speed**:

- `magpieDir`: Override the Magpie config directory (defaults to `~/.config/magpie`).
- `slowTtftMs`: Threshold in milliseconds for flagging slow TTFT (default `15000`).

## Uninstall

```bash
orca plugin uninstall magpie-powertools
```

(If installed from a local folder, use `orca plugin uninstall local.magpie-powertools`.)

## License

[MIT](LICENSE)
