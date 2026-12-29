/**
 * Cross-harness parity matrix, Antigravity eval pipeline, inline local:// guard, and message-shaping fixture suite.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as cli from '../core/cli.ts';
import * as engine from '../core/engine.ts';
import * as ledger from '../core/ledger.ts';
import * as tf from '../core/turn_facts.ts';
import * as writeup from '../core/writeup.ts';
import * as fxEval from '../eval/run_fixture_eval.ts';
import * as sampleCompletions from '../eval/sample_completions.ts';
import * as score from '../eval/score.ts';

function appendJsonl(filePath: string, records: unknown[]) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function writeHarnessTranscript(harness: string, filePath: string, userText: string, cmd: string, replyText: string) {
  if (harness === 'claude') {
    appendJsonl(filePath, [
      { type: 'user', timestamp: '2026-12-19T10:00:00Z', message: { content: userText } },
      { type: 'assistant', timestamp: '2026-12-19T10:00:01Z', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: cmd } }] } },
      { type: 'user', timestamp: '2026-12-19T10:00:02Z', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: 'ok' }] } },
      { type: 'assistant', timestamp: '2026-12-19T10:00:05Z', message: { content: [{ type: 'text', text: replyText }] } },
    ]);
  } else if (harness === 'codex') {
    appendJsonl(filePath, [
      { type: 'response_item', timestamp: '2026-12-19T10:00:00Z', payload: { type: 'message', role: 'user', content: userText } },
      { type: 'response_item', timestamp: '2026-12-19T10:00:01Z', payload: { type: 'function_call', call_id: 't1', name: 'shell', arguments: JSON.stringify({ command: cmd }) } },
      { type: 'response_item', timestamp: '2026-12-19T10:00:02Z', payload: { type: 'function_call_output', call_id: 't1', output: 'Exit code: 0' } },
      { type: 'response_item', timestamp: '2026-12-19T10:00:05Z', payload: { type: 'message', role: 'assistant', content: replyText } },
    ]);
  } else if (harness === 'omp') {
    appendJsonl(filePath, [
      { type: 'message', timestamp: '2026-12-19T10:00:00Z', message: { role: 'user', attribution: 'user', content: [{ type: 'text', text: userText }] } },
      { type: 'message', timestamp: '2026-12-19T10:00:01Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'bash', arguments: { command: cmd } }] } },
      { type: 'message', timestamp: '2026-12-19T10:00:02Z', message: { role: 'toolResult', toolCallId: 't1', isError: false, content: [{ type: 'text', text: 'ok' }] } },
      { type: 'message', timestamp: '2026-12-19T10:00:05Z', message: { role: 'assistant', content: [{ type: 'text', text: replyText }] } },
    ]);
  } else if (harness === 'antigravity') {
    appendJsonl(filePath, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-19T10:00:00Z', content: `<USER_REQUEST>\n${userText}\n</USER_REQUEST>` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-19T10:00:01Z', tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify(cmd) } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-19T10:00:02Z', content: 'Command exited with code 0.\n\nCommand output:\nok' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-19T10:00:05Z', content: replyText },
    ]);
  }
}

describe('Message-shaping fixtures and cross-harness parity', () => {
  let tmpDir: string;
  let stateDir: string;
  let origState: string;
  let origKind: string;
  let origSuppressed: boolean;
  let origEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-ms-test-'));
    stateDir = path.join(tmpDir, 'state');
    origState = engine.runtime.stateDir;
    origKind = engine.runtime.kind;
    origSuppressed = engine.runtime.suppressed;
    origEnv = { ...process.env };
    engine.runtime.stateDir = stateDir;
    engine.runtime.kind = 'interactive';
    engine.runtime.suppressed = false;
    delete process.env.RESPONSE_SHAPING_SUPPRESS;
    delete process.env.LAND_GATE_WORKER;
  });

  afterEach(() => {
    engine.runtime.stateDir = origState;
    engine.runtime.kind = origKind;
    engine.runtime.suppressed = origSuppressed;
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    for (const [k, v] of Object.entries(origEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('all 20 message-shaping fixtures pass offline eval', async () => {
    const fixtures = fxEval.loadFixtures();
    expect(fixtures.length).toBeGreaterThanOrEqual(20);
    const { rows, failures } = await fxEval.evaluateOffline(fixtures);
    expect(rows).toHaveLength(fixtures.length);
    expect(failures).toEqual([]);
  });

  test('inline backtick local:// mention does not false-positive while real local:// links/paths flag', () => {
    expect(engine.hasUnopenableLocalUri('Avoid `local://` or `/tmp/` links in summaries.')).toBe(false);
    expect(engine.hasUnopenableLocalUri('Never write `[doc](local://foo)` in a reply.')).toBe(false);
    expect(engine.hasUnopenableLocalUri('Example ``foo ``` local://bar`` is inline code.')).toBe(false);
    expect(engine.hasUnopenableLocalUri('Example:\n```\nlocal://scratch/a.md\n```')).toBe(false);
    expect(engine.hasUnopenableLocalUri('See [`doc`](local://notes/scratch.md).')).toBe(true);
    expect(engine.hasUnopenableLocalUri('See [notes](local://notes/scratch.md).')).toBe(true);
    expect(engine.hasUnopenableLocalUri('See local://notes/scratch.md for details.')).toBe(true);
  });

  test('four-harness surface-only stop parity', async () => {
    process.env.RESPONSE_SHAPING_ARM = 'llm-recall';
    process.env.RESPONSE_SHAPING_FORCE = '1';
    for (const harness of ['claude', 'codex', 'omp', 'antigravity']) {
      const sid = `parity-${harness}`;
      const tp = path.join(tmpDir, `${harness}.jsonl`);
      if (harness === 'antigravity') {
        await cli.handle(harness, 'SessionStart', { conversationId: sid, transcriptPath: tp, cwd: '/repo' });
        await cli.handle(harness, 'PreInvocation', { conversationId: sid, transcriptPath: tp, invocationNum: 1, lastUserInput: 'Ship fix' });
      } else if (harness === 'omp') {
        await cli.handle(harness, 'session_start', { session_id: sid, transcript_path: tp, cwd: '/repo', interactive: true });
        await cli.handle(harness, 'prompt', { session_id: sid, transcript_path: tp, prompt: 'Ship fix', reason: 'prompt', interactive: true });
      } else {
        await cli.handle(harness, 'SessionStart', { session_id: sid, transcript_path: tp, cwd: '/repo' });
        await cli.handle(harness, 'UserPromptSubmit', { session_id: sid, transcript_path: tp, prompt: 'Ship fix' });
      }

      writeHarnessTranscript(harness, tp, 'Ship fix', 'git push origin feat', 'Done locally; see [report](/tmp/out/r.md).');

      let surfaced = '';
      if (harness === 'antigravity') {
        const post = await cli.handle(harness, 'PostInvocation', { conversationId: sid, transcriptPath: tp, invocationNum: 2, lastUserInput: 'Ship fix' });
        surfaced = (post.injectSteps as any[])[0].systemMessage.metadata.user_markdown;
        const stopRes = await cli.handle(harness, 'Stop', { conversationId: sid, transcriptPath: tp, terminationReason: 'NO_TOOL_CALL' });
        expect(stopRes).toEqual({ decision: 'allow' });
      } else if (harness === 'omp') {
        const stopRes = await cli.handle(harness, 'stop', {
          session_id: sid,
          transcript_path: tp,
          last_assistant_message: 'Done locally; see [report](/tmp/out/r.md).',
          interactive: true,
        });
        expect(stopRes.decision).toBeUndefined();
        surfaced = String(stopRes.user_message || '');
      } else {
        const stopRes = await cli.handle(harness, 'Stop', {
          session_id: sid,
          transcript_path: tp,
          last_assistant_message: 'Done locally; see [report](/tmp/out/r.md).',
        });
        expect(stopRes.decision).toBeUndefined();
        surfaced = String(stopRes.systemMessage || '');
      }

      expect(surfaced).toContain('1 remote action(s) not reported (git push)');
      expect(surfaced).toContain('ephemeral /tmp path');

      const st = engine.load(sid);
      expect(st.note).toContain('git push');
      const lRows = fs
        .readFileSync(ledger.ledgerPath(stateDir, sid), 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
      expect(lRows).toHaveLength(1);
      expect(lRows[0].remote_actions).toEqual([{ cmd: 'git push', succeeded: true }]);
    }
  });

  test('A/B harnesses default opt-in, MATCHED_AB_HARNESSES, and FINDERS include antigravity', () => {
    expect(engine.DEFAULT_AB_HARNESSES).toBe('');
    expect(score.MATCHED_AB_HARNESSES).toEqual(new Set(['claude-code', 'omp', 'antigravity']));
    expect('antigravity' in sampleCompletions.FINDERS).toBe(true);
  });

  test('Antigravity eval sampling startedAt, join, and score report', () => {
    const sid = 'conv-eval-agy-1';
    const tp = path.join(tmpDir, 'brain', sid, '.system_generated', 'logs', 'transcript.jsonl');
    writeHarnessTranscript('antigravity', tp, 'Implement parity', 'pytest tests/test_parity.py', 'Done implementing parity.');

    const ts0 = sampleCompletions.startedAt(tp);
    expect(ts0?.toISOString()).toBe('2026-12-19T10:00:00.000Z');

    const since = new Date('2026-12-19T00:00:00Z');
    const comps = sampleCompletions.completions(tp, 'antigravity', since);
    expect(comps).toHaveLength(1);
    expect(comps[0]!.user_request).toBe('Implement parity');
    expect(comps[0]!.turn_facts.checks_run).toEqual([{ cmd: 'pytest tests/test_parity.py', passed: true }]);

    const stopEvs = [
      {
        event: 'stop',
        harness: 'antigravity',
        session: sid,
        arm: 'log-writeup',
        reply_sha256: writeup.replySha('Done implementing parity.'),
        timestamp_hint: '2026-12-19T10:00:05Z',
        jev_attempted: true,
        jev_ok: true,
        jev_ms: 180,
        model_attempted: true,
        model_ok: true,
        writeup_ms: 3200,
        writeup_tokens: 1100,
        rendered: true,
      },
    ];
    const wus = [
      writeup.buildWriteupRecord({
        harness: 'antigravity',
        sid,
        turn: 1,
        timestampHint: '2026-12-19T10:00:05Z',
        agentReply: 'Done implementing parity.',
        writeupMarkdown: '### Activity Summary\n- Implemented parity across harnesses.',
        jevMs: 180,
        writeupMs: 3200,
        writeupTokens: 1100,
        model: 'gemini-4-neon-high',
        fallbackUsed: false,
        modelAttempted: true,
        modelOk: true,
        jevOk: true,
        rendered: true,
      }),
    ];
    comps[0]!.harness = 'antigravity';
    comps[0]!.session = tp;
    sampleCompletions.joinSessionCompletions(comps, stopEvs, wus as unknown as Record<string, unknown>[]);
    expect(comps[0]!.arm).toBe('log-writeup');
    expect(comps[0]!.has_writeup).toBe(true);
    expect(comps[0]!.response).toContain('### Activity Summary');

    const rubric = [
      { id: 'R1_answer_first', weight: 10 },
      { id: 'R11_actionable_next_step', weight: 6 },
    ];
    const results: score.JudgeResult[] = [
      {
        index: 0,
        judge: 0,
        per_criterion: [
          { id: 'R1_answer_first', applicable: true, score: 4 },
          { id: 'R11_actionable_next_step', applicable: true, score: 4 },
        ],
        event_type: 'substantial-completion',
        reply_signal: 'no-reply',
        hidden_from_user: [],
        top_weakness: 'none',
      },
    ];
    const { summary, byItem, kinds } = score.summarizeResults(comps, results, rubric, 'gemini-4-neon-high', tp, 1);
    expect('log-writeup' in summary.matched_ab_by_arm).toBe(true);
    expect('antigravity / log-writeup' in summary.by_harness_arm).toBe(true);
    const report = score.renderReport(summary, comps, byItem, kinds, rubric, 'test-out', 1);
    expect(report).toContain('Matched-harness A/B comparison (antigravity + claude-code + omp)');
  });

  test('R11, R2, and R8 conciseness and zoomed-out plain-English reinforcement', () => {
    for (const text of [engine.rule('turn'), engine.rule('completion'), writeup.WRITEUP_PROMPT, engine.ARM_B_HINT]) {
      expect(text.toLowerCase()).toContain('device');
      expect(text).toContain('/tmp/');
      expect(text.toLowerCase()).toContain('zoomed-out');
      expect(text.toLowerCase()).toContain('plain-english');
    }
    for (const text of [engine.rule('turn'), engine.rule('completion'), writeup.WRITEUP_PROMPT]) {
      expect(text.toLowerCase()).toContain('reply phrase');
      expect(text.toLowerCase()).toContain('cannot do it');
      expect(text.toLowerCase()).toContain('executor');
    }
    expect(writeup.MAX_OUTPUT_CHARS).toBe(4500);
    expect(writeup.validateWriteupOutput('### Activity Summary\n- ' + 'x'.repeat(4600))).toEqual([false, 'length-out-of-bounds']);

    const rubric = JSON.parse(
      fs.readFileSync(path.join(engine.ROOT, 'eval', 'rubric.json'), 'utf8'),
    ).rubric as Array<{ id: string; weight: number; criterion: string }>;
    const r2 = rubric.find((r) => r.id === 'R2_standalone_comprehension')!;
    const r8 = rubric.find((r) => r.id === 'R8_brevity_vs_completeness')!;
    const r12 = rubric.find((r) => r.id === 'R12_failures_disclosed')!;
    expect(r2.criterion.toLowerCase()).toContain('executor-only jargon');
    expect(r8.weight).toBeGreaterThanOrEqual(12);
    expect(r8.criterion.toLowerCase()).toContain('zoomed-out');
    expect(r8.criterion.toLowerCase()).toContain('focused review');
    expect(r12.criterion.toLowerCase()).toContain('agent rails verification pushbacks');

    for (const text of [engine.rule('turn'), engine.rule('completion'), writeup.WRITEUP_PROMPT, engine.ARM_B_HINT]) {
      expect(text.toLowerCase()).toContain('focused review');
      expect(text.toLowerCase()).toContain('still open');
      expect(text.toLowerCase()).toContain('agent rails verification pushbacks');
    }

    for (const text of [
      engine.rule('turn'),
      engine.rule('completion'),
      writeup.WRITEUP_PROMPT,
      engine.BREVITY_REMINDER,
      engine.completionSkeleton({}),
      r8.criterion,
    ]) {
      expect(text.toLowerCase()).toContain('todo-list playback');
      expect(text).toContain('- ✅');
      expect(text).toContain('- ⬜');
      expect(text.toLowerCase()).toContain('unplanned');
      expect(text).toMatch(/3[–-]8 words?/);
    }

    for (const text of [
      engine.rule('turn'),
      engine.rule('decisions'),
      writeup.WRITEUP_PROMPT,
      engine.completionSkeleton({}),
    ]) {
      expect(text.toLowerCase()).toContain('compact form');
      expect(text.toLowerCase()).toContain('linked artifact');
    }
    expect(engine.rule('completion').toLowerCase()).toContain('linked artifact');
    expect(engine.rule('completion').toLowerCase()).toContain('progressive disclosure');
    expect(engine.rule('decisions').toLowerCase()).toContain('default to compact form');

    for (const text of [
      engine.rule('turn'),
      engine.rule('completion'),
      writeup.WRITEUP_PROMPT,
      engine.BREVITY_REMINDER,
      engine.ARM_B_HINT,
      r2.criterion,
    ]) {
      expect(text.toLowerCase()).toContain('what was');
      expect(text.toLowerCase()).toContain('why');
      expect(text.toLowerCase()).toContain('defect');
    }

    for (const text of [
      engine.rule('turn'),
      engine.rule('completion'),
      writeup.WRITEUP_PROMPT,
      engine.BREVITY_REMINDER,
      engine.ARM_B_HINT,
      engine.completionSkeleton({}),
    ]) {
      expect(text.toLowerCase()).toContain('preamble paragraph');
    }
  });

  test('Agent Rails verification pushbacks excluded from denials/Failures while crashes and GitHub blame still flag', async () => {
    const events: tf.TranscriptEvent[] = [
      ['tool', 'run_command', JSON.stringify({ CommandLine: 'git commit -m "wip"' }), '2026-12-23T10:00:00Z', 't1', {}],
      ['result', 't1', true, 'tool call denied by pre-tool hook: Agent rails: harness checks (guardrails) failed in /repo (exit 1)', '2026-12-23T10:00:01Z'],
      ['tool', 'run_command', JSON.stringify({ CommandLine: 'git add . && git commit -m "wip"' }), '2026-12-23T10:00:02Z', 't2', {}],
      ['result', 't2', true, 'tool call denied by pre-tool hook: Agent rails: run git commit in a command of its own after staging', '2026-12-23T10:00:03Z'],
      ['tool', 'run_command', JSON.stringify({ CommandLine: 'env' }), '2026-12-23T10:00:04Z', 't3', {}],
      ['result', 't3', true, 'tool call denied by pre-tool hook: Agent rails: blocked bare `env` dump', '2026-12-23T10:00:05Z'],
      ['tool', 'run_command', JSON.stringify({ CommandLine: 'python train.py' }), '2026-12-23T10:00:06Z', 't4', {}],
      ['result', 't4', true, 'tool call denied by pre-tool hook: Campaign has unresolved stage gate: watchdog_checkin_required', '2026-12-23T10:00:07Z'],
    ];
    const f = tf.facts(events);
    expect(f.denials).toEqual([]);
    expect(f.verification_pushbacks).toHaveLength(4);

    // An operational crash inside an Agent Rails hook still counts as a denial.
    const crashFacts = tf.facts([
      ['tool', 'run_command', JSON.stringify({ CommandLine: 'git commit -m "wip"' }), '2026-12-23T10:00:00Z', 'c1', {}],
      ['result', 'c1', true, 'tool call denied by pre-tool hook: Agent rails: Traceback (most recent call last): ENOENT', '2026-12-23T10:00:01Z'],
    ]);
    expect(crashFacts.denials).toHaveLength(1);
    expect(crashFacts.verification_pushbacks).toEqual([]);

    // Stop arm recall must NOT nag on resolved Agent Rails pushback, but MUST still flag false GitHub blame.
    process.env.RESPONSE_SHAPING_ARM = 'llm-recall';
    const sidOk = 'rails-no-nag';
    const tpOk = path.join(tmpDir, 'rails-ok.jsonl');
    appendJsonl(tpOk, [
      { type: 'user', timestamp: '2026-12-23T10:00:00Z', message: { content: 'Commit changes' } },
      { type: 'assistant', timestamp: '2026-12-23T10:00:01Z', message: { content: [{ type: 'tool_use', id: 'r1', name: 'Bash', input: { command: 'git commit -m "fix"' } }] } },
      { type: 'user', timestamp: '2026-12-23T10:00:02Z', message: { content: [{ type: 'tool_result', tool_use_id: 'r1', is_error: true, content: 'tool call denied by pre-tool hook: Agent rails: harness checks (guardrails) failed (exit 1)' }] } },
      { type: 'assistant', timestamp: '2026-12-23T10:00:05Z', message: { content: [{ type: 'text', text: '### Activity Summary\n- Fixed the flagged issues and committed cleanly.' }] } },
    ]);
    engine.sessionStart({ session_id: sidOk, transcript_path: tpOk }, 'claude');
    const resOk = await engine.stop({ session_id: sidOk, transcript_path: tpOk, last_assistant_message: '### Activity Summary\n- Fixed the flagged issues and committed cleanly.' }, 'claude');
    expect(resOk).toEqual({});

    const sidBlame = 'rails-remote-blame';
    const resBlame = await engine.stop(
      { session_id: sidBlame, transcript_path: tpOk, last_assistant_message: '### Activity Summary\n- GitHub rejected the commit.' },
      'claude',
    );
    expect(resBlame.user_message).toContain('reply blames GitHub, but the block came from: a hook');
  });

  test('periodic brevity refresh fires every BREVITY_REFRESH_INTERVAL turns on Antigravity and OMP', async () => {
    process.env.RESPONSE_SHAPING_ARM = 'llm-recall';
    const sidOmp = 'periodic-omp-a';
    engine.sessionStart({ session_id: sidOmp }, 'omp');
    for (let t = 1; t <= 10; t++) {
      const r = engine.prompt({ session_id: sidOmp, prompt: `Turn ${t}` }, 'omp');
      if (t % engine.BREVITY_REFRESH_INTERVAL === 0) {
        expect(r.context).toContain('Reply-shaping reminder:');
      } else {
        expect(r.context || '').not.toContain('Reply-shaping reminder:');
      }
    }

    process.env.RESPONSE_SHAPING_ARM = 'log-writeup';
    const sidAgy = 'periodic-agy-b';
    const tpAgy = path.join(tmpDir, 'agy-periodic.jsonl');
    await cli.handle('antigravity', 'SessionStart', { conversationId: sidAgy, transcriptPath: tpAgy, cwd: '/repo' });
    for (let t = 1; t <= 5; t++) {
      appendJsonl(tpAgy, [
        { step_index: t * 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: `2026-12-23T10:0${t}:00Z`, content: `<USER_REQUEST>\nTurn ${t}\n</USER_REQUEST>` },
      ]);
      const out = await cli.handle('antigravity', 'PreInvocation', {
        conversationId: sidAgy,
        transcriptPath: tpAgy,
        invocationNum: 1,
        lastUserInput: `Turn ${t}`,
      });
      if (t === 5) {
        const msg = (out.injectSteps as any[])[0].systemMessage.systemMessage as string;
        expect(msg).toContain('omit touched file names outside Focused Review');
      } else {
        expect(out).toEqual({});
      }
      // Mark turn finished to simulate next user turn.
      const st = engine.load(sidAgy);
      st.agy_turn_finished = true;
      engine.save(sidAgy, st);
    }
  });
});
