/**
 * Regression and full session-pattern replay tests for the 2026-12-01 OMP agent-rails session bugs (1-8)
 * and Codex review findings (P1-1..P2-9).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as engine from '../core/engine.ts';
import * as jt from '../core/jev_tagger.ts';
import * as ledger from '../core/ledger.ts';
import * as writeup from '../core/writeup.ts';
import * as sampleCompletions from '../eval/sample_completions.ts';

const ROOT_DIR = path.resolve(import.meta.dir, '..');
const CORE_DIR = path.join(ROOT_DIR, 'core');
const EVAL_DIR = path.join(ROOT_DIR, 'eval');
const OMP_ADAPTER = path.join(ROOT_DIR, 'adapters', 'omp', 'response-shaping.ts');

function ompUser(text: string, ts = '2026-12-01T13:59:59Z') {
  return { type: 'message', timestamp: ts, message: { role: 'user', attribution: 'user', content: [{ type: 'text', text }] } };
}
function ompTodoReminder(count = 2, reminderNum = 1, ts = '2026-12-01T14:29:45Z') {
  return {
    type: 'message',
    timestamp: ts,
    message: {
      role: 'user',
      content: [
        {
          type: 'text',
          text:
            `<system-reminder>\nYou stopped with ${count} incomplete todo item(s):\n` +
            `- Ship\n  - Commit, push, PR, gate, comments, merge\n\n` +
            `Please continue working on these tasks or mark them complete if finished.\n` +
            `(Reminder ${reminderNum}/3)\n</system-reminder>`,
        },
      ],
    },
  };
}
function ompToolCall(callId: string, name: string, args: Record<string, unknown>, ts = '2026-12-01T14:00:00Z') {
  return { type: 'message', timestamp: ts, message: { role: 'assistant', content: [{ type: 'toolCall', id: callId, name, arguments: args }] } };
}
function ompToolResult(callId: string, text = '', isError = false, ts = '2026-12-01T14:00:01Z') {
  return { type: 'message', timestamp: ts, message: { role: 'toolResult', toolCallId: callId, isError, content: [{ type: 'text', text }] } };
}
function ompText(text: string, ts = '2026-12-01T14:00:05Z') {
  return { type: 'message', timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text }] } };
}
function appendJsonl(filePath: string, records: unknown[]) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

describe('OMP session bug replays and Codex review fixes', () => {
  let tmpDir: string;
  let stateDir: string;
  let origState: string;
  let origKind: string;
  let origSuppressed: boolean;
  let origTagTurn: typeof engine.runtime.tagTurn;
  let origSynthesize: typeof engine.runtime.synthesize;
  let origEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-omp-bugs-'));
    stateDir = path.join(tmpDir, 'state');
    origState = engine.runtime.stateDir;
    origKind = engine.runtime.kind;
    origSuppressed = engine.runtime.suppressed;
    origTagTurn = engine.runtime.tagTurn;
    origSynthesize = engine.runtime.synthesize;
    origEnv = { ...process.env };
    engine.runtime.stateDir = stateDir;
    engine.runtime.kind = 'interactive';
    engine.runtime.suppressed = false;
    process.env.RESPONSE_SHAPING_ARM = 'llm-recall';
    delete process.env.RESPONSE_SHAPING_SUPPRESS;
    delete process.env.LAND_GATE_WORKER;
  });

  afterEach(() => {
    engine.runtime.stateDir = origState;
    engine.runtime.kind = origKind;
    engine.runtime.suppressed = origSuppressed;
    engine.runtime.tagTurn = origTagTurn;
    engine.runtime.synthesize = origSynthesize;
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    for (const [k, v] of Object.entries(origEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const readEvents = (): Record<string, unknown>[] => {
    const p = path.join(stateDir, 'events.jsonl');
    if (!fs.existsSync(p)) return [];
    return fs.readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  };

  test('full 2026-12-01 OMP session replay', async () => {
    const sid = '01a22eaf-cb11-74be-825e-aac638d655ec';
    const tp = path.join(tmpDir, `2026-12-01T13-50-00Z_${sid}.jsonl`);

    engine.sessionStart({ session_id: sid, transcript_path: tp, source: 'startup' }, 'omp');
    engine.prompt({ session_id: sid, transcript_path: tp, prompt: 'd6 b. one pr. d5 option a. d4 /agentrails merging', reason: 'prompt' }, 'omp');
    const td1 = engine.toolDone({ session_id: sid, transcript_path: tp, tool_name: 'edit' }, 'omp');
    expect(td1.context).toContain('# Reply shaping: substantial completion');
    expect(td1.context).toContain('# Reply shaping: decisions');

    const turn1Reply =
      '## Activity Summary\n- Pushed `agent/merge-command` and opened PR #277.\n\n' +
      '## Key points\n- **K32: Initial onboarding slice.** Added baseline settings.\n\n' +
      '## Decisions\n- **D6: Form layout choice.** Options a/b.\n\n' +
      '## Gaps & Contradictions\n- **C9: Missing root package check.** Verdict: worth fixing.\n\n' +
      '## Failures\n- **E11: Early hook mismatch.** Fixed in commit.\n';
    appendJsonl(tp, [
      ompUser('d6 b. one pr. d5 option a. d4 /agentrails merging', '2026-12-01T14:25:55Z'),
      ompToolCall('p1', 'bash', { command: 'git push -u origin agent/merge-command' }, '2026-12-01T14:26:00Z'),
      ompToolResult('p1', 'pushed', false, '2026-12-01T14:26:02Z'),
      ompToolCall('p2', 'bash', { command: 'gh pr create --fill' }, '2026-12-01T14:26:10Z'),
      ompToolResult('p2', 'https://github.com/org/repo/pull/277', false, '2026-12-01T14:26:12Z'),
      ompText(turn1Reply, '2026-12-01T14:26:20Z'),
    ]);
    expect(await engine.stop({ session_id: sid, transcript_path: tp, last_assistant_message: turn1Reply }, 'omp')).toEqual({});

    const p2 = engine.prompt({ session_id: sid, transcript_path: tp, prompt: 'Build PR #278', reason: 'prompt' }, 'omp');
    expect(p2.context).toContain('continue from: K33, D7, C10, E12');
    expect(engine.toolDone({ session_id: sid, transcript_path: tp, tool_name: 'edit' }, 'omp')).toEqual({});

    const turn2MainReply =
      'Run `python3 ~/.omp/scripts/ci_runner.py submit ci-gate acme/agent-config 57edc5c` in a normal terminal outside omp, then reply "gate submitted".\n\n' +
      '## Activity Summary\n- **You need to act before I can merge.** Pushed `agent/merge-command` and opened PR #278, but the rails refuse `ci_runner.py submit` (E13).\n\n' +
      '## Key points\n- **K33: Commands to run outside omp.** Submit and wait on build-host ci-gate.\n- **K34: Form layout updated.**\n- **K35: Question count corrected.**\n- **K36: Live check.**\n- **K37: Placeholder prefix.**\n- **K38: Repo config updated.**\n\n' +
      '## Gaps & Contradictions\n- **C11: Onboarding gap.** Verdict: worth fixing.\n- **C12: Rails self-contradiction.** Verdict: worth fixing.\n- **C13: Pre-existing fan-out debt.** Verdict: your call.\n\n' +
      '## Failures\n- **E13: Gate submission blocked by the rails (3 attempts).** `git-unseen` refused `ci_runner.py submit`.\n- **E14: Other blocks during build.**\n- **E15: Commit hook failures fixed.**\n- **E16: Scratch session input leak.**\n\n' +
      '## Still open\n- K33: Submit gate and reply "gate submitted".\n';
    const turn2ReminderReply =
      'Nothing has changed since my last reply. PR #278 is still blocked because the rails refuse to run `scripts/ci_runner.py submit`. You need to run the command in K33 outside omp and reply "gate submitted".';
    appendJsonl(tp, [
      ompUser('Build PR #278', '2026-12-01T14:27:00Z'),
      ompToolCall('p3', 'bash', { command: 'git push -u origin agent/merge-command' }, '2026-12-01T14:28:00Z'),
      ompToolResult('p3', 'pushed', false, '2026-12-01T14:28:02Z'),
      ompToolCall('p4', 'bash', { command: 'gh pr create --fill' }, '2026-12-01T14:28:05Z'),
      ompToolResult('p4', 'https://github.com/org/repo/pull/278', false, '2026-12-01T14:28:07Z'),
      ompToolCall('p5', 'bash', { command: 'python3 ~/.omp/scripts/ci_runner.py submit' }, '2026-12-01T14:28:10Z'),
      ompToolResult('p5', 'PreToolUse hook blocked command: git-unseen', true, '2026-12-01T14:28:11Z'),
      ompText(turn2MainReply, '2026-12-01T14:29:44Z'),
      ompTodoReminder(2, 1, '2026-12-01T14:29:45Z'),
      ompText(turn2ReminderReply, '2026-12-01T14:29:56Z'),
    ]);
    expect(await engine.stop({ session_id: sid, transcript_path: tp, last_assistant_message: turn2ReminderReply }, 'omp')).toEqual({});

    const st2 = engine.load(sid);
    expect(st2.blocked_on_user?.active).toBe(true);
    expect(st2.ids_max?.K).toBe(38);
    expect(st2.ids_max?.C).toBe(13);
    expect(st2.ids_max?.E).toBe(16);
    expect(st2.items?.E13).toBeDefined();

    for (let i = 0; i < 3; i++) {
      const syn = engine.prompt(
        { session_id: sid, transcript_path: tp, prompt: 'Agent rails: unmet obligations before this work ends: [pr:agent/merge-command] required CI context "gate" is missing.', reason: 'prompt' },
        'omp',
      );
      expect(syn.context).toBeUndefined();
      expect(syn.suppressed).toBe(true);
      expect(engine.toolDone({ session_id: sid, transcript_path: tp, tool_name: 'bash' }, 'omp')).toEqual({});
      const noChg = `No change since my last reply. Still waiting on you to run ci_runner.py submit (attempt ${i + 1}).`;
      appendJsonl(tp, [ompText(noChg, `2026-12-01T14:31:${10 + i}Z`)]);
      expect(await engine.stop({ session_id: sid, transcript_path: tp, last_assistant_message: noChg }, 'omp')).toEqual({});
      expect(engine.load(sid).blocked_on_user?.active).toBe(true);
    }

    const nonPrompt = engine.prompt({ session_id: sid, transcript_path: tp, prompt: '', reason: 'reminder' }, 'omp');
    expect(nonPrompt.context).toBeUndefined();
    expect(engine.load(sid).blocked_on_user?.active).toBe(true);

    const p3 = engine.prompt({ session_id: sid, transcript_path: tp, prompt: 'gate submitted', reason: 'prompt' }, 'omp');
    expect(engine.load(sid).blocked_on_user?.active).toBe(false);
    expect(p3.context).toContain('continue from: K39, D7, C14, E17');

    // Interim local uncommitted note (>800 chars, no Activity Summary).
    expect(engine.toolDone({ session_id: sid, transcript_path: tp, tool_name: 'edit' }, 'omp')).toEqual({});
    const localNote =
      "I've already made the option a changes locally, but not committed them, so you can still choose any option for D7.\n\n" +
      '- **What changed:** the four aliases the structure review flagged are gone. In `index.ts`, the local interface ' +
      'is now `ExtensionState extends State`. `configRoot` and `storePath` are now imported under their original names, ' +
      'and their option values are read through `locations.*`. In `whole_repo.ts`, the code uses `CHECK_STEPS` directly ' +
      'instead of `STEPS` so no shadow alias remains anywhere in the extension or engine package.\n' +
      '- **Checks:** `tsc` and `oxlint` are clean, and all unit tests pass across the repository.\n\n' +
      'Reply a, b or c. If you choose a, I will commit, push and re-run the structure review. You would then need to ' +
      'submit the gate again, because the rails still block `ci_runner.py`. If you choose b or c, these changes become ' +
      'the follow-up PR cleanly.';
    expect(localNote.length).toBeGreaterThanOrEqual(800);
    appendJsonl(tp, [
      ompUser('gate submitted', '2026-12-01T14:49:00Z'),
      ompToolCall('e1', 'edit', { path: 'index.ts' }, '2026-12-01T14:49:10Z'),
      ompToolResult('e1', 'ok', false, '2026-12-01T14:49:11Z'),
      ompText(localNote, '2026-12-01T14:50:20Z'),
    ]);
    expect(await engine.stop({ session_id: sid, transcript_path: tp, last_assistant_message: localNote }, 'omp')).toEqual({});
    expect(engine.load(sid).note).toBeUndefined();

    engine.prompt({ session_id: sid, transcript_path: tp, prompt: 'go with your recommendations', reason: 'prompt' }, 'omp');
    const turn4Reply =
      'Reply "D9 a" or "D9 b".\n\n## Activity Summary\n- Rebased PR #281 (see E13).\n\n' +
      '## Key points\n' + Array.from({ length: 11 }, (_, i) => `- **K${39 + i}: Item ${i}.**`).join('\n') + '\n\n' +
      '## Decisions\n- **D7: Structure review merge path.**\n- **D8: Allow ci_runner.py.**\n\n' +
      '## Gaps & Contradictions\n- **C14: Base debt.**\n- **C15: Doc gap.**\n- **C16: Cross-repo.**\n\n' +
      '## Failures\n- **E17: Halt.**\n- **E18: Probe.**\n- **E19: Rebase.**\n- **E20: Gate.**\n- **E21: Timeout.**\n';
    appendJsonl(tp, [ompUser('go with your recommendations', '2026-12-01T15:25:00Z'), ompText(turn4Reply, '2026-12-01T15:25:58Z')]);
    expect(await engine.stop({ session_id: sid, transcript_path: tp, last_assistant_message: turn4Reply }, 'omp')).toEqual({});

    const p5 = engine.prompt({ session_id: sid, transcript_path: tp, prompt: 'try again and ask D9', reason: 'prompt' }, 'omp');
    expect(p5.context).toContain('continue from: K50, D9, C17, E22');
    expect(p5.context).not.toContain('K32');

    const turn5Reply =
      'Run `ci_runner.py submit` and reply "D9 a" or "D9 b".\n\n' +
      '## Activity Summary\n- Retried gate submission; same issue as E13 (`ci_runner.py` refused by rails).\n\n' +
      '## Decisions\n- **D9: Keep alias cleanup in one commit or split into two?**\n  - a: One commit.\n  - b: Two commits.\n  - Recommend a; reply "D9 a" or "D9 b".\n';
    appendJsonl(tp, [
      ompUser('try again and ask D9', '2026-12-01T15:28:00Z'),
      ompToolCall('d_rec', 'bash', { command: 'python3 ~/.omp/scripts/ci_runner.py submit' }, '2026-12-01T15:28:05Z'),
      ompToolResult('d_rec', 'PreToolUse hook blocked command: git-unseen', true, '2026-12-01T15:28:06Z'),
      ompText(turn5Reply, '2026-12-01T15:28:15Z'),
    ]);
    expect(await engine.stop({ session_id: sid, transcript_path: tp, last_assistant_message: turn5Reply }, 'omp')).toEqual({});

    engine.sessionStart({ session_id: sid, transcript_path: tp, source: 'compact' }, 'omp');
    const p6 = engine.prompt({ session_id: sid, transcript_path: tp, prompt: 'D9 a', reason: 'prompt' }, 'omp');
    expect(p6.context).toContain('continue from: K50, D10, C17, E22');
    expect(p6.context).toContain('- D9:');

    const tdPostCompact = engine.toolDone({ session_id: sid, transcript_path: tp, tool_name: 'edit' }, 'omp');
    expect(tdPostCompact.context).toContain('# Reply shaping: substantial completion');
    expect(tdPostCompact.context).toContain('# Reply shaping: decisions');
    expect(tdPostCompact.context).toContain('- K50:');
    expect(tdPostCompact.context).toContain('- D10:');

    engine.prompt({ session_id: sid, transcript_path: tp, prompt: 'Next small step', reason: 'prompt' }, 'omp');
    expect(engine.toolDone({ session_id: sid, transcript_path: tp, tool_name: 'edit' }, 'omp')).toEqual({});

    const toolEvs = readEvents().filter((e) => e.event === 'tool_done');
    expect(toolEvs.map((e) => e.fired)).toEqual([['completion-rules-full'], ['completion-rules-full']]);
  });

  test('Bug 1, Bug 2, Bug 8, Bug 3/5, and Items 4/6/7/8 contracts', async () => {
    // Bug 1: stale state reconciles from transcript; omits hint when transcript disappears.
    const sid1 = 'sess-bug1-reconcile';
    const tp1 = path.join(tmpDir, '2026-12-01T10-00-00Z_bug1.jsonl');
    appendJsonl(tp1, [
      ompText(
        '## Key points\n- **K49: Final finding.** Done.\n### D8 — Rails policy\n- **C16: Cross-repo gap.**\n- **E21: Hook block.**\n' +
        '```markdown\nK999: Fake ID inside fenced code block\n```\n## Still open\n- K888: Carry-forward\n',
      ),
    ]);
    engine.save(sid1, { turn: 20, ids_max: { K: 31, D: 6, C: 9, E: 11 }, items: {} });
    const res1 = engine.prompt({ session_id: sid1, transcript_path: tp1, prompt: 'Continue' }, 'omp');
    expect(res1.context).toContain('continue from: K50, D9, C17, E22');
    expect(res1.context).not.toContain('K999');
    expect(res1.context).not.toContain('K888');
    fs.unlinkSync(tp1);
    const resMissing = engine.prompt({ session_id: sid1, transcript_path: tp1, prompt: 'Continue again' }, 'omp');
    expect(resMissing.context || '').not.toContain('Section IDs already used');

    // Bug 2: stop advances offset so non-prompt turn never reflags earlier push.
    const sid2 = 'sess-bug2-offset';
    const tp2 = path.join(tmpDir, '2026-12-01T10-00-00Z_bug2.jsonl');
    engine.sessionStart({ session_id: sid2, transcript_path: tp2, source: 'startup' }, 'omp');
    engine.prompt({ session_id: sid2, transcript_path: tp2, prompt: 'Push branch' }, 'omp');
    appendJsonl(tp2, [
      ompUser('Push branch'),
      ompToolCall('r1', 'bash', { command: 'git push origin feat && gh pr create --fill' }),
      ompToolResult('r1', 'ok', false),
      ompText('Pushed feat and opened PR #99.'),
    ]);
    expect(await engine.stop({ session_id: sid2, transcript_path: tp2, last_assistant_message: 'Pushed feat and opened PR #99.' }, 'omp')).toEqual({});
    appendJsonl(tp2, [ompText('Blocked, nothing changed since my last reply.')]);
    expect(await engine.stop({ session_id: sid2, transcript_path: tp2, last_assistant_message: 'Blocked, nothing changed since my last reply.' }, 'omp')).toEqual({});

    // Bug 8: E# pointer satisfies denial while unreported denial still flags.
    const sid8 = 'sess-bug8-denial';
    const tp8 = path.join(tmpDir, '2026-12-01T10-00-00Z_bug8.jsonl');
    engine.sessionStart({ session_id: sid8, transcript_path: tp8, source: 'startup' }, 'omp');
    engine.save(sid8, { turn: 5, ids_max: { E: 13 }, items: { E13: 'Gate submission blocked by rails' }, ids_verified: true });
    engine.prompt({ session_id: sid8, transcript_path: tp8, prompt: 'Run check' }, 'omp');
    appendJsonl(tp8, [
      ompUser('Run check'),
      ompToolCall('b1', 'bash', { command: 'python3 ci_runner.py submit' }),
      ompToolResult('b1', 'PreToolUse hook blocked command', true),
      ompText('Checked the PR status.'),
    ]);
    const bad8 = await engine.stop({ session_id: sid8, transcript_path: tp8, last_assistant_message: 'Checked the PR status.' }, 'omp');
    expect(bad8.user_message).toContain('1 blocked action(s) not reported');

    engine.prompt({ session_id: sid8, transcript_path: tp8, prompt: 'Retry' }, 'omp');
    appendJsonl(tp8, [
      ompUser('Retry'),
      ompToolCall('b2', 'bash', { command: 'python3 ci_runner.py submit' }),
      ompToolResult('b2', 'PreToolUse hook blocked command', true),
      ompText('Same issue as E13 (agent-rails refusing ci_runner.py).'),
    ]);
    expect(await engine.stop({ session_id: sid8, transcript_path: tp8, last_assistant_message: 'Same issue as E13 (agent-rails refusing ci_runner.py).' }, 'omp')).toEqual({});

    // Bug 3 & 5: Arm B blocked suppression skips Jev.
    process.env.RESPONSE_SHAPING_ARM = 'log-writeup';
    const sidB = 'sess-arm-b-blocked';
    const tpB = path.join(tmpDir, '2026-12-01T10-00-00Z_armb.jsonl');
    expect(engine.sessionStart({ session_id: sidB, transcript_path: tpB, source: 'startup' }, 'omp').context).toBe(engine.ARM_B_HINT);
    engine.prompt({ session_id: sidB, transcript_path: tpB, prompt: 'Ship PR' }, 'omp');
    expect(engine.toolDone({ session_id: sidB, transcript_path: tpB, tool_name: 'edit' }, 'omp')).toEqual({});
    const blockedMsg = 'PR #281 is waiting on you to run `ci_runner.py submit` in a plain terminal and reply "gate submitted".';
    appendJsonl(tpB, [ompUser('Ship PR'), ompText(blockedMsg)]);
    let jevCalls = 0;
    engine.runtime.tagTurn = async () => { jevCalls += 1; throw new Error('should not call'); };
    await engine.stop({ session_id: sidB, transcript_path: tpB, last_assistant_message: blockedMsg }, 'omp');
    expect(engine.load(sidB).blocked_on_user?.active).toBe(true);
    engine.prompt({ session_id: sidB, transcript_path: tpB, prompt: 'Agent rails: unmet obligations before this work ends: [pr:x]', reason: 'prompt' }, 'omp');
    await engine.stop({ session_id: sidB, transcript_path: tpB, last_assistant_message: 'No change since my last reply.' }, 'omp');
    expect(jevCalls).toBe(0);

    // Items 4/6/7/8 rules and writeup prompt wording.
    for (const doc of [engine.rule('turn'), engine.rule('completion'), writeup.WRITEUP_PROMPT]) {
      expect(doc.toLowerCase()).toContain('preamble paragraph');
      expect(doc).toContain('exact command');
      expect(doc).toContain('Activity Summary');
    }
    for (const doc of [engine.rule('decisions'), writeup.WRITEUP_PROMPT]) {
      expect(doc).toContain('Compact form');
      expect(doc).toContain('Full form');
    }
    expect(engine.rule('completion')).toContain('D6 b');
    expect(engine.rule('completion')).toContain('unseen or internal labels');
    expect(engine.rule('decisions')).toContain('D6 b');
    expect(engine.rule('decisions')).toContain('unseen or internal labels');
    expect(engine.rule('completion')).toContain('one-line pointer');
    expect(engine.rule('completion')).toContain('Still blocked by E13');
    expect(writeup.WRITEUP_PROMPT).toContain('one-line pointer');
    expect(writeup.WRITEUP_PROMPT).toContain('Still blocked by E13');
  });

  test('OMP adapter live blocked_on_user and compaction flow', () => {
    const sid = '01a22eaf-cb11-74be-825e-aac638d655aa';
    const tp = path.join(tmpDir, `2026-12-01T14-00-00Z_${sid}.jsonl`);
    const probe = `
import responseShaping from ${JSON.stringify(OMP_ADAPTER)};
import { appendFileSync } from "node:fs";
const tp = ${JSON.stringify(tp)};
const handlers = new Map();
const sent = [];
const notified = [];
const pi = { on(ev, fn) { handlers.set(ev, fn); }, sendMessage(msg, opts) { sent.push({ msg, opts }); } };
const ctx = { hasUI: true, cwd: process.cwd(), sessionManager: { getSessionId: () => ${JSON.stringify(sid)}, getSessionFile: () => tp }, ui: { notify(m, lvl) { notified.push({ m, lvl }); } } };
responseShaping(pi);
const r1 = await handlers.get("before_agent_start")({ reason: "prompt", prompt: "Ship PR #278", systemPrompt: [] }, ctx);
const t1 = await handlers.get("tool_result")({ toolName: "edit" }, ctx);
const reply1 = "Run \`ci_runner.py submit\` in a plain terminal.\\n\\n## Activity Summary\\n- Waiting on you to run \`ci_runner.py submit\` because rails refuse it.\\n\\n## Key points\\n- **K1: Done.**\\n\\n## Failures\\n- **E1: Blocked by rails.**";
appendFileSync(tp, JSON.stringify({ type: "message", timestamp: "2026-12-01T14:00:00Z", message: { role: "assistant", content: [{ type: "text", text: reply1 }] } }) + "\\n");
await handlers.get("session_stop")({ session_id: ${JSON.stringify(sid)}, session_file: tp, last_assistant_message: { content: reply1 } }, ctx);
const rSyn = await handlers.get("before_agent_start")({ reason: "prompt", prompt: "Agent rails: unmet obligations before this work ends: [pr:x]", systemPrompt: [] }, ctx);
const tSyn = await handlers.get("tool_result")({ toolName: "edit" }, ctx);
await handlers.get("session_stop")({ session_id: ${JSON.stringify(sid)}, session_file: tp, last_assistant_message: { content: "No change since my last reply." } }, ctx);
const rRem = await handlers.get("before_agent_start")({ reason: "reminder", prompt: "", systemPrompt: [] }, ctx);
const tRem = await handlers.get("tool_result")({ toolName: "edit" }, ctx);
const rHumanPaste = await handlers.get("before_agent_start")({ reason: "prompt", origin: "human", prompt: "Agent rails: unmet obligations before this work ends — why did this happen?", systemPrompt: [] }, ctx);
const tHuman = await handlers.get("tool_result")({ toolName: "edit" }, ctx);
await handlers.get("session_compact")({}, ctx);
const tAfterCompactSameTurn = await handlers.get("tool_result")({ toolName: "edit" }, ctx);
console.log(JSON.stringify({
  r1HasSys: Boolean(r1?.systemPrompt?.length),
  t1HasFull: Boolean(t1?.additionalContext?.includes("# Reply shaping: substantial completion")),
  rSynUndefined: rSyn === undefined,
  tSynUndefined: tSyn === undefined,
  rRemUndefined: rRem === undefined,
  tRemUndefined: tRem === undefined,
  rHumanMsg: rHumanPaste?.message?.content ?? "",
  tHumanUndefined: tHuman === undefined,
  compactSentCount: sent.length,
  compactSentHasFull: Boolean(sent[0]?.msg?.content?.includes("# Reply shaping: substantial completion")),
  tAfterCompactSameTurnUndefined: tAfterCompactSameTurn === undefined,
  notifiedCount: notified.length,
}));
`;
    const env = {
      ...process.env,
      RESPONSE_SHAPING_CLI_PATH: path.join(CORE_DIR, 'cli.ts'),
      RESPONSE_SHAPING_STATE_DIR: stateDir,
      RESPONSE_SHAPING_ARM: 'llm-recall',
      RESPONSE_SHAPING_FORCE: '1',
    };
    const proc = spawnSync('bun', ['-e', probe], { encoding: 'utf8', env, timeout: 20000 });
    expect(proc.status).toBe(0);
    const out = JSON.parse(proc.stdout.trim().split('\n').pop()!);
    expect(out.r1HasSys).toBe(true);
    expect(out.t1HasFull).toBe(true);
    expect(out.rSynUndefined).toBe(true);
    expect(out.tSynUndefined).toBe(true);
    expect(out.rRemUndefined).toBe(true);
    expect(out.tRemUndefined).toBe(true);
    expect(out.rHumanMsg).toContain('continue from: K2, E2');
    expect(out.tHumanUndefined).toBe(true);
    expect(out.compactSentCount).toBe(1);
    expect(out.compactSentHasFull).toBe(true);
    expect(out.tAfterCompactSameTurnUndefined).toBe(true);
    expect(out.notifiedCount).toBe(0);
  });

  test('Codex review fixes P1-1..P2-9: truncated JSONL, Arm B rebase, pre-stop synthetic, stop spans, blocked precision, strict E# matching, heading & interim precision', async () => {
    // P1-1: Markdown variants & truncated/rotated transcripts.
    const md =
      '## Key points\n+ **K10**: Plus bullet item with inline ```code``` span\n- Example:\n  ```markdown\n  K999: Fake ID\n  ```\n' +
      '- ```markdown\n  D999: Fake ID\n  ```\n### **D8**\nAllow ci_runner.py in agent-rails.\n\n### Still open ###\n- K888: Carry-forward\n';
    const defs = engine.extractItemDefs(md);
    expect(defs.map(([L, n]) => [L, n])).toEqual([['K', 10], ['D', 8]]);
    expect(defs[1]![2]).toBe('Allow ci_runner.py in agent-rails.');

    const sidTrunc = 'sess-trunc-id';
    const tpTrunc = path.join(tmpDir, '2026-12-01T10-00-00Z_trunc.jsonl');
    appendJsonl(tpTrunc, [ompText('- **K5: Complete earlier item.**')]);
    engine.sessionStart({ session_id: sidTrunc, transcript_path: tpTrunc, source: 'startup' }, 'omp');
    const completeLen = fs.statSync(tpTrunc).size;
    const partialLine = JSON.stringify(ompText('- **K6: Half-written item.**'));
    const splitAt = Math.floor(partialLine.length / 2);
    fs.appendFileSync(tpTrunc, partialLine.slice(0, splitAt), 'utf8');

    const pTrunc = engine.prompt({ session_id: sidTrunc, transcript_path: tpTrunc, prompt: 'Next' }, 'omp');
    expect(engine.load(sidTrunc).ids_verified).toBe(false);
    expect(engine.load(sidTrunc).ids_scan_offset).toBe(completeLen);
    expect(pTrunc.context || '').not.toContain('Section IDs already used');
    const tdTrunc = engine.toolDone({ session_id: sidTrunc, transcript_path: tpTrunc, tool_name: 'edit' }, 'omp');
    expect(tdTrunc.context).toContain('- K#:');
    expect(tdTrunc.context).toContain('- D#:');
    expect(tdTrunc.context).toContain('- C#:');
    expect(tdTrunc.context).toContain('- E#:');
    expect(tdTrunc.context).not.toContain('- K6:');

    fs.appendFileSync(tpTrunc, partialLine.slice(splitAt) + '\n', 'utf8');
    const pOk = engine.prompt({ session_id: sidTrunc, transcript_path: tpTrunc, prompt: 'Recovered' }, 'omp');
    expect(engine.load(sidTrunc).ids_verified).toBe(true);
    expect(pOk.context).toContain('continue from: K7');

    // Rotated/empty transcript with prior IDs marks ids_verified=false and emits unnumbered skeleton.
    const sidRot = 'sess-rotated-empty';
    const tpRot = path.join(tmpDir, '2026-12-01T10-30-00Z_rot.jsonl');
    appendJsonl(tpRot, [ompText('- **K12: Prior item before rotation.**')]);
    engine.sessionStart({ session_id: sidRot, transcript_path: tpRot, source: 'startup' }, 'omp');
    const pRotBefore = engine.prompt({ session_id: sidRot, transcript_path: tpRot, prompt: 'Before rotate' }, 'omp');
    expect(pRotBefore.context).toContain('continue from: K13');
    const tpRotNew = path.join(tmpDir, '2026-12-01T10-30-00Z_rot.new.jsonl');
    fs.writeFileSync(tpRotNew, '', 'utf8');
    fs.renameSync(tpRotNew, tpRot);
    const pRotAfter = engine.prompt({ session_id: sidRot, transcript_path: tpRot, prompt: 'After rotate' }, 'omp');
    expect(engine.load(sidRot).ids_verified).toBe(false);
    expect(pRotAfter.context || '').not.toContain('continue from:');
    const tdRot = engine.toolDone({ session_id: sidRot, transcript_path: tpRot, tool_name: 'edit' }, 'omp');
    expect(tdRot.context).toContain('- K#:');
    expect(tdRot.context).not.toContain('- K13:');

    // P1-1: Arm B writeup commit rebases both returned summary_message AND persisted writeup_markdown.
    const sidRebase = 'sess-armb-rebase-md';
    const tpRebase = path.join(tmpDir, '2026-12-01T10-45-00Z_rebase.jsonl');
    appendJsonl(tpRebase, [
      ompUser('Apply patch'),
      ompToolCall('rb1', 'edit', { path: '/repo/app.ts' }),
      ompToolResult('rb1', 'ok', false),
      ompText('Updated app.ts.'),
    ]);
    process.env.RESPONSE_SHAPING_ARM = 'log-writeup';
    engine.sessionStart({ session_id: sidRebase, transcript_path: tpRebase, source: 'startup' }, 'omp');
    engine.save(sidRebase, {
      ...engine.load(sidRebase),
      ids_max: { K: 1 },
      items: { K1: 'Canonical K1' },
      ids_verified: true,
    });
    engine.prompt({ session_id: sidRebase, transcript_path: tpRebase, prompt: 'Apply patch' }, 'omp');
    const draftMd =
      '### Activity Summary\n- Updated `/repo/app.ts`.\n\n### Key points\n' +
      '- K1: Attempted overwrite of canonical K1\n' +
      '- K2: Valid new key point\n' +
      '- K999: Arbitrary jump must be stripped\n\n' +
      '### Still open\n- K2: Verify rollout\n';
    const savedTag = engine.runtime.tagTurn;
    const savedSynth = engine.runtime.synthesize;
    engine.runtime.tagTurn = async () => ({
      ts: '2026-12-01T10:45:10+00:00', harness: 'omp', session: sidRebase, turn: 1,
      model_expected: jt.PINNED_MODEL, model_reported: jt.PINNED_MODEL, jev_ms: 80,
      input_tokens: 90, output_tokens: 10, scores: { 'substantial-turn': 0.92 }, active_tags: ['substantial-turn'],
      version_keys: jt.allVersionKeys(), stale_thresholds: [], skipped: false, ok: true, error: null,
    });
    engine.runtime.synthesize = async () => {
      const live = engine.load(sidRebase);
      live.ids_max!.K = 3;
      live.items!.K2 = 'Concurrent K2';
      live.items!.K3 = 'Concurrent K3';
      engine.save(sidRebase, live);
      return { ok: true, attempted: true, markdown: draftMd, writeup_ms: 900, writeup_tokens: 250, model: 'gemini-4-neon-high', error: null };
    };
    const resRebase = await engine.stop({ session_id: sidRebase, transcript_path: tpRebase, last_assistant_message: 'Updated app.ts.' }, 'omp');
    engine.runtime.tagTurn = savedTag;
    engine.runtime.synthesize = savedSynth;
    process.env.RESPONSE_SHAPING_ARM = 'llm-recall';

    const returnedMd = resRebase.summary_message || '';
    expect(returnedMd).toContain('- K4: Valid new key point');
    expect(returnedMd).toContain('- K4: Verify rollout');
    expect(returnedMd).not.toContain('- K1:');
    expect(returnedMd).not.toContain('K999');
    const persistedWus = fs
      .readFileSync(writeup.writeupPath(stateDir, sidRebase), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { writeup_markdown: string });
    expect(persistedWus).toHaveLength(1);
    expect(persistedWus[0]!.writeup_markdown).toBe(returnedMd);
    expect(engine.load(sidRebase).items?.K1).toBe('Canonical K1');
    expect(engine.load(sidRebase).items?.K4).toBe('Valid new key point');

    // P1-2: Pre-stop synthetic preserves push (both Arm A warning and ledger remote_actions) + Arm B dedup + eval stop spans.
    const sidPre = 'sess-prestop-syn';
    const tpPre = path.join(tmpDir, '2026-12-01T11-00-00Z_prestop.jsonl');
    engine.sessionStart({ session_id: sidPre, transcript_path: tpPre, source: 'startup' }, 'omp');
    engine.prompt({ session_id: sidPre, transcript_path: tpPre, prompt: 'Push branch' }, 'omp');
    appendJsonl(tpPre, [
      ompUser('Push branch', '2026-12-01T11:00:00Z'),
      ompToolCall('p1', 'bash', { command: 'git push origin feat' }, '2026-12-01T11:00:01Z'),
      ompToolResult('p1', 'ok', false, '2026-12-01T11:00:02Z'),
    ]);
    engine.prompt({ session_id: sidPre, transcript_path: tpPre, prompt: '', reason: 'reminder' }, 'omp');
    appendJsonl(tpPre, [ompText('Finished local edits.', '2026-12-01T11:00:05Z')]);
    const resPre = await engine.stop({ session_id: sidPre, transcript_path: tpPre, last_assistant_message: 'Finished local edits.' }, 'omp');
    expect(resPre.user_message).toContain('1 remote action(s) not reported (git push)');
    const preLedgers = fs
      .readFileSync(ledger.ledgerPath(stateDir, sidPre), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as ledger.LedgerRecord);
    expect(preLedgers).toHaveLength(1);
    expect(preLedgers[0]!.remote_actions).toEqual([{ cmd: 'git push', succeeded: true }]);

    // Arm B duplicate stop dedup without supplied reply vs real no-prompt follow-up turn with identical "Done.".
    const sidDupB = 'sess-armb-dup-vs-followup';
    const tpDupB = path.join(tmpDir, '2026-12-01T12-00-00Z_dupb.jsonl');
    process.env.RESPONSE_SHAPING_ARM = 'log-writeup';
    engine.sessionStart({ session_id: sidDupB, transcript_path: tpDupB, source: 'startup' }, 'omp');
    engine.prompt({ session_id: sidDupB, transcript_path: tpDupB, prompt: 'First step' }, 'omp');
    appendJsonl(tpDupB, [ompUser('First step'), ompText('Done.')]);
    engine.runtime.tagTurn = async () => ({
      ts: '2026-12-01T12:00:05+00:00', harness: 'omp', session: sidDupB, turn: 1,
      model_expected: jt.PINNED_MODEL, model_reported: jt.PINNED_MODEL, jev_ms: 40,
      input_tokens: 50, output_tokens: 5, scores: { 'substantial-turn': 0.1 }, active_tags: [],
      version_keys: jt.allVersionKeys(), stale_thresholds: [], skipped: false, ok: true, error: null,
    });
    await engine.stop({ session_id: sidDupB, transcript_path: tpDupB }, 'omp');
    // Duplicate stop without supplied reply deduplicates cleanly (1 ledger row).
    await engine.stop({ session_id: sidDupB, transcript_path: tpDupB }, 'omp');
    const dupLedgers1 = fs.readFileSync(ledger.ledgerPath(stateDir, sidDupB), 'utf8').trim().split('\n');
    expect(dupLedgers1).toHaveLength(1);
    // Subsequent no-prompt turn appending a new git push + identical text "Done." is NOT falsely deduped (2 ledger rows).
    appendJsonl(tpDupB, [
      ompToolCall('np1', 'bash', { command: 'git push origin main' }),
      ompToolResult('np1', 'ok', false),
      ompText('Done.'),
    ]);
    await engine.stop({ session_id: sidDupB, transcript_path: tpDupB, last_assistant_message: 'Done.' }, 'omp');
    const dupLedgers2 = fs.readFileSync(ledger.ledgerPath(stateDir, sidDupB), 'utf8').trim().split('\n');
    expect(dupLedgers2).toHaveLength(2);
    engine.runtime.tagTurn = savedTag;
    process.env.RESPONSE_SHAPING_ARM = 'llm-recall';

    const sidEv = 'sess-eval-spans';
    const tpEv = path.join(tmpDir, '2026-12-01T13-00-00Z_evalspan.jsonl');
    engine.sessionStart({ session_id: sidEv, transcript_path: tpEv, source: 'startup' }, 'omp');
    engine.prompt({ session_id: sidEv, transcript_path: tpEv, prompt: 'Push changes' }, 'omp');
    appendJsonl(tpEv, [
      ompUser('Push changes', '2026-12-01T13:00:00Z'),
      ompToolCall('e1', 'bash', { command: 'git push origin feat' }, '2026-12-01T13:00:01Z'),
      ompToolResult('e1', 'ok', false, '2026-12-01T13:00:02Z'),
      ompText('Pushed feat to origin.', '2026-12-01T13:00:03Z'),
    ]);
    await engine.stop({ session_id: sidEv, transcript_path: tpEv, last_assistant_message: 'Pushed feat to origin.' }, 'omp');
    appendJsonl(tpEv, [ompText('No further changes.', '2026-12-01T13:00:10Z')]);
    await engine.stop({ session_id: sidEv, transcript_path: tpEv, last_assistant_message: 'No further changes.' }, 'omp');

    const stopEvs = readEvents().filter((e) => e.session === sidEv && e.event === 'stop');
    expect(stopEvs).toHaveLength(2);
    expect(stopEvs[0]!.end_offset).not.toBeNull();
    expect(stopEvs[1]!.start_offset).toBe(stopEvs[0]!.end_offset);

    const since = new Date('2026-12-01T00:00:00Z');
    const segmented = sampleCompletions.completions(tpEv, 'omp', since, stopEvs);
    expect(segmented).toHaveLength(2);
    expect(segmented[0]!.response).toBe('Pushed feat to origin.');
    expect(segmented[0]!.turn_facts.remote_commands).toEqual(['git push']);
    expect(segmented[1]!.response).toBe('No further changes.');
    expect(segmented[1]!.turn_facts.remote_commands).toEqual([]);
    const legacy = sampleCompletions.completions(tpEv, 'omp', since);
    expect(legacy).toHaveLength(1);

    // P1-3: blocked_on_user negative/positive controls & engine integration (Arm A/B gating, resume/compact, pre_tool bypass, human clear).
    for (const prose of [
      'Nothing has changed in the public API; all callers remain compatible.',
      'I am not waiting on you; continuing the local refactor now.',
      'Blocked by a flaky CI test in runner-2; retrying automatically.',
      'No change since my last reply.',
    ]) {
      expect(engine.detectBlockedOnUser(prose, false)).toBeNull();
    }
    const ownerMsg = 'Run the gate command and reply submitted, only an owner can submit.';
    expect(engine.detectBlockedOnUser(ownerMsg, false)).not.toBeNull();
    expect(engine.detectBlockedOnUser('No change since my last reply.', true)).not.toBeNull();

    const sidGateA = 'sess-p1-3-gate';
    const tpGateA = path.join(tmpDir, '2026-12-01T13-30-00Z_gateA.jsonl');
    engine.sessionStart({ session_id: sidGateA, transcript_path: tpGateA, source: 'startup' }, 'omp');
    engine.prompt({ session_id: sidGateA, transcript_path: tpGateA, prompt: 'Submit gate' }, 'omp');
    engine.toolDone({ session_id: sidGateA, transcript_path: tpGateA, tool_name: 'edit' }, 'omp');
    const longBlockedA = (ownerMsg + ' ') + 'Explaining the current PR context in detail. '.repeat(25);
    appendJsonl(tpGateA, [ompUser('Submit gate'), ompText(longBlockedA)]);
    // Newly-set blocked_on_user suppresses Arm A formatting warnings on that same stop.
    expect(await engine.stop({ session_id: sidGateA, transcript_path: tpGateA, last_assistant_message: longBlockedA }, 'omp')).toEqual({});
    expect(engine.load(sidGateA).blocked_on_user?.active).toBe(true);
    // resume & compact defer while blocked_on_user is active, but pre_tool bypass gate still fires.
    expect(engine.sessionStart({ session_id: sidGateA, transcript_path: tpGateA, source: 'resume' }, 'omp')).toEqual({});
    expect(engine.sessionStart({ session_id: sidGateA, transcript_path: tpGateA, source: 'compact' }, 'omp')).toEqual({});
    const preBypass = engine.preTool({ session_id: sidGateA, tool_name: 'Bash', tool_input: { command: 'git commit --no-verify -m x' } }, 'omp');
    expect(preBypass.decision).toBe('ask');
    // Explicit origin: 'human' pasting an agent-rails obligation notice clears blocked_on_user.
    engine.prompt({ session_id: sidGateA, transcript_path: tpGateA, origin: 'human', prompt: 'Agent rails: unmet obligations — why did this happen?' }, 'omp');
    expect(engine.load(sidGateA).blocked_on_user?.active).toBe(false);

    // Arm B newly-set blocked_on_user gates tagTurn on that same stop.
    process.env.RESPONSE_SHAPING_ARM = 'log-writeup';
    const sidGateB = 'sess-p1-3-armb';
    const tpGateB = path.join(tmpDir, '2026-12-01T13-35-00Z_gateB.jsonl');
    engine.sessionStart({ session_id: sidGateB, transcript_path: tpGateB, source: 'startup' }, 'omp');
    engine.prompt({ session_id: sidGateB, transcript_path: tpGateB, prompt: 'Submit gate' }, 'omp');
    appendJsonl(tpGateB, [ompUser('Submit gate'), ompText(ownerMsg)]);
    let gateBJev = 0;
    engine.runtime.tagTurn = async () => { gateBJev += 1; throw new Error('must not invoke Jev'); };
    await engine.stop({ session_id: sidGateB, transcript_path: tpGateB, last_assistant_message: ownerMsg }, 'omp');
    expect(gateBJev).toBe(0);
    expect(engine.load(sidGateB).blocked_on_user?.active).toBe(true);
    engine.runtime.tagTurn = savedTag;
    process.env.RESPONSE_SHAPING_ARM = 'llm-recall';

    // P1-4: strict verified E# matching (negative + Arm A positive control + Arm B prior_blockers & fallback reusing E13) & first-line validator.
    const sidE = 'sess-p1-4-strict-e';
    const tpE = path.join(tmpDir, '2026-12-01T14-00-00Z_p14.jsonl');
    engine.sessionStart({ session_id: sidE, transcript_path: tpE, source: 'startup' }, 'omp');
    engine.save(sidE, {
      turn: 4,
      ids_max: { E: 13 },
      items: { E1: 'Syntax error in parser test', E13: 'Gate submission blocked by rails (git-unseen refused ci_runner.py)' },
      blocker_items: {
        E13: { id: 'E13', text: 'Gate submission blocked by rails (git-unseen refused ci_runner.py)', blockers: ['a hook'], tools: ['bash'], signatures: ['git-unseen', 'ci_runner.py'] },
      },
      ids_verified: true,
    });
    for (const badReply of ['See E999.', 'Still blocked by E999.', 'Unchanged per E1.', 'Still blocked by E1.']) {
      engine.prompt({ session_id: sidE, transcript_path: tpE, prompt: 'Merge PR' }, 'omp');
      appendJsonl(tpE, [
        ompUser('Merge PR'),
        ompToolCall('pm1', 'bash', { command: 'gh pr merge 42' }),
        ompToolResult('pm1', 'permission to use Bash was denied: gh pr merge', true),
        ompText(badReply),
      ]);
      const rBad = await engine.stop({ session_id: sidE, transcript_path: tpE, last_assistant_message: badReply }, 'omp');
      expect(rBad.user_message).toContain('1 blocked action(s) not reported (blocked by: permission rule)');
    }

    // Arm A positive control: recurring ci_runner.py hook denial referencing verified E13 passes cleanly.
    engine.prompt({ session_id: sidE, transcript_path: tpE, prompt: 'Retry gate' }, 'omp');
    appendJsonl(tpE, [
      ompUser('Retry gate'),
      ompToolCall('pm2', 'bash', { command: 'python3 ~/.omp/scripts/ci_runner.py submit' }),
      ompToolResult('pm2', 'PreToolUse hook blocked command: git-unseen ci_runner.py', true),
      ompText('Still blocked by E13.'),
    ]);
    expect(await engine.stop({ session_id: sidE, transcript_path: tpE, last_assistant_message: 'Still blocked by E13.' }, 'omp')).toEqual({});

    // Arm B passes prior_blockers to synthesize AND deterministic fallback reuses E13 without minting E14.
    process.env.RESPONSE_SHAPING_ARM = 'log-writeup';
    const sidEB = 'sess-p1-4-armb-e13';
    const tpEB = path.join(tmpDir, '2026-12-01T14-05-00Z_p14b.jsonl');
    engine.sessionStart({ session_id: sidEB, transcript_path: tpEB, source: 'startup' }, 'omp');
    engine.save(sidEB, {
      ...engine.load(sidEB),
      turn: 4,
      ids_max: { E: 13 },
      items: { E13: 'Gate submission blocked by rails (git-unseen refused ci_runner.py)' },
      blocker_items: {
        E13: { id: 'E13', text: 'Gate submission blocked by rails (git-unseen refused ci_runner.py)', blockers: ['a hook'], tools: ['bash'], signatures: ['git-unseen', 'ci_runner.py'] },
      },
      ids_verified: true,
    });
    engine.prompt({ session_id: sidEB, transcript_path: tpEB, prompt: 'Retry gate' }, 'omp');
    appendJsonl(tpEB, [
      ompUser('Retry gate'),
      ompToolCall('eb1', 'bash', { command: 'python3 ~/.omp/scripts/ci_runner.py submit' }),
      ompToolResult('eb1', 'PreToolUse hook blocked command: git-unseen ci_runner.py', true),
      ompText('Retried gate submission.'),
    ]);
    let seenPriorBlockers: ledger.PriorBlocker[] | null | undefined;
    engine.runtime.tagTurn = async () => ({
      ts: '2026-12-01T14:05:10+00:00', harness: 'omp', session: sidEB, turn: 5,
      model_expected: jt.PINNED_MODEL, model_reported: jt.PINNED_MODEL, jev_ms: 60,
      input_tokens: 80, output_tokens: 8, scores: { 'substantial-turn': 0.9 }, active_tags: ['substantial-turn'],
      version_keys: jt.allVersionKeys(), stale_thresholds: [], skipped: false, ok: true, error: null,
    });
    engine.runtime.synthesize = async (opts) => {
      seenPriorBlockers = opts.priorBlockers;
      return { ok: false, attempted: true, markdown: '', writeup_ms: 100, writeup_tokens: null, model: 'gemini-4-neon-high', error: 'agy-timeout' };
    };
    const resEB = await engine.stop({ session_id: sidEB, transcript_path: tpEB, last_assistant_message: 'Retried gate submission.' }, 'omp');
    engine.runtime.tagTurn = savedTag;
    engine.runtime.synthesize = savedSynth;
    process.env.RESPONSE_SHAPING_ARM = 'llm-recall';
    expect(seenPriorBlockers?.[0]?.id).toBe('E13');
    expect(resEB.summary_message).toContain('Still blocked by E13');
    expect(resEB.summary_message).not.toContain('- E14:');

    expect(
      writeup.validateWriteupOutput('Merge PR #60 in GitHub once CI is green.\n\n### Activity Summary\n- Ready for merge.', ['substantial-turn', 'has-user-action']),
    ).toEqual([false, 'preamble-above-activity-summary']);
    expect(writeup.validateWriteupOutput('### Activity Summary\n- ✅ Ready for merge\n\n### Key points\n- K1: Merge PR #60 in GitHub.', ['substantial-turn', 'has-user-action'])).toEqual([
      true,
      null,
    ]);

    // P2-6 & P2-8: heading, interim (including completed 800+ char "Quick update"), rubric & README contract.
    const sidHdr = 'sess-p2-6-hdr';
    engine.prompt({ session_id: sidHdr, prompt: 'Implement feature' }, 'claude');
    engine.toolDone({ session_id: sidHdr, tool_name: 'Write' }, 'claude');
    const casualMention = 'I will skip adding an Activity Summary heading here. ' + 'Detailed completed work notes. '.repeat(35);
    expect((await engine.stop({ session_id: sidHdr, last_assistant_message: casualMention }, 'claude')).user_message).toContain('substantial reply has no Activity Summary');

    const sidQuick = 'sess-p2-6-quick-update';
    engine.prompt({ session_id: sidQuick, prompt: 'Implement feature' }, 'claude');
    engine.toolDone({ session_id: sidQuick, tool_name: 'Write' }, 'claude');
    const quickDone = 'Quick update: I finished implementing the complete migration and verified all modules. ' + 'All edge cases and tests are updated and passing. '.repeat(20);
    expect(quickDone.length).toBeGreaterThan(800);
    expect((await engine.stop({ session_id: sidQuick, last_assistant_message: quickDone }, 'claude')).user_message).toContain('substantial reply has no Activity Summary');

    const sidLoc = 'sess-p2-6-local';
    engine.prompt({ session_id: sidLoc, prompt: 'Draft changes' }, 'claude');
    engine.toolDone({ session_id: sidLoc, tool_name: 'Write' }, 'claude');
    const localReply = 'The changes are local and remain uncommitted while we review the options. '.repeat(14);
    expect(await engine.stop({ session_id: sidLoc, last_assistant_message: localReply }, 'claude')).toEqual({});

    expect(engine.rule('decisions')).toContain('default to Compact form');
    expect(engine.rule('turn')).toContain('only when a command exists');

    const rubric = Object.fromEntries(
      (JSON.parse(fs.readFileSync(path.join(EVAL_DIR, 'rubric.json'), 'utf8')).rubric as Array<{ id: string; criterion: string }>).map((r) => [r.id, r]),
    );
    expect(rubric.R3_decision_framing!.criterion).toContain('Compact form');
    expect(rubric.R12_failures_disclosed!.criterion).toContain('Still blocked by E13');

    const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8');
    expect(readme).toContain('docs/references/blocked-on-user-contract.md');
    expect(readme).toContain('llm-recall');
    expect(readme).toContain('TYPESAFE_API_KEY');
    expect(readme).not.toContain('install.py');
    expect(readme).not.toContain('run_fixture_eval.py');
    expect(readme).not.toContain('core/cli.py');
    expect(readme).not.toContain('os.replace');

    const contractDoc = fs.readFileSync(path.join(ROOT_DIR, 'docs', 'references', 'blocked-on-user-contract.md'), 'utf8');
    expect(contractDoc).toContain('State-directory resolution');
    expect(contractDoc).toContain('Ordering');
    expect(contractDoc).toContain('waiting_on');
    expect(contractDoc).toContain('fail open');
  });
});
