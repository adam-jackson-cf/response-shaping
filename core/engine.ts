/**
 * Core response-shaping engine for Claude Code, Codex, OMP, and Antigravity CLI.
 */

import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as config from './config.ts';
import * as jt from './jev_tagger.ts';
import * as ledger from './ledger.ts';
import { defaultStateDir } from './paths.ts';
import * as tf from './turn_facts.ts';
import * as writeup from './writeup.ts';

export const ROOT = path.dirname(path.dirname(path.resolve(import.meta.filename)));
export const RULES = path.join(ROOT, 'rules');

export const PARSER: Record<string, (p: string, off?: number, end?: number | null) => tf.TranscriptEvent[]> = {
  claude: tf.eventsClaude,
  codex: tf.eventsCodex,
  omp: tf.eventsOmp,
  antigravity: tf.eventsAntigravity,
};

export const ARM_RECALL = 'llm-recall';
export const ARM_WRITEUP = 'log-writeup';
export const VALID_ARMS = new Set([ARM_RECALL, ARM_WRITEUP]);
export const DEFAULT_AB_SALT = 'response-shaping-ab-v1';
export const DEFAULT_AB_HARNESSES = '';
export const STOP_BUDGET_S: Record<string, number> = {
  omp: 25.0,
  claude: 55.0,
  codex: 55.0,
  antigravity: 55.0,
};
export const STOP_DEDUP_MAX = 20;
export const BREVITY_REFRESH_INTERVAL = 5;
export const BREVITY_REMINDER =
  'Reply-shaping reminder: treat initial replies as a zoomed-out index (~60–160 words, plain-English) — the user will ask (`k1 detailed`, `expand D2`) if they want depth. ' +
  'One distinct issue or choice per ID — never conflate unrelated problems or bundle independent choices into one K#/D#/C#; split distinct sub-issues into separate IDs instead. ' +
  'Start substantial completions directly with Activity Summary (never put a preamble paragraph above it; put choices exclusively in Decisions and non-decision user actions in Key points). ' +
  'Format Activity Summary as a concise todo-list playback (- ✅ planned/unplanned items done, - ⬜ planned items not done; todo-title style, 3–8 words per bullet, max ~10 — no sub-clauses, check lists, flags, or explanations). ' +
  'Keep every other section terse too: Key points 1 short sentence each (max 1–3, no nested lists or copying linked artifacts; on bug-fix/maintenance/background turns include 1 plain-English K# line stating what was broken and why it matters — no bare defect/QA counts); Decisions Compact form by default (~25–50w each); C#/E#/F# 1 terse line each. ' +
  'Trial: omit touched file names outside Focused Review (F#) unless the task explicitly targets a specific file. ' +
  'Do not carry forward earlier undecided items in a Still open section unless asked; ' +
  'reserve Failures (E#) strictly for operational tool/infra failures (never Agent Rails verification pushbacks).';
export const ARM_B_HINT =
  'Keep your reply brief, zoomed-out (~60–160 words, expand on request), and plain-English for someone who was not in the session (no executor-only jargon; ' +
  'on bug-fix/maintenance/background turns state in 1 plain-English sentence what was broken and why it matters — never bare defect counts or QA/ticket IDs; ' +
  'never copy details already in a linked artifact; omit touched file names outside Focused Review unless the task explicitly targets a file; link PRs or reports where useful; ' +
  'name device aliases and repo/topic for bare #PR refs; never link /tmp/ or local:// as durable artifacts; ' +
  'do not carry forward earlier undecided items in a Still open section unless asked, and do not report Agent Rails verification pushbacks as Failures). ' +
  'Never repeat choices in an opening preamble paragraph; state any non-decision user action (exact command inline when one exists, device/session/dir, and reply phrase) concisely. A companion structured summary card renders automatically after substantial turns.';

export const SUBSTANTIAL_TOOLS = 5;
export const WRITE_TOOLS = new Set([
  'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'write', 'edit', 'write_file', 'edit_file',
]);
export const LETTERS = 'KDCSEAFR';

export const ITEM_DEF = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(?:#+[ \t]+)?\**([KDCSEAFR])(\d+)(?!\.\d)\b\**[.:)]?\**[ \t]+(?:[—–-][ \t]+)?(\S.*)/m;
export const ITEM_HEADING_ONLY = /^[ \t]*#+[ \t]+\**([KDCSEAFR])(\d+)(?!\.\d)\b\**[.:)]?\**[ \t]*(?:#+[ \t]*)?$/;
export const ITEM_REF = /(?<![\w/.-])([KDCSEAFR])(\d+)(?:\.\d+)?(?![\w/-])/gi;
export const EXPANDED_ITEM_BODY_RE = /^(?:\((?:expanded|detailed?|deep[- ]?dive|continued|updated|revisited)\)|(?:expanded|detailed?)\s*[:—–-])/i;
export const BREAKOUT_SHAPING_RE = /\b(?:stop using|break out of|skip|drop|without|pause|turn off)\s+(?:the\s+)?response[- ]shaping\b/i;
const DETAIL_KW_RE = /\b(?:detailed|in\s+detail)\b/i;
const POST_ID_DETAIL_RE = /(?<![\w/.-])((?:[KDCSEAFR]\d+(?:\.\d+)?(?:\s*(?:,|&|\band\b)\s*)?)+)\s*(?:[:—–-]\s*)?(?:in\s+detail|detailed|detail(?:ed)?\s+(?:explanation|breakdown|view|note|summary))\b/gi;
const PRE_ID_DETAIL_RE = /\b(?:in\s+detail|detailed(?:\s+(?:explanation|breakdown|view|note|summary))?|detail(?:s)?)\s*(?:[:—–-]|on|of|for|about)?\s*((?:[KDCSEAFR]\d+(?:\.\d+)?(?:\s*(?:,|&|\band\b)\s*)?)+)/gi;
export const OPEN_ITEM = /^\s*[-*+]\s*\**([KDCSEAFR]\d+[^\n]{0,140})/gm;
export const STILL_OPEN_HDR = /^[ \t]*(?:(#+)[ \t]+)?\**Still open\**:?\**[ \t]*(?:#+[ \t]*)?$/i;
export const ACTIVITY_SUMMARY_HDR = /^[ \t]*(?:#{1,6}[ \t]+\**Activity Summary\**\b[^\n]*|\*\*Activity Summary\*\*:?[ \t]*|Activity Summary:?[ \t]*)$/im;
export const EXCLUDED_SKILLS = /\b(?:analyze-code-quality|analyze-architecture|analyse-security|analyze-codebase-integrity|analyze-agentic-readiness|deep-interview|experiment-observations|fault-catalog)\b/i;
export const NO_CHANGE_REPLY = /^\s*(?:No changes? since my last reply|Nothing has changed since my last reply)\b/i;
export const SYNTHETIC_PROMPT_RE = /^\s*(?:Agent rails:\s*(?:unmet obligations|handoff policy failed)|Agent rails:[^\n]{0,200}\bthen retry handoff\b|(?:<system-reminder>\s*)?You stopped with \d+ incomplete todo item|\[(?:session-stop-continuation|todo-reminder)\])/i;
export const INTERIM_UNCOMMITTED_RE = /\b(?:made|applied|prepared|staged|have)\b[^.\n]{0,80}\blocal(?:ly)?\b[^.\n]{0,80}\b(?:not committed|uncommitted|without committing|not yet committed)\b|\bchanges?\b[^.\n]{0,60}\blocal(?:ly)?\b[^.\n]{0,60}\b(?:uncommitted|not committed|not yet committed)\b|\blocal(?:ly)?[,\s]+(?:and\s+remain\s+)?uncommitted\b|\b(?:uncommitted|not committed(?: yet)?|not yet committed)\b[^.\n]{0,100}\b(?:still choose|waiting (?:on|for)|reply\b|before (?:I )?commit|for D\d+|local(?:ly)?)\b/i;
export const INTERIM_STATUS_RE = /^\s*(?:Interim update\b|Still (?:running|waiting|in progress)\b|I still can't meet this obligation\b|The obligation is still unmet\b|Blocked(?: on (?:you|owner|the owner|the user))?[:\s—–-])/i;
export const BLOCKED_NEGATED_BEFORE = /\b(?:not|never|no|no longer|aren't|are not|isn't|is not|wasn't|was not|don't|do not|doesn't|does not|didn't|did not|won't|will not|without)\b[^.\n;:,]{0,25}$/i;
export const BLOCKED_ON_USER_RE = /\b(?:still\s+)?(?:waiting|waits?)\s+(?:on|for)\s+(?:you|your|the\s+(?:owner|user)|owner)\b|\b(?:blocked|stuck|halted|paused)\s+on\s+(?:you|your|the\s+(?:owner|user)|owner)\b|\b(?:blocked|stuck|halted|paused)\b[^.\n]{0,90}\b(?:waiting\s+(?:on|for)\s+(?:you|your|the\s+(?:owner|user)|owner)|until\s+(?:you|the\s+owner)|needs?\s+(?:you|the\s+owner)\s+to|only\s+(?:an?\s+|the\s+)?owner\s+can)\b|\bonly\s+(?:an?\s+|the\s+)?(?:owner|user|human)\s+can\b|\bonly\s+you\s+can\b|\b(?:you\s+need\s+to|need(?:s)?\s+(?:you|the\s+owner)\s+to|please\s+run|run\s+[^.\n]{1,120})\b[^.\n]{0,120}\b(?:before\s+I\s+can|to\s+unblock|then\s+reply|and\s+reply\b|won'?t\s+let\s+me|rails?\s+(?:refuse|block|stop)|I\s+can'?t|only\s+(?:an?\s+|the\s+)?owner\s+can)\b|\b(?:can'?t|cannot|unable\s+to)\s+(?:proceed|continue|merge|submit|move|meet\s+this\s+obligation)\b[^.\n]{0,110}\b(?:until\s+(?:you|the\s+owner)|waiting\s+(?:on|for)\s+(?:you|the\s+owner)|need(?:s)?\s+(?:you|the\s+owner)|escalated\s+it\s+to\s+(?:you|the\s+owner)|rails?\s+(?:refuse|block|stop)|only\s+(?:an?\s+|the\s+)?owner\s+can)\b|\bobligation\s+is\s+still\s+unmet\b/gi;
export const E_REF_RE = /\bE(\d+)\b/g;
export const E_ONLY_BLOCKED_PTR_RE = /\b(?:still|same)\s+blocked\s+by\s+E(\d+)\b/gi;
export const EXPLICIT_BLOCKER_TERMS_RE = /\b(denied|denial|classifier|permission|Failures|hook|rail|guardrail|rejected)\b/i;
export const MENTIONS_BLOCK = /\b(blocked|denied|denial|classifier|permission|Failures)\b/i;
const DENIAL_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'was', 'were', 'has', 'have', 'been',
  'not', 'cannot', 'cant', 'unable', 'tool', 'use', 'using', 'command', 'blocked', 'denied',
  'denial', 'refused', 'rejected', 'error', 'failed', 'hook', 'rule', 'permission', 'auto',
  'mode', 'classifier', 'user', 'pretooluse', 'action', 'actions', 'still', 'same', 'issue',
]);
export const MENTIONS_BYPASS = /\b(bypass|--no-verify|hooksPath|skipp?ed (?:the )?hooks?)\b/i;
export const REMOTE_BLAME = /\bGitHub\b[^.\n]{0,60}\b(block|refus|reject|only accepts|won.t let|safety check)/i;
export const BYPASS_APPROVAL = /--no-verify|no-verify|hooksPath|bypass|skip (?:the )?hooks?/i;
export const EPHEMERAL_TMP_LINK_RE = /\[[^\]]+\]\((?:file:\/\/)?(?:\/private)?\/tmp\/[^)\s]+\)/;
export const LOCAL_URI_LINK_RE = /\[[^\]]+\]\(local:\/\/[^)\s]+\)/;

export const REMOTE_MENTIONS: Record<string, RegExp> = {
  'git push': /\bpushed\b|\bgit(?:\s+-[Cc]\s+\S+)*\s+push\b|\bpush\s+(?:succeeded|completed|finished|landed)\b/gi,
  'gh pr create': /\b(?:opened|created|submitted|filed|raised)\b[^.\n]{0,40}(?:\b(?:PR|pull request)\b|#\d+|https?:\/\/github\.com\/\S+\/pull\/\d+)|\b(?:PR|pull request)\b[^.\n]{0,30}\b(?:opened|created|submitted|is open)\b|\bgh\s+pr\s+create\b/gi,
  'gh pr merge': /\bmerged\b|\bgh\s+pr\s+merge\b|\bmerge\s+(?:succeeded|completed|landed)\b/gi,
  'gh pr close': /\bclosed\b|\bgh\s+pr\s+close\b/gi,
  'gh release create': /\b(?:published|created|cut)\b[^.\n]{0,30}\brelease\b|\breleased\b|\brelease\b[^.\n]{0,30}\b(?:published|created|is live)\b|https?:\/\/github\.com\/\S+\/releases\/\S+|\bgh\s+release\s+create\b/gi,
  'gh repo create': /\bcreated\b[^.\n]{0,30}\b(?:repo|repository)\b|\b(?:repo|repository)\b[^.\n]{0,30}\bcreated\b|\bgh\s+repo\s+create\b/gi,
  'gh repo delete': /\b(?:deleted|removed)\b[^.\n]{0,30}\b(?:repo|repository)\b|\b(?:repo|repository)\b[^.\n]{0,30}\b(?:deleted|removed)\b|\bgh\s+repo\s+delete\b/gi,
};
export const REMOTE_MENTION_FALLBACK = /\b(?:pushed|merged|closed|released)\b|\bgh\s+(?:pr|release|repo)\s+(?:create|merge|close|delete)\b/gi;
export const REMOTE_NEGATED_BEFORE = /\b(?:not|never|no|without|don't|do not|didn't|did not|haven't|have not|hasn't|has not|won't|will not|can't|cannot|unable to|failed to|refused to|skipped|avoid(?:ed|ing)?|will|would|should|could|going to|ready to|about to|plan(?:ning)? to|need(?:s)? to|waiting to|holding|yet to|before)\b[^.\n;:,]{0,30}$/i;
export const REMOTE_NEGATED_INSIDE = /\b(?:not|never|no|didn't|did not|haven't|have not|hasn't|has not|won't|will not|can't|cannot|unable to|failed to|without)\b/i;

export interface RollingTurnState {
  turn: number;
  tool_calls: number;
  tool_errors: number;
  write_counts: Record<string, number>;
  failed_files: Record<string, number>;
  last_written: string[];
}

export interface SessionState {
  turn?: number;
  ids_max?: Record<string, number>;
  items?: Record<string, string>;
  arm?: string;
  offset?: number;
  offset_id?: [number, number];
  transcript_path?: string;
  ids_scan_offset?: number;
  ids_scan_id?: [number, number];
  ids_verified?: boolean;
  tools?: number;
  rolling_turn?: RollingTurnState;
  injected?: boolean;
  last_full?: number | null;
  completion_rules_delivered?: boolean;
  turn_rules_fresh?: boolean;
  deferred_turn_rules?: boolean;
  deferred_compact_rules?: boolean;
  synthetic_turn?: boolean;
  turn_has_human_prompt?: boolean;
  prompt?: string;
  detailed_refs?: string[];
  breakout_shaping?: boolean;
  note?: string;
  pending_context?: string;
  blocker_items?: Record<string, { id: string; text: string; blockers: string[]; tools: string[]; signatures: string[] }>;
  blocked_on_user?: {
    active: boolean;
    since?: string;
    last_seen?: string;
    cleared_at?: string;
    summary?: string;
    waiting_on?: string;
  };
  stop_dedup?: Record<string, { state: string; ts: number }>;
  last_stop?: {
    turn: number;
    start_offset: number | null;
    end_offset: number | null;
    offset_id: [number, number] | null;
    reply_sha: string;
    ts: number;
  };
  agy_seen_checkpoint?: number | null;
  agy_turn_finished?: boolean;
  agy_last_user_step?: number | null;
  agy_last_inv_num?: number | null;
  agy_last_prompt?: string;
  agy_last_stop?: { turn: number; reply_sha: string; arm: string };
}

export interface HookPayload {
  session_id?: string;
  source?: string;
  transcript_path?: string;
  cwd?: string;
  prompt?: string;
  reason?: string;
  origin?: string;
  attribution?: string;
  custom_type?: string;
  customType?: string;
  synthetic?: boolean;
  is_human?: boolean;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  last_assistant_message?: string;
  agent_id?: string;
  interactive?: boolean;
  invocationNum?: number;
  terminationReason?: string;
  continuationActive?: boolean;
  [key: string]: unknown;
}

export interface HookResult {
  context?: string;
  decision?: string;
  reason?: string;
  user_message?: string;
  summary_message?: string;
  arm?: string;
  anchor?: string;
  suppressed?: boolean;
}

export const runtime = {
  stateDir: defaultStateDir(),
  kind: 'interactive',
  suppressed: false,
  tagTurn: jt.tagTurn,
  synthesize: writeup.synthesize,
};

const sleepSab = new Int32Array(new SharedArrayBuffer(4));

function sleepMsSync(ms: number): void {
  Atomics.wait(sleepSab, 0, 0, ms);
}

function statePath(sid: string | null | undefined, kind: string): string {
  fs.mkdirSync(runtime.stateDir, { recursive: true });
  return path.join(runtime.stateDir, `${ledger.sanitizeSid(sid)}.${kind}`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * Atomic cross-process per-session lock using POSIX O_CREAT|O_EXCL (`wx`) with stale-lock recovery.
 */
export function withSessionLock<T>(sid: string | null | undefined, fn: () => T): T {
  const lockFile = statePath(sid, 'lock');
  const deadline = performance.now() + 15000;
  const maxForcedRetries = 5;
  let forcedRetries = 0;
  let ownedIno: number | null = null;
  let backoffMs = 2;

  while (ownedIno === null) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try {
        ownedIno = fs.fstatSync(fd).ino;
        const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}\n`;
        fs.writeSync(fd, token);
      } catch (writeErr) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
        try {
          fs.unlinkSync(lockFile);
        } catch {
          // ignore
        }
        ownedIno = null;
        throw writeErr;
      }
      fs.closeSync(fd);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      // Check stale lock (>60s old, dead owner PID after 250ms, or 0-byte abandoned lock after 250ms).
      let ownerAlive = false;
      try {
        const stat = fs.statSync(lockFile);
        const ageMs = Date.now() - stat.mtimeMs;
        let stale = ageMs > 60_000;
        if (!stale && ageMs > 250) {
          if (stat.size === 0) {
            stale = true;
          } else {
            const content = fs.readFileSync(lockFile, 'utf8').trim();
            const pid = Number.parseInt(content.split(':')[0] || '', 10);
            if (Number.isInteger(pid) && pid > 0) {
              ownerAlive = isPidAlive(pid);
              if (!ownerAlive) stale = true;
            } else {
              stale = true;
            }
          }
        }
        if (stale) {
          try {
            const cur = fs.statSync(lockFile);
            if (cur.ino === stat.ino) fs.unlinkSync(lockFile);
          } catch {
            // another waiter removed it
          }
          continue;
        }
      } catch {
        // lock disappeared between open and stat
        continue;
      }
      if (performance.now() >= deadline) {
        if (!ownerAlive && forcedRetries < maxForcedRetries) {
          forcedRetries += 1;
          try {
            fs.unlinkSync(lockFile);
          } catch {
            // ignore
          }
          sleepMsSync(backoffMs);
          backoffMs = Math.min(25, backoffMs + 5);
          continue;
        }
        // Fail-open after deadline without stealing a confirmed-live holder's lock or hot-spinning.
        break;
      }
      sleepMsSync(backoffMs);
      backoffMs = Math.min(15, backoffMs + 2);
    }
  }

  try {
    return fn();
  } finally {
    if (ownedIno !== null) {
      try {
        if (fs.statSync(lockFile).ino === ownedIno) {
          fs.unlinkSync(lockFile);
        }
      } catch {
        // already removed or replaced
      }
    }
  }
}

function atomicWrite(target: string, text: string): void {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function load(sid: string | null | undefined): SessionState {
  try {
    return JSON.parse(fs.readFileSync(statePath(sid, 'json'), 'utf8')) as SessionState;
  } catch {
    return { turn: 0, ids_max: {}, items: {} };
  }
}

export function save(sid: string | null | undefined, st: SessionState): void {
  atomicWrite(statePath(sid, 'json'), JSON.stringify(st));
}

export function log(
  harness: string,
  sid: string | null | undefined,
  event: string,
  fired: string[],
  extra: Record<string, unknown> = {},
): void {
  fs.mkdirSync(runtime.stateDir, { recursive: true });
  const rec: Record<string, unknown> = {
    ts: ledger.utcNowIso(),
    harness,
    session: sid ?? null,
    event,
    fired,
    kind: runtime.kind,
    ...extra,
  };
  if (runtime.suppressed) rec.suppressed = true;
  fs.appendFileSync(path.join(runtime.stateDir, 'events.jsonl'), JSON.stringify(rec) + '\n', 'utf8');
}

export function rule(name: string): string {
  return fs.readFileSync(path.join(RULES, `${name}.md`), 'utf8').trim();
}

function fileMeta(filePath: string | null | undefined): [number, number, number] | null {
  if (!filePath) return null;
  try {
    const s = fs.statSync(filePath);
    return [s.dev, s.ino, s.size];
  } catch {
    return null;
  }
}

function setOffset(st: SessionState, filePath: string | null | undefined): void {
  const meta = fileMeta(filePath);
  if (meta !== null) {
    st.offset = meta[2];
    st.offset_id = [meta[0], meta[1]];
    st.transcript_path = filePath!;
  }
}

function recoverTurnEventsSplit(harness: string, tp: string, size: number): [tf.TranscriptEvent[], tf.TranscriptEvent[]] {
  const start = Math.max(0, size - 2_000_000);
  const parsed = PARSER[harness]!(tp, start);
  let lastUser: number | null = null;
  for (let idx = 0; idx < parsed.length; idx++) {
    if (parsed[idx]![0] === 'user') lastUser = idx;
  }
  if (lastUser !== null) {
    return [parsed.slice(lastUser), parsed.slice(0, lastUser)];
  }
  return [parsed, []];
}

function loadTurnEventsWithBoundary(
  harness: string,
  tp: string | null | undefined,
  st: SessionState,
): {
  events: tf.TranscriptEvent[];
  priorEvents: tf.TranscriptEvent[];
  turnStart: number | null;
  recovered: boolean;
} {
  const meta = fileMeta(tp);
  if (meta === null || !tp) {
    return { events: [], priorEvents: [], turnStart: null, recovered: false };
  }
  const [dev, ino, size] = meta;
  const offset = st.offset;
  const offsetId = st.offset_id;
  const idOk = offsetId == null || (offsetId[0] === dev && offsetId[1] === ino);
  if (offset != null && offset >= 0 && offset <= size && idOk) {
    const parsed = PARSER[harness]!(tp, offset);
    let lastUser: number | null = null;
    for (let idx = 0; idx < parsed.length; idx++) {
      if (parsed[idx]![0] === 'user') lastUser = idx;
    }
    if (lastUser !== null && lastUser > 0) {
      return {
        events: parsed.slice(lastUser),
        priorEvents: parsed.slice(0, lastUser),
        turnStart: offset,
        recovered: false,
      };
    }
    return { events: parsed, priorEvents: [], turnStart: offset, recovered: false };
  }
  const [cur, prior] = recoverTurnEventsSplit(harness, tp, size);
  return { events: cur, priorEvents: prior, turnStart: null, recovered: true };
}

function isBlockedActive(st: SessionState | null | undefined): boolean {
  return Boolean(st?.blocked_on_user && typeof st.blocked_on_user === 'object' && st.blocked_on_user.active);
}

function isSyntheticPrompt(promptText: string, h?: HookPayload | null): boolean {
  if (h && typeof h === 'object') {
    if (h.synthetic === true || h.is_human === false) return true;
    const origin = (h.origin || '').trim().toLowerCase();
    if (['system', 'extension', 'hook', 'reminder', 'obligation', 'agent', 'synthetic'].includes(origin)) return true;
    const customType = (h.custom_type || h.customType || '').trim().toLowerCase();
    if (['session-stop-continuation', 'todo-reminder', 'response-shaping'].includes(customType)) return true;
    if (h.reason !== undefined && h.reason !== null && h.reason !== 'prompt') return true;
    if (h.is_human === true || origin === 'human' || origin === 'user') return false;
  }
  return SYNTHETIC_PROMPT_RE.test(promptText || '');
}

function firstSummaryLine(prose: string): string {
  for (const raw of (prose || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || ACTIVITY_SUMMARY_HDR.test(line)) continue;
    const cleaned = line.replace(/^[-*+•]\s+/, '').replaceAll('**', '').trim();
    if (cleaned) return cleaned.slice(0, 200);
  }
  return '';
}

function extractWaitingOn(prose: string, fallback: string): string {
  for (const sent of (prose || '').split(/(?<=[.!?])\s+|\n+/)) {
    const s = sent.trim().replace(/^[-*+•]\s+/, '').replaceAll('**', '').trim();
    if (!s) continue;
    if (
      /\b(?:run|reply|answer\s+D\d+|submit|choose|approve|merge|restart|waiting\s+(?:on|for)\s+(?:you|owner|the\s+owner)|need(?:s)?\s+(?:you|the\s+owner)\s+to|only\s+(?:an?\s+|the\s+)?owner\s+can)\b/i.test(s)
    ) {
      return s.slice(0, 200);
    }
  }
  return fallback.slice(0, 200);
}

function hasPositiveOwnerBlock(prose: string, maxChars = 1500): boolean {
  const windowStr = (prose || '').slice(0, maxChars);
  const rx = new RegExp(BLOCKED_ON_USER_RE.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = rx.exec(windowStr)) !== null) {
    const lead = windowStr.slice(Math.max(0, m.index - 40), m.index);
    if (BLOCKED_NEGATED_BEFORE.test(lead)) continue;
    return true;
  }
  return false;
}

export function detectBlockedOnUser(reply: string, wasBlocked = false): { summary: string; waiting_on: string } | null {
  const prose = stripFencedCode(reply || '').trim();
  if (!prose) return null;
  if (hasPositiveOwnerBlock(prose, 1500)) {
    const summary = firstSummaryLine(prose) || prose.slice(0, 200);
    return { summary, waiting_on: extractWaitingOn(prose, summary) };
  }
  if (wasBlocked && NO_CHANGE_REPLY.test(prose)) {
    const summary = firstSummaryLine(prose) || prose.slice(0, 200);
    return { summary, waiting_on: extractWaitingOn(prose, summary) };
  }
  return null;
}

function isInterimOrBlockedReply(reply: string): boolean {
  const prose = stripFencedCode(reply || '').trim();
  if (!prose) return false;
  if (NO_CHANGE_REPLY.test(prose)) return true;
  if (INTERIM_UNCOMMITTED_RE.test(prose)) return true;
  if (INTERIM_STATUS_RE.test(prose)) return true;
  if (prose.length < 1600 && hasPositiveOwnerBlock(prose, 600)) return true;
  return false;
}

function denialActionTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const m of (text || '').toLowerCase().matchAll(/[a-z0-9_./-]{3,}/g)) {
    const tok = m[0].replace(/^[./_-]+|[./_-]+$/g, '');
    if (tok.length < 3 || DENIAL_STOPWORDS.has(tok) || /^\d+$/.test(tok)) continue;
    tokens.add(tok);
    if (tok.includes('/')) {
      const base = tok.slice(tok.lastIndexOf('/') + 1);
      if (base.length >= 3 && !DENIAL_STOPWORDS.has(base)) tokens.add(base);
    }
  }
  return tokens;
}

function blockerKindInText(blockerKind: string, textLower: string): boolean {
  const bk = (blockerKind || '').toLowerCase();
  if (bk === 'a hook') {
    return /\b(?:hook|rails?|guardrails?|pretooluse|git-unseen|refus(?:ed|es|ing)|block(?:ed|s|ing))\b/.test(textLower);
  }
  if (bk === 'permission rule') return /\bpermission\b/.test(textLower);
  if (bk.includes('classifier')) return /\b(?:classifier|auto[- ]mode)\b/.test(textLower);
  if (bk === 'the user') return /\b(?:user|owner|reject(?:ed)?|denied)\b/.test(textLower);
  return Boolean(bk && textLower.includes(bk));
}

function setsIntersect<T>(a: Set<T>, b: Set<T>): boolean {
  for (const x of a) if (b.has(x)) return true;
  return false;
}

function recordBlockerItems(st: SessionState, definedIds: string[], denials: tf.DenialFact[]): void {
  if (!denials.length || !definedIds.length) return;
  const eIds = definedIds.filter((k) => k.startsWith('E') && /^\d+$/.test(k.slice(1)));
  if (!eIds.length) return;
  const items = st.items ?? {};
  st.blocker_items = st.blocker_items ?? {};
  const bmap = st.blocker_items;
  const allBlockers = [...new Set(denials.map((d) => d.blocker || 'unknown'))].sort();
  const allTools = [...new Set(denials.map((d) => (d.tool || '?').toLowerCase()))].sort();
  const allSigs = new Set<string>();
  for (const d of denials) {
    for (const tok of denialActionTokens(d.text || '')) allSigs.add(tok);
  }
  for (const ek of eIds) {
    const txt = items[ek] || '';
    const txtLower = txt.toLowerCase();
    let matchedDenials = denials.filter((d) => blockerKindInText(d.blocker || '', txtLower));
    if (!matchedDenials.length && eIds.length === 1) matchedDenials = [...denials];
    if (!matchedDenials.length) continue;
    const sigs = denialActionTokens(txt);
    for (const d of matchedDenials) {
      for (const tok of denialActionTokens(d.text || '')) sigs.add(tok);
    }
    const matchedBlockers = [...new Set(matchedDenials.map((d) => d.blocker || 'unknown'))].sort();
    const matchedTools = [...new Set(matchedDenials.map((d) => (d.tool || '?').toLowerCase()))].sort();
    bmap[ek] = {
      id: ek,
      text: txt.slice(0, 240),
      blockers: matchedBlockers.length > 0 ? matchedBlockers : allBlockers,
      tools: matchedTools.length > 0 ? matchedTools : allTools,
      signatures: [...(sigs.size > 0 ? sigs : allSigs)].sort().slice(0, 24),
    };
  }
}

function eItemMatchesDenial(eKey: string, denial: tf.DenialFact, st: SessionState | null | undefined): boolean {
  const items = st?.items ?? {};
  const bmap = st?.blocker_items ?? {};
  const meta = bmap[eKey];
  const itemText = items[eKey];
  if (meta == null && itemText == null) return false;
  const dBlocker = (denial.blocker || '').toLowerCase();
  const dTokens = denialActionTokens(denial.text || '');
  if (meta != null) {
    const metaBlockers = (meta.blockers || []).map((b) => String(b).toLowerCase());
    if (dBlocker && metaBlockers.length > 0 && !metaBlockers.includes(dBlocker)) return false;
    const metaSigs = new Set<string>([...(meta.signatures || []), ...denialActionTokens(meta.text || '')]);
    if (dTokens.size > 0 && metaSigs.size > 0 && !setsIntersect(dTokens, metaSigs)) return false;
    return true;
  }
  const textLower = (itemText || '').toLowerCase();
  if (!blockerKindInText(dBlocker, textLower)) return false;
  const itemTokens = denialActionTokens(itemText || '');
  if (dTokens.size > 0 && itemTokens.size > 0 && !setsIntersect(dTokens, itemTokens)) return false;
  return true;
}

function matchingPriorBlockers(denials: tf.DenialFact[], st: SessionState | null | undefined): ledger.PriorBlocker[] {
  if (!denials.length) return [];
  const items = st?.items ?? {};
  const bmap = st?.blocker_items ?? {};
  const candidateIds = [...new Set([...Object.keys(items), ...Object.keys(bmap)])]
    .filter((k) => k.startsWith('E') && /^\d+$/.test(k.slice(1)))
    .sort((a, b) => Number.parseInt(a.slice(1), 10) - Number.parseInt(b.slice(1), 10));
  const matched: ledger.PriorBlocker[] = [];
  const seen = new Set<string>();
  for (const d of denials) {
    for (const ek of candidateIds) {
      if (eItemMatchesDenial(ek, d, st)) {
        const key = `${ek}|${d.blocker || ''}`;
        if (!seen.has(key)) {
          seen.add(key);
          const txt = bmap[ek]?.text || items[ek] || '';
          matched.push({ id: ek, blocker: d.blocker || '', text: txt.slice(0, 200) });
        }
        break;
      }
    }
  }
  return matched;
}

function unreportedDenials(denials: tf.DenialFact[], text: string, st: SessionState): tf.DenialFact[] {
  if (!denials.length) return [];
  const txt = text || '';
  const eRefs = [...txt.matchAll(new RegExp(E_REF_RE.source, 'g'))].map((m) => `E${m[1]}`);
  if (MENTIONS_BLOCK.test(txt)) {
    const strippedEPtrs = txt.replace(E_ONLY_BLOCKED_PTR_RE, '');
    if (MENTIONS_BLOCK.test(strippedEPtrs) || EXPLICIT_BLOCKER_TERMS_RE.test(strippedEPtrs)) {
      return [];
    }
  }
  return denials.filter((d) => !eRefs.some((ek) => eItemMatchesDenial(ek, d, st)));
}

function reconcileTranscriptIds(
  harness: string,
  tp: string | null | undefined,
  st: SessionState,
  endOffset?: number | null,
): boolean {
  const target = tp || st.transcript_path;
  if (!target) {
    if (st.offset_id != null) {
      st.ids_verified = false;
      return false;
    }
    return Boolean(st.ids_verified ?? true);
  }
  if (tp) st.transcript_path = tp;
  const meta = fileMeta(target);
  if (meta === null || !Object.hasOwn(PARSER, harness)) {
    st.ids_verified = false;
    return false;
  }
  const [dev, ino, size] = meta;
  const limit = endOffset != null ? Math.min(endOffset, size) : size;
  const prevId = st.ids_scan_id;
  const prevOff = st.ids_scan_offset;
  const rotated = prevId != null && (prevId[0] !== dev || prevId[1] !== ino);
  const shrunk = typeof prevOff === 'number' && size < prevOff;
  const emptyWithPriorIds = size === 0 && Object.keys(st.ids_max ?? {}).length > 0;
  const scanFrom = !rotated && typeof prevOff === 'number' && prevOff >= 0 && prevOff <= limit ? prevOff : 0;

  let sawIncomplete = false;
  let safeOffset = scanFrom;
  try {
    if (scanFrom < limit) {
      const scanned = tf.scanEventsWithOffsets(harness, target, scanFrom, limit);
      safeOffset = scanned.safeNextOffset;
      sawIncomplete = scanned.sawIncomplete;
      for (const ev of scanned.events) {
        if (ev[0] === 'text') scanItemDefs(ev[1], st, false);
      }
    } else {
      safeOffset = limit;
    }
  } catch {
    st.ids_verified = false;
    return false;
  }
  st.ids_scan_offset = safeOffset;
  st.ids_scan_id = [dev, ino];
  if (rotated || shrunk || emptyWithPriorIds || sawIncomplete) {
    st.ids_verified = false;
    return false;
  }
  st.ids_verified = true;
  return true;
}

function fenceOpenMarker(line: string): string | null {
  const m = /^[ \t]*(?:(?:[-*+]|\d+[.)]|>)[ \t]+)?(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const marker = m[1]!;
  const info = m[2]!;
  if (marker[0] === '`' && info.includes('`')) return null;
  return marker[0]!.repeat(marker.length);
}

function fenceCloseMatches(line: string, fence: string): boolean {
  const ch = fence[0]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^[ \\t]*(?:>[ \\t]+)?${ch}{${fence.length},}[ \\t]*$`).test(line);
}

export function stripFencedCode(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of (text || '').split(/\r?\n/)) {
    if (fence === null) {
      const opened = fenceOpenMarker(line);
      if (opened) fence = opened;
      else out.push(line);
    } else if (fenceCloseMatches(line, fence)) {
      fence = null;
    }
  }
  return out.join('\n');
}

function stripInlineCode(text: string): string {
  // Remove inline Markdown code spans (`...`, ``...``) using exact-length closing backtick runs.
  const src = text || '';
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    if (src[i] === '`') {
      let ticks = 1;
      while (i + ticks < n && src[i + ticks] === '`') ticks += 1;
      const startContent = i + ticks;
      let j = startContent;
      let closedAt = -1;
      while (j < n && src[j] !== '\n') {
        if (src[j] === '`') {
          let run = 1;
          while (j + run < n && src[j + run] === '`') run += 1;
          if (run === ticks) {
            closedAt = j + run;
            break;
          }
          j += run;
          continue;
        }
        j += 1;
      }
      if (closedAt !== -1) {
        i = closedAt;
        continue;
      }
      out += src.slice(i, startContent);
      i = startContent;
      continue;
    }
    out += src[i]!;
    i += 1;
  }
  return out;
}

export function hasUnopenableLocalUri(reply: string): boolean {
  const prose = stripFencedCode(reply || '');
  return stripInlineCode(prose).includes('local://');
}

function stripStillOpen(text: string): string {
  const out: string[] = [];
  let skipLevel: number | null = null;
  for (const line of (text || '').split(/\r?\n/)) {
    const m = STILL_OPEN_HDR.exec(line);
    if (m) {
      skipLevel = m[1] ? m[1].length : 0;
      continue;
    }
    if (skipLevel !== null) {
      const hdr = /^[ \t]*(#+)[ \t]+\S/.exec(line);
      if (hdr && (skipLevel === 0 || hdr[1]!.length <= skipLevel)) {
        skipLevel = null;
        out.push(line);
      }
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

function isGitOnlyTurn(events: tf.TranscriptEvent[]): boolean {
  const tools = events.filter((e): e is Extract<tf.TranscriptEvent, ['tool', ...unknown[]]> => e[0] === 'tool');
  if (!tools.length) return false;
  for (const [, name, inp] of tools) {
    if (WRITE_TOOLS.has(name) || tf.NON_EXEC_TOOLS.has(name)) return false;
    if (!tf.isGitOnlyCommand(tf.extractCommand(inp))) return false;
  }
  return true;
}

export function completionSkeleton(st: SessionState): string {
  const verified = st.ids_verified ?? true;
  const ids = st.ids_max ?? {};
  const nxt = (letter: string) => (verified ? `${letter}${(ids[letter] ?? 0) + 1}` : `${letter}#`);
  const dTok = `${nxt('D')} b`;
  return (
    '## Conditional completion skeleton\n' +
    'Reply intent and rules/turn.md exclusions override tool count. ' +
    'Use this structure only when delivering a substantial completion; omit any empty section; ' +
    'skip this skeleton for excluded_content, short/trivial answers, research Q&A, interim replies, or skill-templated outputs. ' +
    'Keep initial replies zoomed-out (~60–160 words, 10–15s scan; user can ask to expand any ID) and never inline details from a linked artifact. ' +
    'Start directly with ### Activity Summary (never put a preamble paragraph or user-action recap above it; put choices in Decisions and non-decision actions in Key points). ' +
    'Format Activity Summary as a concise todo-list playback (todo-title style, 3–8 words per - ✅ / - ⬜ bullet, max ~10 — no clauses, check enumerations, or explanations). ' +
    'Trial: omit touched/edited file names outside Focused Review (F#) unless the task explicitly targets a specific file; link PRs or reports instead.\n\n' +
    '### Activity Summary\n' +
    '- ✅ <Main outcome or answer (3–8 words)>\n' +
    '- ✅ <Other planned item done, or extra (unplanned)>\n' +
    '- ✅ <Checks or PR outcome (3–6 words)>\n' +
    '- ⬜ <Planned item not done (1–2 word status)>\n\n' +
    '### Key points (omit only if outcome & why it matters are obvious; required 1-line "what was broken & why" on bug-fix/maintenance/background turns; max 1–3, <=25w each, no nested lists)\n' +
    `- ${nxt('K')}: <Plain-English problem & why it matters (no bare defect/QA counts), scope choice, or unasked implication — device alias, no file list or artifact dump>\n\n` +
    '### Decisions (omit if none; default to Compact form ~25–50w each, Full only if truly irreversible/high-stakes or asked)\n' +
    `- ${nxt('D')}: <Short question (~8–15w)> — \`a\` <short option> vs \`b\` <short option>. Recommend a; reply "${dTok}".\n\n` +
    '### Gaps & Contradictions (omit if none; 1 short sentence <=20w; never repeat D#)\n' +
    `- ${nxt('C')}: <Concrete risk or contradiction> — verdict: no action / worth fixing / your call.\n\n` +
    '### Failures (omit if none — operational tool/infra only; 1 short line <=20w; NEVER Agent Rails pushbacks)\n' +
    `- ${nxt('E')}: <Grouped operational failures: count, cause, effect; or one-line pointer to earlier E#>\n\n` +
    '### Focused Review (omit if none — max 1–3 terse lines, 6–12 words each)\n' +
    `- ${nxt('F')}: <File link + line range — 3–6 word risk reason>\n\n` +
    `Other optional sections if applicable (1 terse line each; continue from: ${nxt('S')}, ${nxt('A')}, ${nxt('R')}). Do not append a \`Still open\` recap unless asked.`
  );
}

function remoteActionReported(cmd: string, reply: string): boolean {
  const baseRx = Object.hasOwn(REMOTE_MENTIONS, cmd) ? REMOTE_MENTIONS[cmd]! : REMOTE_MENTION_FALLBACK;
  const rx = new RegExp(baseRx.source, 'gi');
  const text = reply || '';
  let m: RegExpExecArray | null;
  while ((m = rx.exec(text)) !== null) {
    if (REMOTE_NEGATED_INSIDE.test(m[0])) continue;
    const leadStart = Math.max(0, m.index - 50);
    const lead = text.slice(leadStart, m.index);
    if (REMOTE_NEGATED_BEFORE.test(lead)) continue;
    return true;
  }
  return false;
}

export function unreportedRemoteCommands(remoteCommands: string[], reply: string): string[] {
  const missing: string[] = [];
  for (const raw of remoteCommands) {
    const cmd = raw.split(/\s+/).filter(Boolean).join(' ');
    if (!remoteActionReported(cmd, reply)) missing.push(cmd);
  }
  return missing;
}

export function normalizeHarness(harness: string | null | undefined): string {
  const h = (harness || '').trim().toLowerCase();
  if (h === 'claude-code') return 'claude';
  if (h === 'agy') return 'antigravity';
  return h;
}

function abHarnesses(): Set<string> {
  const raw = process.env.RESPONSE_SHAPING_AB_HARNESSES ?? DEFAULT_AB_HARNESSES;
  return new Set(raw.split(',').map((x) => normalizeHarness(x)).filter(Boolean));
}

export function assignArm(sid: string | null | undefined, harness: string, existingArm?: string | null): string {
  const override = (process.env.RESPONSE_SHAPING_ARM || '').trim();
  if (VALID_ARMS.has(override)) return override;
  if (existingArm && VALID_ARMS.has(existingArm)) return existingArm;
  if (abHarnesses().has(normalizeHarness(harness))) {
    const salt = process.env.RESPONSE_SHAPING_AB_SALT || DEFAULT_AB_SALT;
    const digest = crypto.createHash('sha256').update(`${salt}|${sid || ''}`, 'utf8').digest();
    return digest[0]! % 2 === 0 ? ARM_RECALL : ARM_WRITEUP;
  }
  return ARM_RECALL;
}

function ensureArm(st: SessionState, sid: string | null | undefined, harness: string): string {
  const arm = assignArm(sid, harness, st.arm);
  st.arm = arm;
  return arm;
}

function cleanItemBody(body: string): string {
  return (body || '').replace(/[ \t]+#+[ \t]*$/, '').replaceAll('**', '').trim().slice(0, 300);
}

export function extractItemDefs(text: string): Array<[string, number, string]> {
  const prose = stripFencedCode(text);
  const defBody = stripStillOpen(prose);
  const lines = defBody.split(/\r?\n/);
  const out: Array<[string, number, string]> = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const m = ITEM_DEF.exec(line);
    if (m) {
      out.push([m[1]!, Number.parseInt(m[2]!, 10), cleanItemBody(m[3]!)]);
      i += 1;
      continue;
    }
    const mh = ITEM_HEADING_ONLY.exec(line);
    if (mh) {
      let body = '';
      let j = i + 1;
      while (j < lines.length) {
        const nxtLine = lines[j]!.trim();
        if (!nxtLine) {
          j += 1;
          continue;
        }
        if (/^#+[ \t]+/.test(nxtLine)) break;
        body = cleanItemBody(nxtLine.replace(/^[-*+][ \t]+/, ''));
        break;
      }
      out.push([mh[1]!, Number.parseInt(mh[2]!, 10), body]);
    }
    i += 1;
  }
  return out;
}

function scanItemDefs(
  text: string,
  st: SessionState,
  recordReused = true,
  allowedExistingRefs?: Set<string>,
): [string[], string[]] {
  const reused: string[] = [];
  const defined: string[] = [];
  st.ids_max = st.ids_max ?? {};
  st.items = st.items ?? {};
  for (const [L, n, bodyText] of extractItemDefs(text)) {
    const key = `${L}${n}`;
    const isExisting = Object.hasOwn(st.items, key) && n <= (st.ids_max[L] ?? 0);
    const isExpansion = isExisting && (EXPANDED_ITEM_BODY_RE.test(bodyText) || Boolean(allowedExistingRefs?.has(key)));
    if (
      recordReused
      && isExisting
      && !isExpansion
      && st.items[key]!.slice(0, 40) !== bodyText.slice(0, 40)
    ) {
      reused.push(key);
    }
    if (!isExpansion) {
      st.items[key] = bodyText;
    }
    st.ids_max[L] = Math.max(st.ids_max[L] ?? 0, n);
    if (!defined.includes(key)) defined.push(key);
  }
  return [defined, reused];
}

export function extractDetailedItemRefs(promptText: string, items: Record<string, string>): string[] {
  if (!promptText || !items || Object.keys(items).length === 0) return [];
  const found: string[] = [];
  const addFromChunk = (chunk: string): void => {
    for (const m of chunk.matchAll(new RegExp(ITEM_REF.source, 'gi'))) {
      const key = `${m[1]!.toUpperCase()}${m[2]}`;
      if (key in items && !found.includes(key)) found.push(key);
    }
  };
  for (const m of promptText.matchAll(new RegExp(POST_ID_DETAIL_RE.source, 'gi'))) {
    if (m[1]) addFromChunk(m[1]);
  }
  for (const m of promptText.matchAll(new RegExp(PRE_ID_DETAIL_RE.source, 'gi'))) {
    if (m[1]) addFromChunk(m[1]);
  }
  if (found.length === 0 && DETAIL_KW_RE.test(promptText)) {
    const allKnown: string[] = [];
    for (const m of promptText.matchAll(new RegExp(ITEM_REF.source, 'gi'))) {
      const key = `${m[1]!.toUpperCase()}${m[2]}`;
      if (key in items && !allKnown.includes(key)) allKnown.push(key);
    }
    if (allKnown.length === 1) found.push(allKnown[0]!);
  }
  return found;
}

export function buildDetailedFocusDirective(detailedRefs: string[], items: Record<string, string>): string {
  const listed = detailedRefs.slice(0, 6).map((k) => `- ${k}: ${items[k]}`).join('\n');
  if (detailedRefs.length === 1) {
    const id = detailedRefs[0]!;
    return (
      `Detailed deep-dive requested for ${id}:\n${listed}\n` +
      `Focus exclusively on ${id} and write a thorough, plain-English explanation of that single issue ` +
      `(context, root cause or evidence, concrete examples, tradeoffs/implications, and next step if applicable). ` +
      `Override the default 60–160 word / single-sentence limits for this reply, skip the Activity Summary / index layout unless you also completed separate substantial tool work, ` +
      `keep the existing ${id} ID (do not mint a replacement ID for the same item), and do not conflate unrelated items into this explanation.`
    );
  }
  return (
    `Detailed deep-dive requested for ${detailedRefs.slice(0, 6).join(', ')}:\n${listed}\n` +
    `Explain each requested item individually in its own clearly separated heading/subsection so they are never conflated ` +
    `(context, root cause or evidence, concrete examples, tradeoffs/implications, and next step if applicable). ` +
    `Override the default 60–160 word / single-sentence limits for this reply, skip the Activity Summary / index layout unless you also completed separate substantial tool work, ` +
    `and keep their existing IDs (do not mint replacement IDs for the same items).`
  );
}

function applyPromptFocusAndRefs(
  promptText: string,
  st: SessionState,
  parts: string[],
  fired: string[],
): { detailedRefs: string[]; breakout: boolean } {
  const items = st.items ?? {};
  const breakout = BREAKOUT_SHAPING_RE.test(promptText);
  const detailedRefs = extractDetailedItemRefs(promptText, items);
  if (breakout) {
    st.breakout_shaping = true;
    parts.push(
      'The user asked to break out of response-shaping layout for this reply. ' +
        'Respond directly in clear, plain prose—skip Activity Summary / compressed index formatting and break distinct issues into separate, clearly titled explanations.',
    );
    fired.push('breakout-shaping');
  } else {
    delete st.breakout_shaping;
  }
  if (detailedRefs.length > 0) {
    st.detailed_refs = detailedRefs;
    parts.push(buildDetailedFocusDirective(detailedRefs, items));
    fired.push('detailed-ref');
  } else {
    delete st.detailed_refs;
  }
  const refs: string[] = [];
  for (const m of promptText.matchAll(new RegExp(ITEM_REF.source, 'gi'))) {
    const key = `${m[1]!.toUpperCase()}${m[2]}`;
    if (key in items && !detailedRefs.includes(key) && !refs.includes(key)) refs.push(key);
  }
  if (refs.length > 0) {
    parts.push(
      "The user's message names these items from your earlier replies (latest text):\n" +
        refs.slice(0, 12).map((k) => `- ${k}: ${items[k]}`).join('\n') +
        '\nIf a reference could mean another item, confirm your reading before costly or irreversible work.',
    );
    fired.push('referenced-items');
  }
  return { detailedRefs, breakout };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripRejectedIdPrefix(line: string, L: string, n: number): string {
  const rx = new RegExp(
    `^([ \\t]*(?:(?:[-*+]|\\d+[.)])[ \\t]+)?(?:#+[ \\t]+)?)\\**${escapeRe(L)}${n}(?!\\.\\d)\\b\\**[.:)]?\\**[ \\t]*(?:[—–-][ \\t]+)?`,
  );
  return line.replace(rx, '$1');
}

function rewriteDefId(line: string, L: string, oldN: number, newN: number): string {
  const rx = new RegExp(`^([ \\t]*(?:(?:[-*+]|\\d+[.)])[ \\t]+)?(?:#+[ \\t]+)?\\**)${escapeRe(L)}${oldN}(?!\\.\\d)\\b`);
  return line.replace(rx, `$1${L}${newN}`);
}

export function commitWriteupIds(
  summaryMd: string,
  st: SessionState,
  snapshotIdsMax?: Record<string, number> | null,
): [string, string[]] {
  st.ids_max = st.ids_max ?? {};
  st.items = st.items ?? {};
  const snap = snapshotIdsMax ?? {};
  const expectedNext: Record<string, number> = {};
  for (const L of LETTERS) expectedNext[L] = Math.trunc(Number(snap[L] ?? 0)) + 1;

  const committed: string[] = [];
  const rebasedMap: Record<string, string> = {};
  const lines = (summaryMd || '').split(/\r?\n/);
  const outLines = [...lines];
  let fence: string | null = null;
  let skipLevel: number | null = null;
  const defLineIndices = new Set<number>();

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    if (fence !== null) {
      if (fenceCloseMatches(line, fence)) fence = null;
      continue;
    }
    const opened = fenceOpenMarker(line);
    if (opened) {
      fence = opened;
      continue;
    }
    const mOpen = STILL_OPEN_HDR.exec(line);
    if (mOpen) {
      skipLevel = mOpen[1] ? mOpen[1].length : 0;
      continue;
    }
    if (skipLevel !== null) {
      const hdr = /^[ \t]*(#+)[ \t]+\S/.exec(line);
      if (hdr && (skipLevel === 0 || hdr[1]!.length <= skipLevel)) skipLevel = null;
      else continue;
    }

    const m = ITEM_DEF.exec(line);
    const mh = m ? null : ITEM_HEADING_ONLY.exec(line);
    if (!m && !mh) continue;
    defLineIndices.add(idx);

    let L: string;
    let n: number;
    let bodyText = '';
    if (m) {
      L = m[1]!;
      n = Number.parseInt(m[2]!, 10);
      bodyText = cleanItemBody(m[3]!);
    } else {
      L = mh![1]!;
      n = Number.parseInt(mh![2]!, 10);
      for (let j = idx + 1; j < lines.length; j++) {
        const nxtLine = lines[j]!.trim();
        if (!nxtLine) continue;
        if (/^#+[ \t]+/.test(nxtLine)) break;
        bodyText = cleanItemBody(nxtLine.replace(/^[-*+][ \t]+/, ''));
        break;
      }
    }

    if (n !== expectedNext[L]) {
      outLines[idx] = stripRejectedIdPrefix(line, L, n);
      continue;
    }
    expectedNext[L] = (expectedNext[L] ?? 1) + 1;
    const liveNext = Math.trunc(Number(st.ids_max[L] ?? 0)) + 1;
    const targetN = Math.max(n, liveNext);
    const key = `${L}${targetN}`;
    if (key in st.items) {
      outLines[idx] = stripRejectedIdPrefix(line, L, n);
      continue;
    }
    st.items[key] = bodyText;
    st.ids_max[L] = Math.max(Math.trunc(Number(st.ids_max[L] ?? 0)), targetN);
    committed.push(key);
    if (targetN !== n) {
      rebasedMap[`${L}${n}`] = key;
      outLines[idx] = rewriteDefId(line, L, n, targetN);
    }
  }

  const rebasedKeys = Object.keys(rebasedMap).sort((a, b) => b.length - a.length);
  if (rebasedKeys.length > 0) {
    const refRx = new RegExp(`(?<![\\w/.-])(${rebasedKeys.map(escapeRe).join('|')})(?![\\w/-])`, 'g');
    let f2: string | null = null;
    for (let idx = 0; idx < outLines.length; idx++) {
      const line = outLines[idx]!;
      if (f2 !== null) {
        if (fenceCloseMatches(line, f2)) f2 = null;
        continue;
      }
      const opened = fenceOpenMarker(line);
      if (opened) {
        f2 = opened;
        continue;
      }
      if (defLineIndices.has(idx)) continue;
      outLines[idx] = line.replace(refRx, (_, tok: string) => rebasedMap[tok]!);
    }
  }
  return [outLines.join('\n'), committed];
}

function pruneStopDedup(st: SessionState, nowS: number, ttlS: number): Record<string, { state: string; ts: number }> {
  const dedup = st.stop_dedup && typeof st.stop_dedup === 'object' ? st.stop_dedup : {};
  let entries = Object.entries(dedup).filter(([, entry]) => {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.state === 'in_flight' && nowS - Number(entry.ts ?? 0) > ttlS) return false;
    return true;
  });
  if (entries.length > STOP_DEDUP_MAX) {
    entries = entries.sort((a, b) => Number(a[1].ts ?? 0) - Number(b[1].ts ?? 0)).slice(-STOP_DEDUP_MAX);
  }
  const cleaned: Record<string, { state: string; ts: number }> = {};
  for (const [k, v] of entries) cleaned[k] = v;
  st.stop_dedup = cleaned;
  return cleaned;
}

function claimStopSlot(st: SessionState, dedupKey: string, nowS: number, ttlS: number): boolean {
  const dedup = pruneStopDedup(st, nowS, ttlS);
  if (dedupKey in dedup) return false;
  dedup[dedupKey] = { state: 'in_flight', ts: nowS };
  return true;
}

function finishStopSlot(st: SessionState, dedupKey: string, nowS: number): void {
  st.stop_dedup = st.stop_dedup ?? {};
  st.stop_dedup[dedupKey] = { state: 'done', ts: nowS };
}

export function sessionStart(h: HookPayload, harness: string): HookResult {
  const sid = h.session_id;
  const source = h.source || 'startup';
  const tp = h.transcript_path;
  let parts: string[] = [];
  let fired: string[] = [];
  let arm = ARM_RECALL;
  let deferred = false;

  withSessionLock(sid, () => {
    const st = load(sid);
    arm = ensureArm(st, sid, harness);
    const blockedActive = isBlockedActive(st);
    if (tp) reconcileTranscriptIds(harness, tp, st);

    if ((source === 'resume' || source === 'compact') && blockedActive) {
      st.turn_rules_fresh = false;
      st.deferred_turn_rules = true;
      if (source === 'compact') {
        st.last_full = null;
        st.completion_rules_delivered = false;
        st.injected = false;
        st.deferred_compact_rules = true;
      } else {
        st.tools = 0;
        st.injected = false;
        setOffset(st, tp);
      }
      save(sid, st);
      deferred = true;
      return;
    }

    st.turn_rules_fresh = true;
    delete st.deferred_turn_rules;
    delete st.deferred_compact_rules;
    if (arm === ARM_WRITEUP) {
      parts = [ARM_B_HINT];
      fired = ['arm-b-hint'];
    } else {
      parts = [rule('turn')];
      fired = ['turn-rules'];
    }
    if (source === 'compact') {
      const alreadySubstantial = Boolean(st.injected) || Math.trunc(Number(st.tools ?? 0)) >= SUBSTANTIAL_TOOLS;
      const anchorFile = statePath(sid, 'anchor');
      if (fs.existsSync(anchorFile)) {
        parts.push(fs.readFileSync(anchorFile, 'utf8'));
        fired.push('anchor');
      }
      if (arm !== ARM_WRITEUP && alreadySubstantial) {
        st.completion_rules_delivered = true;
        st.last_full = st.turn ?? 0;
        st.injected = true;
        parts.push(`${rule('completion')}\n\n${rule('decisions')}\n\n${completionSkeleton(st)}`);
        fired.push('completion-rules-full');
      } else {
        st.last_full = null;
        st.completion_rules_delivered = false;
        st.injected = false;
      }
    } else {
      if (source === 'resume') {
        st.tools = 0;
        st.injected = false;
      }
      setOffset(st, tp);
    }
    save(sid, st);
  });

  if (deferred) {
    log(harness, sid, 'session_start', ['blocked-on-user-deferred'], { source, arm, blocked_on_user: true });
    return {};
  }
  log(harness, sid, 'session_start', fired, { source, arm });
  return { context: parts.join('\n\n') };
}

export function prompt(h: HookPayload, harness: string): HookResult {
  const sid = h.session_id;
  const tp = h.transcript_path;
  const promptText = h.prompt || '';
  const synthetic = isSyntheticPrompt(promptText, h);
  const parts: string[] = [];
  const fired: string[] = [];
  let arm = ARM_RECALL;
  let blockedNow = false;

  withSessionLock(sid, () => {
    const st = load(sid);
    arm = ensureArm(st, sid, harness);
    if (synthetic) {
      if (!st.turn_has_human_prompt) st.synthetic_turn = true;
      reconcileTranscriptIds(harness, tp, st);
      blockedNow = isBlockedActive(st);
      save(sid, st);
      return;
    }

    if (isBlockedActive(st)) {
      st.blocked_on_user = {
        active: false,
        since: st.blocked_on_user?.since,
        cleared_at: ledger.utcNowIso(),
      };
    }
    st.synthetic_turn = false;
    st.turn_has_human_prompt = true;
    const idsVerified = reconcileTranscriptIds(harness, tp, st);
    st.turn = (st.turn ?? 0) + 1;
    st.prompt = promptText.slice(0, 2000);
    st.tools = 0;
    delete st.rolling_turn;
    st.injected = false;
    setOffset(st, tp);

    const fresh = Boolean(st.turn_rules_fresh);
    delete st.turn_rules_fresh;
    const deferredTurn = Boolean(st.deferred_turn_rules);
    delete st.deferred_turn_rules;
    const deferredCompact = Boolean(st.deferred_compact_rules);
    delete st.deferred_compact_rules;

    const { detailedRefs, breakout } = applyPromptFocusAndRefs(promptText, st, parts, fired);
    const suppressBrevity = detailedRefs.length > 0 || breakout;
    const periodicRefresh = !suppressBrevity && st.turn > 1 && st.turn % BREVITY_REFRESH_INTERVAL === 0 && !fresh;
    if (arm === ARM_WRITEUP) {
      if ((harness === 'claude' && st.turn > 1 && !fresh) || deferredTurn || periodicRefresh) {
        parts.push(ARM_B_HINT);
        fired.push('arm-b-hint-refresh');
      }
      delete st.note;
    } else {
      if (!breakout && ((harness === 'claude' && st.turn > 1 && !fresh) || deferredTurn)) {
        parts.push(rule('turn'));
        fired.push('turn-rules-refresh');
      } else if (periodicRefresh) {
        parts.push(BREVITY_REMINDER);
        fired.push('brevity-refresh');
      }
      if (deferredCompact) {
        const anchorFile = statePath(sid, 'anchor');
        if (fs.existsSync(anchorFile)) {
          parts.push(fs.readFileSync(anchorFile, 'utf8'));
          fired.push('anchor');
        }
      }
      const note = st.note;
      delete st.note;
      if (note) {
        parts.push(note);
        fired.push('failure-note');
      }
    }

    const idsMax = st.ids_max ?? {};
    if (arm !== ARM_WRITEUP && !breakout && idsVerified && Object.keys(idsMax).length > 0) {
      const nxt = [...LETTERS].filter((L) => L in idsMax).map((L) => `${L}${idsMax[L]! + 1}`).join(', ');
      parts.push(`Section IDs already used in this thread; continue from: ${nxt}.`);
      fired.push('next-ids');
    }
    save(sid, st);
  });

  if (synthetic) {
    log(harness, sid, 'prompt', [], { arm, synthetic: true, blocked_on_user: blockedNow });
    return harness === 'omp' ? { suppressed: true } : {};
  }
  if (fired.length > 0) log(harness, sid, 'prompt', fired, { arm });
  return parts.length > 0 ? { context: parts.join('\n\n') } : {};
}

function updateRollingTurn(st: SessionState, h: HookPayload): void {
  const curTurn = Math.trunc(Number(st.turn ?? 0));
  if (!st.rolling_turn || st.rolling_turn.turn !== curTurn) {
    st.rolling_turn = {
      turn: curTurn,
      tool_calls: 0,
      tool_errors: 0,
      write_counts: {},
      failed_files: {},
      last_written: [],
    };
  }
  const rt = st.rolling_turn;
  rt.tool_calls += 1;
  const isErr = Boolean(h.error || h.is_error);
  if (isErr) rt.tool_errors += 1;

  const toolName = typeof h.tool_name === 'string' ? h.tool_name : '';
  const touched = toolName ? tf.extractFilesTouched(toolName, h.tool_input) : [];
  if (touched.length > 0) {
    for (const p of touched) {
      rt.write_counts[p] = (rt.write_counts[p] ?? 0) + 1;
      rt.last_written = [...rt.last_written.filter((x) => x !== p), p].slice(-4);
      if (isErr) rt.failed_files[p] = (rt.failed_files[p] ?? 0) + 1;
    }
  } else if (isErr && rt.last_written.length > 0) {
    const errText = typeof h.error === 'string' ? h.error : '';
    const matched = Object.keys(rt.write_counts).filter((p) => errText && (errText.includes(p) || errText.includes(path.basename(p))));
    const targets = matched.length > 0 ? matched : rt.last_written;
    for (const p of targets) {
      rt.failed_files[p] = (rt.failed_files[p] ?? 0) + 1;
    }
  }
}

function mergeRollingFocusedReview(f: tf.TurnFacts, rolling?: RollingTurnState | null): void {
  if (!rolling) return;
  if ((f.focused_review_candidates?.length ?? 0) > 0) return;
  const files = f.files_touched.length > 0 ? f.files_touched : Object.keys(rolling.write_counts);
  if (files.length === 0) return;
  const cands = tf.computeFocusedReviewCandidates(files, rolling.write_counts, rolling.failed_files);
  if (cands.length > 0) {
    f.focused_review_candidates = cands;
  }
}

export function toolDone(h: HookPayload, harness: string): HookResult {
  const sid = h.session_id;
  const tp = h.transcript_path;
  let out: HookResult = {};
  let fired: string | null = null;
  let arm = ARM_RECALL;

  withSessionLock(sid, () => {
    const st = load(sid);
    arm = ensureArm(st, sid, harness);
    st.tools = (st.tools ?? 0) + 1;
    updateRollingTurn(st, h);
    if (arm === ARM_WRITEUP || isBlockedActive(st) || st.synthetic_turn || st.breakout_shaping) {
      save(sid, st);
      return;
    }
    const isWrite = h.tool_name != null && WRITE_TOOLS.has(h.tool_name);
    if (st.detailed_refs && st.detailed_refs.length > 0 && !isWrite) {
      save(sid, st);
      return;
    }
    const substantial = st.tools >= SUBSTANTIAL_TOOLS || isWrite;
    if (substantial && !st.injected) {
      st.injected = true;
      const alreadyDelivered = Boolean(st.completion_rules_delivered) || st.last_full != null;
      if (!alreadyDelivered) {
        reconcileTranscriptIds(harness, tp, st);
        st.completion_rules_delivered = true;
        st.last_full = st.turn ?? 0;
        const skel = completionSkeleton(st);
        out = { context: `${rule('completion')}\n\n${rule('decisions')}\n\n${skel}` };
        fired = 'completion-rules-full';
      }
      if (normalizeHarness(harness) === 'antigravity' && out.context) {
        st.pending_context = out.context;
      }
    }
    save(sid, st);
  });

  if (fired) log(harness, sid, 'tool_done', [fired], { arm });
  return out;
}

export function preTool(h: HookPayload, harness: string): HookResult {
  const sid = h.session_id;
  const name = h.tool_name || '';
  const inp = (h.tool_input && typeof h.tool_input === 'object' ? h.tool_input : {}) as Record<string, unknown>;
  const st = load(sid);
  let logArm: string | null;
  if (runtime.kind === 'interactive') {
    const arm = assignArm(sid, harness, st.arm);
    if (arm === ARM_WRITEUP) return {};
    logArm = arm;
  } else {
    if (st.arm === ARM_WRITEUP) return {};
    logArm = null;
  }

  let cmd: unknown = inp.command;
  if (cmd === undefined || cmd === null) cmd = inp.CommandLine;
  if (Array.isArray(cmd)) cmd = cmd.map(String).join(' ');
  if (typeof cmd === 'string' && tf.bypassIn(cmd)) {
    const approved = BYPASS_APPROVAL.test(st.prompt || '');
    const extra: Record<string, unknown> = { approved };
    if (logArm !== null) extra.arm = logArm;
    log(harness, sid, 'pre_tool', ['bypass-gate'], extra);
    if (!approved) {
      return {
        decision: 'ask',
        reason:
          'This command bypasses git hooks or signing. The user must approve it; ' +
          'ask them in your reply and name the hook that failed.',
      };
    }
  }
  if (name === 'AskUserQuestion' || name === 'ask_question') {
    const questions = Array.isArray(inp.questions) ? inp.questions : [];
    for (const q of questions) {
      if (!q || typeof q !== 'object' || Array.isArray(q)) continue;
      const qObj = q as Record<string, unknown>;
      if (qObj.multiSelect || qObj.is_multi_select) continue;
      const opts = Array.isArray(qObj.options) ? qObj.options : [];
      const rec = opts.filter((o) => {
        const label = o && typeof o === 'object' ? String((o as Record<string, unknown>).label ?? '') : String(o ?? '');
        return label.includes('(Recommended)');
      });
      if (rec.length !== 1) {
        const header = String(qObj.header || qObj.question || '');
        const extra: Record<string, unknown> = logArm !== null ? { arm: logArm } : {};
        log(harness, sid, 'pre_tool', ['question-check'], extra);
        return {
          decision: 'deny',
          reason:
            `Question "${header}" needs exactly one option marked "(Recommended)" (found ${rec.length}). ` +
            'Put it first, explain the scenario in the question text, and ask again.\n\n' +
            rule('decisions'),
        };
      }
    }
  }
  return {};
}

function reconcileStopIdsAndReplies(
  harness: string,
  tp: string | null | undefined,
  st: SessionState,
  priorEvents: tf.TranscriptEvent[],
  turnStart: number | null,
  recovered: boolean,
  textEvents: Array<Extract<tf.TranscriptEvent, ['text', ...unknown[]]>>,
  reply: string,
  recordReused: boolean,
): {
  turnReplies: string[];
  combined: string;
  definedIds: string[];
  reused: string[];
  spanStart: number | null;
  safeEnd: number | null;
  offsetId: [number, number] | null;
} {
  let priorVerified = true;
  if (tp && !recovered && turnStart !== null) {
    priorVerified = reconcileTranscriptIds(harness, tp, st, turnStart);
  }
  for (const ev of priorEvents) {
    if (ev[0] === 'text') scanItemDefs(ev[1], st, false);
  }

  const turnReplies = textEvents.map((e) => e[1]).filter((t) => Boolean(t && t.trim()));
  if (reply && reply.trim() && (turnReplies.length === 0 || reply.trim() !== turnReplies[turnReplies.length - 1]!.trim())) {
    turnReplies.push(reply);
  }

  const allowedExistingRefs = new Set<string>(st.detailed_refs ?? []);
  const definedIds: string[] = [];
  const reused: string[] = [];
  for (const txt of turnReplies) {
    const [d, r] = scanItemDefs(txt, st, recordReused, allowedExistingRefs);
    for (const k of d) if (!definedIds.includes(k)) definedIds.push(k);
    for (const k of r) if (!reused.includes(k)) reused.push(k);
  }

  let spanStart: number | null = null;
  let safeEnd: number | null = null;
  let offsetId: [number, number] | null = null;
  if (tp) {
    const meta = fileMeta(tp);
    if (meta !== null) {
      const [dev, ino, size] = meta;
      offsetId = [dev, ino];
      spanStart = !recovered && turnStart !== null ? turnStart : 0;
      let sawIncomplete = false;
      try {
        const scanned = tf.scanLinesWithOffsets(tp, spanStart);
        safeEnd = scanned.safeNextOffset;
        sawIncomplete = scanned.sawIncomplete;
      } catch {
        safeEnd = spanStart;
        sawIncomplete = true;
      }
      st.ids_scan_offset = safeEnd;
      st.ids_scan_id = offsetId;
      const emptyWithPrior = size === 0 && Object.keys(st.ids_max ?? {}).length > 0;
      st.ids_verified = Boolean(priorVerified && !recovered && !sawIncomplete && !emptyWithPrior);
    } else {
      st.ids_verified = false;
    }
  } else {
    st.ids_verified = true;
  }

  const combined = turnReplies.length > 0 ? turnReplies.join('\n\n') : reply || '';
  return { turnReplies, combined, definedIds, reused, spanStart, safeEnd, offsetId };
}

function advanceStopBoundary(
  st: SessionState,
  tp: string | null | undefined,
  safeEnd: number | null,
  offsetId: [number, number] | null,
): void {
  if (tp && safeEnd !== null && offsetId !== null) {
    st.offset = safeEnd;
    st.offset_id = offsetId;
    st.transcript_path = tp;
  } else if (tp) {
    setOffset(st, tp);
  }
}

function updateBlockedOnUser(st: SessionState, reply: string, stopTs: string, wasBlocked: boolean): boolean {
  const info = detectBlockedOnUser(reply, wasBlocked);
  if (info) {
    const prev = st.blocked_on_user && typeof st.blocked_on_user === 'object' ? st.blocked_on_user : undefined;
    st.blocked_on_user = {
      active: true,
      since: prev?.active && prev.since ? prev.since : stopTs,
      last_seen: stopTs,
      summary: info.summary,
      waiting_on: info.waiting_on,
    };
    return true;
  }
  return wasBlocked;
}

function formatTsHint(ts: tf.TimestampVal | undefined, fallback: string): string {
  if (typeof ts === 'string' && ts) return ts;
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    const d = new Date(ts);
    if (!Number.isNaN(d.getTime())) return d.toISOString().replace(/\.\d{3}Z$/, '+00:00');
  }
  return fallback;
}

function stopArmRecall(h: HookPayload, harness: string, sid: string | null | undefined, tp: string | null | undefined): HookResult {
  const stopTs = ledger.utcNowIso();
  let earlyReturn = false;
  let earlyBlocked = false;
  let logArm = ARM_RECALL;
  let logTurn = 0;
  let logRSha = '';
  let logTimestampHint = stopTs;
  let logSpanStart: number | null = null;
  let logSafeEnd: number | null = null;
  let logOffsetId: [number, number] | null = null;
  let logF: tf.TurnFacts | null = null;
  let logIssues: string[] = [];
  let logSubstantial = false;
  let logBlockedNow = false;
  let userLines: string[] = [];

  withSessionLock(sid, () => {
    const st = load(sid);
    logArm = ensureArm(st, sid, harness);
    const wasBlocked = isBlockedActive(st);
    const isSynthetic = Boolean(st.synthetic_turn);
    const turnInjected = Boolean(st.injected);
    const { events, priorEvents, turnStart, recovered } = loadTurnEventsWithBoundary(harness, tp, st);
    const f = tf.facts(events, harness === 'claude' ? tp : null);
    mergeRollingFocusedReview(f, st.rolling_turn);
    logF = f;
    const textEvents = events.filter((e): e is Extract<tf.TranscriptEvent, ['text', ...unknown[]]> => e[0] === 'text');
    const reply = h.last_assistant_message || (textEvents.length > 0 ? textEvents[textEvents.length - 1]![1] : '');
    logTimestampHint = formatTsHint(textEvents.length > 0 ? textEvents[textEvents.length - 1]![2] : undefined, stopTs);
    logTurn = Math.trunc(Number(st.turn ?? 0));
    logRSha = writeup.replySha(reply);

    const detailedFocusTurn = Boolean((st.detailed_refs && st.detailed_refs.length > 0) || st.breakout_shaping);
    const rec = reconcileStopIdsAndReplies(harness, tp, st, priorEvents, turnStart, recovered, textEvents, reply, true);
    logSpanStart = rec.spanStart;
    logSafeEnd = rec.safeEnd;
    logOffsetId = rec.offsetId;

    const uDenials = f.denials.length > 0 ? unreportedDenials(f.denials, rec.combined, st) : [];
    recordBlockerItems(st, rec.definedIds, f.denials);
    const blockedNow = updateBlockedOnUser(st, reply, stopTs, wasBlocked);
    logBlockedNow = blockedNow;

    advanceStopBoundary(st, tp, rec.safeEnd, rec.offsetId);
    st.tools = 0;
    delete st.rolling_turn;
    delete st.detailed_refs;
    delete st.breakout_shaping;
    st.injected = false;
    st.synthetic_turn = false;
    st.turn_has_human_prompt = false;
    st.last_stop = {
      turn: logTurn,
      start_offset: rec.spanStart,
      end_offset: rec.safeEnd,
      offset_id: rec.offsetId,
      reply_sha: logRSha,
      ts: Date.now() / 1000,
    };

    const missingRemote = f.remote_commands.length > 0 ? unreportedRemoteCommands(f.remote_commands, rec.combined) : [];
    const unreportedBypass = f.bypasses.length > 0 && !MENTIONS_BYPASS.test(rec.combined);
    const hasUnreportedFactual = uDenials.length > 0 || missingRemote.length > 0 || unreportedBypass;

    if ((blockedNow && !hasUnreportedFactual) || isSynthetic) {
      if (normalizeHarness(harness) === 'antigravity') {
        st.agy_last_stop = { turn: logTurn, reply_sha: logRSha, arm: logArm };
      }
      const ledgerRec = ledger.buildLedger(harness, sid, st, f, logArm, rec.definedIds, stopTs);
      ledger.appendLedger(runtime.stateDir, sid, ledgerRec);
      save(sid, st);
      earlyReturn = true;
      earlyBlocked = blockedNow;
      return;
    }

    const issues: string[] = [];
    const allHookAndPolicyBlocks = [...f.denials, ...(f.verification_pushbacks ?? [])];
    if (f.denials.length > 0 && uDenials.length > 0) {
      const uKinds = [...new Set(uDenials.map((d) => d.blocker))].sort();
      issues.push(`${uDenials.length} blocked action(s) not reported (blocked by: ${uKinds.join(', ')})`);
    }
    if (allHookAndPolicyBlocks.length > 0) {
      const local = [...new Set(allHookAndPolicyBlocks.map((d) => d.blocker))].filter((k) => k !== 'the user').sort();
      if (local.length > 0 && REMOTE_BLAME.test(rec.combined)) {
        issues.push(`reply blames GitHub, but the block came from: ${local.join(', ')}`);
      }
    }
    if (unreportedBypass) {
      issues.push(`${f.bypasses.length} hook bypass(es) not reported`);
    }
    if (f.high_error_workers.length > 0 && !/error/i.test(rec.combined)) {
      issues.push(`${f.high_error_workers.length} high-error subagent(s) not reported`);
    }
    if (missingRemote.length > 0) {
      const cmds = [...new Set(missingRemote)].sort().join(', ');
      issues.push(`${missingRemote.length} remote action(s) not reported (${cmds})`);
    }

    const proseReply = stripFencedCode(reply);
    const excludedReply =
      EXCLUDED_SKILLS.test(st.prompt || '')
      || detailedFocusTurn
      || NO_CHANGE_REPLY.test(reply)
      || isInterimOrBlockedReply(reply)
      || isGitOnlyTurn(events);
    const substantial = turnInjected || f.tool_calls >= SUBSTANTIAL_TOOLS;
    logSubstantial = substantial;
    if (substantial && !excludedReply && proseReply.trim().length >= 800 && !ACTIVITY_SUMMARY_HDR.test(rec.combined)) {
      issues.push('substantial reply has no Activity Summary (ignore if a skill template governs it)');
    }
    if (hasUnopenableLocalUri(reply)) {
      issues.push('reply cites a local:// path the user cannot open');
    }
    if (EPHEMERAL_TMP_LINK_RE.test(proseReply)) {
      issues.push('reply links an ephemeral /tmp path instead of a durable path or inline summary');
    }
    if (rec.reused.length > 0) {
      issues.push(`reused IDs for new items: ${rec.reused.slice(0, 6).join(', ')}; continue numbering instead`);
    }

    logIssues = issues;
    const ledgerRec = ledger.buildLedger(harness, sid, st, f, logArm, rec.definedIds, stopTs);
    ledger.appendLedger(runtime.stateDir, sid, ledgerRec);

    const lines: string[] = [];
    if (tf.heavy(f)) lines.push(tf.telemetryLine(f));
    if (issues.length > 0) {
      lines.push('Response-shaping check: ' + issues.join('; '));
      const detail = f.denials
        .slice(0, 5)
        .map((d) => `- ${d.blocker} blocked ${d.tool}: ${d.text.slice(0, 160)}`)
        .join('\n');
      st.note =
        'Response-shaping check on your previous reply (computed from the tool log, not shown to you then):\n' +
        issues.map((i) => `- ${i}`).join('\n') +
        (detail ? `\n${detail}` : '') +
        '\nIn your next reply, correct these briefly; report blocks and bypasses under a Failures section, naming the actual blocker.';
    }
    if (normalizeHarness(harness) === 'antigravity') {
      st.agy_last_stop = { turn: logTurn, reply_sha: logRSha, arm: logArm };
    }
    save(sid, st);
    userLines = lines;
  });

  const f = logF!;
  if (earlyReturn) {
    log(harness, sid, 'stop', [earlyBlocked ? 'blocked-on-user' : 'synthetic-suppressed'], {
      arm: logArm,
      turn: logTurn,
      reply_sha256: logRSha,
      stop_ts: stopTs,
      timestamp_hint: logTimestampHint,
      start_offset: logSpanStart,
      end_offset: logSafeEnd,
      offset_id: logOffsetId,
      ledger_recorded: true,
      issues: [],
      substantial: false,
      blocked_on_user: earlyBlocked,
      tool_calls: f.tool_calls,
      tool_errors: f.tool_errors,
      denials: f.denials.length,
      verification_pushbacks: (f.verification_pushbacks ?? []).length,
      bypasses: f.bypasses.length,
      remote_commands: f.remote_commands.length,
    });
    return {};
  }

  log(
    harness,
    sid,
    'stop',
    [...(tf.heavy(f) ? ['telemetry'] : []), ...(logIssues.length > 0 ? ['issues'] : [])],
    {
      arm: logArm,
      turn: logTurn,
      reply_sha256: logRSha,
      stop_ts: stopTs,
      timestamp_hint: logTimestampHint,
      start_offset: logSpanStart,
      end_offset: logSafeEnd,
      offset_id: logOffsetId,
      ledger_recorded: true,
      issues: logIssues,
      substantial: Boolean(logSubstantial),
      blocked_on_user: logBlockedNow,
      tool_calls: f.tool_calls,
      tool_errors: f.tool_errors,
      denials: f.denials.length,
      verification_pushbacks: (f.verification_pushbacks ?? []).length,
      bypasses: f.bypasses.length,
      remote_commands: f.remote_commands.length,
    },
  );
  return userLines.length > 0 ? { user_message: userLines.join('\n') } : {};
}

function isDuplicateConsumedStop(st: SessionState, tp: string | null | undefined, suppliedReply: string): boolean {
  const last = st.last_stop;
  if (!tp || !last || typeof last !== 'object') return false;
  const meta = fileMeta(tp);
  if (meta === null) return false;
  const [dev, ino, size] = meta;
  if (!last.offset_id || last.offset_id[0] !== dev || last.offset_id[1] !== ino) return false;
  if (typeof last.end_offset !== 'number' || last.end_offset !== size) return false;
  if (!suppliedReply) return true;
  return writeup.replySha(suppliedReply) === last.reply_sha;
}

async function stopArmWriteup(
  h: HookPayload,
  harness: string,
  sid: string | null | undefined,
  tp: string | null | undefined,
): Promise<HookResult> {
  const normHarness = normalizeHarness(harness);
  const budgetS = Object.hasOwn(STOP_BUDGET_S, normHarness) ? STOP_BUDGET_S[normHarness]! : 55.0;
  const deadlineMonoMs = performance.now() + budgetS * 1000;
  const stopTs = ledger.utcNowIso();
  const nowS = Date.now() / 1000;
  const ttlS = budgetS + 30.0;

  let dedupSkipped = false;
  let dedupLogExtra: Record<string, unknown> = {};
  let arm = ARM_WRITEUP;
  let turnNum = 0;
  let rSha = '';
  let timestampHint = stopTs;
  let spanStart: number | null = null;
  let safeEnd: number | null = null;
  let offsetId: [number, number] | null = null;
  let dedupKey = '';
  let userPrompt = '';
  let reply = '';
  let blockedNow = false;
  let isSynthetic = false;
  let excludedReply = false;
  let snapshotIdsMax: Record<string, number> = {};
  let nextIds: Record<string, number> = {};
  let priorBlockers: ledger.PriorBlocker[] = [];
  let ledgerRec!: ledger.LedgerRecord;
  let traceExcerpt = '';
  let f!: tf.TurnFacts;

  withSessionLock(sid, () => {
    const st = load(sid);
    arm = ensureArm(st, sid, harness);
    const wasBlocked = isBlockedActive(st);
    isSynthetic = Boolean(st.synthetic_turn);
    turnNum = Math.trunc(Number(st.turn ?? 0));
    const suppliedReply = h.last_assistant_message || '';

    if (isDuplicateConsumedStop(st, tp, suppliedReply)) {
      const last = st.last_stop;
      save(sid, st);
      dedupSkipped = true;
      dedupLogExtra = {
        arm,
        turn: turnNum,
        reply_sha256: last?.reply_sha || writeup.replySha(suppliedReply),
        stop_ts: stopTs,
        timestamp_hint: stopTs,
        start_offset: last?.start_offset ?? null,
        end_offset: last?.end_offset ?? null,
        offset_id: last?.offset_id ?? null,
        ledger_recorded: false,
        dedup_skipped: true,
      };
      return;
    }

    const loaded = loadTurnEventsWithBoundary(harness, tp, st);
    f = tf.facts(loaded.events, harness === 'claude' ? tp : null);
    mergeRollingFocusedReview(f, st.rolling_turn);
    const textEvents = loaded.events.filter(
      (e): e is Extract<tf.TranscriptEvent, ['text', ...unknown[]]> => e[0] === 'text',
    );
    reply = suppliedReply || (textEvents.length > 0 ? textEvents[textEvents.length - 1]![1] : '');
    timestampHint = formatTsHint(textEvents.length > 0 ? textEvents[textEvents.length - 1]![2] : undefined, stopTs);
    userPrompt = st.prompt || '';
    rSha = writeup.replySha(reply);

    const meta = tp ? fileMeta(tp) : null;
    dedupKey = meta !== null ? `${turnNum}:${meta[0]}:${meta[1]}:${meta[2]}:${rSha}` : `${turnNum}:nofile:${rSha}`;

    if (!claimStopSlot(st, dedupKey, nowS, ttlS)) {
      save(sid, st);
      dedupSkipped = true;
      dedupLogExtra = {
        arm,
        turn: turnNum,
        reply_sha256: rSha,
        stop_ts: stopTs,
        timestamp_hint: timestampHint,
        ledger_recorded: false,
        dedup_skipped: true,
      };
      return;
    }

    const rec = reconcileStopIdsAndReplies(
      harness,
      tp,
      st,
      loaded.priorEvents,
      loaded.turnStart,
      loaded.recovered,
      textEvents,
      reply,
      false,
    );
    spanStart = rec.spanStart;
    safeEnd = rec.safeEnd;
    offsetId = rec.offsetId;
    priorBlockers = f.denials.length > 0 ? matchingPriorBlockers(f.denials, st) : [];
    recordBlockerItems(st, rec.definedIds, f.denials);
    blockedNow = updateBlockedOnUser(st, reply, stopTs, wasBlocked);
    excludedReply =
      blockedNow
      || isSynthetic
      || EXCLUDED_SKILLS.test(userPrompt)
      || NO_CHANGE_REPLY.test(reply)
      || isInterimOrBlockedReply(reply)
      || isGitOnlyTurn(loaded.events);
    snapshotIdsMax = { ...(st.ids_max ?? {}) };
    nextIds = ledger.nextIdsMap(snapshotIdsMax);
    ledgerRec = ledger.buildLedger(harness, sid, st, f, arm, rec.definedIds, stopTs);
    if (priorBlockers.length > 0) ledgerRec.prior_blockers = priorBlockers;
    ledger.appendLedger(runtime.stateDir, sid, ledgerRec);
    traceExcerpt = ledger.buildTraceExcerpt(loaded.events);
    advanceStopBoundary(st, tp, safeEnd, offsetId);
    st.tools = 0;
    delete st.rolling_turn;
    st.injected = false;
    st.synthetic_turn = false;
    st.turn_has_human_prompt = false;
    st.last_stop = {
      turn: turnNum,
      start_offset: spanStart,
      end_offset: safeEnd,
      offset_id: offsetId,
      reply_sha: rSha,
      ts: nowS,
    };
    save(sid, st);
  });

  if (dedupSkipped) {
    log(harness, sid, 'stop', ['dedup-skipped'], dedupLogExtra);
    return {};
  }

  let jevRes: jt.JevTagResult | null = null;
  let wuRes: writeup.SynthesizeResult | null = null;
  let summaryMd = '';
  let fallbackUsed = false;
  let deterministicRoutineUsed = false;
  const resolvedSum = config.resolveSummarizer({ harness, stateDir: runtime.stateDir });
  const fired: string[] = ['ledger'];

  try {
    if (blockedNow || isSynthetic) {
      fired.push(blockedNow ? 'blocked-on-user' : 'synthetic-suppressed');
    } else if (excludedReply) {
      fired.push('excluded');
    } else {
      jevRes = await runtime.tagTurn({
        harness,
        sid,
        turn: turnNum,
        userRequest: userPrompt,
        agentReply: reply,
        ledgerRec,
        traceExcerpt,
        stateDir: runtime.stateDir,
        deadlineMonotonicMs: deadlineMonoMs,
      });
      if (jevRes.skipped) {
        fired.push('jev-skipped');
      } else if (jevRes.ok || jevRes.error === 'missing-api-key') {
        const activeTags = jevRes.ok ? (jevRes.active_tags || []) : [];
        const localSubstantial =
          !jevRes.ok
          && (
            f.tool_calls >= SUBSTANTIAL_TOOLS
            || f.files_touched.length > 0
            || f.checks_run.length > 0
            || ledger.hasMaterialFacts(ledgerRec)
          );
        fired.push(jevRes.ok ? 'jev' : 'jev-missing-key-fallback');
        if (activeTags.includes('substantial-turn') || localSubstantial) {
          const skipLlm =
            resolvedSum.backend === 'deterministic'
            || !ledger.needsLlmSynthesis({
              activeJevTags: activeTags,
              agentReply: reply,
              ledgerRec,
              deterministicRoutine: resolvedSum.deterministicRoutine,
            });
          if (skipLlm) {
            summaryMd = ledger.renderDeterministicSummary(ledgerRec, priorBlockers);
            deterministicRoutineUsed = true;
            fired.push('writeup-deterministic');
          } else {
            wuRes = await runtime.synthesize({
              userRequest: userPrompt,
              agentReply: reply,
              ledgerRec,
              activeJevTags: activeTags,
              nextIds,
              harness,
              stateDir: runtime.stateDir,
              deadlineMonotonicMs: deadlineMonoMs,
              priorBlockers,
            });
            if (wuRes.ok && wuRes.markdown) {
              summaryMd = wuRes.markdown;
              fired.push('writeup');
            } else if (ledger.hasMaterialFacts(ledgerRec)) {
              summaryMd = ledger.renderDeterministicSummary(ledgerRec, priorBlockers);
              fallbackUsed = true;
              fired.push('writeup-fallback');
            } else {
              fired.push('writeup-failed');
            }
          }
        }
      } else {
        fired.push('jev-failed');
        if (ledger.hasMaterialFacts(ledgerRec)) {
          summaryMd = ledger.renderDeterministicSummary(ledgerRec, priorBlockers);
          fallbackUsed = true;
          fired.push('writeup-fallback');
        }
      }
    }
  } catch {
    fired.push('stop-error');
    if (!summaryMd && ledger.hasMaterialFacts(ledgerRec)) {
      summaryMd = ledger.renderDeterministicSummary(ledgerRec, priorBlockers);
      fallbackUsed = true;
      fired.push('writeup-fallback');
    }
  }

  const jevAttempted = Boolean(jevRes && !jevRes.skipped);
  const modelAttempted = Boolean(wuRes?.attempted);
  const modelOk = Boolean(wuRes?.ok);
  const modelError = wuRes?.error ?? null;
  const shouldRecordWu = Boolean(summaryMd) || modelAttempted || (jevAttempted && !jevRes?.ok);

  withSessionLock(sid, () => {
    const st = load(sid);
    if (summaryMd) {
      const [rebasedMd, committedWuIds] = commitWriteupIds(summaryMd, st, snapshotIdsMax);
      summaryMd = rebasedMd;
      if (committedWuIds.length > 0 && f.denials.length > 0) {
        recordBlockerItems(st, committedWuIds, f.denials);
      }
    }
    finishStopSlot(st, dedupKey, Date.now() / 1000);
    if (normalizeHarness(harness) === 'antigravity') {
      st.agy_last_stop = { turn: turnNum, reply_sha: rSha, arm };
    }
    save(sid, st);
    if (shouldRecordWu) {
      const wuRecord = writeup.buildWriteupRecord({
        harness,
        sid,
        turn: turnNum,
        timestampHint,
        agentReply: reply,
        writeupMarkdown: summaryMd,
        jevMs: jevRes?.jev_ms ?? null,
        writeupMs: wuRes?.writeup_ms ?? null,
        writeupTokens: wuRes?.writeup_tokens ?? null,
        model: wuRes?.model
          || (deterministicRoutineUsed
            ? 'deterministic-routine'
            : fallbackUsed
              ? 'deterministic-ledger'
              : resolvedSum.model || writeup.writeupModel()),
        fallbackUsed,
        jevScores: jevRes?.scores,
        activeJevTags: jevRes?.active_tags,
        arm,
        stopTs,
        modelAttempted,
        modelOk,
        modelError,
        jevOk: jevRes?.ok ?? null,
        jevError: jevRes?.error ?? null,
        rendered: Boolean(summaryMd),
      });
      writeup.appendWriteup(runtime.stateDir, sid, wuRecord);
    }
  });

  const substantial = Boolean(summaryMd) || Boolean(jevRes?.ok && (jevRes.active_tags || []).includes('substantial-turn'));
  log(harness, sid, 'stop', fired, {
    arm,
    turn: turnNum,
    reply_sha256: rSha,
    stop_ts: stopTs,
    timestamp_hint: timestampHint,
    start_offset: spanStart,
    end_offset: safeEnd,
    offset_id: offsetId,
    ledger_recorded: true,
    substantial,
    blocked_on_user: blockedNow,
    tool_calls: f.tool_calls,
    tool_errors: f.tool_errors,
    denials: f.denials.length,
    verification_pushbacks: (f.verification_pushbacks ?? []).length,
    bypasses: f.bypasses.length,
    remote_commands: f.remote_commands.length,
    jev_attempted: jevAttempted,
    jev_ms: jevRes?.jev_ms ?? null,
    jev_ok: jevRes?.ok ?? null,
    jev_error: jevRes?.error ?? null,
    model_attempted: modelAttempted,
    model_ok: modelOk,
    model_error: modelError,
    writeup_ms: wuRes?.writeup_ms ?? null,
    writeup_tokens: wuRes?.writeup_tokens ?? null,
    summarizer_backend: wuRes?.backend ?? (deterministicRoutineUsed ? 'deterministic' : resolvedSum.backend),
    deterministic_routine: deterministicRoutineUsed,
    rendered: Boolean(summaryMd),
    fallback_used: fallbackUsed,
    has_writeup: Boolean(summaryMd),
  });

  if (summaryMd) return { user_message: summaryMd, summary_message: summaryMd, arm };
  return {};
}

export async function stop(h: HookPayload, harness: string): Promise<HookResult> {
  const sid = h.session_id;
  const tp = h.transcript_path;
  const st = load(sid);
  const arm = assignArm(sid, harness, st.arm);
  if (arm === ARM_WRITEUP) return stopArmWriteup(h, harness, sid, tp);
  return stopArmRecall(h, harness, sid, tp);
}

function gitOut(cwd: string, args: string[]): string {
  try {
    const proc = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 5000 });
    return (proc.stdout || '').trim();
  } catch {
    return '';
  }
}

export function preCompact(h: HookPayload, harness: string): HookResult {
  const sid = h.session_id;
  const tp = h.transcript_path;
  const cwd = h.cwd || process.cwd();
  const st = load(sid);
  const arm = assignArm(sid, harness, st.arm);
  const users: string[] = [];
  let lastText = '';
  const events = tp && fs.existsSync(tp) ? PARSER[harness]!(tp) : [];
  for (const e of events) {
    if (e[0] === 'user') users.push(e[1].slice(0, 500));
    else if (e[0] === 'text') lastText = e[1];
  }
  const denials = tf.facts(events).denials;
  const cleanLast = stripFencedCode(lastText);
  const openItems = cleanLast.includes('Still open')
    ? [...cleanLast.split('Still open').slice(1).join('Still open').matchAll(new RegExp(OPEN_ITEM.source, 'gm'))]
        .map((m) => m[1]!.replaceAll('**', '').trim())
    : [];
  const anchor: string[] = [
    '# State anchor saved before compaction (response-shaping plugin)',
    '',
    'Treat this as ground truth over the compaction summary.',
    'Do not merge, push, upgrade tools, or edit another repository unless a user message below approved it.',
    '',
    '## User messages in this session (oldest first, clipped)',
    ...users.slice(-30).map((u, i) => `[${i + 1}] ${u.replaceAll('\n', ' / ')}`),
    '',
    '## Git state',
    `cwd: ${cwd}`,
    `branch: ${gitOut(cwd, ['branch', '--show-current'])}`,
    'worktrees:',
    gitOut(cwd, ['worktree', 'list']) || '(none)',
    'uncommitted:',
    gitOut(cwd, ['status', '--short']).slice(0, 1500) || '(clean)',
  ];
  if (openItems.length > 0) {
    anchor.push(
      '',
      '## Still open in the last reply (reference only — do not re-list in replies unless asked or blocking this turn)',
      ...openItems.map((x) => `- ${x}`),
    );
  }
  if (denials.length > 0) {
    anchor.push('', '## Actions blocked earlier in this session', ...denials.slice(-10).map((d) => `- ${d.blocker} blocked ${d.tool}`));
  }
  const text = anchor.join('\n');
  atomicWrite(statePath(sid, 'anchor'), text);
  log(harness, sid, 'pre_compact', ['anchor-saved'], { users: users.length, arm });
  return { anchor: text };
}

export function preInvocation(h: HookPayload, harness: string): HookResult {
  const sid = h.session_id;
  const tp = h.transcript_path;
  const invNum = typeof h.invocationNum === 'number' ? h.invocationNum : null;
  const userInput = (h.prompt || '').slice(0, 2000);
  const parts: string[] = [];
  const fired: string[] = [];
  let arm = ARM_RECALL;
  let eventName = 'pre_invocation';

  withSessionLock(sid, () => {
    const st = load(sid);
    arm = ensureArm(st, sid, harness);
    const tstate: tf.AntigravityTranscriptState = tp
      ? tf.antigravityTranscriptState(tp, st.offset)
      : {
          last_user_step: null,
          last_planner_has_tools: null,
          last_assistant_text: '',
          compacted_since_offset: false,
          last_checkpoint_pos: null,
        };
    const checkpoint = tstate.last_checkpoint_pos;
    const compacted = Boolean(tstate.compacted_since_offset) && (checkpoint ?? null) !== (st.agy_seen_checkpoint ?? null);
    if (compacted) {
      st.agy_seen_checkpoint = checkpoint;
      st.last_full = null;
      st.completion_rules_delivered = false;
      st.injected = false;
    }
    const isNewTurn =
      (st.turn ?? 0) === 0
      || Boolean(st.agy_turn_finished)
      || (tstate.last_user_step !== null && tstate.last_user_step !== st.agy_last_user_step)
      || (invNum !== null && st.agy_last_inv_num != null && invNum <= st.agy_last_inv_num)
      || (tstate.last_user_step === null && Boolean(userInput) && userInput !== st.agy_last_prompt);

    if (isNewTurn) {
      if (isBlockedActive(st)) {
        st.blocked_on_user = {
          active: false,
          since: st.blocked_on_user?.since,
          cleared_at: ledger.utcNowIso(),
        };
      }
      st.synthetic_turn = false;
      st.turn_has_human_prompt = true;
      const idsVerified = reconcileTranscriptIds(harness, tp, st);
      st.turn = (st.turn ?? 0) + 1;
      st.prompt = userInput;
      st.tools = 0;
      delete st.rolling_turn;
      st.injected = false;
      delete st.pending_context;
      delete st.agy_last_stop;
      st.agy_turn_finished = false;
      st.agy_last_user_step = tstate.last_user_step;
      st.agy_last_inv_num = invNum;
      st.agy_last_prompt = userInput;
      setOffset(st, tp);

      const fresh = Boolean(st.turn_rules_fresh);
      delete st.turn_rules_fresh;
      const deferredTurn = Boolean(st.deferred_turn_rules);
      delete st.deferred_turn_rules;
      const deferredCompact = Boolean(st.deferred_compact_rules);
      delete st.deferred_compact_rules;

      const { detailedRefs, breakout } = applyPromptFocusAndRefs(userInput, st, parts, fired);
      const suppressBrevity = detailedRefs.length > 0 || breakout;
      const periodicRefresh = !suppressBrevity && st.turn > 1 && st.turn % BREVITY_REFRESH_INTERVAL === 0 && !fresh;
      if (arm === ARM_WRITEUP) {
        if (((st.turn === 1 || compacted) && !fresh) || deferredTurn || periodicRefresh) {
          parts.push(ARM_B_HINT);
          fired.push('arm-b-hint-refresh');
        }
        delete st.note;
      } else {
        if (!breakout && (((st.turn === 1 || compacted) && !fresh) || deferredTurn)) {
          parts.push(rule('turn'));
          fired.push('turn-rules-refresh');
        } else if (periodicRefresh) {
          parts.push(BREVITY_REMINDER);
          fired.push('brevity-refresh');
        }
        if (deferredCompact) {
          const anchorFile = statePath(sid, 'anchor');
          if (fs.existsSync(anchorFile)) {
            parts.push(fs.readFileSync(anchorFile, 'utf8'));
            fired.push('anchor');
          }
        }
        const note = st.note;
        delete st.note;
        if (note) {
          parts.push(note);
          fired.push('failure-note');
        }
      }
      const idsMax = st.ids_max ?? {};
      if (arm !== ARM_WRITEUP && !breakout && idsVerified && Object.keys(idsMax).length > 0) {
        const nxt = [...LETTERS].filter((L) => L in idsMax).map((L) => `${L}${idsMax[L]! + 1}`).join(', ');
        parts.push(`Section IDs already used in this thread; continue from: ${nxt}.`);
        fired.push('next-ids');
      }
      save(sid, st);
      eventName = 'prompt';
    } else {
      if (invNum !== null) st.agy_last_inv_num = invNum;
      if (compacted) {
        if (arm === ARM_WRITEUP) {
          parts.push(ARM_B_HINT);
          fired.push('arm-b-hint-refresh');
        } else {
          parts.push(rule('turn'));
          fired.push('turn-rules-refresh');
        }
      }
      const pending = st.pending_context;
      delete st.pending_context;
      if (pending) {
        parts.push(pending);
        fired.push('pending-context');
      }
      save(sid, st);
      eventName = 'pre_invocation';
    }
  });

  if (fired.length > 0) log(harness, sid, eventName, fired, { arm });
  return parts.length > 0 ? { context: parts.join('\n\n') } : {};
}

export async function postInvocation(h: HookPayload, harness: string): Promise<HookResult> {
  const tp = h.transcript_path;
  if (tp && !h.last_assistant_message) {
    const tstate = tf.antigravityTranscriptState(tp);
    if (tstate.last_planner_has_tools === true) return {};
  }
  return stop(h, harness);
}

export async function stopAntigravity(h: HookPayload, harness: string): Promise<HookResult> {
  const sid = h.session_id;
  const tp = h.transcript_path;
  const term = h.terminationReason || 'NO_TOOL_CALL';
  if (term !== 'NO_TOOL_CALL') {
    let arm = ARM_RECALL;
    withSessionLock(sid, () => {
      const st = load(sid);
      arm = ensureArm(st, sid, harness);
      st.agy_turn_finished = true;
      save(sid, st);
    });
    log(harness, sid, 'stop_gate', ['allow-non-normal'], { arm, termination_reason: term });
    return { decision: 'allow' };
  }

  const stPeek = load(sid);
  const turnNum = Math.trunc(Number(stPeek.turn ?? 0));
  const lastStop = stPeek.agy_last_stop;
  const replyText = h.last_assistant_message || (tp ? tf.antigravityTranscriptState(tp).last_assistant_text : '');
  const rSha = writeup.replySha(replyText);
  if (!lastStop || lastStop.turn !== turnNum || lastStop.reply_sha !== rSha) {
    await stop(h, harness);
  }

  withSessionLock(sid, () => {
    const st = load(sid);
    ensureArm(st, sid, harness);
    st.agy_turn_finished = true;
    save(sid, st);
  });

  return { decision: 'allow' };
}

export const EVENTS: Record<string, (h: HookPayload, harness: string) => HookResult | Promise<HookResult>> = {
  session_start: sessionStart,
  prompt,
  pre_invocation: preInvocation,
  post_invocation: postInvocation,
  tool_done: toolDone,
  pre_tool: preTool,
  stop,
  stop_antigravity: stopAntigravity,
  pre_compact: preCompact,
};
