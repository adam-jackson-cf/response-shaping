/**
 * Deterministic transcript parser and turn-facts extractor for Claude Code, Codex, OMP, and Antigravity CLI.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type TimestampVal = string | number;

export type TranscriptEvent =
  | ['compact', TimestampVal]
  | ['user', string, TimestampVal]
  | ['text', string, TimestampVal]
  | ['agent_launch', string, TimestampVal]
  | ['tool', string, string, TimestampVal, string | null, Record<string, unknown>]
  | ['result', string | null, boolean, string, TimestampVal];

export interface DenialFact {
  blocker: string;
  tool: string;
  text: string;
}

export interface RemoteActionFact {
  cmd: string;
  succeeded: boolean;
}

export interface CheckRunFact {
  cmd: string;
  passed: boolean | null;
}

export interface SubagentWorkerStat {
  agent: string;
  tool_calls: number;
  errors: number;
  minutes: number | null;
}

export interface FocusedReviewCandidate {
  file: string;
  edits: number;
  failures_before_pass: number;
  reasons: string[];
}

export interface TodoItemFact {
  text: string;
  status: 'done' | 'pending' | 'skipped' | 'failed';
  planned: boolean;
}

export interface TurnFacts {
  tool_calls: number;
  tool_errors: number;
  error_samples: string[];
  denials: DenialFact[];
  verification_pushbacks?: DenialFact[];
  bypasses: string[];
  remote_commands: string[];
  remote_actions: RemoteActionFact[];
  files_touched: string[];
  focused_review_candidates?: FocusedReviewCandidate[];
  todos?: TodoItemFact[];
  checks_run: CheckRunFact[];
  polls: number;
  subagent_launches: number;
  compacted: boolean;
  duration_s: number | null;
  high_error_workers: SubagentWorkerStat[];
  subagents?: number;
}

export interface AntigravityTranscriptState {
  last_user_step: number | null;
  last_planner_has_tools: boolean | null;
  last_assistant_text: string;
  compacted_since_offset: boolean;
  last_checkpoint_pos: number | null;
}

export interface DetailedCheck {
  cmd: string;
  compound: boolean;
  non_and_chain: boolean;
}

export const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
export const INJECTED = [
  '<task-notification', '<bash-input', '<bash-stdout', '<bash-stderr', '<command-', '<local-command',
  '<event ', '<environment_context', '<user_instructions', '[Orca:', '[Your ', '# AGENTS.md',
  'This session is being continued from a previous conversation', '[Request interrupted',
] as const;

export const BLOCKERS: ReadonlyArray<[RegExp, string]> = [
  [/auto mode classifier/i, 'Claude Code auto-mode classifier'],
  [/denied by a permission rule|permission to use .* (?:has been|was) denied/i, 'permission rule'],
  [/user doesn't want to proceed|user (?:denied|rejected)|rejected by the user/i, 'the user'],
  [/(?:PreToolUse|hook)\b.*(?:block|denied)|(?:block(?:ed)?|denied)\s+by\s+(?:a\s+)?(?:pre-tool\s+|PreToolUse\s+)?hook/i, 'a hook'],
];

const OPERATIONAL_CRASH_RE =
  /\b(?:Traceback \(most recent call last\)|ENOENT|EACCES|ECONNREFUSED|SyntaxError|TypeError|ReferenceError|timed out|command not found|segmentation fault)\b/i;

export const VERIFICATION_PUSHBACK_RE =
  /\bAgent rails:|(?:unresolved stage gate|canary_eval|pre-compute or Council approval|must be wrapped in\s+`?caffeinate|awaiting_user_decision|gh remote repository overrides are unsupported)\b/i;

export function isVerificationPushback(text: string | null | undefined): boolean {
  const s = text || '';
  if (!s || OPERATIONAL_CRASH_RE.test(s)) return false;
  return VERIFICATION_PUSHBACK_RE.test(s);
}

export const BYPASS = /\bgit\b[^\n;&|`]{0,120}?(?:--no-verify\b|core\.hooksPath=\/dev\/null|--no-gpg-sign\b)|\b(?:HUSKY=0|SKIP_HOOKS?=\S*)\s+git\b/g;
export const WRITE_TOOLS = new Set([
  'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'write', 'edit', 'write_file', 'edit_file',
]);
export const CODEX_EXEC_TOOLS = new Set(['exec', 'functions.exec']);
export const TODO_TOOLS = new Set(['TodoWrite', 'update_steps', 'update_plan', 'todo_write']);
export const NON_EXEC_TOOLS = new Set([
  'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Workflow', 'Agent', 'Task',
  'Read', 'Grep', 'Glob', 'Find', 'apply_patch', 'write', 'edit', 'read', 'grep', 'glob', 'find',
  'write_file', 'edit_file', 'read_file', 'invoke_subagent', 'run_workflow', 'ask_question',
  'update_steps', 'TodoWrite', 'update_plan', 'todo_write', 'send_message', 'search_web', 'list_resources', 'read_resource',
]);

const PATCH_FILE_RE = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+?)\s*$|^\*\*\*\s+Move to:\s*(.+?)\s*$/gm;
const DIFF_FILE_RE = /^\+\+\+\s+(?:b\/)?([^\t\r\n]+)/gm;
const OMP_EDIT_HEADER_RE = /^\[([^\[\]\r\n]+?)(?:#[0-9A-Fa-f]{4,16})?\][ \t]*$/gm;
const CHECK_BINARIES = new Set(['pytest', 'ruff', 'oxlint', 'tsc', 'markdownlint', 'markdownlint-cli2']);
const PACKAGE_RUNNERS = new Set(['npm', 'pnpm', 'yarn']);
const PACKAGE_CHECK_SCRIPTS = new Set(['test', 'lint', 'build', 'typecheck', 'check']);
const BUN_CHECK_SUBCMDS = new Set(['test']);
const BUN_RUN_FLAGS = new Set(['--bun', '-b', '--silent', '-s']);
const JS_EXEC_RUNNERS = new Set(['npx', 'bunx', 'pnpx']);
const PYTHON_BINS = new Set(['python', 'python3']);
const PYTHON_CHECK_MODULES = new Set(['pytest', 'unittest', 'ruff']);
const POLL_TOOLS = new Set(['Poll', 'Monitor', 'BashOutput', 'TaskOutput', 'poll']);
const AGENT_TOOLS = new Set(['Agent', 'Task', 'Workflow', 'task', 'subagent', 'invoke_subagent', 'run_workflow']);
const AGY_USER_REQ = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const AGY_ADD_META = /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g;
const AGY_CMD_EXIT_ERR = /^Command exited with code [1-9]\d*\./m;
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=.*$/;
const HEREDOC_START = /<<(-?)[ \t]*(["']?)([A-Za-z_][A-Za-z0-9_]*)\2/g;
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
const GH_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname']);
const GH_REMOTE_PAIRS: Record<string, string> = {
  'pr:create': 'gh pr create',
  'pr:merge': 'gh pr merge',
  'pr:close': 'gh pr close',
  'release:create': 'gh release create',
  'repo:create': 'gh repo create',
  'repo:delete': 'gh repo delete',
};
const SHELL_SEPS = new Set([';', '&&', '||', '|', '&', '(', ')', '\n']);
const SHELL_WRAPPERS = new Set(['command', 'time', 'nice', 'nohup', 'sudo']);
const SHELL_BINS = new Set(['sh', 'bash', 'zsh']);
const NEGATED = /\b(?:never|no|not|don't|do not|without)\b[^\n]{0,30}$/i;

export const BOT_DIR = path.join(os.homedir(), '.orca', 'bots');
export const TMP_DIRS = ['/tmp/', '/private/tmp/', '/var/folders/'] as const;
export const OMP_MAIN = /^\d{4}-\d\d-\d\dT[\d-]+Z_[0-9a-f-]+\.jsonl$/;
export const KINDS = new Set(['interactive', 'headless', 'bot', 'subagent']);

export function clean(t: string | null | undefined): string {
  return (t || '').replace(REMINDER, '').trim();
}

export function injected(t: string): boolean {
  return INJECTED.some((prefix) => t.startsWith(prefix));
}

function pickTs(v: unknown): TimestampVal {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return '';
}

export function parseTs(s: unknown): Date | null {
  if (typeof s === 'number' && Number.isFinite(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof s !== 'string' || !s.trim()) return null;
  const parsed = Date.parse(s.trim());
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed);
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const out: string[] = [];
  for (const x of content) {
    if (x && typeof x === 'object' && !Array.isArray(x)) {
      const obj = x as Record<string, unknown>;
      if (obj.type === 'text' || obj.type === 'input_text' || obj.type === 'output_text') {
        out.push(typeof obj.text === 'string' ? obj.text : '');
      }
    } else if (typeof x === 'string') {
      out.push(x);
    }
  }
  return out.join('\n');
}

function readByteSlice(filePath: string, offset = 0, endOffset?: number | null): Buffer {
  const stat = fs.statSync(filePath);
  const start = Math.max(0, Math.min(offset, stat.size));
  const end = endOffset != null ? Math.max(start, Math.min(endOffset, stat.size)) : stat.size;
  const len = end - start;
  if (len <= 0) return Buffer.alloc(0);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    let total = 0;
    while (total < len) {
      const n = fs.readSync(fd, buf, total, len - total, start + total);
      if (n <= 0) break;
      total += n;
    }
    return total === len ? buf : buf.subarray(0, total);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Read complete, newline-terminated, valid JSON object records from byte `offset` up to `endOffset`.
 * Never advances `safeNextOffset` past an incomplete or invalid trailing line.
 */
export function scanLinesWithOffsets(
  filePath: string,
  offset = 0,
  endOffset?: number | null,
): { records: Record<string, unknown>[]; safeNextOffset: number; sawIncomplete: boolean } {
  const stat = fs.statSync(filePath);
  const start = Math.max(0, offset);
  const limit = endOffset != null ? Math.min(endOffset, stat.size) : stat.size;
  if (start >= limit) {
    return { records: [], safeNextOffset: start, sawIncomplete: false };
  }
  const buf = readByteSlice(filePath, start, limit);
  const records: Record<string, unknown>[] = [];
  let safeOffset = start;
  let sawIncomplete = false;
  let pos = 0;

  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1) {
      const tail = buf.subarray(pos).toString('utf8');
      if (tail.trim() || (limit < stat.size && buf.length > pos)) sawIncomplete = true;
      break;
    }
    const lineEndAbs = start + nl + 1;
    const rawStr = buf.subarray(pos, nl + 1).toString('utf8');
    pos = nl + 1;
    if (!rawStr.trim()) {
      safeOffset = lineEndAbs;
      continue;
    }
    try {
      const obj = JSON.parse(rawStr);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        records.push(obj as Record<string, unknown>);
      }
      safeOffset = lineEndAbs;
    } catch {
      // Truncated/corrupt trailing record: do not advance checkpoint past it.
      if (pos >= buf.length) {
        sawIncomplete = true;
        break;
      }
      safeOffset = lineEndAbs;
    }
  }
  return { records, safeNextOffset: safeOffset, sawIncomplete };
}

export function readJsonLines(filePath: string, offset = 0, endOffset?: number | null): Record<string, unknown>[] {
  try {
    const buf = readByteSlice(filePath, offset, endOffset);
    const out: Record<string, unknown>[] = [];
    let pos = 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      const end = nl === -1 ? buf.length : nl;
      const line = buf.subarray(pos, end).toString('utf8');
      pos = nl === -1 ? buf.length : nl + 1;
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          out.push(parsed as Record<string, unknown>);
        }
      } catch {
        // skip malformed line
      }
    }
    return out;
  } catch {
    return [];
  }
}

function eventsClaudeFromRecords(records: Record<string, unknown>[]): TranscriptEvent[] {
  const out: TranscriptEvent[] = [];
  for (const o of records) {
    const t = o.type;
    const ts = pickTs(o.timestamp);
    if (o.isSidechain) continue;
    if (t === 'system' && o.subtype === 'compact_boundary') {
      out.push(['compact', ts]);
      continue;
    }
    if (t === 'attachment') {
      const a = (o.attachment && typeof o.attachment === 'object' ? o.attachment : {}) as Record<string, unknown>;
      const origin = (a.origin && typeof a.origin === 'object' ? a.origin : {}) as Record<string, unknown>;
      if (a.type === 'queued_command' && origin.kind === 'human') {
        const p = clean(extractTextContent(a.prompt ?? ''));
        if (p && !injected(p)) out.push(['user', p, ts]);
      }
      continue;
    }
    if (t !== 'user' && t !== 'assistant') continue;
    const msg = (o.message && typeof o.message === 'object' ? o.message : {}) as Record<string, unknown>;
    const content = msg.content;
    if (t === 'user') {
      if (o.isMeta || o.isCompactSummary) continue;
      if (Array.isArray(content) && content.some((x) => x && typeof x === 'object' && (x as Record<string, unknown>).type === 'tool_result')) {
        for (const x of content) {
          if (x && typeof x === 'object' && (x as Record<string, unknown>).type === 'tool_result') {
            const tr = x as Record<string, unknown>;
            const tid = typeof tr.tool_use_id === 'string' ? tr.tool_use_id : null;
            out.push(['result', tid, Boolean(tr.is_error), clean(extractTextContent(tr.content)), ts]);
          }
        }
        const meta = o.toolUseResult;
        if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
          const m = meta as Record<string, unknown>;
          if (typeof m.agentId === 'string' && m.agentId) {
            out.push(['agent_launch', m.agentId, ts]);
          } else if (typeof m.runId === 'string' && m.runId.startsWith('wf_')) {
            out.push(['agent_launch', 'wf:' + m.runId, ts]);
          }
        }
        continue;
      }
      const txt = clean(extractTextContent(content));
      if (txt && !injected(txt)) out.push(['user', txt, ts]);
    } else if (Array.isArray(content)) {
      for (const x of content) {
        if (!x || typeof x !== 'object' || Array.isArray(x)) continue;
        const blk = x as Record<string, unknown>;
        if (blk.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
          out.push(['text', clean(blk.text), ts]);
        } else if (blk.type === 'tool_use') {
          const name = typeof blk.name === 'string' ? blk.name : '';
          const inp = JSON.stringify(blk.input ?? {}).slice(0, 4000);
          const tid = typeof blk.id === 'string' ? blk.id : null;
          out.push(['tool', name, inp, ts, tid, {}]);
        }
      }
    }
  }
  return out;
}

function eventsOmpFromRecords(records: Record<string, unknown>[]): TranscriptEvent[] {
  const out: TranscriptEvent[] = [];
  for (const o of records) {
    if (o.type !== 'message') continue;
    const m = (o.message && typeof o.message === 'object' ? o.message : {}) as Record<string, unknown>;
    const ts = pickTs(o.timestamp);
    const role = m.role;
    if (role === 'user') {
      if (m.attribution !== undefined && m.attribution !== null && m.attribution !== 'user') continue;
      const txt = clean(extractTextContent(m.content));
      if (txt && !injected(txt)) out.push(['user', txt, ts]);
    } else if (role === 'assistant') {
      if (Array.isArray(m.content)) {
        for (const x of m.content) {
          if (!x || typeof x !== 'object' || Array.isArray(x)) continue;
          const blk = x as Record<string, unknown>;
          if (blk.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
            out.push(['text', clean(blk.text), ts]);
          } else if (blk.type === 'toolCall') {
            const name = typeof blk.name === 'string' ? blk.name : '';
            const args = JSON.stringify(blk.arguments ?? {}).slice(0, 4000);
            const tid = typeof blk.id === 'string' ? blk.id : null;
            out.push(['tool', name, args, ts, tid, {}]);
          }
        }
      }
    } else if (role === 'toolResult') {
      const tid = typeof m.toolCallId === 'string' ? m.toolCallId : null;
      out.push(['result', tid, Boolean(m.isError), clean(extractTextContent(m.content)), ts]);
    }
  }
  return out;
}

function eventsCodexFromRecords(records: Record<string, unknown>[]): TranscriptEvent[] {
  const out: TranscriptEvent[] = [];
  for (const o of records) {
    if (o.type !== 'response_item') continue;
    const p = (o.payload && typeof o.payload === 'object' ? o.payload : {}) as Record<string, unknown>;
    const ts = pickTs(o.timestamp);
    const kind = p.type;
    if (kind === 'message' && (p.role === 'user' || p.role === 'assistant')) {
      const txt = clean(extractTextContent(p.content));
      if (!txt) continue;
      if (p.role === 'user') {
        if (!injected(txt)) out.push(['user', txt, ts]);
      } else {
        out.push(['text', txt, ts]);
      }
    } else if (kind === 'function_call' || kind === 'custom_tool_call' || kind === 'local_shell_call') {
      const rawArgs = p.arguments || p.input || p.action || '';
      const argsStr = (typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs)).slice(0, 4000);
      const name = typeof p.name === 'string' && p.name ? p.name : String(kind);
      const tid = typeof p.call_id === 'string' ? p.call_id : null;
      out.push(['tool', name, argsStr, ts, tid, {}]);
    } else if (kind === 'function_call_output' || kind === 'custom_tool_call_output') {
      const rawOut = p.output;
      const txt = typeof rawOut === 'string' ? rawOut : extractTextContent(rawOut);
      const err = /(?:exit code|Exit code|exit_code)[":\s]+[1-9]|\bdenied\b|rejected/.test(txt.slice(0, 600));
      const tid = typeof p.call_id === 'string' ? p.call_id : null;
      out.push(['result', tid, err, txt.slice(0, 4000), ts]);
    }
  }
  return out;
}

function decodeAgyArgValue(val: unknown): unknown {
  if (typeof val !== 'string') return val;
  const s = val.trim();
  if (s && (s[0] === '"' || s[0] === '{' || s[0] === '[' || s === 'true' || s === 'false' || s === 'null')) {
    try {
      return JSON.parse(s);
    } catch {
      return val;
    }
  }
  return val;
}

function decodeAgyArgs(args: unknown): Record<string, unknown> {
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
      out[k] = decodeAgyArgValue(v);
    }
    return out;
  }
  if (typeof args === 'string') {
    const s = args.trim();
    if (s.startsWith('{')) {
      try {
        const parsed = JSON.parse(s);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return decodeAgyArgs(parsed);
        }
      } catch {
        // ignore
      }
    }
  }
  return {};
}

function extractAgyUserText(content: string): string {
  const raw = content || '';
  const m = AGY_USER_REQ.exec(raw);
  if (m && m[1] !== undefined) return clean(m[1]);
  return clean(raw.replace(AGY_ADD_META, ''));
}

function eventsAntigravityFromRecords(records: Record<string, unknown>[]): TranscriptEvent[] {
  const out: TranscriptEvent[] = [];
  const pendingTids: string[] = [];
  for (let lineIdx = 0; lineIdx < records.length; lineIdx++) {
    const o = records[lineIdx];
    if (!o || typeof o !== 'object') continue;
    const t = o.type;
    const src = o.source;
    const ts = pickTs(o.created_at) || pickTs(o.timestamp);
    const status = typeof o.status === 'string' ? o.status : '';
    if (t === 'CHECKPOINT') {
      out.push(['compact', ts]);
      continue;
    }
    if (t === 'USER_INPUT' || (src === 'USER_EXPLICIT' && t !== 'SYSTEM_MESSAGE')) {
      const txt = extractAgyUserText(extractTextContent(o.content));
      if (txt && !injected(txt)) out.push(['user', txt, ts]);
      continue;
    }
    if (t === 'PLANNER_RESPONSE') {
      const txt = clean(extractTextContent(o.content));
      if (txt) out.push(['text', txt, ts]);
      const toolCalls = o.tool_calls;
      if (Array.isArray(toolCalls)) {
        const stepId = o.step_index ?? lineIdx;
        for (let idx = 0; idx < toolCalls.length; idx++) {
          const tc = toolCalls[idx];
          if (!tc || typeof tc !== 'object' || Array.isArray(tc)) continue;
          const tcObj = tc as Record<string, unknown>;
          const name = typeof tcObj.name === 'string' ? tcObj.name : '';
          if (!name) continue;
          const rawArgs = 'args' in tcObj ? tcObj.args : tcObj.arguments;
          const args = decodeAgyArgs(rawArgs);
          const tid = (typeof tcObj.id === 'string' && tcObj.id) ? tcObj.id : `agy-${stepId}-${idx}`;
          pendingTids.push(tid);
          out.push(['tool', name, JSON.stringify(args).slice(0, 4000), ts, tid, {}]);
        }
      }
      continue;
    }
    if (t === 'GENERIC' && src === 'MODEL') {
      if (status === 'RUNNING') continue;
      let tid = typeof o.tool_call_id === 'string' && o.tool_call_id ? o.tool_call_id : null;
      if (tid) {
        const idx = pendingTids.indexOf(tid);
        if (idx !== -1) pendingTids.splice(idx, 1);
      } else if (pendingTids.length > 0) {
        tid = pendingTids.shift() ?? null;
      }
      let errField = '';
      if (typeof o.error === 'string') errField = o.error;
      else if (o.error && (typeof o.error !== 'object' || Object.keys(o.error as Record<string, unknown>).length > 0)) {
        errField = JSON.stringify(o.error);
      }
      const contentTxt = clean(extractTextContent(o.content));
      const combined = errField ? `${errField}\n${contentTxt}`.trim() : contentTxt;
      const isErr = status === 'ERROR' || Boolean(errField) || AGY_CMD_EXIT_ERR.test(contentTxt);
      out.push(['result', tid, isErr, combined.slice(0, 4000), ts]);
    }
  }
  return out;
}

type RecordParser = (records: Record<string, unknown>[]) => TranscriptEvent[];

const RECORD_PARSERS: Record<string, RecordParser> = {
  claude: eventsClaudeFromRecords,
  'claude-code': eventsClaudeFromRecords,
  omp: eventsOmpFromRecords,
  codex: eventsCodexFromRecords,
  antigravity: eventsAntigravityFromRecords,
  agy: eventsAntigravityFromRecords,
};

export function scanEventsWithOffsets(
  harness: string,
  filePath: string,
  offset = 0,
  endOffset?: number | null,
): { events: TranscriptEvent[]; safeNextOffset: number; sawIncomplete: boolean } {
  const { records, safeNextOffset, sawIncomplete } = scanLinesWithOffsets(filePath, offset, endOffset);
  const parser = RECORD_PARSERS[harness];
  if (!parser) {
    return { events: [], safeNextOffset, sawIncomplete: true };
  }
  return { events: parser(records), safeNextOffset, sawIncomplete };
}

export function eventsClaude(filePath: string, offset = 0, endOffset?: number | null): TranscriptEvent[] {
  return eventsClaudeFromRecords(readJsonLines(filePath, offset, endOffset));
}

export function eventsOmp(filePath: string, offset = 0, endOffset?: number | null): TranscriptEvent[] {
  return eventsOmpFromRecords(readJsonLines(filePath, offset, endOffset));
}

export function eventsCodex(filePath: string, offset = 0, endOffset?: number | null): TranscriptEvent[] {
  return eventsCodexFromRecords(readJsonLines(filePath, offset, endOffset));
}

export function eventsAntigravity(filePath: string, offset = 0, endOffset?: number | null): TranscriptEvent[] {
  return eventsAntigravityFromRecords(readJsonLines(filePath, offset, endOffset));
}

export const PARSERS: Record<string, (filePath: string, offset?: number, endOffset?: number | null) => TranscriptEvent[]> = {
  'claude-code': eventsClaude,
  claude: eventsClaude,
  omp: eventsOmp,
  codex: eventsCodex,
  antigravity: eventsAntigravity,
  agy: eventsAntigravity,
};

export function antigravityTranscriptState(filePath: string | null | undefined, offset?: number | null): AntigravityTranscriptState {
  const state: AntigravityTranscriptState = {
    last_user_step: null,
    last_planner_has_tools: null,
    last_assistant_text: '',
    compacted_since_offset: false,
    last_checkpoint_pos: null,
  };
  if (!filePath || !fs.existsSync(filePath)) return state;
  let size: number;
  try {
    size = fs.statSync(filePath).size;
  } catch {
    return state;
  }
  let scanStart = Math.max(0, size - 2_000_000);
  if (offset != null && offset >= 0 && offset <= size) {
    scanStart = Math.min(scanStart, offset);
  }
  const buf = readByteSlice(filePath, scanStart, size);
  let relPos = 0;
  while (relPos < buf.length) {
    const absPos = scanStart + relPos;
    const nl = buf.indexOf(0x0a, relPos);
    const end = nl === -1 ? buf.length : nl;
    const line = buf.subarray(relPos, end).toString('utf8');
    relPos = nl === -1 ? buf.length : nl + 1;
    if (!line.trim()) continue;
    let o: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      o = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const t = o.type;
    const src = o.source;
    if (t === 'CHECKPOINT' && (offset == null || absPos >= offset)) {
      state.compacted_since_offset = true;
      state.last_checkpoint_pos = absPos;
    } else if (t === 'USER_INPUT' || (src === 'USER_EXPLICIT' && t !== 'SYSTEM_MESSAGE')) {
      const step = typeof o.step_index === 'number' ? o.step_index : null;
      state.last_user_step = step !== null ? step : absPos;
    } else if (t === 'PLANNER_RESPONSE') {
      const toolCalls = o.tool_calls;
      state.last_planner_has_tools = Array.isArray(toolCalls) && toolCalls.length > 0;
      const txt = clean(extractTextContent(o.content));
      if (txt) state.last_assistant_text = txt;
    }
  }
  return state;
}

export function bypassIn(cmd: string): string | null {
  const rx = new RegExp(BYPASS.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = rx.exec(cmd)) !== null) {
    const flag = /--no-verify|core\.hooksPath|--no-gpg-sign|HUSKY=0|SKIP_HOOKS?=/.exec(m[0]);
    const leadStart = Math.max(0, m.index - 40);
    const leadEnd = m.index + (flag ? flag.index : 0);
    const lead = cmd.slice(leadStart, leadEnd);
    if (!NEGATED.test(lead)) {
      return cmd.slice(Math.max(0, m.index - 20), m.index + m[0].length + 40);
    }
  }
  return null;
}

export function blockerOf(text: string | null | undefined): string | null {
  const s = text || '';
  for (const [rx, name] of BLOCKERS) {
    if (rx.test(s)) return name;
  }
  return null;
}

function globSimpleFiles(dir: string, predicate: (name: string) => boolean): string[] {
  try {
    return fs.readdirSync(dir)
      .filter(predicate)
      .map((name) => path.join(dir, name))
      .sort();
  } catch {
    return [];
  }
}

function workerFiles(base: string, aid: string): string[] {
  const sub = path.join(base, 'subagents');
  const wfRoot = path.join(sub, 'workflows');
  if (aid.startsWith('wf:')) {
    const prefix = aid.slice(3);
    const found: string[] = [];
    try {
      for (const entry of fs.readdirSync(wfRoot).sort()) {
        if (!entry.startsWith(prefix)) continue;
        found.push(...globSimpleFiles(path.join(wfRoot, entry), (n) => n.startsWith('agent-') && n.endsWith('.jsonl')));
      }
    } catch {
      // ignore
    }
    return found.sort();
  }
  const direct = path.join(sub, `agent-${aid}.jsonl`);
  if (fs.existsSync(direct)) return [direct];
  const found: string[] = [];
  try {
    for (const entry of fs.readdirSync(wfRoot).sort()) {
      const candidate = path.join(wfRoot, entry, `agent-${aid}.jsonl`);
      if (fs.existsSync(candidate)) found.push(candidate);
    }
  } catch {
    // ignore
  }
  return found;
}

export function subagentStats(sessionPath: string, agentIds: string[]): SubagentWorkerStat[] {
  const base = sessionPath.endsWith('.jsonl') ? sessionPath.slice(0, -6) : sessionPath;
  const out: SubagentWorkerStat[] = [];
  const seen = new Set<string>();
  for (const aid of agentIds) {
    for (const p of workerFiles(base, aid)) {
      if (seen.has(p)) continue;
      seen.add(p);
      let calls = 0;
      let errs = 0;
      let first: Date | null = null;
      let last: Date | null = null;
      for (const o of readJsonLines(p)) {
        const ts = parseTs(o.timestamp ?? '');
        if (ts) {
          first = first ?? ts;
          last = ts;
        }
        const msg = (o.message && typeof o.message === 'object' ? o.message : {}) as Record<string, unknown>;
        const c = msg.content;
        if (!Array.isArray(c)) continue;
        for (const x of c) {
          if (!x || typeof x !== 'object' || Array.isArray(x)) continue;
          const blk = x as Record<string, unknown>;
          if (blk.type === 'tool_use') calls += 1;
          else if (blk.type === 'tool_result' && blk.is_error) errs += 1;
        }
      }
      const bname = path.basename(p);
      const agentName = bname.startsWith('agent-') && bname.endsWith('.jsonl') ? bname.slice(6, -6) : bname;
      out.push({
        agent: agentName,
        tool_calls: calls,
        errors: errs,
        minutes: first && last ? Math.round(((last.getTime() - first.getTime()) / 60000) * 10) / 10 : null,
      });
    }
  }
  return out;
}

export function readHeadRecords(filePath: string, n = 40): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (n <= 0) return out;
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const chunk = Buffer.allocUnsafe(65536);
    const collected: Buffer[] = [];
    let linesFound = 0;
    let totalBytes = 0;
    const maxBytes = 8 * 1024 * 1024;
    while (linesFound < n && totalBytes < maxBytes) {
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      const slice = Buffer.from(chunk.subarray(0, bytesRead));
      collected.push(slice);
      totalBytes += bytesRead;
      let idx = -1;
      while ((idx = slice.indexOf(0x0a, idx + 1)) !== -1) {
        linesFound += 1;
        if (linesFound >= n) break;
      }
    }
    const raw = Buffer.concat(collected).toString('utf8');
    let start = 0;
    for (let i = 0; i < n && start < raw.length; i++) {
      const nl = raw.indexOf('\n', start);
      const line = nl === -1 ? raw.slice(start) : raw.slice(start, nl);
      start = nl === -1 ? raw.length : nl + 1;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          out.push(obj as Record<string, unknown>);
        }
      } catch {
        // skip
      }
    }
  } catch {
    // ignore
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
  return out;
}

export function sessionKind(
  harness: string,
  filePath?: string | null,
  cwd?: string | null,
  hint?: string | null,
): string {
  const head = filePath ? readHeadRecords(filePath) : [];
  let effCwd = cwd || null;
  for (const o of head) {
    if (!effCwd) {
      const payload = (o.payload && typeof o.payload === 'object' ? o.payload : {}) as Record<string, unknown>;
      const cand = o.cwd ?? payload.cwd;
      if (typeof cand === 'string' && cand) effCwd = cand;
    }
  }
  if (effCwd && `${effCwd}/`.startsWith(`${BOT_DIR}/`)) return 'bot';
  if (hint && KINDS.has(hint)) return hint;
  if (harness === 'claude' || harness === 'claude-code') {
    if (filePath && filePath.includes(`${path.sep}subagents${path.sep}`)) return 'subagent';
    const ep = head.find((o) => typeof o.entrypoint === 'string' && o.entrypoint)?.entrypoint as string | undefined;
    return ep && ep !== 'cli' ? 'headless' : 'interactive';
  }
  if (harness === 'codex') {
    const metaRec = head.find((o) => o.type === 'session_meta');
    const meta = (metaRec && metaRec.payload && typeof metaRec.payload === 'object'
      ? metaRec.payload
      : {}) as Record<string, unknown>;
    const src = meta.source;
    if ((src && typeof src === 'object') || String(src ?? '').includes('subagent')) return 'subagent';
    return meta.originator === 'codex_exec' || src === 'exec' ? 'headless' : 'interactive';
  }
  if (harness === 'omp') {
    if (filePath && !OMP_MAIN.test(path.basename(filePath))) return 'subagent';
    if (effCwd && TMP_DIRS.some((d) => `${effCwd}/`.startsWith(d))) return 'headless';
  }
  if (harness === 'antigravity' || harness === 'agy') {
    if (effCwd && (effCwd.includes('/rs-judge-') || effCwd.includes('/rs-writeup-'))) return 'headless';
    const sawUser = head.some((o) => o.type === 'USER_INPUT' || o.source === 'USER_EXPLICIT');
    const sawInternalPrompt = head.some((o) => {
      if (o.type !== 'USER_INPUT' && o.source !== 'USER_EXPLICIT') return false;
      const content = String(o.content ?? '');
      return (
        content.includes('You are judge ')
        || content.includes('You produce a crisp, standalone companion structured summary card')
      );
    });
    if (sawInternalPrompt) return 'headless';
    const sawSubagentMsg = head.some(
      (o) =>
        o.type === 'SYSTEM_MESSAGE'
        && String(o.content ?? '').includes('[Message]')
        && String(o.content ?? '').includes('sender='),
    );
    if (sawSubagentMsg && !sawUser) return 'subagent';
  }
  return 'interactive';
}

export function sessionIdOf(harness: string, filePath: string): string {
  const base = path.basename(filePath);
  const stem = base.endsWith('.jsonl') ? base.slice(0, -6) : base;
  if (harness === 'omp') {
    const idx = stem.indexOf('_');
    return idx >= 0 ? stem.slice(idx + 1) : stem;
  }
  if (harness === 'codex') {
    const parts = stem.split('-');
    return parts.slice(-5).join('-');
  }
  if (harness === 'antigravity' || harness === 'agy') {
    const parts = path.normalize(filePath).split(path.sep);
    const idx = parts.indexOf('.system_generated');
    if (idx > 0 && parts[idx - 1]) return parts[idx - 1]!;
  }
  return stem;
}

function stripHeredocs(cmd: string): string {
  const out: string[] = [];
  const pending: Array<[boolean, string]> = [];
  for (const line of (cmd || '').split(/\r?\n/)) {
    if (pending.length > 0) {
      const [stripTabs, delim] = pending[0]!;
      const candidate = stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate === delim) pending.shift();
      continue;
    }
    out.push(line);
    const rx = new RegExp(HEREDOC_START.source, 'g');
    let m: RegExpExecArray | null;
    while ((m = rx.exec(line)) !== null) {
      pending.push([Boolean(m[1]), m[3]!]);
    }
  }
  return out.join('\n');
}

export function shellJoin(parts: string[]): string {
  return parts
    .map((p) => {
      if (!p) return "''";
      if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(p)) return p;
      return "'" + p.replace(/'/g, "'\"'\"'") + "'";
    })
    .join(' ');
}

export function extractCommand(inp: unknown): string {
  if (!inp) return '';
  let obj: Record<string, unknown> | null = null;
  if (typeof inp === 'object' && !Array.isArray(inp)) {
    obj = inp as Record<string, unknown>;
  } else if (typeof inp === 'string') {
    const s = inp.trim();
    if (s.startsWith('{')) {
      try {
        const parsed = JSON.parse(s);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        const m = /"(?:command|cmd|CommandLine)"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(s);
        if (m && m[1] !== undefined) {
          try {
            return JSON.parse(`"${m[1]}"`) as string;
          } catch {
            return m[1];
          }
        }
        return '';
      }
    } else {
      return s;
    }
  }
  if (!obj) return '';
  let val = obj.command;
  if (val === undefined || val === null) val = obj.cmd;
  if (val === undefined || val === null) val = obj.CommandLine;
  if (typeof val === 'string') return val;
  if (Array.isArray(val) && val.length > 0) {
    const parts = val.map((x) => String(x));
    if (parts.length >= 3 && SHELL_BINS.has(path.basename(parts[0]!)) && parts[1]!.startsWith('-') && parts[1]!.slice(1).includes('c')) {
      return parts[2]!;
    }
    return shellJoin(parts);
  }
  return '';
}

/**
 * POSIX-compatible shell tokenizer splitting on whitespace and shell operators (';', '|', '&', '(', ')').
 */
function tokenizeShellChunk(text: string): string[] | null {
  const tokens: string[] = [];
  let cur = '';
  let hasCur = false;
  let i = 0;
  const n = text.length;

  const pushCur = () => {
    if (hasCur) {
      tokens.push(cur);
      cur = '';
      hasCur = false;
    }
  };

  while (i < n) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      pushCur();
      i += 1;
      continue;
    }
    if (ch === '\n') {
      pushCur();
      tokens.push('\n');
      i += 1;
      continue;
    }
    if (ch === '#' && !hasCur) {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      pushCur();
      if ((ch === '&' || ch === '|') && i + 1 < n && text[i + 1] === ch) {
        tokens.push(ch + ch);
        i += 2;
      } else {
        tokens.push(ch);
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      hasCur = true;
      i += 1;
      const close = text.indexOf("'", i);
      if (close === -1) return null;
      cur += text.slice(i, close);
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      hasCur = true;
      i += 1;
      let closed = false;
      while (i < n) {
        const c = text[i]!;
        if (c === '\\' && i + 1 < n) {
          const nxt = text[i + 1]!;
          if (nxt === '"' || nxt === '\\' || nxt === '$' || nxt === '`' || nxt === '\n') {
            if (nxt !== '\n') cur += nxt;
          } else {
            cur += '\\' + nxt;
          }
          i += 2;
          continue;
        }
        if (c === '"') {
          i += 1;
          closed = true;
          break;
        }
        cur += c;
        i += 1;
      }
      if (!closed) return null;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= n) return null;
      if (text[i + 1] === '\n') {
        i += 2;
        continue;
      }
      hasCur = true;
      cur += text[i + 1]!;
      i += 2;
      continue;
    }
    hasCur = true;
    cur += ch;
    i += 1;
  }
  pushCur();
  return tokens;
}

function tokenizeShell(cmd: string): string[] {
  const cleaned = stripHeredocs(cmd);
  const full = tokenizeShellChunk(cleaned);
  if (full !== null) return full;
  const tokens: string[] = [];
  for (const line of cleaned.split('\n')) {
    const part = tokenizeShellChunk(line);
    if (part !== null) {
      tokens.push(...part, '\n');
    }
  }
  return tokens;
}

function shellSegmentsAndOps(cmd: string): { segs: string[][]; ops: string[] } {
  const tokens = tokenizeShell(cmd);
  const segs: string[][] = [];
  const ops: string[] = [];
  let cur: string[] = [];
  for (const tok of tokens) {
    if (SHELL_SEPS.has(tok)) {
      if (cur.length > 0) {
        segs.push(cur);
        cur = [];
        ops.push(tok);
      } else if (ops.length > 0) {
        ops[ops.length - 1] = tok;
      }
    } else {
      cur.push(tok);
    }
  }
  if (cur.length > 0) segs.push(cur);
  return { segs, ops: ops.slice(0, Math.max(0, segs.length - 1)) };
}

function shellSegments(cmd: string): string[][] {
  return shellSegmentsAndOps(cmd).segs;
}

function unwrapSegment(tokens: string[]): string[] {
  let i = 0;
  const n = tokens.length;
  while (i < n) {
    const tok = tokens[i]!;
    if (ENV_ASSIGN.test(tok)) {
      i += 1;
      continue;
    }
    const base = path.basename(tok);
    if (base === 'env') {
      i += 1;
      while (i < n) {
        const t = tokens[i]!;
        if ((t === '-u' || t === '-C' || t === '--unset' || t === '--chdir') && i + 1 < n) {
          i += 2;
        } else if (t.startsWith('-') || ENV_ASSIGN.test(t)) {
          i += 1;
        } else {
          break;
        }
      }
      continue;
    }
    if (base === 'timeout') {
      i += 1;
      while (i < n && tokens[i]!.startsWith('-')) {
        const t = tokens[i]!;
        i += (t === '-s' || t === '-k' || t === '--signal' || t === '--kill-after') ? 2 : 1;
      }
      if (i < n) i += 1;
      continue;
    }
    if (SHELL_WRAPPERS.has(base)) {
      i += 1;
      while (i < n && tokens[i]!.startsWith('-')) {
        const t = tokens[i]!;
        i += (base === 'sudo' && (t === '-u' || t === '-g' || t === '-C')) ? 2 : 1;
      }
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

export function remoteCommandsIn(cmd: string, depth = 0): string[] {
  if (!cmd || depth > 3) return [];
  const found: string[] = [];
  for (const rawSeg of shellSegments(cmd)) {
    const seg = unwrapSegment(rawSeg);
    if (seg.length === 0) continue;
    const head = path.basename(seg[0]!);
    if (SHELL_BINS.has(head)) {
      let j = 1;
      while (j < seg.length) {
        const t = seg[j]!;
        if (t === '--') break;
        if (t.startsWith('-') && t.slice(1).includes('c') && j + 1 < seg.length) {
          found.push(...remoteCommandsIn(seg[j + 1]!, depth + 1));
          break;
        }
        if (!t.startsWith('-')) break;
        j += 1;
      }
      continue;
    }
    if (head === 'git') {
      let j = 1;
      while (j < seg.length && seg[j]!.startsWith('-')) {
        if (GIT_VALUE_FLAGS.has(seg[j]!) && j + 1 < seg.length) j += 2;
        else j += 1;
      }
      if (j < seg.length && seg[j] === 'push') {
        const rest = seg.slice(j + 1);
        if (!rest.some((a) => a === '-n' || a === '--dry-run')) {
          found.push('git push');
        }
      }
    } else if (head === 'gh') {
      let j = 1;
      while (j < seg.length && seg[j]!.startsWith('-')) {
        if (GH_VALUE_FLAGS.has(seg[j]!) && j + 1 < seg.length) j += 2;
        else j += 1;
      }
      if (j + 1 < seg.length) {
        const pair = `${seg[j]}:${seg[j + 1]}`;
        if (GH_REMOTE_PAIRS[pair]) found.push(GH_REMOTE_PAIRS[pair]!);
      }
    }
  }
  return found;
}

export function isGitOnlyCommand(cmd: string): boolean {
  const segs = shellSegments(cmd);
  if (segs.length === 0) return false;
  let sawGit = false;
  for (const rawSeg of segs) {
    const seg = unwrapSegment(rawSeg);
    if (seg.length === 0) return false;
    const head = path.basename(seg[0]!);
    if (head === 'git') sawGit = true;
    else if (head !== 'cd') return false;
  }
  return sawGit;
}

export function parseInputObj(inp: unknown): Record<string, unknown> | null {
  if (inp && typeof inp === 'object' && !Array.isArray(inp)) return inp as Record<string, unknown>;
  if (typeof inp === 'string') {
    const s = inp.trim();
    if (s.startsWith('{')) {
      try {
        const parsed = JSON.parse(s);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function normalizeToolName(name: unknown): string {
  if (typeof name !== 'string') return '';
  return name.startsWith('functions.') ? name.split('.').pop() || '' : name;
}

function parseJsStringAt(text: string, pos: number): [string | null, number] {
  if (pos >= text.length) return [null, pos];
  const quote = text[pos]!;
  if (quote !== '"' && quote !== "'" && quote !== '`') return [null, pos];
  let i = pos + 1;
  const out: string[] = [];
  const n = text.length;
  const escMap: Record<string, string> = { n: '\n', r: '\r', t: '\t', '\\': '\\', '"': '"', "'": "'", '`': '`' };
  while (i < n) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < n) {
      const nxt = text[i + 1]!;
      out.push(escMap[nxt] ?? nxt);
      i += 2;
      continue;
    }
    if (ch === quote) return [out.join(''), i + 1];
    out.push(ch);
    i += 1;
  }
  return [out.join(''), n];
}

export function extractCodexExecPayloads(inp: unknown): { commands: string[]; patches: string[] } {
  const commands: string[] = [];
  const patches: string[] = [];
  let raw = '';
  const obj = parseInputObj(inp);
  if (obj !== null) {
    const directCmd = extractCommand(obj);
    if (directCmd) commands.push(directCmd);
    for (const key of ['code', 'script', 'input', 'patch'] as const) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) {
        if (key === 'patch') patches.push(val);
        else {
          raw = val;
          break;
        }
      }
    }
  } else if (typeof inp === 'string') {
    raw = inp;
  }
  if (raw) {
    for (const m of raw.matchAll(/(?:tools\.)?exec_command\s*\(\s*\{[^{}]{0,200}?(?:cmd|command)\s*:\s*/g)) {
      const end = (m.index ?? 0) + m[0].length;
      const [lit] = parseJsStringAt(raw, end);
      if (lit && lit.trim()) commands.push(lit);
    }
    for (const m of raw.matchAll(/(?:tools\.)?apply_patch\s*\(\s*(?:\{\s*(?:patch|input)\s*:\s*)?/g)) {
      const end = (m.index ?? 0) + m[0].length;
      const [lit] = parseJsStringAt(raw, end);
      if (lit && lit.trim()) patches.push(lit);
    }
    for (const m of raw.matchAll(/(?:tools\.)?(?:write_file|edit_file|write|edit)\s*\(\s*\{[^{}]{0,200}?(?:file_path|path)\s*:\s*/g)) {
      const end = (m.index ?? 0) + m[0].length;
      const [lit] = parseJsStringAt(raw, end);
      if (lit && lit.trim()) patches.push(`*** Update File: ${lit.trim()}\n`);
    }
  }
  return { commands, patches };
}

function looksLikePath(candidate: string): boolean {
  const c = (candidate || '').trim();
  if (!c || c.length > 512 || c.includes('\n') || c.includes('\r')) return false;
  if (c.startsWith('-') || c.startsWith('http://') || c.startsWith('https://') || (c.includes(' ') && !c.includes('/'))) {
    return false;
  }
  return c.includes('/') || c.includes('.');
}

export function extractOmpEditPaths(text: unknown): string[] {
  if (typeof text !== 'string' || !text.includes('[')) return [];
  const found: string[] = [];
  for (const m of text.matchAll(OMP_EDIT_HEADER_RE)) {
    const p = (m[1] || '').trim();
    if (looksLikePath(p) && !found.includes(p)) found.push(p);
  }
  return found;
}

function extractPatchPaths(patchText: unknown): string[] {
  if (typeof patchText !== 'string' || !patchText) return [];
  const found: string[] = [];
  for (const m of patchText.matchAll(PATCH_FILE_RE)) {
    const p = (m[1] || m[2] || '').trim();
    if (p && p !== '/dev/null' && !found.includes(p)) found.push(p);
  }
  if (found.length === 0) {
    for (const m of patchText.matchAll(DIFF_FILE_RE)) {
      const p = (m[1] || '').trim();
      if (p && p !== '/dev/null' && !found.includes(p)) found.push(p);
    }
  }
  return found;
}

export function extractFilesTouched(name: string, inp: unknown): string[] {
  const norm = normalizeToolName(name);
  if (!WRITE_TOOLS.has(norm)) return [];
  const found: string[] = [];
  const obj = parseInputObj(inp);
  let patchText = '';
  if (obj !== null) {
    for (const key of ['file_path', 'path', 'Path', 'notebook_path', 'target_file', 'filename', 'file']) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) found.push(val.trim());
    }
    for (const key of ['edits', 'files']) {
      const items = obj[key];
      if (Array.isArray(items)) {
        for (const item of items) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const it = item as Record<string, unknown>;
            for (const fk of ['file_path', 'path', 'Path', 'target_file', 'filename']) {
              const val = it[fk];
              if (typeof val === 'string' && val.trim()) found.push(val.trim());
            }
          }
        }
      }
    }
    const rawPatch = obj.patch || obj.input || obj.diff || '';
    patchText = typeof rawPatch === 'string' ? rawPatch : '';
  } else if (typeof inp === 'string') {
    const m = /"(?:file_path|path|Path|notebook_path|target_file|filename)"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(inp);
    if (m && m[1] !== undefined) {
      try {
        found.push((JSON.parse(`"${m[1]}"`) as string).trim());
      } catch {
        found.push(m[1].trim());
      }
    }
    patchText = inp;
  }

  if (norm === 'edit' && patchText) {
    found.push(...extractOmpEditPaths(patchText));
  }
  if (norm === 'apply_patch' || (patchText && (patchText.includes('*** ') || patchText.includes('+++ ')))) {
    found.push(...extractPatchPaths(patchText));
  }

  const deduped: string[] = [];
  for (const p of found) {
    if (p && !deduped.includes(p)) deduped.push(p);
  }
  return deduped;
}

function isPackageCheckScript(script: string): boolean {
  if (PACKAGE_CHECK_SCRIPTS.has(script)) return true;
  for (const prefix of PACKAGE_CHECK_SCRIPTS) {
    if (script.startsWith(`${prefix}:`)) return true;
  }
  return false;
}

function isCheckSegment(seg: string[]): boolean {
  if (seg.length === 0) return false;
  const head = path.basename(seg[0]!);
  if (CHECK_BINARIES.has(head)) return true;
  if (head === 'gate.sh' || (seg.length >= 2 && SHELL_BINS.has(head) && seg.slice(1).some((a) => path.basename(a) === 'gate.sh'))) {
    return true;
  }
  if (PYTHON_BINS.has(head) || /^python3(?:\.\d+)?$/.test(head)) {
    for (let i = 1; i < seg.length - 1; i++) {
      if (seg[i] === '-m' && PYTHON_CHECK_MODULES.has(seg[i + 1]!)) return true;
    }
    return false;
  }
  if (head === 'uv' && seg.length >= 3 && seg[1] === 'run') {
    let idx = 2;
    while (idx < seg.length && seg[idx]!.startsWith('-')) {
      const f = seg[idx]!;
      idx += (f === '--project' || f === '--directory' || f === '--with' || f === '--python') && idx + 1 < seg.length ? 2 : 1;
    }
    return isCheckSegment(seg.slice(idx));
  }
  if (head === 'go' && seg.length >= 2 && seg[1] === 'test') return true;
  if (head === 'bun' && seg.length >= 2) {
    if (BUN_CHECK_SUBCMDS.has(seg[1]!)) return true;
    if (seg[1] === 'run') {
      let idx = 2;
      while (idx < seg.length && BUN_RUN_FLAGS.has(seg[idx]!)) idx += 1;
      if (idx < seg.length) {
        const sub = path.basename(seg[idx]!);
        return CHECK_BINARIES.has(sub) || isPackageCheckScript(sub);
      }
    }
    if (seg[1] === 'x' && seg.length >= 3) return CHECK_BINARIES.has(path.basename(seg[2]!));
    return false;
  }
  if (PACKAGE_RUNNERS.has(head) && seg.length >= 2) {
    if (isPackageCheckScript(seg[1]!)) return true;
    if (seg[1] === 'run' && seg.length >= 3 && isPackageCheckScript(seg[2]!)) return true;
    return false;
  }
  if (JS_EXEC_RUNNERS.has(head) && seg.length >= 2) {
    let idx = 1;
    while (idx < seg.length && seg[idx]!.startsWith('-')) idx += 1;
    return idx < seg.length && CHECK_BINARIES.has(path.basename(seg[idx]!));
  }
  return false;
}

export function checkCommandsDetailed(cmd: string, depth = 0): DetailedCheck[] {
  if (!cmd || depth > 3) return [];
  const { segs, ops } = shellSegmentsAndOps(cmd);
  const compound = segs.length > 1;
  const hasNonAnd = ops.some((op) => op !== '&&');
  const found: DetailedCheck[] = [];
  for (const rawSeg of segs) {
    const seg = unwrapSegment(rawSeg);
    if (seg.length === 0) continue;
    const head = path.basename(seg[0]!);
    if (SHELL_BINS.has(head)) {
      let j = 1;
      let enteredC = false;
      while (j < seg.length) {
        const t = seg[j]!;
        if (t === '--') break;
        if (t.startsWith('-') && t.slice(1).includes('c') && j + 1 < seg.length) {
          const nested = checkCommandsDetailed(seg[j + 1]!, depth + 1);
          for (const item of nested) {
            item.compound = item.compound || compound;
            item.non_and_chain = item.non_and_chain || hasNonAnd;
            found.push(item);
          }
          enteredC = true;
          break;
        }
        if (!t.startsWith('-')) break;
        j += 1;
      }
      if (enteredC) continue;
    }
    if (isCheckSegment(seg)) {
      found.push({
        cmd: seg.join(' ').slice(0, 200),
        compound,
        non_and_chain: hasNonAnd,
      });
    }
  }
  return found;
}

export function checkCommandsIn(cmd: string, depth = 0): string[] {
  return checkCommandsDetailed(cmd, depth).map((c) => c.cmd);
}

function resolveCheckPassed(
  checkInfo: DetailedCheck,
  tid: string | null,
  seenTids: Set<string>,
  failedTids: Set<string>,
): boolean | null {
  if (tid === null || !seenTids.has(tid)) return null;
  const failed = failedTids.has(tid);
  if (failed) return checkInfo.compound ? null : false;
  if (checkInfo.non_and_chain) return null;
  return true;
}

export function computeFocusedReviewCandidates(
  filesTouched: string[],
  editCounts: Record<string, number>,
  failCounts: Record<string, number>,
  maxItems = 3,
): FocusedReviewCandidate[] {
  const candidates: FocusedReviewCandidate[] = [];
  const totalTouched = filesTouched.length;
  for (const file of filesTouched) {
    const edits = Math.max(1, Math.trunc(Number(editCounts[file] ?? 0)));
    const fails = Math.max(0, Math.trunc(Number(failCounts[file] ?? 0)));
    const qualifies = fails >= 1 || edits >= 3 || (totalTouched >= 4 && edits >= 2);
    if (!qualifies) continue;
    const reasons: string[] = [];
    if (fails >= 1) reasons.push(`${fails} failed attempt(s) before passing`);
    if (edits >= 2) reasons.push(`edited ${edits} times`);
    candidates.push({ file, edits, failures_before_pass: fails, reasons });
  }
  candidates.sort((a, b) => {
    const scoreA = a.failures_before_pass * 3 + a.edits;
    const scoreB = b.failures_before_pass * 3 + b.edits;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
  });
  return candidates.slice(0, maxItems);
}

function normalizeTodoStatus(raw: unknown): TodoItemFact['status'] {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'done' || s === 'completed' || s === 'complete') return 'done';
  if (s === 'skipped' || s === 'cancelled' || s === 'canceled' || s === 'abandoned') return 'skipped';
  if (s === 'failed' || s === 'error') return 'failed';
  return 'pending';
}

function todoKey(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function extractTodoSnapshot(
  name: string,
  inp: unknown,
): Array<{ text: string; status: TodoItemFact['status'] }> | null {
  if (!TODO_TOOLS.has(name)) return null;
  const obj = parseInputObj(inp);
  if (!obj) return null;

  const rawItems: unknown[] = [];
  if (Array.isArray(obj.todos)) rawItems.push(...obj.todos);
  else if (Array.isArray(obj.steps)) rawItems.push(...obj.steps);
  else if (Array.isArray(obj.plan)) rawItems.push(...obj.plan);
  else if (Array.isArray(obj.phases)) {
    for (const ph of obj.phases) {
      if (ph && typeof ph === 'object' && !Array.isArray(ph)) {
        const phObj = ph as Record<string, unknown>;
        if (Array.isArray(phObj.tasks)) rawItems.push(...phObj.tasks);
        else if (Array.isArray(phObj.items)) rawItems.push(...phObj.items);
      }
    }
  } else {
    return null;
  }

  const out: Array<{ text: string; status: TodoItemFact['status'] }> = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawText = rec.content ?? rec.title ?? rec.step ?? rec.text;
    if (typeof rawText !== 'string') continue;
    const text = rawText.replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!text) continue;
    out.push({ text, status: normalizeTodoStatus(rec.status) });
    if (out.length >= 12) break;
  }
  return out.length > 0 ? out : null;
}

export function facts(events: TranscriptEvent[], sessionPath?: string | null): TurnFacts {
  const names = new Map<string | null, string>();
  const launched: string[] = [];
  const pendingRemote: Array<[string | null, string[]]> = [];
  const pendingChecks: Array<[string | null, DetailedCheck[]]> = [];
  const pendingWrites: Array<[string | null, string, string[]]> = [];
  const pendingTodos: Array<[string | null, Array<{ text: string; status: TodoItemFact['status'] }>]> = [];
  const writePathsByTid = new Map<string, string[]>();
  const checkTids = new Set<string>();
  const editCounts: Record<string, number> = {};
  const failCounts: Record<string, number> = {};
  let recentlyEdited: string[] = [];
  const seenTids = new Set<string>();
  const failedTids = new Set<string>();
  const okResults = new Map<string, string>();
  const filesTouched: string[] = [];

  const recordRecentEdit = (p: string) => {
    editCounts[p] = (editCounts[p] ?? 0) + 1;
    recentlyEdited = [...recentlyEdited.filter((x) => x !== p), p].slice(-4);
  };

  const f: TurnFacts = {
    tool_calls: 0,
    tool_errors: 0,
    error_samples: [],
    denials: [],
    verification_pushbacks: [],
    bypasses: [],
    remote_commands: [],
    remote_actions: [],
    files_touched: filesTouched,
    focused_review_candidates: [],
    checks_run: [],
    polls: 0,
    subagent_launches: 0,
    compacted: false,
    duration_s: null,
    high_error_workers: [],
  };

  let first: Date | null = null;
  let last: Date | null = null;

  for (const e of events) {
    const rawTs =
      e[0] === 'user' || e[0] === 'text' || e[0] === 'agent_launch'
        ? e[2]
        : e[0] === 'tool'
          ? e[3]
          : e[0] === 'result'
            ? e[4]
            : e[1];
    const ts = parseTs(rawTs);
    if (ts) {
      first = first ?? ts;
      last = ts;
    }
    if (e[0] === 'compact') {
      f.compacted = true;
    } else if (e[0] === 'agent_launch') {
      launched.push(e[1]);
    } else if (e[0] === 'tool') {
      const [, name, inp, , tid] = e;
      const norm = normalizeToolName(name);
      f.tool_calls += 1;
      names.set(tid, name);
      if (POLL_TOOLS.has(name)) f.polls += 1;
      if (AGENT_TOOLS.has(name)) f.subagent_launches += 1;
      if (WRITE_TOOLS.has(norm)) {
        const touched = extractFilesTouched(norm, inp);
        pendingWrites.push([tid, norm, touched]);
        if (tid !== null && touched.length > 0) writePathsByTid.set(tid, touched);
        for (const p of touched) recordRecentEdit(p);
      }
      if (TODO_TOOLS.has(norm)) {
        const snap = extractTodoSnapshot(norm, inp);
        if (snap) pendingTodos.push([tid, snap]);
      }
      if (CODEX_EXEC_TOOLS.has(name)) {
        const { commands: nestedCmds, patches: nestedPatches } = extractCodexExecPayloads(inp);
        if (nestedPatches.length > 0) {
          const patchPaths: string[] = [];
          for (const pt of nestedPatches) {
            for (const p of extractPatchPaths(pt)) {
              if (!patchPaths.includes(p)) patchPaths.push(p);
            }
          }
          if (patchPaths.length > 0) {
            pendingWrites.push([tid, 'apply_patch', patchPaths]);
            if (tid !== null) writePathsByTid.set(tid, patchPaths);
            for (const p of patchPaths) recordRecentEdit(p);
          }
        }
        for (const ncmd of nestedCmds) {
          const b = bypassIn(ncmd);
          if (b) f.bypasses.push(b);
          const cmds = remoteCommandsIn(ncmd);
          if (cmds.length > 0) pendingRemote.push([tid, cmds]);
          const checks = checkCommandsDetailed(ncmd);
          if (checks.length > 0) {
            if (tid !== null) checkTids.add(tid);
            if (nestedCmds.length > 1) {
              for (const chk of checks) chk.compound = true;
            }
            pendingChecks.push([tid, checks]);
          }
        }
      } else if (!NON_EXEC_TOOLS.has(norm)) {
        const b = bypassIn(inp);
        if (b) f.bypasses.push(b);
        const extractedCmd = extractCommand(inp);
        const cmds = remoteCommandsIn(extractedCmd);
        if (cmds.length > 0) pendingRemote.push([tid, cmds]);
        const checks = checkCommandsDetailed(extractedCmd);
        if (checks.length > 0) {
          if (tid !== null) checkTids.add(tid);
          pendingChecks.push([tid, checks]);
        }
      }
    } else if (e[0] === 'result') {
      const [, tid, isErr, text] = e;
      if (tid !== null) seenTids.add(tid);
      if (!isErr) {
        if (tid !== null && text) okResults.set(tid, text);
        if (tid !== null && checkTids.has(tid)) recentlyEdited = [];
        continue;
      }
      if (tid !== null) failedTids.add(tid);
      f.tool_errors += 1;
      const b = blockerOf(text);
      const isPushback = b === 'a hook' && isVerificationPushback(text);
      if (tid !== null && writePathsByTid.has(tid)) {
        for (const p of writePathsByTid.get(tid)!) {
          failCounts[p] = (failCounts[p] ?? 0) + 1;
        }
      } else if ((tid !== null && checkTids.has(tid)) || isPushback) {
        const matched = Object.keys(editCounts).filter((p) => text.includes(p) || text.includes(path.basename(p)));
        const targets = matched.length > 0 ? matched : recentlyEdited;
        for (const p of targets) {
          failCounts[p] = (failCounts[p] ?? 0) + 1;
        }
      }
      if (b) {
        const rec: DenialFact = { blocker: b, tool: names.get(tid) ?? '?', text: text.slice(0, 240) };
        if (isPushback) {
          f.verification_pushbacks!.push(rec);
        } else {
          f.denials.push(rec);
        }
      } else if (f.error_samples.length < 3) {
        f.error_samples.push(text.slice(0, 160));
      }
    }
  }

  for (const [tid, norm, paths] of pendingWrites) {
    if (tid !== null && failedTids.has(tid)) continue;
    const merged = [...paths];
    if (norm === 'edit' && tid !== null && okResults.has(tid)) {
      for (const p of extractOmpEditPaths(okResults.get(tid)!)) {
        if (!merged.includes(p)) {
          merged.push(p);
          editCounts[p] = (editCounts[p] ?? 0) + 1;
        }
      }
    }
    for (const p of merged) {
      if (!filesTouched.includes(p)) filesTouched.push(p);
    }
  }

  f.focused_review_candidates = computeFocusedReviewCandidates(filesTouched, editCounts, failCounts);

  const okTodoSnaps = pendingTodos
    .filter(([tid]) => tid === null || !failedTids.has(tid))
    .map(([, snap]) => snap);
  if (okTodoSnaps.length > 0) {
    const initialKeys = new Set(okTodoSnaps[0]!.map((item) => todoKey(item.text)));
    const finalSnap = okTodoSnaps[okTodoSnaps.length - 1]!;
    f.todos = finalSnap.map((item) => ({
      text: item.text,
      status: item.status,
      planned: okTodoSnaps.length === 1 || initialKeys.has(todoKey(item.text)),
    }));
  }

  for (const [tid, cmds] of pendingRemote) {
    const succeeded = tid === null || !failedTids.has(tid);
    for (const c of cmds) {
      f.remote_actions.push({ cmd: c, succeeded });
    }
    if (succeeded) f.remote_commands.push(...cmds);
  }

  for (const [tid, checks] of pendingChecks) {
    for (const chk of checks) {
      f.checks_run.push({
        cmd: chk.cmd,
        passed: resolveCheckPassed(chk, tid, seenTids, failedTids),
      });
    }
  }

  if (first && last) {
    f.duration_s = Math.trunc((last.getTime() - first.getTime()) / 1000);
  }
  if (sessionPath && launched.length > 0) {
    const stats = subagentStats(sessionPath, launched);
    f.subagents = stats.length;
    f.high_error_workers = stats.filter(
      (s) => s.errors >= 10 || (s.tool_calls >= 20 && s.errors / s.tool_calls >= 0.2),
    );
  }
  return f;
}

export function heavy(f: TurnFacts): boolean {
  return (
    (f.duration_s ?? 0) > 300
    || f.subagent_launches >= 5
    || f.tool_calls > 50
    || f.polls > 10
    || f.high_error_workers.length > 0
  );
}

export function telemetryLine(f: TurnFacts): string {
  const mins = Math.round(((f.duration_s ?? 0) / 60) * 10) / 10;
  const parts = [
    `Elapsed ${mins.toFixed(1)}m`,
    `tools ${f.tool_calls} (${f.tool_errors} errors)`,
    `polls ${f.polls}`,
    `subagents ${f.subagent_launches}`,
  ];
  if (f.high_error_workers.length > 0) {
    const w = f.high_error_workers
      .slice(0, 3)
      .map((x) => `${x.agent.slice(0, 8)} ${x.errors}/${x.tool_calls} errors`)
      .join(', ');
    parts.push(`high-error workers: ${w}`);
  }
  if (f.compacted) parts.push('compacted mid-turn');
  return 'Run telemetry: ' + parts.join(' | ');
}
