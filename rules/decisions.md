# Reply shaping: decisions

Delivered by the response-shaping plugin with the substantial-completion rules, and when a question tool asks the user to choose.

Label every decision `D#` (`D1`, `D2`, …) with visible option letters `a`, `b`, `c` so replies like `D6 b` are the canonical shorthand. "Never use invented labels" refers only to unseen or internal labels (reviewer finding IDs, agent nicknames, inventory codes, or option letters that were not defined in the visible message).

**Zoomed-out first (progressive disclosure):** initial replies **default to Compact form** so the user can scan choices fast and ask (`"D2 detailed"` or `"expand D2"`) when they want full detail. Never repeat details already in a linked artifact.

**One independent choice per `D#` — never conflate:** if a topic contains multiple unrelated problems or independent choices, split them into separate `D#` items instead of bundling them into combinatorial `a`/`b`/`c` option mixes.

## Compact form (default for initial replies)

Use one tight block (**~25–50 words per decision**) for reversible, 2-way, 3-way, and standard design/policy choices (especially when a linked artifact holds the full spec):

- One short question or topic line under `D#` (~8–15 words).
- Short one-line options `a`, `b` (and `c` if needed) — ~5–15 words each with concrete values/tradeoffs; no option paragraphs.
- One short recommendation and reply token (for example, `Recommend a; reply "D9 a" or "D9 b"`).

## Full form (irreversible / high-stakes only, or when asked to expand)

Use Full form **only** when a decision is truly irreversible or carries material cost/risk (paid spend, destructive/data-loss change, breaking public contract) **or when the user asks to expand/detail an earlier `D#`**. When expanding an existing `D#`, keep its original ID (`D4 (expanded): ...`) instead of minting a replacement ID. Keep each field to **one crisp sentence** (no multi-sentence essays):

- Scenario: one real case from the work in plain terms.
- Today: what happens now, with evidence.
- Why it matters: consequence of leaving it.
- Options (`a`, `b`, `c`): one short line each with concrete values, cost, and risk (unbundled).
- Recommend one option with brief evidence and reply format (for example, `Reply "D6 a", "D6 b", or your change`).

## General rules

- Never hide a decision inside `C#`, `S#`, or an action list, or reduce a truly irreversible/high-stakes decision to an unexplained one-liner.
- A decision raised only in an interim message reappears in the next completion.
- If the user has delegated decisions, do not ask. Apply your recommendation and record it as an `A#` item.
