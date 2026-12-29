#!/usr/bin/env bun
/**
 * Harness CLI dispatcher for response-shaping (Claude Code, Codex, OMP, Antigravity CLI).
 */

import * as fs from 'node:fs';
import * as engine from './engine.ts';
import * as tf from './turn_facts.ts';

export const NATIVE: Record<string, string> = {
  SessionStart: 'session_start',
  UserPromptSubmit: 'prompt',
  PreInvocation: 'pre_invocation',
  PostInvocation: 'post_invocation',
  PostToolUse: 'tool_done',
  PreToolUse: 'pre_tool',
  Stop: 'stop',
  PreCompact: 'pre_compact',
};

export function normalizePayload(harness: string, _native: string, h: Record<string, unknown>): engine.HookPayload {
  if (harness !== 'antigravity' || !h || typeof h !== 'object' || Array.isArray(h)) {
    return (h && typeof h === 'object' && !Array.isArray(h) ? h : {}) as engine.HookPayload;
  }
  const out: Record<string, unknown> = { ...h };
  if (!('session_id' in out) && h.conversationId) out.session_id = h.conversationId;
  if (!('transcript_path' in out) && h.transcriptPath) out.transcript_path = h.transcriptPath;
  if (!out.cwd && Array.isArray(h.workspacePaths) && h.workspacePaths.length > 0) {
    out.cwd = h.workspacePaths[0];
  }
  if (!('prompt' in out) && h.lastUserInput !== undefined && h.lastUserInput !== null) {
    out.prompt = h.lastUserInput;
  }
  const tc = h.toolCall;
  if (tc && typeof tc === 'object' && !Array.isArray(tc)) {
    const tcObj = tc as Record<string, unknown>;
    if (!('tool_name' in out) && tcObj.name) out.tool_name = tcObj.name;
    if (!('tool_input' in out) && tcObj.args !== undefined && tcObj.args !== null) {
      out.tool_input = tcObj.args;
    }
  }
  return out as engine.HookPayload;
}

export function render(harness: string, native: string, r: engine.HookResult): Record<string, unknown> {
  if (harness === 'omp') return { ...r };
  if (harness === 'antigravity') {
    if (native === 'SessionStart' && r.context) {
      return { injectSteps: [{ systemMessage: { systemMessage: r.context } }] };
    }
    if (native === 'PreInvocation' && r.context) {
      return {
        injectSteps: [{ systemMessage: { systemMessage: r.context } }],
        terminationBehavior: '',
      };
    }
    if (native === 'PreToolUse') {
      if (r.decision) return { decision: r.decision, reason: r.reason };
      return { decision: 'allow' };
    }
    if (native === 'PostToolUse') return {};
    if (native === 'PostInvocation') {
      const md = r.summary_message || r.user_message;
      if (md) {
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: '',
                metadata: { user_markdown: md },
              },
            },
          ],
          terminationBehavior: '',
        };
      }
      return {};
    }
    if (native === 'Stop') return { decision: 'allow' };
    return {};
  }
  if ((native === 'SessionStart' || native === 'UserPromptSubmit' || native === 'PostToolUse') && r.context) {
    return { hookSpecificOutput: { hookEventName: native, additionalContext: r.context } };
  }
  if (native === 'PreToolUse' && r.decision) {
    const decision = harness === 'claude' ? r.decision : 'deny';
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision,
        permissionDecisionReason: r.reason,
      },
    };
  }
  if (native === 'Stop' && r.user_message) {
    return { systemMessage: r.user_message };
  }
  return {};
}

export function isTruthyEnvFlag(value: string | undefined): boolean {
  const norm = (value ?? '').trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

export function isEnvSuppressed(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyEnvFlag(env.RESPONSE_SHAPING_SUPPRESS) || isTruthyEnvFlag(env.LAND_GATE_WORKER);
}

export function kindOf(harness: string, h: engine.HookPayload): string {
  if (isEnvSuppressed()) return 'headless';
  if (isTruthyEnvFlag(process.env.RESPONSE_SHAPING_FORCE)) return 'interactive';
  let hint: string | null = null;
  if (harness === 'claude') {
    if (h.agent_id) {
      hint = 'subagent';
    } else if (process.env.CLAUDE_CODE_ENTRYPOINT) {
      hint = process.env.CLAUDE_CODE_ENTRYPOINT === 'cli' ? 'interactive' : 'headless';
    }
  } else if (harness === 'omp' && h.interactive === false) {
    hint = 'headless';
  }
  return tf.sessionKind(harness, h.transcript_path, h.cwd, hint);
}

export async function handle(
  rawHarness: string,
  native: string,
  rawPayload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const harness = rawHarness === 'agy' ? 'antigravity' : rawHarness;
  const h = normalizePayload(harness, native, rawPayload);
  const event = harness === 'antigravity' && native === 'Stop'
    ? 'stop_antigravity'
    : (Object.hasOwn(NATIVE, native) ? NATIVE[native]! : native);
  const envSuppressed = isEnvSuppressed();
  engine.runtime.kind = kindOf(harness, h);
  engine.runtime.suppressed = envSuppressed || (engine.runtime.kind !== 'interactive' && event !== 'pre_tool');
  let r: engine.HookResult;
  if (engine.runtime.suppressed) {
    const extra: Record<string, unknown> = event === 'session_start' ? { source: h.source || 'startup' } : {};
    if (h.agent_id) extra.agent_id = h.agent_id;
    engine.log(harness, h.session_id, event, [], extra);
    r = {};
  } else {
    if (!Object.hasOwn(engine.EVENTS, event)) {
      throw new Error(`Unknown event: ${event}`);
    }
    const fn = engine.EVENTS[event]!;
    r = (await fn(h, harness)) || {};
  }
  return render(harness, native, r);
}

export async function main(argv = process.argv.slice(2), stdinText?: string): Promise<void> {
  const [harness, native] = argv;
  if (!harness || !native) {
    throw new Error('missing harness or event argument');
  }
  const raw = stdinText ?? fs.readFileSync(0, 'utf8');
  if (!raw.trim()) {
    throw new Error('empty stdin payload');
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('expected JSON object payload');
  }
  const out = await handle(harness, native, parsed as Record<string, unknown>);
  process.stdout.write(JSON.stringify(out) + '\n');
}

if (import.meta.main) {
  main().catch((exc) => {
    process.stderr.write(`response-shaping: ${exc instanceof Error ? exc.message : String(exc)}\n`);
    process.stdout.write('{}\n');
    process.exit(0);
  });
}
