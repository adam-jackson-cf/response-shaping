<div align="center">

<h1>Response Shaping</h1>

**Keep coding-agent replies concise, scannable, and grounded in what actually ran—across Claude Code, Codex, OMP, and Antigravity CLI.**

[![CI](https://github.com/adam-jackson-cf/response-shaping/actions/workflows/ci.yml/badge.svg)](https://github.com/adam-jackson-cf/response-shaping/actions/workflows/ci.yml)
![Runtime: Bun + TypeScript](https://img.shields.io/badge/runtime-Bun%201.4%20%2B%20TypeScript-f9f1e1)
![Harnesses: Claude Code | Codex | OMP | Antigravity CLI](https://img.shields.io/badge/harnesses-Claude%20%7C%20Codex%20%7C%20OMP%20%7C%20Antigravity-4c6ef5)

</div>

## Quick Install

Prerequisites:

- [Bun](https://bun.sh) (`1.4.4` tested in CI)
- At least one supported interactive coding-agent CLI: Claude Code (`claude`), Codex (`codex`), Oh-My-Pi (`omp`), or Antigravity CLI (`agy`)

Clone and install hooks for the harnesses detected on your machine:

```bash
git clone https://github.com/adam-jackson-cf/response-shaping.git
cd response-shaping
bun install --frozen-lockfile
bun install.ts install
```

To target specific harnesses only, pass `--harness`:

```bash
bun install.ts install --harness claude,antigravity
```

### Per-Harness Setup

| Harness | What `install.ts` wires | One-time activation |
| --- | --- | --- |
| **Claude Code (`claude`)** | Registers local marketplace `response-shaping-local` and enables the plugin in `~/.claude/settings.json` | Automatic — start a new Claude Code session |
| **Codex (`codex`)** | Registers local marketplace `response-shaping-local` and adds the plugin to `~/.codex/config.toml` | Open Codex and run `/hooks` once to trust the hooks |
| **Oh-My-Pi (`omp`)** | Adds this checkout under `extensions:` in `~/.omp/agent/config.yml` (creates the file if absent) | Automatic — start a new `omp` session |
| **Antigravity CLI (`agy`)** | Copies the native plugin (`plugin.json`, `hooks.json`) to `~/.gemini/config/plugins/response-shaping/` | Automatic — start a new `agy` session |

Re-running `bun install.ts install` is idempotent and repoints moved checkouts cleanly across all harnesses; `bun install.ts uninstall` removes all registrations and the launcher.

## Quick Start

Verify your installation and run the offline test and fixture suites:

```bash
bun install.ts status --check
bun test
bun run eval:offline
```

`install.ts` creates a `~/.local/bin/response-shaping` launcher pointing at this checkout (used by Claude Code, Codex, and Antigravity hooks), wires each selected harness, and stores runtime state under `$XDG_STATE_HOME/response-shaping` (default `~/.local/state/response-shaping`). New interactive sessions pick up the rules automatically.

### Expected Output & Drill-Down

After substantial work, replies open directly with a zoomed-out index (~60–160 words, one distinct issue or choice per ID) instead of a wall of prose:

```markdown
### Activity Summary
- ✅ Fixed clamp boundary comparison
- ✅ Added negative-range unit test
- ✅ Passed test suite

### Key points
- K1: Out-of-range inputs returned the opposite bound, breaking percentage formatting.

### Decisions
- D1: Keep strict error on `min > max`? — `a` keep throwing vs `b` auto-swap bounds. Recommend a; reply "D1 a" or "D1 b".

### Focused Review
- F1: `src/math.ts:1-7` — clamp boundary logic
```

- **Act on an item:** reply with its ID and option (e.g., `D1 a`).
- **Drill into one note (`<ID> detailed`):** type `k1 detailed` or `D1 detailed` (case-insensitive) to focus exclusively on that single item with a thorough, plain-English explanation—temporarily overriding the compressed index layout and brevity reminders for that turn.
- **Free-form turn:** ask to `"break out of response shaping"` when you want an unstructured discussion reply.

## What Response Shaping Does

Long coding-agent turns often end in dense walls of implementation detail, buried decisions, repeated blockers, or omitted failures. Response Shaping replaces always-on system-prompt bloat with event-driven hooks that deliver compact reply-shaping rules only when they apply and verify each reply against the turn's actual tool log.

- **Event-driven rule delivery (`rules/`):** injects lightweight turn rules at session start, substantial-completion rules (`Activity Summary`, `Key points`, `Decisions`, `Gaps & Contradictions`, `Failures`, `Focused Review`) once substantial work occurs, and periodic brevity reminders across long threads.
- **Deterministic stop verification (`core/turn_facts.ts`, `core/engine.ts`):** parses each harness's transcript to flag unreported operational denials, git hook bypasses, unreported remote actions (`git push`, `gh pr merge`, etc.), broken ephemeral links (`/tmp/`, `local://`), and reused thread IDs—while filtering out routine pre-commit/verification pushbacks.
- **Cross-harness adapters (`adapters/`):** one TypeScript engine shared by Claude Code, Codex, OMP, and Antigravity CLI, with zero external API keys required by default.
- **Offline fixtures and eval harness (`eval/`):** 23 deterministic offline message-shaping fixtures plus an optional live rubric scorer (`eval/rubric.json`).

## Core Concepts

- **Zero-API-key default (`llm-recall`, Arm A):** 100% of interactive sessions run in `llm-recall` mode by default—no `TYPESAFE_API_KEY` or external judgment service is needed. The plugin injects compact rules at hook boundaries and verifies replies deterministically from the tool log.
- **Opt-in companion cards and A/B mode (`log-writeup`, Arm B):** setting `RESPONSE_SHAPING_ARM=log-writeup` or `RESPONSE_SHAPING_AB_HARNESSES=claude,omp,antigravity` enables companion structured summary cards synthesized from the turn ledger. If `TYPESAFE_API_KEY` is unset, Arm B falls back locally to a deterministic substantial-turn trigger and renders cards via your configured same-harness CLI or zero-LLM deterministic renderer.
- **Zoomed-out, progressive-disclosure replies:** substantial replies open directly with a terse todo-list `Activity Summary` (`- ✅` / `- ⬜`, 3–8 words per bullet) and single-line `K#` / `D#` / `C#` / `E#` / `F#` items (one distinct issue or choice per ID), so you scan in 10–15 seconds and ask `"k1 detailed"` or `"D2 detailed"` whenever you want a focused deep dive on a single note.
- **Stable thread IDs (`K#`, `D#`, `C#`, `E#`, `S#`, `A#`, `F#`, `R#`):** tracked across turns and compactions so follow-ups like `D2 a` map unambiguously to a single item.
- **Interactive-only scoping:** headless/print sessions (`claude -p`, `codex exec`, `omp -p`, `agy -p`), subagents, and git-only turns are skipped automatically unless `RESPONSE_SHAPING_FORCE=1` is set; setting `RESPONSE_SHAPING_SUPPRESS=1` or `LAND_GATE_WORKER=1` unconditionally disables all hooks across every harness.

## Go Deeper

- [`docs/references/modes-and-configuration.md`](docs/references/modes-and-configuration.md): installer commands, default vs. opt-in Arm B / A/B routing, summarizer backends, and every environment variable.
- [`docs/references/eval-and-hooks.md`](docs/references/eval-and-hooks.md): harness hook mapping, deterministic ledger/stop checks, offline fixtures, and live rubric scoring.
- [`docs/references/blocked-on-user-contract.md`](docs/references/blocked-on-user-contract.md): persistent `blocked_on_user` session-state schema and coordination contract for external stop-gate consumers.
