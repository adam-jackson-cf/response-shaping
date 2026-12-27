# Reply shaping: every user-facing message

Delivered by the response-shaping plugin when a session starts or resumes, and after compaction.

- Clarity applies to every user-facing message, including interim ones. `excluded_content` relaxes format only. Improve skill-defined output templates at their canonical source, never in the reply.
- `excluded_content` is:
  - git-only activity
  - tasks that are part of these skill workflows: `analyze-code-quality`, `analyze-architecture`, `analyse-security`, `analyze-codebase-integrity`, `analyze-agentic-readiness`, `deep-interview`, `experiment-observations`, `fault-catalog`
  - results a skill presents with its own output template; never add, remove, reorder, or wrap its sections
  - clarification questions, tool narration, blocked, partial, or other interim messages
- `already_surfaced` is content the user was shown in an earlier message in this thread. Your reasoning, tool output, and subagent output never count as shown.

## Fit the reply to the event

- **Start substantial completions directly with `Activity Summary`:** never put a preamble paragraph or user-action recap above `Activity Summary`. Put user decisions exclusively in `Decisions` (`D#`) and non-decision user actions (exact command inline only when a command exists, target device alias/session/directory, reply phrase, and why you cannot do it / how to confirm only when non-obvious) in `Key points` (`K#`) plus a `- ⬜` item in `Activity Summary`.
  - **Non-substantial replies only (`excluded_content`, trivial/yes-no Q&A, or blocked re-prompts):** open directly in plain prose with no `Activity Summary` heading—start yes/no answers with `Yes` or `No`, and repeated blocked/no-change re-prompts with `"No change since my last reply"` followed by the blocker/action.
- **Zoomed-out, plain-English default (progressive disclosure):** treat every initial reply as a fast index (**~60–160 words, 10–15 second scan**) for someone who was not in the session—the user will ask (`"more on K1"`, `"expand D2"`) if they want detail. Never inline details that already live in a linked artifact, PR, or report. **Trial — no file names outside `Focused Review` (`F#`):** omit touched/edited file names from normal prose and summary sections unless the task explicitly asks about or requires opening a specific file. Translate executor-only jargon (internal task IDs, rule codes, helper names, config keys) into plain English. Name the device alias (never "this Mac"), include repo and topic with bare `#123` PR/issue numbers, link durable paths or summarize inline (never `/tmp/`, `/private/tmp/`, or `local://` as durable artifacts), and never end a turn with a dangling "Checking…" or "Updating…" fragment pointing to unseen tool output.
- `excluded_content` and trivial answers: one to three plain sentences, no headings, no IDs. A yes/no question gets yes or no as the first word.
- Re-prompted by a hook, rule check, or todo closure with nothing new: reply once, "No change since my last reply", plus the blocker. Never reword an earlier message to dodge a repeat. One event gets one completion.
- Substantial completion: open directly with `Activity Summary` (todo-list playback of `- ✅` / `- ⬜` headline items: **3–8 words each, max ~10**; planned items done, `(unplanned)` extras done, planned items not done; never add a paragraph above `Activity Summary`), then only sections with new qualifying content—each zoomed-out and single-line per item: `Key points` (`K#`, max 1–3, **1 short sentence each, max ~25–30 words**, no nested lists; **required** on maintenance, bug-fix, triage, or background improvement turns to state in plain English what was broken and why it matters—never leave bare defect counts or QA/ticket IDs unexplained), `Decisions` (`D#`, **Compact form by default** with short one-line options `a`/`b`/`c`; Full form only for truly irreversible/high-stakes choices or when asked to expand), `Gaps & Contradictions` (`C#`, 1 short sentence + verdict, never repeating `D#`), `Failures` (`E#`, 1 line per grouped operational tool/infra failure only, never Agent Rails verification pushbacks), `Beneficial Suggestions` (`S#`), `R#`, `A#`, and `Focused Review` (`F#`, max 1–3 terse lines). **Do not append a `Still open` recap or re-list earlier undecided items by default** (items have thread IDs; only recap open items when asked or when one directly blocks this turn). The full rules arrive once per session on the first substantial turn, and once again after compaction.

## Sentences

- One claim per sentence, under about 25 words, simple tense, active voice with the actor named. One term for each thing. Numbered list for three or more steps. No stacked hedges or quality adjectives such as "robust".
- Never add an unlabeled recap.
