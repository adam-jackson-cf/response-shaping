import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"

const CLI = process.env.RESPONSE_SHAPING_CLI_PATH || join(import.meta.dir, "..", "..", "core", "cli.ts")
const FAST_TIMEOUT_MS = 15000
// OMP 19.2.0 enforces a 30s extension hook deadline; stay inside it with headroom.
const STOP_TIMEOUT_MS = 28000

function resolveBunBin(): string {
  if (basename(process.execPath) === "bun" && existsSync(process.execPath)) {
    return process.execPath
  }
  const candidates = [
    join(homedir(), ".bun", "bin", "bun"),
    join(homedir(), ".local", "bin", "bun"),
    join(homedir(), ".local", "share", "mise", "shims", "bun"),
    "/opt/homebrew/bin/bun",
    "/usr/local/bin/bun",
  ]
  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }
  return "bun"
}

const BUN_BIN = resolveBunBin()

function isTruthyEnvFlag(value: string | undefined): boolean {
  const norm = (value ?? "").trim().toLowerCase()
  return norm === "1" || norm === "true" || norm === "yes"
}

function isEnvSuppressed(): boolean {
  return isTruthyEnvFlag(process.env.RESPONSE_SHAPING_SUPPRESS) || isTruthyEnvFlag(process.env.LAND_GATE_WORKER)
}

type Result = {
  context?: string
  decision?: string
  reason?: string
  user_message?: string
  summary_message?: string
  arm?: string
  anchor?: string
  suppressed?: boolean
  _timedOut?: boolean
}

function core(event: string, payload: Record<string, unknown>, timeoutMs = FAST_TIMEOUT_MS): Promise<Result> {
  return new Promise(resolve => {
    let settled = false
    const finish = (res: Result) => {
      if (settled) return
      settled = true
      resolve(res)
    }
    try {
      const child = spawn(BUN_BIN, [CLI, "omp", event], { stdio: ["pipe", "pipe", "ignore"] })
      let out = ""
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL") } catch {}
        finish({ _timedOut: true })
      }, timeoutMs)
      child.stdout.on("data", d => { out += d })
      child.on("error", () => { clearTimeout(timer); finish({}) })
      child.on("close", () => {
        clearTimeout(timer)
        try { finish(JSON.parse(out || "{}")) } catch { finish({}) }
      })
      child.stdin.end(JSON.stringify(payload))
    } catch {
      finish({})
    }
  })
}

function text(message: any): string {
  const c = message?.content
  if (typeof c === "string") return c
  return Array.isArray(c) ? c.filter((x: any) => x?.type === "text").map((x: any) => x.text).join("\n") : ""
}

export default function responseShaping(pi: any): void {
  const turnRules = new Map<string, string>()
  const pendingCompactContext = new Map<string, string>()
  const injected = new Map<string, boolean>()
  const nonPromptTurn = new Map<string, boolean>()
  const turnEpoch = new Map<string, number>()
  const ids = (ctx: any) => ({
    session_id: ctx?.sessionManager?.getSessionId?.() ?? "omp",
    transcript_path: ctx?.sessionManager?.getSessionFile?.(),
    cwd: ctx?.cwd,
    interactive: ctx?.hasUI !== false,
  })

  pi.on("before_agent_start", async (event: any, ctx: any) => {
    if (isEnvSuppressed()) return
    const base = ids(ctx)
    turnEpoch.set(base.session_id, (turnEpoch.get(base.session_id) ?? 0) + 1)
    const explicitOrigin = typeof event?.origin === "string" ? event.origin : undefined
    const explicitHuman =
      explicitOrigin === "human" ||
      explicitOrigin === "user" ||
      event?.attribution === "user" ||
      event?.is_human === true
    const explicitSynthetic =
      event?.synthetic === true ||
      event?.is_human === false ||
      (typeof event?.customType === "string" && event.customType.length > 0) ||
      (typeof event?.attribution === "string" && event.attribution !== "user") ||
      (explicitOrigin !== undefined && !explicitHuman)

    if (event?.reason !== "prompt" || explicitSynthetic) {
      // Non-prompt or synthetic continuation re-entry: notify core without advancing pre-stop offset or clearing blocked_on_user.
      nonPromptTurn.set(base.session_id, true)
      injected.set(base.session_id, true)
      await core("prompt", {
        ...base,
        prompt: event?.prompt ?? "",
        reason: event?.reason ?? "non-prompt",
        origin: explicitOrigin,
        custom_type: event?.customType,
        synthetic: true,
      })
      return
    }
    if (!turnRules.has(base.session_id)) turnRules.set(base.session_id, (await core("session_start", { ...base, source: "startup" })).context ?? "")
    injected.set(base.session_id, false)
    const promptPayload: Record<string, unknown> = {
      ...base,
      prompt: event.prompt,
      reason: event.reason,
    }
    if (explicitOrigin !== undefined) promptPayload.origin = explicitOrigin
    if (explicitHuman) {
      promptPayload.origin = "human"
      promptPayload.is_human = true
    }
    const r = await core("prompt", promptPayload)
    if (r.suppressed) {
      nonPromptTurn.set(base.session_id, true)
      injected.set(base.session_id, true)
      return
    }
    nonPromptTurn.set(base.session_id, false)
    const compactContext = pendingCompactContext.get(base.session_id)
    if (compactContext) pendingCompactContext.delete(base.session_id)
    const result: any = {}
    const rules = turnRules.get(base.session_id)
    if (rules) result.systemPrompt = [...(event.systemPrompt ?? []), rules]
    let compactDelta = compactContext
    if (compactDelta && rules) {
      if (compactDelta === rules) {
        compactDelta = undefined
      } else if (compactDelta.startsWith(`${rules}\n\n`)) {
        compactDelta = compactDelta.slice(rules.length + 2)
      }
    }
    const messageContent = [compactDelta, r.context].filter(Boolean).join("\n\n")
    if (messageContent) result.message = { customType: "response-shaping", content: messageContent, display: false }
    return Object.keys(result).length ? result : undefined
  })

  pi.on("tool_result", async (event: any, ctx: any) => {
    if (isEnvSuppressed()) return
    const base = ids(ctx)
    if (nonPromptTurn.get(base.session_id) || injected.get(base.session_id)) return
    const r = await core("tool_done", { ...base, tool_name: event?.toolName })
    if (!r.context) return
    injected.set(base.session_id, true)
    return { additionalContext: r.context }
  })

  pi.on("tool_call", async (event: any, ctx: any) => {
    if (isEnvSuppressed()) return
    if (event?.toolName !== "bash") return
    const r = await core("pre_tool", { ...ids(ctx), tool_name: "Bash", tool_input: { command: event?.input?.command } })
    if (r.decision) return { block: true, reason: r.reason }
  })

  pi.on("session_stop", async (event: any, ctx: any) => {
    if (isEnvSuppressed()) return undefined
    const base = ids(ctx)
    const sid = event?.session_id ?? base.session_id
    const startEpoch = turnEpoch.get(sid) ?? 0
    const r = await core("stop", {
      ...base,
      session_id: sid,
      transcript_path: event?.session_file ?? base.transcript_path,
      last_assistant_message: text(event?.last_assistant_message),
    }, STOP_TIMEOUT_MS)
    // Drop late deliveries if timeout fired or the session moved on to a newer turn.
    if (r._timedOut || (turnEpoch.get(sid) ?? 0) !== startEpoch) {
      return undefined
    }
    if (r.summary_message) {
      if (typeof pi?.sendMessage === "function") {
        pi.sendMessage(
          {
            customType: "response-shaping-summary",
            content: r.summary_message,
            display: true,
            excludeFromContext: true,
          },
          { triggerTurn: false },
        )
      } else if (ctx?.hasUI) {
        ctx.ui.notify(r.summary_message, "info")
      }
    } else if (r.user_message && ctx?.hasUI) {
      ctx.ui.notify(r.user_message, "warning")
    }
    return undefined
  })

  pi.on("session.compacting", async (_event: any, ctx: any) => {
    if (isEnvSuppressed()) return undefined
    const r = await core("pre_compact", ids(ctx))
    return r.anchor ? { context: [r.anchor] } : undefined
  })

  pi.on("session_compact", async (_event: any, ctx: any) => {
    if (isEnvSuppressed()) return
    const base = ids(ctx)
    const r = await core("session_start", { ...base, source: "compact" })
    const deliveredFull = Boolean(r.context && r.context.includes("# Reply shaping: substantial completion"))
    injected.set(base.session_id, deliveredFull)
    if (!r.context) return
    if (deliveredFull && typeof pi?.sendMessage === "function") {
      // Mid-turn compaction after substantial work: inject post-compact rules + anchor immediately for the active turn.
      pi.sendMessage(
        {
          customType: "response-shaping",
          content: r.context,
          display: false,
        },
        { triggerTurn: false },
      )
    } else {
      // Between-turn, non-substantial, or Arm B compaction: preserve anchor/context delta for the next human prompt.
      pendingCompactContext.set(base.session_id, r.context)
    }
  })
}
