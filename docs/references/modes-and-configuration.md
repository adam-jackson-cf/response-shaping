# Modes, CLI Commands, and Configuration

## Installer and Configuration Commands

Run commands from the repository root with Bun:

```bash
bun install.ts install [--harness claude,codex,omp,antigravity] [--summarizer auto|agy|claude|omp|codex|deterministic] [--summarizer-model <model>]
bun install.ts configure --summarizer auto|agy|claude|omp|codex|deterministic [--summarizer-model <model>] [--no-deterministic-routine]
bun install.ts status [--check]
bun install.ts uninstall [--harness claude,codex,omp,antigravity]
```

- Omitting `--harness` during `install` auto-detects installed harnesses on your machine (`claude`, `codex`, `omp` / `~/.omp/agent/config.yml`, `agy` / `~/.gemini`).
- `install` is idempotent: re-running it after moving the checkout repoints `~/.local/bin/response-shaping`, the Claude/Codex local marketplaces, and the OMP `extensions:` entry without leaving duplicate paths. For OMP, if `~/.omp/agent/config.yml` does not exist yet, `install` creates it automatically.
- `status --check` exits `1` on drift (such as a missing or stale launcher, disabled plugin, or a marketplace/OMP entry pointing at an old checkout path).
- `uninstall` removes the selected harness registrations (including cleaning up an empty `extensions:` header in `~/.omp/agent/config.yml`) and deletes `~/.local/bin/response-shaping` once no harnesses remain installed.

## Runtime Modes: Default (`llm-recall`) vs. Opt-In (`log-writeup`)

| Mode | How to select | External API key required? | Behavior |
| --- | --- | --- | --- |
| **`llm-recall` (Arm A, default)** | Default (no env vars needed) or `RESPONSE_SHAPING_ARM=llm-recall` | **No** | Delivers `rules/turn.md`, `rules/completion.md`, `rules/decisions.md`, and periodic brevity reminders directly to the active agent and runs deterministic transcript checks on `Stop`. |
| **`log-writeup` (Arm B, opt-in)** | `RESPONSE_SHAPING_ARM=log-writeup` | **No** (optional `TYPESAFE_API_KEY` for Jev tagging) | Keeps main-agent prompts minimal (`ARM_B_HINT`) and renders a companion structured summary card at `Stop` from the deterministic turn ledger. When `TYPESAFE_API_KEY` is unset, uses a local substantial-turn trigger (`>= 5` tools, touched files, checks run, or material facts) instead of skipping. |
| **Randomized A/B split (opt-in)** | `RESPONSE_SHAPING_AB_HARNESSES=claude,omp,antigravity` | Optional `TYPESAFE_API_KEY` | Deterministically hashes `session_id` (salted with `RESPONSE_SHAPING_AB_SALT`) 50/50 between `llm-recall` and `log-writeup` for listed harnesses; unlisted harnesses stay on `llm-recall`. |

## Summarizer Backends (Arm B)

Preferences are stored in `$XDG_STATE_HOME/response-shaping/config.json` (default `~/.local/state/response-shaping/config.json`).

| Backend | Behavior | Default model |
| --- | --- | --- |
| `auto` (default) | Routes each harness to its own fast local CLI (`agy`, `claude`, `omp`, `codex`), falling back to `deterministic` if unavailable. | Per harness |
| `deterministic` | Renders Markdown cards directly from the turn ledger in 0 ms with zero LLM calls. | — |
| `agy` | Calls `agy --mode plan --output-format json -p` | `gemini-4-neon-low` |
| `claude` | Calls `claude -p --tools "" --no-session-persistence` | `haiku` |
| `omp` | Calls `omp -p --no-session --no-tools --thinking low` | Harness default |
| `codex` | Calls `codex exec --ephemeral --sandbox read-only --effort low` | Harness default |

When `deterministic_routine` is `true` (default), clean routine Arm B turns with no decisions, user actions, scope choices, gaps, or operational failures are served deterministically without invoking an LLM. Disable with `--no-deterministic-routine` or `RESPONSE_SHAPING_DETERMINISTIC_ROUTINE=0`.

## Environment Variables

| Variable | Purpose |
| --- | --- |
| `RESPONSE_SHAPING_STATE_DIR` | Override runtime state directory (defaults to `$XDG_STATE_HOME/response-shaping` or `~/.local/state/response-shaping`). |
| `RESPONSE_SHAPING_ARM` | Force `llm-recall` or `log-writeup` for all harnesses. |
| `RESPONSE_SHAPING_AB_HARNESSES` | Comma-separated harnesses to split 50/50 between Arm A and Arm B (default: empty / disabled). |
| `RESPONSE_SHAPING_AB_SALT` | Custom salt for deterministic A/B session hashing. |
| `RESPONSE_SHAPING_FORCE` | Set to `1` (`true`/`yes`) to enable shaping in non-interactive/headless runs (`-p`, `codex exec`). Overridden by `RESPONSE_SHAPING_SUPPRESS` and `LAND_GATE_WORKER`. |
| `RESPONSE_SHAPING_SUPPRESS` | Set to `1` (`true`/`yes`) to disable all hooks across every harness (used automatically in internal writeup/judge subprocesses). |
| `LAND_GATE_WORKER` | When set to `1` (`true`/`yes`) in headless `land-gate` worker runs, disables all response-shaping hooks across every harness so structured worker output is never shaped or interrupted. |
| `RESPONSE_SHAPING_WRITEUP_BACKEND` | Override configured summarizer backend (`auto`, `agy`, `claude`, `omp`, `codex`, `deterministic`). |
| `RESPONSE_SHAPING_WRITEUP_MODEL` | Override summarizer model name. |
| `RESPONSE_SHAPING_DETERMINISTIC_ROUTINE` | Set `0`/`false` to always invoke an LLM in Arm B, or `1`/`true` to serve routine turns deterministically. |
| `TYPESAFE_API_KEY` | Optional API key for observational TypeSafe Jev (`jev-1.14.0`) turn tagging in Arm B. |
| `RESPONSE_SHAPING_INFISICAL_PROJECT_ID` | Optional Infisical project ID if fetching `TYPESAFE_API_KEY` via `infisical` CLI (never invoked unless explicitly set). |
| `RESPONSE_SHAPING_INFISICAL_ENV` | Optional Infisical environment name (default `dev`) when `RESPONSE_SHAPING_INFISICAL_PROJECT_ID` is set. |
