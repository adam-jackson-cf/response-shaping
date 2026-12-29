/**
 * Unit and CLI subprocess tests for the native Antigravity CLI (agy) adapter.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as cli from '../core/cli.ts';
import * as engine from '../core/engine.ts';
import * as jt from '../core/jev_tagger.ts';
import * as tf from '../core/turn_facts.ts';
import * as rsInstall from '../install.ts';

const ROOT_DIR = path.resolve(import.meta.dir, '..');
const CLI_PATH = path.join(ROOT_DIR, 'core', 'cli.ts');
const AGY_ADAPTER_DIR = path.join(ROOT_DIR, 'adapters', 'antigravity');

function agyUser(text: string, stepIndex = 0, ts = '2026-12-05T10:00:00Z') {
  return {
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: ts,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>`,
  };
}

function agyCheckpoint(stepIndex = 1, ts = '2026-12-05T10:00:01Z') {
  return {
    step_index: stepIndex,
    source: 'SYSTEM',
    type: 'CHECKPOINT',
    status: 'DONE',
    created_at: ts,
    content: '# Resuming from a compaction\nSummary...',
  };
}

function agyToolCalls(calls: unknown[], stepIndex = 1, ts = '2026-12-05T10:00:02Z', content?: string) {
  const rec: Record<string, unknown> = {
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: ts,
    tool_calls: calls,
  };
  if (content !== undefined) rec.content = content;
  return rec;
}

function agyToolResult(content: string, stepIndex = 2, status = 'DONE', error?: string, ts = '2026-12-05T10:00:03Z') {
  const rec: Record<string, unknown> = {
    step_index: stepIndex,
    source: 'MODEL',
    type: 'GENERIC',
    status,
    created_at: ts,
    content,
  };
  if (error !== undefined) rec.error = error;
  return rec;
}

function agyReply(text: string, stepIndex = 3, ts = '2026-12-05T10:00:05Z') {
  return {
    step_index: stepIndex,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: ts,
    content: text,
  };
}

function appendJsonl(filePath: string, records: unknown[]) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

describe('Antigravity adapter', () => {
  let tmpDir: string;
  let stateDir: string;
  let origState: string;
  let origKind: string;
  let origSuppressed: boolean;
  let origTagTurn: typeof engine.runtime.tagTurn;
  let origSynthesize: typeof engine.runtime.synthesize;
  let origEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-agy-test-'));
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
    delete process.env.RESPONSE_SHAPING_SUPPRESS;
    delete process.env.LAND_GATE_WORKER;
    jt.clearKeyCache();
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
    jt.clearKeyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeTranscriptPath = (convId = 'ec33ebf9-0cba-4100-8142-c61503f6c587') =>
    path.join(tmpDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');

  const readJsonl = (relPath: string): Record<string, unknown>[] => {
    const p = path.join(stateDir, relPath);
    if (!fs.existsSync(p)) return [];
    return fs.readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  };

  const runCliSubprocess = (native: string, payload: Record<string, unknown>, extraEnv?: Record<string, string>) => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== 'RESPONSE_SHAPING_FORCE' && k !== 'RESPONSE_SHAPING_SUPPRESS' && k !== 'LAND_GATE_WORKER') env[k] = v;
    }
    env.RESPONSE_SHAPING_STATE_DIR = stateDir;
    env.RESPONSE_SHAPING_ARM = 'llm-recall';
    Object.assign(env, extraEnv ?? {});
    const proc = spawnSync('bun', [CLI_PATH, 'antigravity', native], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env,
      timeout: 15000,
    });
    expect(proc.status).toBe(0);
    expect(proc.stderr).toBe('');
    return JSON.parse(proc.stdout) as Record<string, unknown>;
  };

  test('events_antigravity and facts extraction', () => {
    const tp = makeTranscriptPath('conv-parse-1');
    appendJsonl(tp, [
      agyUser('Fix the parser and push branch', 0, '2026-12-05T10:00:00Z'),
      agyCheckpoint(1, '2026-12-05T10:00:01Z'),
      agyToolCalls(
        [
          { name: 'write_file', args: { Path: '"/repo/app.py"', Content: '"print(1)"' } },
          { name: 'edit_file', args: { Path: '"/repo/failed.py"', Target: '"a"', Replacement: '"b"' } },
          { name: 'run_command', args: { CommandLine: '"pytest tests/test_app.py"' } },
          { name: 'run_command', args: { CommandLine: '"bash scripts/gate.sh"' } },
          { name: 'run_command', args: { CommandLine: '"git push origin feat"' } },
          { name: 'run_command', args: { CommandLine: '"git commit --no-verify -m wip"' } },
          { name: 'invoke_subagent', args: { TypeName: '"research"', Role: '"Code Researcher"' } },
        ],
        2,
        '2026-12-05T10:00:02Z',
      ),
      agyToolResult('Running...', 3, 'RUNNING', undefined, '2026-12-05T10:00:02Z'),
      agyToolResult('Created file.', 4, 'DONE', undefined, '2026-12-05T10:00:03Z'),
      agyToolResult('Target not found', 5, 'ERROR', 'target mismatch', '2026-12-05T10:00:04Z'),
      agyToolResult('Command exited with code 1.\n\nCommand output:\n1 failed', 6, 'DONE', undefined, '2026-12-05T10:00:05Z'),
      agyToolResult('Command exited with code 0.\n\nCommand output:\nAll clean.', 7, 'DONE', undefined, '2026-12-05T10:00:06Z'),
      agyToolResult('Command exited with code 0.\n\nCommand output:\nEverything up-to-date', 8, 'DONE', undefined, '2026-12-05T10:00:07Z'),
      agyToolResult(
        'Encountered error in step execution: tool call denied by pre-tool hook: bypass blocked',
        9,
        'ERROR',
        'tool call denied by pre-tool hook: bypass blocked',
        '2026-12-05T10:00:08Z',
      ),
      agyToolResult('Launched subagent.', 10, 'DONE', undefined, '2026-12-05T10:00:09Z'),
      agyReply('Updated app.py and verified.', 11, '2026-12-05T10:00:10Z'),
    ]);

    const events = tf.eventsAntigravity(tp);
    const userEvs = events.filter((e) => e[0] === 'user');
    expect(userEvs).toHaveLength(1);
    expect(userEvs[0]![1]).toBe('Fix the parser and push branch');
    const textEvs = events.filter((e) => e[0] === 'text');
    expect(textEvs[textEvs.length - 1]![1]).toBe('Updated app.py and verified.');

    const f = tf.facts(events);
    expect(f.compacted).toBe(true);
    expect(f.tool_calls).toBe(7);
    expect(f.tool_errors).toBe(3);
    expect(f.subagent_launches).toBe(1);
    expect(f.files_touched).toEqual(['/repo/app.py']);
    expect(f.files_touched).not.toContain('/repo/failed.py');
    expect(f.remote_commands).toEqual(['git push']);
    expect(f.bypasses).toHaveLength(1);
    expect(f.denials).toHaveLength(1);
    expect(f.denials[0]!.blocker).toBe('a hook');
    expect(f.denials[0]!.tool).toBe('run_command');
    expect(f.checks_run).toEqual([
      { cmd: 'pytest tests/test_app.py', passed: false },
      { cmd: 'bash scripts/gate.sh', passed: true },
    ]);
    expect(tf.sessionIdOf('antigravity', tp)).toBe('conv-parse-1');
  });

  test('explicit tool_call_id result leaves FIFO queue for anonymous results', () => {
    const tp = makeTranscriptPath('conv-parse-mixed-ids');
    const withId = { ...agyToolResult('Created file.', 2, 'DONE'), tool_call_id: 'w1' };
    appendJsonl(tp, [
      agyUser('Write and test', 0),
      agyToolCalls(
        [
          { id: 'w1', name: 'write_file', args: { Path: '"/repo/app.py"', Content: '"x"' } },
          { id: 'r1', name: 'run_command', args: { CommandLine: '"pytest"' } },
        ],
        1,
      ),
      withId,
      agyToolResult('Command exited with code 1.\n\nCommand output:\n1 failed', 3, 'DONE'),
    ]);
    const f = tf.facts(tf.eventsAntigravity(tp));
    expect(f.files_touched).toEqual(['/repo/app.py']);
    expect(f.checks_run).toEqual([{ cmd: 'pytest', passed: false }]);
  });

  test('session_kind detects interactive vs subagent', () => {
    const tpInt = makeTranscriptPath('conv-interactive');
    appendJsonl(tpInt, [agyUser('Run tests')]);
    expect(tf.sessionKind('antigravity', tpInt, '/tmp/project')).toBe('interactive');

    const tpSub = makeTranscriptPath('conv-subagent');
    appendJsonl(tpSub, [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-05T10:00:00Z',
        content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-05T10:00:00Z sender=parent-123 content=Do X\n</SYSTEM_MESSAGE>',
      },
    ]);
    expect(tf.sessionKind('antigravity', tpSub, '/tmp/project')).toBe('subagent');
  });

  test('PreInvocation rule injection and deferred PostToolUse delivery + checkpoint refresh', async () => {
    process.env.RESPONSE_SHAPING_ARM = 'llm-recall';
    delete process.env.RESPONSE_SHAPING_SUPPRESS;
    const sid = 'conv-preinv-1';
    const tp = makeTranscriptPath(sid);

    const startOut = await cli.handle('antigravity', 'SessionStart', { conversationId: sid, transcriptPath: tp, cwd: '/repo' });
    const startMsg = ((startOut.injectSteps as any[])[0].systemMessage.systemMessage as string);
    expect(startMsg).toContain('# Reply shaping');

    appendJsonl(tp, [agyUser('Implement feature A', 0)]);
    const p1 = await cli.handle('antigravity', 'PreInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      cwd: '/repo',
      invocationNum: 1,
      lastUserInput: 'Implement feature A',
    });
    expect(p1).toEqual({});
    expect(engine.load(sid).turn).toBe(1);

    const pt = await cli.handle('antigravity', 'PostToolUse', {
      conversationId: sid,
      transcriptPath: tp,
      cwd: '/repo',
      toolCall: { id: 'tc1', name: 'write_file', args: { Path: '/repo/a.ts' } },
    });
    expect(pt).toEqual({});

    const p2 = await cli.handle('antigravity', 'PreInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      cwd: '/repo',
      invocationNum: 2,
      lastUserInput: 'Implement feature A',
    });
    expect(p2.terminationBehavior).toBe('');
    const injectedCtx = ((p2.injectSteps as any[])[0].systemMessage.systemMessage as string);
    expect(injectedCtx).toContain('# Reply shaping: substantial completion');
    expect(injectedCtx).toContain('## Conditional completion skeleton');
    expect(engine.load(sid).turn).toBe(1);
    expect(engine.load(sid).tools).toBe(1);

    const p3 = await cli.handle('antigravity', 'PreInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      cwd: '/repo',
      invocationNum: 3,
      lastUserInput: 'Implement feature A',
    });
    expect(p3).toEqual({});

    appendJsonl(tp, [agyCheckpoint(5)]);
    const p4 = await cli.handle('antigravity', 'PreInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      cwd: '/repo',
      invocationNum: 4,
      lastUserInput: 'Implement feature A',
    });
    expect(((p4.injectSteps as any[])[0].systemMessage.systemMessage as string)).toContain('# Reply shaping');
    const st4 = engine.load(sid);
    expect(st4.turn).toBe(1);
    expect(st4.injected).toBe(false);
    expect(st4.completion_rules_delivered).toBe(false);

    const p5 = await cli.handle('antigravity', 'PreInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      cwd: '/repo',
      invocationNum: 5,
      lastUserInput: 'Implement feature A',
    });
    expect(p5).toEqual({});

    const sid2 = 'conv-no-start';
    const tp2 = makeTranscriptPath(sid2);
    appendJsonl(tp2, [agyUser('Fix bug B', 0)]);
    const pFresh = await cli.handle('antigravity', 'PreInvocation', {
      conversationId: sid2,
      transcriptPath: tp2,
      cwd: '/repo',
      invocationNum: 1,
      lastUserInput: 'Fix bug B',
    });
    expect(((pFresh.injectSteps as any[])[0].systemMessage.systemMessage as string)).toContain('# Reply shaping');
  });

  test('PreToolUse gates bypass and ask_question', async () => {
    process.env.RESPONSE_SHAPING_ARM = 'llm-recall';
    delete process.env.RESPONSE_SHAPING_SUPPRESS;
    const sid = 'conv-pretool-1';
    await cli.handle('antigravity', 'PreInvocation', { conversationId: sid, invocationNum: 1, lastUserInput: 'Commit my changes' });

    expect(
      await cli.handle('antigravity', 'PreToolUse', {
        conversationId: sid,
        toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'git status' } },
      }),
    ).toEqual({ decision: 'allow' });

    const ask = await cli.handle('antigravity', 'PreToolUse', {
      conversationId: sid,
      toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'git commit --no-verify -m wip' } },
    });
    expect(ask.decision).toBe('ask');
    expect(String(ask.reason)).toContain('bypasses git hooks');

    const qBad = await cli.handle('antigravity', 'PreToolUse', {
      conversationId: sid,
      toolCall: {
        id: 't3',
        name: 'ask_question',
        args: { questions: [{ question: 'Pick strategy', options: ['Option A', 'Option B'] }] },
      },
    });
    expect(qBad.decision).toBe('deny');
    expect(String(qBad.reason)).toContain('(Recommended)');

    const qOk = await cli.handle('antigravity', 'PreToolUse', {
      conversationId: sid,
      toolCall: {
        id: 't4',
        name: 'ask_question',
        args: { questions: [{ question: 'Pick strategy', options: ['(Recommended) Option A', 'Option B'] }] },
      },
    });
    expect(qOk).toEqual({ decision: 'allow' });
  });

  test('PostInvocation user_markdown card delivery Arm B and Stop dedup', async () => {
    process.env.RESPONSE_SHAPING_ARM = 'log-writeup';
    delete process.env.RESPONSE_SHAPING_SUPPRESS;
    const sid = 'conv-arm-b-1';
    const tp = makeTranscriptPath(sid);
    appendJsonl(tp, [agyUser('Refactor engine module', 0)]);

    let jevCalls = 0;
    let wuCalls = 0;
    engine.runtime.tagTurn = async () => {
      jevCalls += 1;
      return {
        ts: '2026-12-05T10:00:05+00:00',
        harness: 'antigravity',
        session: sid,
        turn: 1,
        model_expected: jt.PINNED_MODEL,
        model_reported: jt.PINNED_MODEL,
        jev_ms: 120,
        input_tokens: 100,
        output_tokens: 10,
        scores: { 'substantial-turn': 0.91, 'has-scope-choice': 0.85 },
        active_tags: ['substantial-turn', 'has-scope-choice'],
        version_keys: jt.allVersionKeys(),
        stale_thresholds: [],
        skipped: false,
        ok: true,
        error: null,
      };
    };
    engine.runtime.synthesize = async () => {
      wuCalls += 1;
      return {
        ok: true,
        attempted: true,
        markdown: '### Activity Summary\n- Refactored engine cleanly.\n\n### Key points\n- K1: Added Antigravity adapter.',
        writeup_ms: 420,
        writeup_tokens: 110,
        model: 'gemini-test',
        error: null,
      };
    };

    const startOut = await cli.handle('antigravity', 'SessionStart', { conversationId: sid, transcriptPath: tp });
    expect((startOut.injectSteps as any[])[0].systemMessage.systemMessage).toBe(engine.ARM_B_HINT);

    await cli.handle('antigravity', 'PreInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      invocationNum: 1,
      lastUserInput: 'Refactor engine module',
    });

    appendJsonl(tp, [
      agyToolCalls([{ name: 'write_file', args: { Path: '"/repo/core/engine.ts"' } }], 1),
      agyToolResult('Updated file.', 2),
    ]);
    const midOut = await cli.handle('antigravity', 'PostInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      invocationNum: 1,
      lastUserInput: 'Refactor engine module',
    });
    expect(midOut).toEqual({});
    expect(jevCalls).toBe(0);
    expect(wuCalls).toBe(0);

    appendJsonl(tp, [agyReply('Done refactoring engine.ts.', 3)]);
    const postOut = await cli.handle('antigravity', 'PostInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      invocationNum: 2,
      lastUserInput: 'Refactor engine module',
    });
    expect(postOut.terminationBehavior).toBe('');
    expect(postOut.injectSteps).toHaveLength(1);
    const sm = (postOut.injectSteps as any[])[0].systemMessage;
    expect(sm.systemMessage).toBe('');
    expect(sm.metadata.user_markdown).toContain('### Activity Summary');
    expect(sm.metadata.user_markdown).toContain('K1: Added Antigravity adapter.');
    expect(jevCalls).toBe(1);
    expect(wuCalls).toBe(1);

    const stopOut = await cli.handle('antigravity', 'Stop', {
      conversationId: sid,
      transcriptPath: tp,
      executionNum: 1,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    });
    expect(stopOut).toEqual({ decision: 'allow' });
    expect(jevCalls).toBe(1);
    expect(wuCalls).toBe(1);

    const ledgerRows = readJsonl(path.join('ledger', `${sid}.jsonl`));
    expect(ledgerRows).toHaveLength(1);
    expect(ledgerRows[0]!.files_touched).toEqual(['/repo/core/engine.ts']);

    const wuRows = readJsonl(path.join('writeups', `${sid}.jsonl`));
    expect(wuRows).toHaveLength(1);
    expect(wuRows[0]!.rendered).toBe(true);
  });

  test('PostInvocation Arm A heavy telemetry and turn-2 item references', async () => {
    process.env.RESPONSE_SHAPING_ARM = 'llm-recall';
    delete process.env.RESPONSE_SHAPING_SUPPRESS;
    const sid = 'conv-arm-a-telemetry';
    const tp = makeTranscriptPath(sid);
    appendJsonl(tp, [agyUser('Run long audit', 0, '2026-12-05T10:00:00Z')]);

    await cli.handle('antigravity', 'SessionStart', { conversationId: sid, transcriptPath: tp });
    await cli.handle('antigravity', 'PreInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      invocationNum: 1,
      lastUserInput: 'Run long audit',
    });

    appendJsonl(tp, [
      agyToolCalls([{ name: 'read_file', args: { Path: '"/repo/a.ts"' } }], 1, '2026-12-05T10:00:05Z'),
      agyToolResult('contents', 2, 'DONE', undefined, '2026-12-05T10:06:30Z'),
      agyReply('### Activity Summary\n- Audited a.ts.\n\n### Key points\n- K1: Parser handles agy logs cleanly.', 3, '2026-12-05T10:06:35Z'),
    ]);
    const postOut = await cli.handle('antigravity', 'PostInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      invocationNum: 2,
      lastUserInput: 'Run long audit',
    });
    const sm = (postOut.injectSteps as any[])[0].systemMessage;
    expect(sm.systemMessage).toBe('');
    expect(sm.metadata.user_markdown).toContain('Run telemetry:');

    const stopOut = await cli.handle('antigravity', 'Stop', {
      conversationId: sid,
      transcriptPath: tp,
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
    });
    expect(stopOut).toEqual({ decision: 'allow' });

    appendJsonl(tp, [agyCheckpoint(4, '2026-12-05T10:07:00Z'), agyUser('Expand on K1 please', 5, '2026-12-05T10:07:05Z')]);
    const pre2 = await cli.handle('antigravity', 'PreInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      invocationNum: 1,
      lastUserInput: 'Expand on K1 please',
    });
    const ctx2 = (pre2.injectSteps as any[])[0].systemMessage.systemMessage as string;
    expect(ctx2).toContain('# Reply shaping');
    expect(ctx2).toContain('K1: Parser handles agy logs cleanly.');
    expect(ctx2).toContain('continue from: K2');
    expect(engine.load(sid).turn).toBe(2);
  });

  test('PostInvocation surfaces unreported facts and Stop always allows (surface-only parity)', async () => {
    process.env.RESPONSE_SHAPING_ARM = 'llm-recall';
    delete process.env.RESPONSE_SHAPING_SUPPRESS;
    const sid = 'conv-stop-parity-1';
    const tp = makeTranscriptPath(sid);
    appendJsonl(tp, [agyUser('Ship the fix', 0)]);

    await cli.handle('antigravity', 'SessionStart', { conversationId: sid, transcriptPath: tp });
    await cli.handle('antigravity', 'PreInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      invocationNum: 1,
      lastUserInput: 'Ship the fix',
    });

    appendJsonl(tp, [
      agyToolCalls(
        [
          { name: 'run_command', args: { CommandLine: '"git push origin feat"' } },
          { name: 'run_command', args: { CommandLine: '"git commit --no-verify -m wip"' } },
        ],
        1,
      ),
      agyToolResult('Command exited with code 0.\n\nCommand output:\nTo github.com:org/repo.git', 2),
      agyToolResult('tool call denied by pre-tool hook: blocked', 3, 'ERROR', 'tool call denied by pre-tool hook: blocked'),
      agyReply('All done with local edits; see [report](/tmp/audit-123/report.md).', 4),
    ]);

    const post1 = await cli.handle('antigravity', 'PostInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      invocationNum: 2,
      lastUserInput: 'Ship the fix',
    });
    expect(post1.terminationBehavior).toBe('');
    const sm = (post1.injectSteps as any[])[0].systemMessage;
    expect(sm.systemMessage).toBe('');
    const md = sm.metadata.user_markdown as string;
    expect(md).toContain('git push');
    expect(md).toContain('blocked action');
    expect(md).toContain('ephemeral /tmp path');

    const stop1 = await cli.handle('antigravity', 'Stop', {
      conversationId: sid,
      transcriptPath: tp,
      executionNum: 1,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    });
    expect(stop1).toEqual({ decision: 'allow' });
    expect(engine.load(sid).agy_turn_finished).toBe(true);

    appendJsonl(tp, [agyUser('Any issues?', 5)]);
    const pre2 = await cli.handle('antigravity', 'PreInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      invocationNum: 1,
      lastUserInput: 'Any issues?',
    });
    const ctx2 = (pre2.injectSteps as any[])[0].systemMessage.systemMessage as string;
    expect(ctx2).toContain('Response-shaping check on your previous reply');
    expect(ctx2).toContain('git push');
    expect(engine.load(sid).turn).toBe(2);

    const stopCancel = await cli.handle('antigravity', 'Stop', {
      conversationId: 'conv-cancel-1',
      executionNum: 1,
      terminationReason: 'USER_CANCELED',
      continuationActive: false,
    });
    expect(stopCancel).toEqual({ decision: 'allow' });
  });

  test('CLI subprocess end-to-end camelCase roundtrip', () => {
    const sid = 'conv-subproc-1';
    const tp = makeTranscriptPath(sid);
    appendJsonl(tp, [agyUser('Check status', 0)]);

    const outStart = runCliSubprocess('SessionStart', { conversationId: sid, transcriptPath: tp, cwd: '/repo' });
    expect((outStart.injectSteps as any[])[0].systemMessage.systemMessage).toContain('# Reply shaping');

    appendJsonl(tp, [
      agyToolCalls([{ name: 'run_command', args: { CommandLine: '"git push origin feat"' } }], 1),
      agyToolResult('Command exited with code 0.\n\nCommand output:\nok', 2),
      agyReply('Finished local check.', 3),
    ]);
    const outPost = runCliSubprocess('PostInvocation', {
      conversationId: sid,
      transcriptPath: tp,
      invocationNum: 2,
      lastUserInput: 'Check status',
    });
    expect((outPost.injectSteps as any[])[0].systemMessage.metadata.user_markdown).toContain('git push');

    const outStop = runCliSubprocess('Stop', {
      conversationId: sid,
      transcriptPath: tp,
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
    });
    expect(outStop).toEqual({ decision: 'allow' });
  });

  test('Antigravity A/B assignment and suppress headless guards', async () => {
    delete process.env.RESPONSE_SHAPING_ARM;
    delete process.env.RESPONSE_SHAPING_AB_HARNESSES;
    delete process.env.RESPONSE_SHAPING_AB_SALT;
    // Default (no opt-in env) routes 100% of sessions to Arm A (llm-recall) so zero API keys are needed.
    expect(new Set(Array.from({ length: 20 }, (_, i) => engine.assignArm(`agy-default-${i}`, 'antigravity')))).toEqual(new Set(['llm-recall']));

    process.env.RESPONSE_SHAPING_AB_HARNESSES = 'claude,omp,antigravity';
    const arms = Array.from({ length: 100 }, (_, i) => engine.assignArm(`agy-sess-${i}`, 'antigravity'));
    expect(arms.filter((a) => a === 'llm-recall').length).toBeGreaterThan(30);
    expect(arms.filter((a) => a === 'log-writeup').length).toBeGreaterThan(30);

    process.env.RESPONSE_SHAPING_SUPPRESS = '1';
    delete process.env.RESPONSE_SHAPING_FORCE;
    expect(await cli.handle('antigravity', 'SessionStart', { conversationId: 'conv-sup' })).toEqual({});

    const tpWu = makeTranscriptPath('conv-writeup-internal');
    appendJsonl(tpWu, [
      agyUser('/plan You produce a crisp, standalone companion structured summary card in Markdown for one completed coding-agent turn.'),
    ]);
    expect(tf.sessionKind('antigravity', tpWu, '/tmp/rs-writeup-xyz')).toBe('headless');

    const tpJudge = makeTranscriptPath('conv-judge-internal');
    appendJsonl(tpJudge, [agyUser('You are judge 1 of 2, scoring one real agent completion message.')]);
    expect(tf.sessionKind('antigravity', tpJudge, '/tmp/rs-judge-xyz')).toBe('headless');
  });

  test('LAND_GATE_WORKER suppresses all Antigravity hooks including PreToolUse and overrides RESPONSE_SHAPING_FORCE', async () => {
    const sid = 'conv-land-gate-worker';
    const tp = makeTranscriptPath(sid);
    appendJsonl(tp, [
      agyUser('Repair the failing test and output JSON matching schema.'),
      agyCheckpoint(1),
      agyToolCalls([{ name: 'write_file', args: { Path: '"/repo/a.ts"' } }], 2),
      agyToolResult('ok', 3),
      agyReply('{"status":"repaired","summary":"fixed"}', 4),
    ]);

    for (const val of ['1', 'true']) {
      const extra = { LAND_GATE_WORKER: val, RESPONSE_SHAPING_FORCE: '1' };
      expect(runCliSubprocess('SessionStart', { conversationId: sid, transcriptPath: tp }, extra)).toEqual({});
      expect(runCliSubprocess('PreInvocation', {
        conversationId: sid,
        transcriptPath: tp,
        invocationNum: 1,
        lastUserInput: 'Repair the failing test and output JSON matching schema.',
      }, extra)).toEqual({});
      expect(runCliSubprocess('PreToolUse', {
        conversationId: sid,
        transcriptPath: tp,
        toolCall: { id: 'tc1', name: 'run_command', args: { CommandLine: 'git commit --no-verify -m x' } },
      }, extra)).toEqual({ decision: 'allow' });
      expect(runCliSubprocess('PreToolUse', {
        conversationId: sid,
        transcriptPath: tp,
        toolCall: { id: 'tc2', name: 'ask_question', args: { questions: [{ question: 'Pick?', options: ['a', 'b'] }] } },
      }, extra)).toEqual({ decision: 'allow' });
      expect(runCliSubprocess('PostToolUse', {
        conversationId: sid,
        transcriptPath: tp,
        toolCall: { id: 'tc3', name: 'write_file', args: { Path: '/repo/a.ts' } },
      }, extra)).toEqual({});
      expect(runCliSubprocess('PostInvocation', {
        conversationId: sid,
        transcriptPath: tp,
        invocationNum: 1,
        lastUserInput: 'Repair the failing test and output JSON matching schema.',
      }, extra)).toEqual({});
      expect(runCliSubprocess('Stop', {
        conversationId: sid,
        transcriptPath: tp,
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      }, extra)).toEqual({ decision: 'allow' });
    }

    expect(fs.existsSync(path.join(stateDir, `${sid}.json`))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, `${sid}.anchor`))).toBe(false);
    const evs = readJsonl('events.jsonl').filter((e) => e.session === sid);
    expect(evs.length).toBe(14);
    expect(evs.every((e) => e.suppressed === true && e.kind === 'headless' && (e.fired as unknown[]).length === 0)).toBe(true);

    // Negative control: LAND_GATE_WORKER=0 leaves interactive Antigravity SessionStart active.
    const activeStart = runCliSubprocess('SessionStart', { conversationId: 'conv-lgw-zero', transcriptPath: tp }, { LAND_GATE_WORKER: '0' });
    expect(((activeStart.injectSteps as any[])[0]).systemMessage.systemMessage).toContain('# Reply shaping: every user-facing message');
  });

  test('subagent session suppressed except PreToolUse safety gate', async () => {
    process.env.RESPONSE_SHAPING_ARM = 'llm-recall';
    delete process.env.RESPONSE_SHAPING_FORCE;
    delete process.env.RESPONSE_SHAPING_SUPPRESS;
    const sid = 'conv-sub-suppressed';
    const tp = makeTranscriptPath(sid);
    appendJsonl(tp, [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-05T10:00:00Z',
        content: '[Message] timestamp=2026-12-05T10:00:00Z sender=parent-1 content=work',
      },
    ]);
    expect(await cli.handle('antigravity', 'SessionStart', { conversationId: sid, transcriptPath: tp })).toEqual({});
    expect(await cli.handle('antigravity', 'PreInvocation', { conversationId: sid, transcriptPath: tp })).toEqual({});
    expect(await cli.handle('antigravity', 'PostInvocation', { conversationId: sid, transcriptPath: tp })).toEqual({});
    expect(await cli.handle('antigravity', 'Stop', { conversationId: sid, transcriptPath: tp })).toEqual({ decision: 'allow' });
    expect(fs.existsSync(path.join(stateDir, `${sid}.json`))).toBe(false);

    const gate = await cli.handle('antigravity', 'PreToolUse', {
      conversationId: sid,
      transcriptPath: tp,
      toolCall: { id: 'tc1', name: 'run_command', args: { CommandLine: 'git commit --no-verify -m x' } },
    });
    expect(gate.decision).toBe('ask');
  });

  test('checked-in Antigravity plugin bundle is valid and uses Bun/TS', () => {
    expect(rsInstall.validateAntigravityPlugin(AGY_ADAPTER_DIR)).toEqual([]);
    const manifest = JSON.parse(fs.readFileSync(path.join(AGY_ADAPTER_DIR, 'plugin.json'), 'utf8'));
    expect(manifest.name).toBe('response-shaping');

    const hooks = JSON.parse(fs.readFileSync(path.join(AGY_ADAPTER_DIR, 'hooks.json'), 'utf8'));
    const spec = hooks['response-shaping'];
    expect(spec.PostInvocation[0].timeout).toBe(65);
    expect(spec.Stop[0].timeout).toBe(65);
    expect(spec.PostInvocation[0].timeout).toBeGreaterThan(engine.STOP_BUDGET_S.antigravity!);
    expect(spec.Stop[0].timeout).toBeGreaterThan(engine.STOP_BUDGET_S.antigravity!);
    expect(spec.PreToolUse[0].matcher).toBe('run_command|ask_question');
    expect(spec.PostToolUse[0].matcher).toBe('*');
    for (const ev of ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']) {
      expect(spec[ev][0].command).toContain(`antigravity ${ev}`);
      expect(spec[ev][0].command).toContain('.local/bin/response-shaping');
      expect(spec[ev][0].command).not.toContain('python');
    }
    const launcherScript = rsInstall.renderLauncherScript();
    expect(launcherScript).toContain('exec bun');
    expect(launcherScript).toContain('core/cli.ts');
    expect(launcherScript).not.toContain('python');
  });

  test('validator catches invalid plugin manifests and hook layouts', () => {
    const nestedDir = path.join(tmpDir, 'bad_nested');
    fs.mkdirSync(path.join(nestedDir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(nestedDir, 'plugin.json'), JSON.stringify({ name: 'response-shaping' }));
    fs.writeFileSync(path.join(nestedDir, 'hooks', 'hooks.json'), JSON.stringify({ 'response-shaping': {} }));
    const errs = rsInstall.validateAntigravityPlugin(nestedDir);
    expect(errs.some((e) => e.includes('plugin root'))).toBe(true);

    const badDir = path.join(tmpDir, 'bad_fields');
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'plugin.json'), JSON.stringify({ name: '' }));
    fs.writeFileSync(
      path.join(badDir, 'hooks.json'),
      JSON.stringify({
        rs: {
          UserPromptSubmit: [],
          PreInvocation: [{ type: 'http', command: '', timeout: -1 }],
          PreToolUse: [{ hooks: [] }],
        },
      }),
    );
    const joined = rsInstall.validateAntigravityPlugin(badDir).join('\n');
    expect(joined).toContain('name must be a non-empty string');
    expect(joined).toContain('unknown event/field');
    expect(joined).toContain('unsupported handler type');
    expect(joined).toContain('missing non-empty command');
    expect(joined).toContain('timeout must be a positive number');
    expect(joined).toContain('missing matcher string');
  });

  test('install, status override, and uninstall isolated', () => {
    const dst = path.join(tmpDir, 'gemini', 'config', 'plugins', 'response-shaping');
    const cfg = path.join(tmpDir, 'gemini', 'config', 'config.json');

    expect(rsInstall.antigravityEnabled(dst, cfg)).toBe(false);
    rsInstall.antigravityInstall(AGY_ADAPTER_DIR, dst);
    expect(fs.existsSync(path.join(dst, 'plugin.json'))).toBe(true);
    expect(fs.existsSync(path.join(dst, 'hooks.json'))).toBe(true);
    expect(rsInstall.antigravityEnabled(dst, cfg)).toBe(true);

    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    fs.writeFileSync(cfg, JSON.stringify({ plugins: { 'response-shaping': { enabled: false } } }));
    expect(rsInstall.antigravityEnabled(dst, cfg)).toBe(false);

    fs.writeFileSync(cfg, JSON.stringify({ plugins: { 'response-shaping': { enabled: true } } }));
    expect(rsInstall.antigravityEnabled(dst, cfg)).toBe(true);

    rsInstall.antigravityUninstall(dst);
    expect(fs.existsSync(dst)).toBe(false);
    expect(rsInstall.antigravityEnabled(dst, cfg)).toBe(false);
  });
});
