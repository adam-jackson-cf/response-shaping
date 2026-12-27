/**
 * Universal deterministic turn ledger for response-shaping (both A/B arms).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as tf from './turn_facts.ts';

export const SCHEMA_VERSION = 1;
export const LETTERS = 'KDCSEAFR';

export interface PriorBlocker {
  id: string;
  blocker: string;
  text: string;
}

export interface LedgerRecord {
  schema_version: number;
  ts: string;
  harness: string;
  session: string | null;
  turn: number;
  arm: string;
  duration_s: number | null;
  compacted: boolean;
  tools: {
    calls: number;
    errors: number;
    polls: number;
    error_samples: string[];
  };
  files_touched: string[];
  focused_review_candidates?: tf.FocusedReviewCandidate[];
  todos?: tf.TodoItemFact[];
  checks_run: tf.CheckRunFact[];
  denials: tf.DenialFact[];
  verification_pushbacks?: tf.DenialFact[];
  bypasses: string[];
  remote_actions: tf.RemoteActionFact[];
  subagents: {
    launched: number;
    high_error: tf.SubagentWorkerStat[];
  };
  ids: {
    defined: string[];
    next: Record<string, number>;
  };
  prior_blockers?: PriorBlocker[];
}

export function utcNowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

export function sanitizeSid(sid: string | null | undefined): string {
  return (sid || 'x').replace(/[^A-Za-z0-9_-]/g, '_');
}

export function ledgerPath(stateDir: string, sid: string | null | undefined): string {
  return path.join(stateDir, 'ledger', `${sanitizeSid(sid)}.jsonl`);
}

function summarizeToolInput(name: string, inp: unknown): string {
  if (tf.WRITE_TOOLS.has(name)) {
    const files = tf.extractFilesTouched(name, inp);
    if (files.length > 0) return files.slice(0, 4).join(', ');
  }
  const obj = tf.parseInputObj(inp);
  if (obj !== null) {
    for (const key of ['command', 'cmd', 'CommandLine']) {
      if (key in obj) {
        const cmd = tf.extractCommand(obj);
        if (cmd) return cmd.split(/\s+/).filter(Boolean).join(' ').slice(0, 140);
      }
    }
    for (const key of ['file_path', 'path', 'Path', 'pattern', 'query', 'url', 'description', 'prompt']) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) {
        return val.split(/\s+/).filter(Boolean).join(' ').slice(0, 140);
      }
    }
  }
  if (typeof inp === 'string' && inp.trim()) {
    return inp.split(/\s+/).filter(Boolean).join(' ').slice(0, 140);
  }
  return '';
}

export function buildTraceExcerpt(events: tf.TranscriptEvent[], maxChars = 2500): string {
  const outcomes = new Map<string, [boolean, string]>();
  for (const e of events) {
    if (e[0] === 'result') {
      const [, tid, isErr, text] = e;
      if (tid !== null) {
        outcomes.set(tid, [Boolean(isErr), (text || '').split(/\s+/).filter(Boolean).join(' ').slice(0, 100)]);
      }
    }
  }
  const lines: string[] = [];
  let idx = 0;
  for (const e of events) {
    if (e[0] === 'compact') {
      lines.push('[compacted mid-turn]');
      continue;
    }
    if (e[0] !== 'tool') continue;
    idx += 1;
    const [, name, inp, , tid] = e;
    const summary = summarizeToolInput(name, inp);
    let entry = `${idx}. ${name}${summary ? `: ${summary}` : ''}`;
    if (tid !== null && outcomes.has(tid)) {
      const [isErr, errText] = outcomes.get(tid)!;
      if (isErr) entry += errText ? ` -> ERROR: ${errText}` : ' -> ERROR';
      else entry += ' -> ok';
    }
    lines.push(entry);
  }
  const out = lines.join('\n');
  if (out.length <= maxChars) return out;
  return out.slice(0, maxChars - 15).trimEnd() + '\n... [clipped]';
}

export function nextIdsMap(idsMax?: Record<string, number> | null): Record<string, number> {
  const src = idsMax ?? {};
  const out: Record<string, number> = {};
  for (const letter of LETTERS) {
    out[letter] = Math.trunc(Number(src[letter] ?? 0)) + 1;
  }
  return out;
}

export interface LedgerStateInput {
  turn?: number;
  ids_max?: Record<string, number>;
}

export function buildLedger(
  harness: string,
  sid: string | null | undefined,
  st: LedgerStateInput | Record<string, unknown> | null | undefined,
  f: Partial<tf.TurnFacts>,
  arm: string,
  definedIds?: string[],
  ts?: string,
): LedgerRecord {
  const idsMax = ((st?.ids_max as Record<string, number> | undefined) ?? {});
  const rec: LedgerRecord = {
    schema_version: SCHEMA_VERSION,
    ts: ts || utcNowIso(),
    harness,
    session: sid ?? null,
    turn: Math.trunc(Number(st?.turn ?? 0)),
    arm,
    duration_s: f.duration_s ?? null,
    compacted: Boolean(f.compacted),
    tools: {
      calls: Math.trunc(Number(f.tool_calls ?? 0)),
      errors: Math.trunc(Number(f.tool_errors ?? 0)),
      polls: Math.trunc(Number(f.polls ?? 0)),
      error_samples: [...(f.error_samples ?? [])].slice(0, 3),
    },
    files_touched: [...(f.files_touched ?? [])],
    checks_run: [...(f.checks_run ?? [])],
    denials: [...(f.denials ?? [])],
    bypasses: [...(f.bypasses ?? [])],
    remote_actions: [...(f.remote_actions ?? [])],
    subagents: {
      launched: Math.trunc(Number(f.subagent_launches ?? 0)),
      high_error: [...(f.high_error_workers ?? [])],
    },
    ids: {
      defined: [...(definedIds ?? [])],
      next: nextIdsMap(idsMax),
    },
  };
  if ((f.verification_pushbacks?.length ?? 0) > 0) {
    rec.verification_pushbacks = [...f.verification_pushbacks!];
  }
  if ((f.focused_review_candidates?.length ?? 0) > 0) {
    rec.focused_review_candidates = [...f.focused_review_candidates!];
  }
  if ((f.todos?.length ?? 0) > 0) {
    rec.todos = [...f.todos!];
  }
  return rec;
}

export function appendLedger(stateDir: string, sid: string | null | undefined, record: LedgerRecord): string {
  const p = ledgerPath(stateDir, sid);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.appendFileSync(p, JSON.stringify(record) + '\n', 'utf8');
  return p;
}

export function isHeavyLedger(ledgerRec: Partial<LedgerRecord>): boolean {
  const tools = ledgerRec.tools ?? { calls: 0, errors: 0, polls: 0, error_samples: [] };
  const subagents = ledgerRec.subagents ?? { launched: 0, high_error: [] };
  return (
    (ledgerRec.duration_s ?? 0) > 300
    || Math.trunc(Number(subagents.launched ?? 0)) >= 5
    || Math.trunc(Number(tools.calls ?? 0)) > 50
    || Math.trunc(Number(tools.polls ?? 0)) > 10
    || (subagents.high_error?.length ?? 0) > 0
  );
}

export function unresolvedFailedChecks(checks: tf.CheckRunFact[] | null | undefined): tf.CheckRunFact[] {
  const lastByCmd = new Map<string, tf.CheckRunFact>();
  for (const c of checks ?? []) {
    if (c && c.cmd) lastByCmd.set(c.cmd, c);
  }
  return [...lastByCmd.values()].filter((c) => c.passed === false);
}

function summarizeAreas(files: string[]): string {
  const areas = new Set<string>();
  for (const f of files) {
    const dir = path.dirname(f);
    if (!dir || dir === '.') areas.add('root');
    else areas.add(path.basename(dir) || dir);
  }
  const list = [...areas].sort();
  if (list.length <= 3) return list.join(', ');
  return `${list.slice(0, 3).join(', ')} (+${list.length - 3} more areas)`;
}

export const ROUTINE_REPLY_MAX_CHARS = 1800;
const SEMANTIC_SYNTHESIS_TAGS = new Set([
  'has-user-decision',
  'has-user-action',
  'has-scope-choice',
  'has-implication-or-gap',
]);

export function hasDeterministicCardContent(ledgerRec: Partial<LedgerRecord>): boolean {
  return Boolean(
    (ledgerRec.files_touched?.length ?? 0) > 0
    || (ledgerRec.checks_run?.length ?? 0) > 0
    || (ledgerRec.focused_review_candidates?.length ?? 0) > 0
    || (ledgerRec.todos?.length ?? 0) > 0
    || hasMaterialFacts(ledgerRec),
  );
}

export function hasOperationalFailure(ledgerRec: Partial<LedgerRecord>): boolean {
  const operationalDenials = (ledgerRec.denials ?? []).filter(
    (d) => !(d.blocker === 'a hook' && tf.isVerificationPushback(d.text)),
  );
  const failedRemotes = (ledgerRec.remote_actions ?? []).filter((r) => !r.succeeded);
  return Boolean(
    operationalDenials.length > 0
    || (ledgerRec.bypasses?.length ?? 0) > 0
    || unresolvedFailedChecks(ledgerRec.checks_run).length > 0
    || failedRemotes.length > 0
    || (ledgerRec.subagents?.high_error?.length ?? 0) > 0,
  );
}

export function needsLlmSynthesis(opts: {
  activeJevTags: string[];
  agentReply: string;
  ledgerRec: Partial<LedgerRecord>;
  deterministicRoutine?: boolean;
}): boolean {
  if (opts.deterministicRoutine === false) return true;
  if ((opts.activeJevTags ?? []).some((t) => SEMANTIC_SYNTHESIS_TAGS.has(t))) return true;
  if (hasOperationalFailure(opts.ledgerRec)) return true;
  if ((opts.agentReply || '').trim().length > ROUTINE_REPLY_MAX_CHARS) return true;
  if (!hasDeterministicCardContent(opts.ledgerRec)) return true;
  return false;
}

export function hasMaterialFacts(ledgerRec: Partial<LedgerRecord>): boolean {
  const operationalDenials = (ledgerRec.denials ?? []).filter(
    (d) => !(d.blocker === 'a hook' && tf.isVerificationPushback(d.text)),
  );
  const hasFailedCheck = unresolvedFailedChecks(ledgerRec.checks_run).length > 0;
  return Boolean(
    operationalDenials.length > 0
    || (ledgerRec.bypasses?.length ?? 0) > 0
    || (ledgerRec.remote_actions?.length ?? 0) > 0
    || hasFailedCheck
    || (ledgerRec.subagents?.high_error?.length ?? 0) > 0
    || isHeavyLedger(ledgerRec),
  );
}

export function renderDeterministicSummary(
  ledgerRec: Partial<LedgerRecord>,
  priorBlockers?: PriorBlocker[] | null,
): string {
  const tools = ledgerRec.tools ?? { calls: 0, errors: 0, polls: 0, error_samples: [] };
  const files = ledgerRec.files_touched ?? [];
  const checks = ledgerRec.checks_run ?? [];
  const denials = (ledgerRec.denials ?? []).filter(
    (d) => !(d.blocker === 'a hook' && tf.isVerificationPushback(d.text)),
  );
  const bypasses = ledgerRec.bypasses ?? [];
  const remotes = ledgerRec.remote_actions ?? [];
  const subagents = ledgerRec.subagents ?? { launched: 0, high_error: [] };
  const highErr = subagents.high_error ?? [];
  const nxt = ledgerRec.ids?.next ?? {};
  let nextE = Math.trunc(Number(nxt.E ?? 1));
  const verifiedPriors = priorBlockers !== undefined && priorBlockers !== null
    ? [...priorBlockers]
    : [...(ledgerRec.prior_blockers ?? [])];
  const priorByBlocker = new Map<string, PriorBlocker>();
  for (const pb of verifiedPriors) {
    if (pb && pb.id && pb.blocker) {
      const k = pb.blocker.toLowerCase();
      if (!priorByBlocker.has(k)) priorByBlocker.set(k, pb);
    }
  }

  const todos = ledgerRec.todos ?? [];
  const lines: string[] = ['### Activity Summary'];
  if (todos.length > 0) {
    for (const item of todos) {
      if (item.status === 'done') {
        lines.push(`- ✅ ${item.text}${item.planned ? '' : ' (unplanned)'}`);
      } else {
        const statusLabel = item.status === 'pending' ? 'not done' : item.status;
        lines.push(`- ⬜ ${item.text} (${statusLabel})`);
      }
    }
  } else if (files.length > 0) {
    lines.push(`- ✅ Modified ${files.length} file(s) across ${summarizeAreas(files)}.`);
  } else {
    lines.push(`- ✅ Tool activity: ${tools.calls ?? 0} call(s), ${tools.errors ?? 0} error(s).`);
  }

  if (checks.length > 0) {
    const passed = checks.filter((c) => c.passed === true);
    const failed = unresolvedFailedChecks(checks);
    const unknown = checks.filter((c) => c.passed === null || c.passed === undefined);
    if (passed.length > 0) lines.push(`- ✅ Checks: ${passed.length} passed (\`${passed[passed.length - 1]!.cmd}\`)`);
    if (failed.length > 0) lines.push(`- ⬜ Checks: ${failed.length} failed (\`${failed[failed.length - 1]!.cmd}\`)`);
    if (unknown.length > 0) lines.push(`- ⬜ Checks: ${unknown.length} unconfirmed (\`${unknown[unknown.length - 1]!.cmd}\`)`);
  }

  if (remotes.length > 0) {
    const okR = remotes.filter((r) => r.succeeded).map((r) => r.cmd);
    const badR = remotes.filter((r) => !r.succeeded).map((r) => r.cmd);
    if (okR.length > 0) lines.push('- ✅ Remote: ' + okR.map((c) => `\`${c}\``).join(', '));
    if (badR.length > 0) lines.push('- ⬜ Remote failed: ' + badR.map((c) => `\`${c}\``).join(', '));
  }

  if (isHeavyLedger(ledgerRec)) {
    const mins = Math.round(((ledgerRec.duration_s ?? 0) / 60) * 10) / 10;
    const tparts = [
      `Elapsed ${mins.toFixed(1)}m`,
      `tools ${tools.calls ?? 0} (${tools.errors ?? 0} errors)`,
      `polls ${tools.polls ?? 0}`,
      `subagents ${subagents.launched ?? 0}`,
    ];
    if (ledgerRec.compacted) tparts.push('compacted mid-turn');
    lines.push('- Run telemetry: ' + tparts.join(' | '));
  }

  const failureItems: string[] = [];
  if (denials.length > 0) {
    const byBlocker = new Map<string, tf.DenialFact[]>();
    for (const d of denials) {
      const key = d.blocker || 'unknown';
      const arr = byBlocker.get(key) ?? [];
      arr.push(d);
      byBlocker.set(key, arr);
    }
    for (const [blocker, items] of [...byBlocker.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const toolsList = [...new Set(items.map((i) => i.tool || '?'))].sort().join(', ');
      const prior = priorByBlocker.get(blocker.toLowerCase());
      if (prior) {
        const detail = (prior.text || blocker).replace(/\.+$/, '');
        failureItems.push(`- Still blocked by ${prior.id} (${detail}; ${items.length} attempt(s) on ${toolsList}).`);
      } else {
        failureItems.push(`- E${nextE}: ${items.length} action(s) blocked by ${blocker} (${toolsList}).`);
        nextE += 1;
      }
    }
  }
  if (bypasses.length > 0) {
    failureItems.push(`- E${nextE}: ${bypasses.length} git hook or signing bypass command(s) detected.`);
    nextE += 1;
  }
  if (highErr.length > 0) {
    const desc = highErr.slice(0, 3).map((w) => `${w.agent.slice(0, 8)} (${w.errors}/${w.tool_calls} errors)`).join(', ');
    failureItems.push(`- E${nextE}: ${highErr.length} high-error subagent worker(s): ${desc}.`);
    nextE += 1;
  }
  const failedChecks = unresolvedFailedChecks(checks);
  if (failedChecks.length > 0) {
    const cmds = failedChecks.slice(0, 3).map((c) => `\`${c.cmd}\``).join(', ');
    failureItems.push(`- E${nextE}: ${failedChecks.length} verification check(s) failed: ${cmds}.`);
    nextE += 1;
  }
  const failedRemotes = remotes.filter((r) => !r.succeeded);
  if (failedRemotes.length > 0) {
    const cmds = failedRemotes.slice(0, 3).map((r) => `\`${r.cmd}\``).join(', ');
    failureItems.push(`- E${nextE}: ${failedRemotes.length} remote action(s) failed: ${cmds}.`);
    nextE += 1;
  }

  if (failureItems.length > 0) {
    lines.push('', '### Failures', ...failureItems);
  }

  const focused = ledgerRec.focused_review_candidates ?? [];
  if (focused.length > 0) {
    let nextF = Math.trunc(Number(nxt.F ?? 1));
    const focusedLines: string[] = [];
    for (const cand of focused.slice(0, 3)) {
      const reason = cand.reasons?.length ? cand.reasons.join(', ') : `edited ${cand.edits} times`;
      focusedLines.push(`- F${nextF}: \`${cand.file}\` — ${reason}.`);
      nextF += 1;
    }
    lines.push('', '### Focused Review', ...focusedLines);
  }
  return lines.join('\n');
}
