# Blocked-on-User Coordination Contract

When an assistant reply positively signals that progress is blocked waiting on the user or repository owner (for example, `"waiting on you to..."`, `"only an owner can submit"`, or `"blocked on owner"`), `response-shaping` atomically writes a persistent `blocked_on_user` record into the session state file (atomic temp file + rename under a per-session exclusive lockfile).

## State-directory resolution

Resolve `$RESPONSE_SHAPING_STATE_DIR/<sanitized_sid>.json` when `RESPONSE_SHAPING_STATE_DIR` is non-empty, otherwise `$XDG_STATE_HOME/response-shaping/<sanitized_sid>.json` (default `~/.local/state/response-shaping/<sanitized_sid>.json`), where `<sanitized_sid>` replaces characters outside `[A-Za-z0-9_-]` with `_` (matching OMP's UUID `sessionManager.getSessionId()`).

## Schema

```json
{
  "blocked_on_user": {
    "active": true,
    "since": "2026-12-01T14:30:26+00:00",
    "last_seen": "2026-12-01T14:31:53+00:00",
    "summary": "PR #278 is waiting on you to submit the gate check.",
    "waiting_on": "Run python3 ~/.omp/scripts/ci_runner.py submit ... and reply \"gate submitted\"."
  }
}
```

## Clearing and human precedence

`blocked_on_user` clears automatically (`"active": false`, `"since": "<iso>"`, `"cleared_at": "<iso>"`) only when a genuine new human prompt arrives (`before_agent_start` with `reason === "prompt"` and human origin; explicit `origin: "human"` / `attribution: "user"` outranks synthetic-text fallback so a human pasting an obligation notice still clears the block). Synthetic continuations (`customType: "session-stop-continuation"`) and non-prompt re-entries do not clear it. A bare `"No change since my last reply"` carries `blocked_on_user` forward only when an owner block is already active.

## Within `response-shaping`

While `blocked_on_user.active === true` (including on the same stop that sets it, on `resume` / `compact`, and on synthetic/non-prompt re-entries), `response-shaping` suppresses rule context injections, `failure-note`, `next-ids` nags, and `stop()` check warnings/writeups while keeping the Arm A `pre_tool` git-hook bypass gate active.

## Ordering and external consumers

- **Ordering:** `response-shaping` persists `blocked_on_user` during `session_stop`. External stop-gate consumers (such as obligation checkers and todo reminders) must read the session state file **after** `response-shaping`'s `session_stop` write completes and **before** deciding whether to return `{ decision: "block", reason }` or inject a todo reminder.
- **Obligation-scoped `waiting_on` matching:** When `state?.blocked_on_user?.active === true`, match `blocked_on_user.waiting_on` / `blocked_on_user.summary` against each unmet obligation's required step and treat matching owner-blocked obligations as waiting instead of blocking, without suppressing unrelated local obligations the agent can still satisfy.
- **Todo reminders:** Before emitting incomplete-todo reminders, check `state?.blocked_on_user?.active === true` (and `waiting_on` / `summary` if scoping per todo item) and suppress reminders until a genuine human prompt clears `blocked_on_user`.
- **Fail-open absent-state behavior:** If the state file does not exist, cannot be read, fails JSON parsing, omits `blocked_on_user`, or has `blocked_on_user.active !== true`, consumers **must fail open** (proceed with normal obligation and reminder enforcement) and never throw or block on missing state.
