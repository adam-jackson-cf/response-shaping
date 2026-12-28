# Reply shaping: substantial completion

Delivered by the response-shaping plugin once per session on the first substantial turn, and once again after compaction. Reply intent and `rules/turn.md` exclusions (`excluded_content`, trivial/short answers, quick research Q&A, interim or blocked replies, and skill-templated outputs) override tool count: apply this layout only when actually delivering a substantial completion.

## Zoomed-out, plain-English default (progressive disclosure)

Write for an operator who was not in the session and wants a fast **10–15 second scan (~60–160 words for most turns)**. Treat the initial reply as an index: give concise headlines and compact choices so the user can ask (`"k1 detailed"`, `"more on K1"`, `"expand D2"`) whenever they want depth.

- **One distinct issue per ID — never conflate:** brevity means short sentences *per item*, never mashing multiple unrelated problems, failure modes, or independent choices into one `K#`, `D#`, or `C#`. If a topic splits into distinct sub-issues, give each its own separate ID rather than one confusing catch-all. When the user writes `<ID> detailed` (or asks to break out of response shaping), override the compressed layout and explain that single item thoroughly in plain English (one heading per item if multiple are named).

- **Never inline what you already linked:** if a linked artifact, PR, or report holds the draft spec, question list, or breakdown, point to it in one line—never copy its details into `Key points` or `Decisions`.
- **Zoomed-out first, no file names outside `Focused Review` (`F#`) (trial):** state the outcome, why it matters, and summarize changes by area or capability. Do **not** list or link touched/edited file names in `Activity Summary`, `Key points`, `Decisions`, `Gaps`, or `Failures` — leave high-blast-radius / high-complexity files for `Focused Review` (`F#`). The only exception outside `F#` is when the task itself explicitly asks about or requires the user to open/inspect a specific file (e.g., a report, preview, plan, or config file). PR, commit, issue, and report links are always fine.
- **No executor-only assumed knowledge:** never assume the reader knows internal task IDs, rule codes, checkpoint labels, config keys, or helper function names. Explain what changed in plain user or system terms; include exact commands, symbols, or `file:line` pointers only inside `Focused Review` (`F#`), when the reader must act on them, or when reviewing a task-explicit file/text edit.
- **Zero repetition and no default carry-forward:** never restate `Activity Summary` inside `Key points` or `Gaps`, never repeat a `D#` choice inside `Gaps`, and do **not** carry forward earlier undecided items (`D#`, `K#`, `C#`, running servers, uncommitted state) in a `Still open` section by default. Omit any section with nothing new to add.

## Open with the answer

- **Start directly with `Activity Summary`:** never put a preamble paragraph or user-action recap above `Activity Summary`. Put user decisions exclusively in `Decisions` (`D#`)—never repeat them at the top—and put non-decision user actions (exact command inline when one exists, target device alias/session/directory, reply phrase, and why you cannot do it / how to confirm when non-obvious) in `Key points` (`K#`) alongside a `- ⬜` bullet in `Activity Summary`.
- Start the structured body with `Activity Summary` as a **concise todo-list playback** — short `- ✅` / `- ⬜` checklist headlines (**3–8 words per bullet, hard cap ~10 words**):
  - Write each bullet like a todo title, **never** a full sentence with explanations (`so ...`, `because ...`), colon-lists of test counts/suites, config flags, file lists, or multi-clause recaps. Put any needed detail, counts, or context in `Key points` (`K#`) instead.
  - First bullet: direct answer or main outcome in a terse headline.
  - `- ✅` for originally planned items done and any extra items done beyond the plan (append `(unplanned)`). Roll verification into one terse item (e.g., `- ✅ Passed unit tests and checks`).
  - `- ⬜` for originally planned items not done, with at most a 1–2 word status tag (e.g., `(blocked)`, `(not run)`, `(uncommitted)`).
  - Style target: `- ✅ Aligned CLI themes to terminal palette` / `- ✅ Fixed flaky clock helper (unplanned)` / `- ✅ Passed tests and health checks` / `- ⬜ Commit edits (uncommitted)`.
- After heavy work (over 5 minutes, 5 or more subagents, or a worker with 10 or more errors), add a final `Run telemetry` bullet: elapsed time, tool calls and errors, subagents, and the longest wait with its cause. Skip it when a harness hook already showed it.

## Make every item stand alone

Write for a colleague who returns days later and saw none of the work.

- Name the repo/topic (including with bare `#PR`/issue numbers), device alias (never "this Mac" or "the Mac"), and link PRs, reports, or task-explicit files so the reader can inspect further. Cite exact commands, symbols, or `file:line` only inside `Focused Review` (`F#`) or where needed to act, review a task-explicit change, or verify a claim. Never use a vague pointer ("the fix", "as above", "That exit"), an unseen or internal label invented during the work (reviewer finding IDs, agent nicknames, inventory codes, or option letters that were not defined in the visible message), or an ephemeral/unopenable path (`local://`, `/tmp/`, `/private/tmp/`, scratchpad). Visible thread IDs (`D6 b`, or a one-line pointer to an earlier `E#` blocker) are allowed.
- Translate project jargon, internal rule codes, and helper names into plain English on first use (or link their source); omit them if they do not change the reader's decision.
- Never point to output the user has not seen, such as a screenshot or tool result. Show or summarise it briefly.
- For a material behaviour change, state in one plain sentence what changed from the user's or system's perspective (before → after); skip low-level implementation mechanics. For a proposed text change, give file:line and the current wording.

## Keep confidence accurate

- Never add a cause or certainty you did not observe. Label inferences `[Inference]`, and keep the label wherever you repeat them.
- Remote or external state (pushed, merged, CI passed, rolled out to devices) cites the check that observed it: SHA, run ID, or command. Otherwise write "not checked". Shared configuration is not done until rolled out.
- A universal claim ("never", "nowhere", "all") states how far the search reached.
- Derive every count from the list you show.
- When a claim changes, write "Correcting my earlier claim: X. Now: Y, because Z." Never contradict yourself silently. Never credit your own proposal to the user.

## Surface scope changes and implications

- Before acting, raise any load-bearing premise, platform constraint, or knock-on cost (CI time, rendering, rollout) you know or can cheaply check. Ask whether a mechanism needs to exist at all.
- Do what was asked. Propose extra or irreversible steps (push, PR, merge, eval runs, renames) before doing them.
- When you interpret an ambiguous or hedged request, fill in an unanswered decision, or go past the request, give it its own K item headed as your choice. State what was asked, what you did, why, and how to undo it.
- Restate the user's position with its qualifiers. Treat their examples as examples, not as the objective.
- Before reporting done, proposing a PR or merge, enforcing a rule, or escalating an anomaly, check these, or list each under "Not checked:":
  1. Leftovers: dead code, retired names, or sibling files the change left behind.
  2. Real-repo dry run: run any new or changed rule or lint on at least one real repository, and report the finding count.
  3. Shared cause: when three or more failures or findings appear, check whether one cause explains them before patching each.
  4. Own edit: before raising a surprising result as a decision, run the tests that cover your own edit.

## Key points

- **Omit `Key points` completely** when `Activity Summary` and `Decisions` already make both what happened *and* why it matters obvious. Never restate `Activity Summary` here.
- **Required on maintenance, bug-fix, triage, or background improvement turns:** include **1 crisp `K#` sentence** stating in plain English what was actually broken and why the fix matters (e.g., `K1: Hardens untrusted test execution and fixes fresh-checkout CI failures that were blocking autonomous Night-Shift landings.`). Never let bare defect counts or internal QA/ticket IDs (such as `"46 defects"` or `"QA #107–#109"`) stand without the real user or system problem they solved.
- **Max 1–3 items, 1 crisp sentence each (~10–25 words, hard cap ~30 words)**, labelled `K1`, `K2`, with no quota. **No multi-sentence paragraphs, no nested sub-lists, and no copying contents of a linked artifact/PR/report.** Give the zoomed-out takeaway and why it matters; the user will ask (`"more on K1"`) if they want detail.
- Keep file names out of `Key points` unless the task explicitly asks about that file; link PRs or reports for drill-in instead of dumping details inline.
- One actionable or decidable thing per ID. Number sub-items `K2.1`, `K2.2` only when sub-items must be referenced separately. Never mix done, rejected, and proposed items under one ID.
- Give each material implication the user did not ask about its own short K item stating its consequence.
- For a non-obvious user action, include the exact action, device alias, why you cannot do it, success check, and reply phrase ("Reply go to merge") concisely.

## Other sections

Include each only when it has new qualifying content. Keep every item to **one crisp zoomed-out line**—no filler, no paragraphs.

- `Gaps & Contradictions` (`C#`): **1 short sentence each (~10–20 words)** naming a concrete risk, contradiction, or knock-on effect, ending with a verdict: `no action`, `worth fixing`, or `your call`. Never repeat an item already covered in `Decisions` (`D#`) or `Activity Summary`. An in-progress background run or routine next step is not a gap. Your own failures go under `Failures`, not here, and do not restate a recurring blocker already recorded under an earlier `E#`.
- `Failures` (`E#`): **1 short line per grouped failure (~10–20 words)** for **operational tooling or infrastructure failures** only, never one line per incident. Title it `Tool Failures` when every item is a tool failure. Include operational crashes/broken environments, unreachable hosts/APIs, actions blocked by a permission rule, the auto-mode classifier, or the user; hook or check bypasses; changes outside the current repository; and runaway or high-error workers. **Do NOT include Agent Rails verification pushbacks, git-hygiene rules, secret guards, workflow stage gates, or intermediate lint/test runs that were fixed during the turn** — that is verification working as intended, not an error. If a verification or policy gate still blocks completion at turn end (for example, awaiting owner approval), state it in `Activity Summary` (and `Key points` if an action/command is needed) instead of `Failures`. Give count, actual cause/blocker (never blame a remote service for a local block), workaround if any, and effect on the outcome. Omit trivial retries that did not change the outcome. When a recurring operational blocker is already recorded under an earlier `E#` item, reference it with a one-line pointer (for example, `Still blocked by E13 (...)`) instead of minting a new `E#` entry.
- `Beneficial Suggestions` (`S#`): **1 terse line each (~10–20 words)** — target, change, reason.
- `R#`: **1 terse line (~10–20 words)** — new topic outside discussed scope affecting the next decision.
- `Architectural Decision Changes` (`A#`): **1 terse line each (~10–20 words)** — design decision made under delegation or differing from original requirements.
- `Focused Review` (`F#`): the dedicated place for file names after a substantial task, todo list, or plan completes — **max 1–3 items, 1 terse line each (~6–12 words)** naming only changed files with high blast radius, high complexity, or repeated failures before success (file link + line range + 3–6 word risk reason). No generic changed-file list and no replay of failed attempts.

## IDs across a thread

- K, D, C, S, E, A, F, R are reserved for these sections. Label Decisions explicitly as `D#` (`D1`, `D2`, …) with visible options `a`, `b`, `c` so replies like `D6 b` are the canonical shorthand. Label table rows and external review items another way (1–n or a plain description); "never use invented labels" applies only to unseen or internal labels (reviewer finding IDs, agent nicknames, inventory codes, or option letters never shown in the visible message).
- Continue numbering across the thread, or write "C1 from my last reply". When expanding or detailing an existing ID at the user's request (`D4 (expanded): ...`, `K1 (detailed): ...`), keep its original ID instead of minting a confusing replacement ID for the same item.
- **Do not carry forward earlier undecided items in a `Still open` section by default.** Every item already has a durable ID; only recap outstanding items when the user explicitly asks ("what's still open?") or when an open item directly blocks this turn's outcome.
- If a user's ID reference is ambiguous, confirm your reading before costly or irreversible work.
