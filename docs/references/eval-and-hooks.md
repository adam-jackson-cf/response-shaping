# Hooks, Ledger Checks, and Evaluation

## Harness Hook Architecture

Each supported harness routes lifecycle events to `core/cli.ts` via `~/.local/bin/response-shaping` (or directly via the OMP extension):

| Harness | Adapter location | Install target | Surface-only stop delivery |
| --- | --- | --- | --- |
| **Claude Code** | `adapters/claude/` | Local marketplace `response-shaping-local` (`claude plugin install`) | `systemMessage` on `Stop` |
| **Codex** | `adapters/codex/` | Local marketplace `response-shaping-local` (`codex plugin add`; trust once via `/hooks`) | `systemMessage` on `Stop` |
| **OMP** | `adapters/omp/response-shaping.ts` | Listed under `extensions:` in `~/.omp/agent/config.yml` | `pi.sendMessage(..., { excludeFromContext: true })` / `ctx.ui.notify` |
| **Antigravity CLI (`agy`)** | `adapters/antigravity/` | Copied to `~/.gemini/config/plugins/response-shaping/` | `user_markdown` on `PostInvocation` (`Stop` always allows) |

## What Deterministic Checks Verify

At turn end, `core/turn_facts.ts` extracts a deterministic turn ledger (`$STATE_DIR/ledger/<session>.jsonl`) containing tool calls, errors, touched files, todo-tool snapshots (`TodoWrite`, `update_steps`, `update_plan`, `todo_write`), high-churn `Focused Review` candidates, check runs, operational denials, git hook bypasses, remote actions, and subagent error rates.

In `llm-recall` mode, `core/engine.ts` checks the reply against the ledger and surfaces concise reminders for:

- Unreported operational blocks (permission rules, auto-mode classifier, user denials, non-verification hook blocks)
- Blaming GitHub/remotes when the block came from a local hook or permission rule
- Unreported git hook/signing bypasses (`--no-verify`, `core.hooksPath=/dev/null`, `--no-gpg-sign`)
- Unreported high-error subagents or remote mutations (`git push`, `gh pr merge`, `gh pr create`, etc.)
- Missing `Activity Summary` on substantial non-excluded replies (`>= 800` prose chars)
- Unopenable `local://` links or ephemeral `/tmp/` links outside code blocks
- Reused thread section IDs (`K#`, `D#`, `C#`, `E#`, `S#`, `A#`, `F#`, `R#`)

Routine pre-commit and guardrail verification pushbacks fixed during the turn are classified separately (`verification_pushbacks`) and never flagged as operational failures.

## Running Offline and Live Evaluations

Run the deterministic offline fixture suite (zero network calls):

```bash
bun run eval:offline
```

Run live evaluations against recent local sessions or fixtures (requires `agy` CLI for rubric judging, or `TYPESAFE_API_KEY` for `live-jev`):

```bash
bash eval/review.sh --days 3
bun eval/run_fixture_eval.ts --mode live-writeup
bun eval/run_fixture_eval.ts --mode live-jev
```

`eval/review.sh` checks installation drift, samples recent interactive sessions across installed harnesses, scores completions against `eval/rubric.json`, and updates `rules/migration.json`. Scoring is skipped when fewer than 5 completions qualify.
