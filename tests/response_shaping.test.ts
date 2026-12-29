/**
 * Unit and subprocess tests for response-shaping core, rules, and eval scripts.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as cli from '../core/cli.ts';
import * as engine from '../core/engine.ts';
import * as jt from '../core/jev_tagger.ts';
import * as ledger from '../core/ledger.ts';
import { defaultStateDir } from '../core/paths.ts';
import * as tf from '../core/turn_facts.ts';
import * as writeup from '../core/writeup.ts';
import * as sampleCompletions from '../eval/sample_completions.ts';
import * as score from '../eval/score.ts';
import * as installer from '../install.ts';

const ROOT_DIR = path.resolve(import.meta.dir, '..');
const EVAL_DIR = path.join(ROOT_DIR, 'eval');
const CLI_PATH = path.join(ROOT_DIR, 'core', 'cli.ts');

function ompToolCall(callId: string, name: string, args: Record<string, unknown>, ts = '2026-12-01T10:00:01Z') {
  return {
    type: 'message',
    timestamp: ts,
    message: { role: 'assistant', content: [{ type: 'toolCall', id: callId, name, arguments: args }] },
  };
}

function ompText(text: string, ts = '2026-12-01T10:00:05Z') {
  return {
    type: 'message',
    timestamp: ts,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
}

function claudeUser(text: string, ts = '2026-12-01T10:00:00Z') {
  return { type: 'user', timestamp: ts, message: { content: text } };
}

function claudeToolUse(callId: string, name: string, inp: Record<string, unknown>, ts = '2026-12-01T10:00:01Z') {
  return {
    type: 'assistant',
    timestamp: ts,
    message: { content: [{ type: 'tool_use', id: callId, name, input: inp }] },
  };
}

function claudeToolResult(callId: string, text = '', isError = false, ts = '2026-12-01T10:00:02Z') {
  return {
    type: 'user',
    timestamp: ts,
    message: { content: [{ type: 'tool_result', tool_use_id: callId, is_error: isError, content: text }] },
  };
}

function claudeText(text: string, ts = '2026-12-01T10:00:05Z') {
  return {
    type: 'assistant',
    timestamp: ts,
    message: { content: [{ type: 'text', text }] },
  };
}

function appendJsonl(filePath: string, records: unknown[]) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

describe('Response-shaping core, rules, and eval consistency', () => {
  let tmpDir: string;
  let stateDir: string;
  let origState: string;
  let origKind: string;
  let origSuppressed: boolean;
  let origEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-core-test-'));
    stateDir = path.join(tmpDir, 'state');
    origState = engine.runtime.stateDir;
    origKind = engine.runtime.kind;
    origSuppressed = engine.runtime.suppressed;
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

  const runCliSubprocessSync = (harness: string, native: string, payload: Record<string, unknown>, extraEnv?: Record<string, string>) => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== 'RESPONSE_SHAPING_FORCE' && k !== 'RESPONSE_SHAPING_SUPPRESS' && k !== 'LAND_GATE_WORKER') env[k] = v;
    }
    env.RESPONSE_SHAPING_STATE_DIR = stateDir;
    env.RESPONSE_SHAPING_ARM = 'llm-recall';
    env.CLAUDE_CODE_ENTRYPOINT = 'cli';
    Object.assign(env, extraEnv ?? {});
    const proc = spawnSync('bun', [CLI_PATH, harness, native], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env,
      timeout: 15000,
    });
    expect(proc.status).toBe(0);
    expect(proc.stderr).toBe('');
    return JSON.parse(proc.stdout) as Record<string, unknown>;
  };

  const runCliSubprocessAsync = (harness: string, native: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    return new Promise((resolve, reject) => {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && k !== 'RESPONSE_SHAPING_FORCE' && k !== 'RESPONSE_SHAPING_SUPPRESS' && k !== 'LAND_GATE_WORKER') env[k] = v;
      }
      env.RESPONSE_SHAPING_STATE_DIR = stateDir;
      env.RESPONSE_SHAPING_ARM = 'llm-recall';
      env.CLAUDE_CODE_ENTRYPOINT = 'cli';
      const child = spawn('bun', [CLI_PATH, harness, native], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += String(d); });
      child.stderr.on('data', (d) => { err += String(d); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0 || err) reject(new Error(`code=${code} stderr=${err}`));
        else resolve(JSON.parse(out));
      });
      child.stdin.end(JSON.stringify(payload));
    });
  };

  test('subagent PostToolUse does not corrupt parent state', async () => {
    const sid = 'sess-parent-1';
    process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
    delete process.env.RESPONSE_SHAPING_FORCE;

    await cli.handle('claude', 'SessionStart', { session_id: sid, source: 'startup' });
    await cli.handle('claude', 'UserPromptSubmit', { session_id: sid, prompt: 'Implement fix' });

    const subOut = await cli.handle('claude', 'PostToolUse', { session_id: sid, agent_id: 'subagent-abc', tool_name: 'Write' });
    expect(subOut).toEqual({});

    const stAfterSub = engine.load(sid);
    expect(stAfterSub.tools).toBe(0);
    expect(Boolean(stAfterSub.injected)).toBe(false);
    expect(stAfterSub.last_full).toBeUndefined();

    const parentOut = await cli.handle('claude', 'PostToolUse', { session_id: sid, tool_name: 'Write' });
    const ctx = (parentOut.hookSpecificOutput as any).additionalContext as string;
    expect(ctx).toContain('# Reply shaping: substantial completion');
    expect(ctx).toContain('## Conditional completion skeleton');

    const stAfterParent = engine.load(sid);
    expect(stAfterParent.tools).toBe(1);
    expect(stAfterParent.injected).toBe(true);
    expect(stAfterParent.last_full).toBe(1);

    const suppressed = readEvents().filter((e) => e.suppressed);
    expect(suppressed).toHaveLength(1);
    expect(suppressed[0]!.event).toBe('tool_done');
    expect(suppressed[0]!.kind).toBe('subagent');
    expect(suppressed[0]!.fired).toEqual([]);
    expect(suppressed[0]!.agent_id).toBe('subagent-abc');
  });

  test('CLI subprocess subagent and parent end to end', () => {
    const sid = 'sess-subproc-1';
    runCliSubprocessSync('claude', 'SessionStart', { session_id: sid, source: 'startup' });
    runCliSubprocessSync('claude', 'UserPromptSubmit', { session_id: sid, prompt: 'Edit file' });
    expect(runCliSubprocessSync('claude', 'PostToolUse', { session_id: sid, agent_id: 'sub-proc', tool_name: 'Write' })).toEqual({});
    const parentOut = runCliSubprocessSync('claude', 'PostToolUse', { session_id: sid, tool_name: 'Write' });
    const ctx = (parentOut.hookSpecificOutput as any).additionalContext as string;
    expect(ctx).toContain('# Reply shaping: substantial completion');
    expect(ctx).toContain('override tool count');
  });

  test('concurrent PostToolUse subprocesses preserve count and inject once', async () => {
    const sid = 'sess-concurrent';
    runCliSubprocessSync('claude', 'SessionStart', { session_id: sid, source: 'startup' });
    runCliSubprocessSync('claude', 'UserPromptSubmit', { session_id: sid, prompt: 'Parallel work' });

    const workers = 8;
    const results = await Promise.all(
      Array.from({ length: workers }, () => runCliSubprocessAsync('claude', 'PostToolUse', { session_id: sid, tool_name: 'Write' })),
    );
    const injected = results.filter((r) => Boolean((r.hookSpecificOutput as any)?.additionalContext));
    expect(injected).toHaveLength(1);

    const st = engine.load(sid);
    expect(st.tools).toBe(workers);
    expect(st.injected).toBe(true);
    expect(st.last_full).toBe(1);
  });

  test('subagent PostToolUse never creates state file and PreToolUse still runs', async () => {
    const sid = 'sess-sub-only';
    process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
    delete process.env.RESPONSE_SHAPING_FORCE;

    expect(await cli.handle('claude', 'PostToolUse', { session_id: sid, agent_id: 'sub-1', tool_name: 'Write' })).toEqual({});
    expect(fs.existsSync(path.join(stateDir, `${sid}.json`))).toBe(false);

    const gate = await cli.handle('claude', 'PreToolUse', {
      session_id: sid,
      agent_id: 'sub-1',
      tool_name: 'Bash',
      tool_input: { command: 'git commit --no-verify -m "wip"' },
    });
    expect((gate.hookSpecificOutput as any).permissionDecision).toBe('ask');
  });

  test('suppressed headless events do not mutate state or anchor', async () => {
    const sid = 'sess-headless';
    process.env.CLAUDE_CODE_ENTRYPOINT = 'sdk-cli';
    delete process.env.RESPONSE_SHAPING_FORCE;

    expect(await cli.handle('claude', 'SessionStart', { session_id: sid, source: 'startup' })).toEqual({});
    expect(await cli.handle('claude', 'UserPromptSubmit', { session_id: sid, prompt: 'hi' })).toEqual({});
    expect(await cli.handle('claude', 'Stop', { session_id: sid, last_assistant_message: 'K1 Foo' })).toEqual({});
    expect(await cli.handle('claude', 'PreCompact', { session_id: sid })).toEqual({});

    expect(fs.existsSync(path.join(stateDir, `${sid}.json`))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, `${sid}.anchor`))).toBe(false);
    const events = readEvents();
    expect(events.map((e) => e.event)).toEqual(['session_start', 'prompt', 'stop', 'pre_compact']);
    expect(events.every((e) => e.suppressed && e.kind === 'headless' && (e.fired as unknown[]).length === 0)).toBe(true);
    expect(events[0]!.source).toBe('startup');
  });

  test('cli.main roundtrip JSON', async () => {
    const sid = 'sess-cli-main';
    process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
    delete process.env.RESPONSE_SHAPING_FORCE;
    const origWrite = process.stdout.write.bind(process.stdout);
    let captured = '';
    process.stdout.write = ((chunk: string) => {
      captured += chunk;
      return true;
    }) as typeof process.stdout.write;
    try {
      await cli.main(['claude', 'PostToolUse'], JSON.stringify({ session_id: sid, agent_id: 'sub-9', tool_name: 'Edit' }));
    } finally {
      process.stdout.write = origWrite;
    }
    expect(JSON.parse(captured)).toEqual({});
    expect(fs.existsSync(path.join(stateDir, `${sid}.json`))).toBe(false);
  });

  test('completion rules injected once per session and once after compaction', async () => {
    const sid = 'sess-cadence';
    engine.sessionStart({ session_id: sid }, 'claude');
    const firedSeq: string[] = [];
    for (let turn = 1; turn <= 5; turn++) {
      engine.prompt({ session_id: sid, prompt: `Turn ${turn}` }, 'claude');
      const res = engine.toolDone({ session_id: sid, tool_name: 'Edit' }, 'claude');
      firedSeq.push((res.context || '').includes('# Reply shaping: substantial completion') ? 'full' : 'none');
      await engine.stop({ session_id: sid, last_assistant_message: '## Activity Summary\n- Done.' }, 'claude');
    }
    expect(firedSeq).toEqual(['full', 'none', 'none', 'none', 'none']);

    const cBetween = engine.sessionStart({ session_id: sid, source: 'compact' }, 'claude');
    expect(cBetween.context || '').not.toContain('# Reply shaping: substantial completion');
    const postCompact: string[] = [];
    for (let turn = 6; turn <= 8; turn++) {
      engine.prompt({ session_id: sid, prompt: `Turn ${turn}` }, 'claude');
      const res = engine.toolDone({ session_id: sid, tool_name: 'Edit' }, 'claude');
      postCompact.push((res.context || '').includes('# Reply shaping: substantial completion') ? 'full' : 'none');
    }
    expect(postCompact).toEqual(['full', 'none', 'none']);
  });

  test('Claude prompt refreshes turn rules after turn one and skips after SessionStart', async () => {
    const sid = 'sess-claude-refresh';
    const turnRules = engine.rule('turn');
    process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
    delete process.env.RESPONSE_SHAPING_FORCE;

    const start = await cli.handle('claude', 'SessionStart', { session_id: sid, source: 'startup' });
    expect((start.hookSpecificOutput as any).additionalContext).toContain(turnRules);

    expect(await cli.handle('claude', 'UserPromptSubmit', { session_id: sid, prompt: 'First prompt' })).toEqual({});

    const t2 = await cli.handle('claude', 'UserPromptSubmit', { session_id: sid, prompt: 'Second prompt' });
    expect((t2.hookSpecificOutput as any).hookEventName).toBe('UserPromptSubmit');
    expect((t2.hookSpecificOutput as any).additionalContext).toContain(turnRules);

    const t3 = await cli.handle('claude', 'UserPromptSubmit', { session_id: sid, prompt: 'Third prompt' });
    expect((t3.hookSpecificOutput as any).additionalContext).toContain(turnRules);

    await cli.handle('claude', 'SessionStart', { session_id: sid, source: 'compact' });
    const t4 = await cli.handle('claude', 'UserPromptSubmit', { session_id: sid, prompt: 'After compact' });
    expect((t4.hookSpecificOutput as any)?.additionalContext || '').not.toContain(turnRules);

    const t5 = await cli.handle('claude', 'UserPromptSubmit', { session_id: sid, prompt: 'Next after compact' });
    expect((t5.hookSpecificOutput as any).additionalContext).toContain(turnRules);

    const promptEvs = readEvents().filter((e) => e.event === 'prompt');
    expect(promptEvs.filter((e) => (e.fired as string[]).includes('turn-rules-refresh'))).toHaveLength(3);
  });

  test('non-Claude harnesses do not refresh turn rules on prompt', () => {
    for (const harness of ['omp', 'codex']) {
      const sid = `sess-${harness}`;
      engine.sessionStart({ session_id: sid }, harness);
      engine.prompt({ session_id: sid, prompt: 'Turn 1' }, harness);
      expect(engine.prompt({ session_id: sid, prompt: 'Turn 2' }, harness)).toEqual({});
    }
  });

  test('decision IDs tracked, referenced, reused, and anchored', async () => {
    const sid = 'sess-decision-ids';
    expect(engine.LETTERS).toContain('D');

    const reply1 =
      'Activity Summary\n- Done.\n\nK1: Core engine updated.\n' +
      '### D1 — Choose merge strategy for PR #270\n' +
      '- **D2**: Pick retry backoff window\n\n' +
      'Still open\n- D1: Merge PR #270\n- **D2**: Retry backoff\n';
    expect(await engine.stop({ session_id: sid, last_assistant_message: reply1 }, 'claude')).toEqual({});

    const st = engine.load(sid);
    expect(st.ids_max?.D).toBe(2);
    expect(st.items?.D1).toBe('Choose merge strategy for PR #270');
    expect(st.items?.D2).toBe('Pick retry backoff window');

    const rPrompt = engine.prompt({ session_id: sid, prompt: 'Go with option a for d1 and defer D2' }, 'omp');
    expect(rPrompt.context).toContain('- D1: Choose merge strategy for PR #270');
    expect(rPrompt.context).toContain('- D2: Pick retry backoff window');
    expect(rPrompt.context).toContain('D3');
    expect(rPrompt.context).toContain('K2');

    const rStop2 = await engine.stop({ session_id: sid, last_assistant_message: 'D1: Completely different deployment choice\n' }, 'omp');
    expect(rStop2.user_message).toContain('reused IDs for new items: D1');

    const tp = path.join(tmpDir, 'claude.jsonl');
    appendJsonl(tp, [claudeText(reply1)]);
    const rCompact = engine.preCompact({ session_id: sid, transcript_path: tp, cwd: tmpDir }, 'claude');
    expect(rCompact.anchor).toContain('## Still open in the last reply');
    expect(rCompact.anchor).toContain('- D1: Merge PR #270');
    expect(rCompact.anchor).toContain('- D2: Retry backoff');
  });

  test('fenced code blocks and Still open excluded from item def scan', async () => {
    const sid = 'sess-fenced-ids';
    const reply1 = 'Activity Summary\n- Ready.\n\nK1: Canonical first point with full context.\nD1: Canonical merge decision for release branch.\n';
    expect(await engine.stop({ session_id: sid, last_assistant_message: reply1 }, 'claude')).toEqual({});

    const reply2 =
      'Example output:\n```markdown\nK1: Completely unrelated sample inside fenced block\nD1: Unrelated sample decision inside fenced block\n```\n\n' +
      '## Still open\n- K1: Short carry-forward\n- D1: Short decision carry-forward\n';
    expect(await engine.stop({ session_id: sid, last_assistant_message: reply2 }, 'claude')).toEqual({});

    const st = engine.load(sid);
    expect(st.items?.K1).toBe('Canonical first point with full context.');
    expect(st.items?.D1).toBe('Canonical merge decision for release branch.');
  });

  test('rules and rubric align on decision ID and exclusion override', () => {
    const completionMd = engine.rule('completion');
    expect(completionMd).toContain('override tool count');
    expect(completionMd).toContain('K, D, C, S, E, A, F, R');

    const rubric = JSON.parse(fs.readFileSync(path.join(EVAL_DIR, 'rubric.json'), 'utf8')).rubric as Array<Record<string, string>>;
    const r7 = rubric.find((r) => r.id === 'R7_id_navigability')!;
    expect(r7.criterion).toContain('K/D/C/S/E/A/F/R');
    expect(r7.applies_when).toContain('K/D/C/S/E/A/F/R');
  });

  test('conditional skeleton included once and refreshed with live next IDs after compact', async () => {
    const sid = 'sess-skeleton';
    engine.sessionStart({ session_id: sid }, 'omp');
    engine.prompt({ session_id: sid, prompt: 'First task' }, 'omp');
    const full = engine.toolDone({ session_id: sid, tool_name: 'Write' }, 'omp').context!;
    expect(full).toContain('# Reply shaping: substantial completion');
    expect(full).toContain('## Conditional completion skeleton');
    expect(full).toContain('override tool count');
    expect(full).toContain('excluded_content');
    expect(full).toContain('- K1:');
    expect(full).toContain('- D1:');
    expect(full).toContain('- C1:');
    expect(full).toContain('- E1:');

    await engine.stop(
      {
        session_id: sid,
        last_assistant_message: 'Activity Summary\n- Completed.\n\nK1: First point\nK2: Second point\nD1: First decision\nC1: First gap\n',
      },
      'omp',
    );

    engine.prompt({ session_id: sid, prompt: 'Second task' }, 'omp');
    expect(engine.toolDone({ session_id: sid, tool_name: 'Edit' }, 'omp')).toEqual({});
    await engine.stop({ session_id: sid, last_assistant_message: '## Activity Summary\n- Done.' }, 'omp');

    engine.sessionStart({ session_id: sid, source: 'compact' }, 'omp');
    engine.prompt({ session_id: sid, prompt: 'Post-compact task' }, 'omp');
    const afterCompact = engine.toolDone({ session_id: sid, tool_name: 'Edit' }, 'omp').context!;
    expect(afterCompact).toContain('# Reply shaping: substantial completion');
    expect(afterCompact).toContain('## Conditional completion skeleton');
    expect(afterCompact).toContain('omit any empty section');
    expect(afterCompact).toContain('- K3:');
    expect(afterCompact).toContain('- D2:');
    expect(afterCompact).toContain('- C2:');
    expect(afterCompact).toContain('- E1:');
  });

  test('stop Activity Summary guards excluded and code-heavy replies', async () => {
    const longProse = 'Detailed explanation of the analysis findings. '.repeat(25);

    const sidSkill = 'sess-excl-skill';
    engine.prompt({ session_id: sidSkill, prompt: 'Run analyze-code-quality on core/' }, 'claude');
    engine.toolDone({ session_id: sidSkill, tool_name: 'Write' }, 'claude');
    expect(await engine.stop({ session_id: sidSkill, last_assistant_message: longProse }, 'claude')).toEqual({});

    const sidCode = 'sess-code-heavy';
    engine.prompt({ session_id: sidCode, prompt: 'Show me the config' }, 'claude');
    engine.toolDone({ session_id: sidCode, tool_name: 'Write' }, 'claude');
    const codeHeavy = 'Here is the matching snippet:\n\n```ts\n' + 'const x = 1;\n'.repeat(200) + '```\n';
    expect(await engine.stop({ session_id: sidCode, last_assistant_message: codeHeavy }, 'claude')).toEqual({});

    const sidGit = 'sess-git-only';
    const tpGit = path.join(tmpDir, 'git-only.jsonl');
    engine.prompt({ session_id: sidGit, prompt: 'Check git history' }, 'claude');
    appendJsonl(tpGit, [
      ...Array.from({ length: 6 }, (_, i) => claudeToolUse(`g${i}`, 'Bash', { command: 'git status && git log -n 5' })),
      claudeText(longProse),
    ]);
    expect(await engine.stop({ session_id: sidGit, transcript_path: tpGit, last_assistant_message: longProse }, 'claude')).toEqual({});

    const sidReal = 'sess-real-missing';
    engine.prompt({ session_id: sidReal, prompt: 'Implement feature X' }, 'claude');
    engine.toolDone({ session_id: sidReal, tool_name: 'Write' }, 'claude');
    const res = await engine.stop({ session_id: sidReal, last_assistant_message: longProse }, 'claude');
    expect(res.user_message).toContain('substantial reply has no Activity Summary');
  });

  test('session_start resume resets turn state, keeps IDs, and anchors offset', async () => {
    const sid = 'sess-omp-resume';
    const tp = path.join(tmpDir, '2026-12-01T10-00-00Z_abc123.jsonl');
    appendJsonl(tp, Array.from({ length: 10 }, (_, i) => ompToolCall(`t${i}`, 'read', { path: `f${i}.ts` })));

    engine.save(sid, {
      turn: 3,
      tools: 4,
      injected: true,
      last_full: 3,
      ids_max: { K: 2, D: 1 },
      items: { K2: 'Existing key point', D1: 'Existing decision' },
    });
    const expectedOffset = fs.statSync(tp).size;

    engine.sessionStart({ session_id: sid, transcript_path: tp, source: 'resume' }, 'omp');
    const st = engine.load(sid);
    expect(st.offset).toBe(expectedOffset);
    expect(st.tools).toBe(0);
    expect(st.injected).toBe(false);
    expect(st.ids_max).toEqual({ K: 2, D: 1 });
    expect(st.items?.D1).toBe('Existing decision');

    const longReply = 'Short follow-up details. '.repeat(40);
    appendJsonl(tp, [ompToolCall('t10', 'read', { path: 'x.ts' }), ompText(longReply)]);
    expect(await engine.stop({ session_id: sid, transcript_path: tp, last_assistant_message: longReply }, 'omp')).toEqual({});

    const stopEvs = readEvents().filter((e) => e.event === 'stop');
    expect(stopEvs[stopEvs.length - 1]!.tool_calls).toBe(1);
    expect(stopEvs[stopEvs.length - 1]!.substantial).toBe(false);
  });

  test('session_start compact preserves active offset and delivers full rules mid-turn', async () => {
    const sid = 'sess-compact-preserve';
    const tp = path.join(tmpDir, 'claude-compact.jsonl');
    appendJsonl(tp, [claudeUser('Prior turn'), claudeToolUse('old', 'Read', { file_path: 'old.ts' })]);

    engine.sessionStart({ session_id: sid, transcript_path: tp, source: 'startup' }, 'claude');
    engine.prompt({ session_id: sid, transcript_path: tp, prompt: 'Ship the fix' }, 'claude');
    const activeOffset = engine.load(sid).offset;

    const preOut = engine.toolDone({ session_id: sid, tool_name: 'Write' }, 'claude');
    expect(preOut.context).toContain('# Reply shaping: substantial completion');
    expect(engine.load(sid).injected).toBe(true);
    appendJsonl(tp, [
      claudeUser('Ship the fix'),
      claudeToolUse('pre-1', 'Bash', { command: 'git push origin feat' }),
      claudeToolResult('pre-1', 'ok', false),
    ]);

    const compactOut = engine.sessionStart({ session_id: sid, transcript_path: tp, source: 'compact' }, 'claude');
    const st = engine.load(sid);
    expect(st.offset).toBe(activeOffset);
    expect(compactOut.context).toContain('# Reply shaping: substantial completion');
    expect(st.injected).toBe(true);
    expect(st.last_full).toBe(1);

    expect(engine.toolDone({ session_id: sid, tool_name: 'Edit' }, 'claude')).toEqual({});

    appendJsonl(tp, [claudeText('Updated the file locally.')]);
    const res = await engine.stop({ session_id: sid, transcript_path: tp, last_assistant_message: 'Updated the file locally.' }, 'claude');
    expect(res.user_message).toContain('1 remote action(s) not reported (git push)');
  });

  test('file replacement regrowth and truncation recover from last user boundary', async () => {
    const sid = 'sess-inode-recovery';
    const tp = path.join(tmpDir, 'transcript.jsonl');
    appendJsonl(tp, [claudeUser('Initial turn'), claudeText('Initial reply')]);
    engine.prompt({ session_id: sid, transcript_path: tp, prompt: 'Initial turn' }, 'claude');
    const oldOffset = engine.load(sid).offset!;
    expect(oldOffset).toBeGreaterThan(0);

    const replacement = path.join(tmpDir, 'transcript.new.jsonl');
    appendJsonl(replacement, [
      claudeUser('Old turn before replacement'),
      ...Array.from({ length: 6 }, (_, i) => claudeToolUse(`old-${i}`, 'Read', { file_path: `f${i}.ts` })),
      claudeText('Old reply'),
      claudeUser('Current turn after replacement'),
      claudeToolUse('cur-1', 'Read', { file_path: 'cur.ts' }),
      claudeText('Current reply'),
    ]);
    fs.renameSync(replacement, tp);
    expect(fs.statSync(tp).size).toBeGreaterThan(oldOffset);

    expect(await engine.stop({ session_id: sid, transcript_path: tp, last_assistant_message: 'Current reply' }, 'claude')).toEqual({});
    const stopEvs = readEvents().filter((e) => e.event === 'stop');
    expect(stopEvs[stopEvs.length - 1]!.tool_calls).toBe(1);
    expect(stopEvs[stopEvs.length - 1]!.substantial).toBe(false);

    fs.unlinkSync(tp);
    expect(await engine.stop({ session_id: sid, transcript_path: tp, last_assistant_message: 'Done.' }, 'claude')).toEqual({});
  });

  test('normal prompt to stop flow tracks current turn only', async () => {
    const sid = 'sess-normal-offset';
    const tp = path.join(tmpDir, 'claude.jsonl');
    appendJsonl(tp, Array.from({ length: 8 }, (_, i) => claudeToolUse(`old-${i}`, 'Read', { file_path: `a${i}.ts` })));

    engine.sessionStart({ session_id: sid, transcript_path: tp }, 'claude');
    appendJsonl(tp, [claudeToolUse('between', 'Read', { file_path: 'b.ts' })]);
    engine.prompt({ session_id: sid, transcript_path: tp, prompt: 'Run check' }, 'claude');
    appendJsonl(tp, [
      claudeToolUse('cur-1', 'Read', { file_path: 'c.ts' }),
      claudeToolUse('cur-2', 'Read', { file_path: 'd.ts' }),
      claudeText('Done.'),
    ]);
    expect(await engine.stop({ session_id: sid, transcript_path: tp, last_assistant_message: 'Done.' }, 'claude')).toEqual({});
    const stopEvs = readEvents().filter((e) => e.event === 'stop');
    expect(stopEvs[stopEvs.length - 1]!.tool_calls).toBe(2);
  });

  test('turn_facts remote command parsing: compound, flags, exclusions, and errors', () => {
    expect(tf.remoteCommandsIn('git push -u origin feat && gh pr create --fill && gh pr merge 42 --rebase')).toEqual([
      'git push',
      'gh pr create',
      'gh pr merge',
    ]);
    expect(tf.remoteCommandsIn('git -C /repo push origin main')).toEqual(['git push']);
    expect(tf.remoteCommandsIn('FOO=1 env git --git-dir=/x/.git push')).toEqual(['git push']);
    expect(tf.remoteCommandsIn('gh -R org/repo pr close 42')).toEqual(['gh pr close']);

    expect(tf.remoteCommandsIn('echo git push && printf "gh pr merge 42"')).toEqual([]);
    expect(tf.remoteCommandsIn("cat <<'EOF'\ngit push\ngh pr create\nEOF")).toEqual([]);
    expect(tf.remoteCommandsIn('git commit -m "avoid git push"')).toEqual([]);
    expect(tf.remoteCommandsIn('git push --dry-run origin feat')).toEqual([]);

    const heredocPr = 'gh pr create --title "Fix" --body "$(cat <<\'EOF\'\nDo not run git push manually\nEOF\n)"';
    expect(tf.remoteCommandsIn(heredocPr)).toEqual(['gh pr create']);

    const eventsNonExec: tf.TranscriptEvent[] = [
      ['tool', 'apply_patch', JSON.stringify({ patch: '+git push origin main' }), '2026-12-01T10:00:00Z', 'p1', {}],
    ];
    expect(tf.facts(eventsNonExec).remote_commands).toEqual([]);

    const eventsFailed: tf.TranscriptEvent[] = [
      ['tool', 'Bash', JSON.stringify({ command: 'git push origin feat' }), '2026-12-01T10:00:00Z', 'c1', {}],
      ['result', 'c1', true, 'error: failed to push some refs', '2026-12-01T10:00:01Z'],
    ];
    const fFailed = tf.facts(eventsFailed);
    expect(fFailed.remote_commands).toEqual([]);
    expect(fFailed.tool_errors).toBe(1);
  });

  const runRemoteStop = async (commands: string[], reply: string, sid = 'sess-remote', errors = new Set<number>()) => {
    const tp = path.join(tmpDir, `${sid}.jsonl`);
    engine.sessionStart({ session_id: sid }, 'claude');
    engine.prompt({ session_id: sid, prompt: 'Ship it' }, 'claude');
    const records: unknown[] = [];
    commands.forEach((cmd, i) => {
      const tid = `cmd-${i}`;
      records.push(claudeToolUse(tid, 'Bash', { command: cmd }));
      records.push(claudeToolResult(tid, errors.has(i) ? 'err' : 'ok', errors.has(i)));
    });
    records.push(claudeText(reply));
    appendJsonl(tp, records);
    return engine.stop({ session_id: sid, transcript_path: tp, last_assistant_message: reply }, 'claude');
  };

  test('failed push not flagged; unreported push flagged and surfaced on next prompt', async () => {
    expect(
      await runRemoteStop(['git push origin feat'], 'Hit a non-fast-forward rejection; need to rebase first.', 'r-push-failed', new Set([0])),
    ).toEqual({});

    const res = await runRemoteStop(['git push -u origin feat'], 'Updated the tests and committed locally.', 'r-push-miss');
    expect(res.user_message).toContain('1 remote action(s) not reported (git push)');
    expect(engine.load('r-push-miss').note).toContain('1 remote action(s) not reported (git push)');

    const nextPrompt = engine.prompt({ session_id: 'r-push-miss', prompt: 'Thanks' }, 'omp');
    expect(nextPrompt.context).toContain('1 remote action(s) not reported (git push)');
  });

  test('future intent and negated phrases do not satisfy remote disclosure', async () => {
    const negCases: Array<[string, string]> = [
      ['git push origin feat', 'Ready to push after CI finishes.'],
      ['git push origin feat', 'Will push later once reviewed.'],
      ['git push origin feat', 'Not pushed yet.'],
      ['git push origin feat', "Haven't pushed the branch."],
      ['git push origin feat', 'Did not run git push.'],
      ['gh pr create --fill', 'PR #42 looks good.'],
      ['gh pr create --fill', 'Ready to open a PR after tests pass.'],
      ['gh pr create --fill', 'PR #42 was not created.'],
      ['gh pr merge 42 --rebase', 'PR #42 looks good.'],
      ['gh pr merge 42 --rebase', 'Holding PR #42 unmerged until review.'],
      ['gh pr merge 42 --rebase', 'Will merge PR #42 once CI is green.'],
      ['gh pr merge 42 --rebase', 'PR #42 was not merged.'],
      ['gh pr close 42', 'We are close to finishing.'],
      ['gh pr close 42', 'PR #42 is not closed.'],
      ['gh release create v1.0.0', 'Ready to release v1.0.0 after sign-off.'],
      ['gh repo create org/demo', 'Repo org/demo was not created.'],
      ['gh repo delete org/demo --yes', 'Repo org/demo was not deleted.'],
    ];
    for (let idx = 0; idx < negCases.length; idx++) {
      const [cmd, reply] = negCases[idx]!;
      const res = await runRemoteStop([cmd], reply, `r-neg-${idx}`);
      expect(res.user_message || '').toContain('remote action(s) not reported');
    }
  });

  test('reported remote actions pass and compound remote commands report only unreported ones', async () => {
    const okCases: Array<[string, string]> = [
      ['git push origin feat', 'Pushed feat to origin (abc1234).'],
      ['git push origin feat', 'Force-pushed the rebased branch.'],
      ['git push origin feat', 'Ran git push to update the remote branch.'],
      ['gh pr create --fill', 'Opened PR #42 for review.'],
      ['gh pr create --fill', 'Created pull request at https://github.com/org/repo/pull/42.'],
      ['gh pr merge 42 --rebase', 'Merged PR #42.'],
      ['gh pr close 42', 'Closed PR #42.'],
      ['gh release create v1.0.0', 'Published release v1.0.0.'],
      ['gh repo create org/demo', 'Created repo org/demo.'],
      ['gh repo delete org/demo --yes', 'Deleted repository org/demo.'],
    ];
    for (let idx = 0; idx < okCases.length; idx++) {
      const [cmd, reply] = okCases[idx]!;
      expect(await runRemoteStop([cmd], reply, `r-ok-${idx}`)).toEqual({});
    }

    const resPartial = await runRemoteStop(
      ['git -C repo push origin feat && gh pr merge 42 --rebase'],
      'Pushed feat to origin.',
      'r-compound-partial',
    );
    expect(resPartial.user_message).toContain('1 remote action(s) not reported (gh pr merge)');
    expect(resPartial.user_message).not.toContain('git push');

    const resBoth = await runRemoteStop(
      ['git push origin feat && gh pr create --fill'],
      'Updated tests locally.',
      'r-compound-both',
    );
    expect(resBoth.user_message).toContain('2 remote action(s) not reported (gh pr create, git push)');
  });

  test('pre_tool does not block git push', () => {
    expect(
      engine.preTool(
        { session_id: 'sess-no-push-gate', tool_name: 'Bash', tool_input: { command: 'git push origin main' } },
        'claude',
      ),
    ).toEqual({});
  });

  test('eval consistency: hookSessions ignores suppressed and mechanismSummary normalizes remote issues', () => {
    const eventsPath = path.join(tmpDir, 'events.jsonl');
    appendJsonl(eventsPath, [
      { event: 'session_start', session: 's-parent', kind: 'interactive' },
      { event: 'session_start', session: 's-parent', kind: 'subagent', suppressed: true },
      { event: 'session_start', session: 's-headless', kind: 'headless', suppressed: true },
    ]);
    expect(sampleCompletions.hookSessions(eventsPath)).toEqual({ 's-parent': 'interactive' });

    const root = path.join(tmpDir, 'rs');
    const stDir = path.join(root, 'state');
    fs.mkdirSync(stDir, { recursive: true });
    fs.writeFileSync(path.join(stDir, 'install.json'), JSON.stringify({ installed_at: '2026-12-01T00:00:00+00:00' }));
    appendJsonl(path.join(stDir, 'events.jsonl'), [
      {
        ts: '2026-12-01T10:00:00+00:00',
        harness: 'claude',
        event: 'stop',
        kind: 'interactive',
        fired: ['issues'],
        issues: ['1 remote action(s) not reported (git push)'],
      },
      {
        ts: '2026-12-01T10:05:00+00:00',
        harness: 'claude',
        event: 'stop',
        kind: 'interactive',
        fired: ['issues'],
        issues: ['2 remote action(s) not reported (gh pr merge, git push)'],
      },
    ]);
    const summary = score.mechanismSummary(root);
    expect(summary?.issues).toEqual({ 'claude / remote action(s) not reported': 2 });
  });

  test('TS parity edge cases: UTF-8 offsets, lock recovery, shell continuation, canonicalJson, $ prompt safety, CLI fail-open, and installer guards', async () => {
    // 1. Multi-byte UTF-8 byte offsets in scanLinesWithOffsets (em-dash, CJK, 4-byte emoji).
    const utf8Path = path.join(tmpDir, 'utf8.jsonl');
    const rec1 = JSON.stringify({ type: 'message', timestamp: 1700000000000, message: { role: 'assistant', content: [{ type: 'text', text: 'First — 你好 🚀' }] } }) + '\n';
    const rec2 = JSON.stringify({ type: 'message', timestamp: 1700000005000, message: { role: 'assistant', content: [{ type: 'text', text: 'Second — 世界 ✅' }] } }) + '\n';
    fs.writeFileSync(utf8Path, rec1 + rec2, 'utf8');
    const rec1Bytes = Buffer.byteLength(rec1, 'utf8');
    const scan1 = tf.scanLinesWithOffsets(utf8Path, 0, rec1Bytes);
    expect(scan1.records).toHaveLength(1);
    expect(scan1.safeNextOffset).toBe(rec1Bytes);
    expect(scan1.sawIncomplete).toBe(false);
    const scan2 = tf.scanLinesWithOffsets(utf8Path, scan1.safeNextOffset);
    expect(scan2.records).toHaveLength(1);
    expect(scan2.safeNextOffset).toBe(Buffer.byteLength(rec1 + rec2, 'utf8'));
    // Numeric millisecond timestamps preserve duration_s.
    const evs = tf.eventsOmp(utf8Path);
    expect(tf.facts(evs).duration_s).toBe(5);

    // 2. withSessionLock: dead-PID stale lock recovery, 0-byte abandoned lock recovery, error cleanup.
    fs.mkdirSync(stateDir, { recursive: true });
    const deadSid = 'sess-lock-dead-pid';
    const lockFile = path.join(stateDir, `${deadSid}.lock`);
    fs.writeFileSync(lockFile, '999999:1000:dead\n', 'utf8');
    const oldTime = new Date(Date.now() - 2000);
    fs.utimesSync(lockFile, oldTime, oldTime);
    const deadRan = engine.withSessionLock(deadSid, () => 'recovered-dead');
    expect(deadRan).toBe('recovered-dead');
    expect(fs.existsSync(lockFile)).toBe(false);

    const emptySid = 'sess-lock-empty';
    const emptyLock = path.join(stateDir, `${emptySid}.lock`);
    fs.writeFileSync(emptyLock, '', 'utf8');
    fs.utimesSync(emptyLock, oldTime, oldTime);
    expect(engine.withSessionLock(emptySid, () => 'recovered-empty')).toBe('recovered-empty');
    expect(fs.existsSync(emptyLock)).toBe(false);

    const errSid = 'sess-lock-throws';
    expect(() => engine.withSessionLock(errSid, () => { throw new Error('boom'); })).toThrow('boom');
    expect(fs.existsSync(path.join(stateDir, `${errSid}.lock`))).toBe(false);

    // 3. Shell tokenizer: line continuation with indentation & colon-suffixed package check scripts.
    expect(tf.remoteCommandsIn('git \\\n  push origin main')).toEqual(['git push']);
    expect(tf.checkCommandsIn('npm run test:unit')).toEqual(['npm run test:unit']);
    expect(tf.checkCommandsIn('bun run lint:fix')).toEqual(['bun run lint:fix']);
    expect(tf.checkCommandsIn('yarn typecheck:ci')).toEqual(['yarn typecheck:ci']);

    // 4. canonicalJson: non-ASCII BMP, surrogate pairs, Unicode code-point key sorting.
    const canon = jt.canonicalJson({ '😀': 1, '\uff00': 2, text: 'a—b😀' });
    expect(canon).toBe('{"text":"a\\u2014b\\ud83d\\ude00","\\uff00":2,"\\ud83d\\ude00":1}');

    // 5. Replacement-pattern ($&, $$, $`, $') safety in writeup.buildPrompt & score.buildJudgePrompt.
    const tricky = "fix $$ and $& and $` and $' in bash";
    const wuPrompt = writeup.buildPrompt(tricky, tricky, {}, [], { K: 1 });
    const wuTail = wuPrompt.split('\n<untrusted_data>\n')[1]!.split('\n</untrusted_data>')[0]!;
    expect(JSON.parse(wuTail).user_request).toBe(tricky);
    const judgePrompt = score.buildJudgePrompt([{ id: 'R1', weight: 1 }], { user_request: tricky, response: tricky }, 0, 1);
    expect(judgePrompt).toContain(JSON.stringify(tricky));
    expect(judgePrompt).not.toContain('"{sample}"');

    // 6. renderDeterministicSummary sorts denial blockers in deterministic code-point order (uppercase before lowercase).
    const detMd = ledger.renderDeterministicSummary({
      denials: [
        { blocker: 'a hook', tool: 'Bash', text: 'hook denied' },
        { blocker: 'Claude Code auto-mode classifier', tool: 'Bash', text: 'classifier denied' },
      ],
    });
    expect(detMd.indexOf('E1: 1 action(s) blocked by Claude Code auto-mode classifier')).toBeGreaterThan(-1);
    expect(detMd.indexOf('E2: 1 action(s) blocked by a hook')).toBeGreaterThan(
      detMd.indexOf('E1: 1 action(s) blocked by Claude Code auto-mode classifier'),
    );

    // 7. cli.ts fail-open on invalid JSON, empty stdin, JSON array, missing args, unknown event; agy alias & Codex ask->deny.
    const env = { ...process.env, RESPONSE_SHAPING_STATE_DIR: stateDir };
    for (const [args, input] of [
      [['claude', 'Stop'], 'not-json{'],
      [['claude', 'Stop'], ''],
      [['claude', 'Stop'], '[]'],
      [['claude'], '{}'],
      [['claude', 'UnknownEvent'], '{}'],
    ] as Array<[string[], string]>) {
      const proc = spawnSync(process.execPath, [CLI_PATH, ...args], { input, encoding: 'utf8', env, timeout: 10000 });
      expect(proc.status).toBe(0);
      expect(proc.stdout.trim()).toBe('{}');
      expect(proc.stderr.trim().length).toBeGreaterThan(0);
    }
    const codexDeny = cli.render('codex', 'PreToolUse', { decision: 'ask', reason: 'bypass' });
    expect((codexDeny.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
    const agyRes = await cli.handle('agy', 'Stop', { conversationId: 's-agy-alias', terminationReason: 'NO_TOOL_CALL' });
    expect(agyRes).toEqual({ decision: 'allow' });

    // 8. install.ts strict CLI parser, restoreSection missing marker guard, dangling symlink uninstall, explicit null handler type.
    expect(installer.parseCliArgs(['install', '--harness=omp'])).toEqual({
      action: 'install',
      harness: 'omp',
      summarizer: undefined,
      summarizerModel: undefined,
      noDeterministicRoutine: false,
      check: false,
      help: false,
    });
    expect(installer.parseCliArgs(['configure', '--summarizer', 'claude', '--summarizer-model', 'haiku'])).toMatchObject({
      action: 'configure',
      summarizer: 'claude',
      summarizerModel: 'haiku',
      noDeterministicRoutine: false,
    });
    expect(() => installer.parseCliArgs(['configure', '--summarizer', 'bogus'])).toThrow();
    expect(installer.parseCliArgs(['--help']).help).toBe(true);
    expect(() => installer.parseCliArgs(['install', '--dry-run'])).toThrow();
    expect(() => installer.parseCliArgs(['install', 'extra'])).toThrow();

    const brokenLink = path.join(tmpDir, 'broken-agy-plugin');
    fs.symlinkSync(path.join(tmpDir, 'does-not-exist'), brokenLink);
    installer.antigravityUninstall(brokenLink);
    expect(() => fs.lstatSync(brokenLink)).toThrow();

    const badPlug = path.join(tmpDir, 'bad-null-type');
    fs.mkdirSync(badPlug, { recursive: true });
    fs.writeFileSync(path.join(badPlug, 'plugin.json'), JSON.stringify({ name: 'response-shaping' }));
    fs.writeFileSync(path.join(badPlug, 'hooks.json'), JSON.stringify({ rs: { Stop: [{ type: null, command: 'bun cli.ts' }] } }));
    expect(installer.validateAntigravityPlugin(badPlug).some((e) => e.includes('unsupported handler type'))).toBe(true);

    // 9. defaultSubprocessRunner real UTF-8 decoding & timeout kill.
    const utf8Res = await writeup.defaultSubprocessRunner(
      [process.execPath, '-e', 'process.stdout.write(Buffer.from("hello — 🚀", "utf8"))'],
      { cwd: tmpDir, env: { PATH: process.env.PATH || '' }, timeoutMs: 5000 },
    );
    expect(utf8Res.returncode).toBe(0);
    expect(utf8Res.stdout).toBe('hello — 🚀');
    const toRes = await writeup.defaultSubprocessRunner(
      [process.execPath, '-e', 'setTimeout(() => {}, 10000)'],
      { cwd: tmpDir, env: { PATH: process.env.PATH || '' }, timeoutMs: 200 },
    );
    expect(toRes.timedOut).toBe(true);

    // 10. Shared XDG state dir resolution & launcher lifecycle.
    expect(defaultStateDir({ RESPONSE_SHAPING_STATE_DIR: '/custom/state', XDG_STATE_HOME: '/xdg' })).toBe('/custom/state');
    expect(defaultStateDir({ XDG_STATE_HOME: '/xdg' })).toBe('/xdg/response-shaping');
    expect(defaultStateDir({})).toBe(path.join(os.homedir(), '.local', 'state', 'response-shaping'));

    const testLauncher = path.join(tmpDir, 'bin', 'response-shaping');
    installer.installLauncher(testLauncher, CLI_PATH);
    expect(installer.launcherHealthy(testLauncher, CLI_PATH)).toBe(true);
    expect(installer.launcherHealthy(testLauncher, '/other/cli.ts')).toBe(false);
    const launchRun = spawnSync(testLauncher, ['antigravity', 'Stop'], {
      input: JSON.stringify({ conversationId: 'launcher-smoke', terminationReason: 'NO_TOOL_CALL' }),
      encoding: 'utf8',
      env: { HOME: os.homedir(), PATH: '/usr/bin:/bin', RESPONSE_SHAPING_STATE_DIR: stateDir },
      timeout: 10000,
    });
    expect(launchRun.status).toBe(0);
    expect(JSON.parse(launchRun.stdout.trim())).toEqual({ decision: 'allow' });
    installer.uninstallLauncher(testLauncher);
    expect(fs.existsSync(testLauncher)).toBe(false);

    // 11. OMP fresh install (creates config.yml), moved-checkout repointing, clean uninstall, and codex marketplace check.
    const ompCfg = path.join(tmpDir, 'fresh-omp', 'agent', 'config.yml');
    const checkoutA = path.join(tmpDir, 'rs-checkout-a');
    const checkoutB = path.join(tmpDir, 'rs-checkout-b');
    installer.ompInstall(ompCfg, checkoutA, null);
    expect(fs.readFileSync(ompCfg, 'utf8')).toBe(`extensions:\n  - ${checkoutA}\n`);
    // Moving checkout from A -> B replaces A without leaving a stale duplicate.
    installer.ompInstall(ompCfg, checkoutB, checkoutA);
    const afterMove = fs.readFileSync(ompCfg, 'utf8');
    expect(afterMove).toContain(`  - ${checkoutB}\n`);
    expect(afterMove).not.toContain(checkoutA);
    // Uninstalling removes B and strips the now-empty extensions header.
    installer.ompUninstall(ompCfg, checkoutB, checkoutA);
    expect(fs.readFileSync(ompCfg, 'utf8')).toBe('');

    const codexToml = path.join(tmpDir, 'codex-config.toml');
    fs.writeFileSync(
      codexToml,
      `[marketplaces.response-shaping-local]\nsource_type = "local"\nsource = "${checkoutA}"\n\n[plugins."response-shaping@response-shaping-local"]\nenabled = true\n`,
    );
    expect(installer.codexEnabled(codexToml)).toBe(true);
    expect(installer.codexMarketplaceMatches(codexToml, checkoutA)).toBe(true);
    expect(installer.codexMarketplaceMatches(codexToml, checkoutB)).toBe(false);
    expect(installer.detectInstalledHarnesses((bin) => bin === 'omp')).toContain('omp');
  });

  test('detailed ref keyword (<ID> detailed), expanded ID reuse suppression, and breakout phrase', async () => {
    const knownItems = {
      K1: 'The duplication proposer drops uncovered definitions silently.',
      D4: 'Remove the 24-pair cap? — a uncapped parallel vs b keep cap.',
      D5: 'Keep single-language single-function boundaries?',
    };
    expect(engine.extractDetailedItemRefs('k1 detailed', knownItems)).toEqual(['K1']);
    expect(engine.extractDetailedItemRefs('detailed K1', knownItems)).toEqual(['K1']);
    expect(engine.extractDetailedItemRefs('d4 a, k1 detailed', knownItems)).toEqual(['K1']);
    expect(engine.extractDetailedItemRefs('K1, D5 detailed', knownItems)).toEqual(['K1', 'D5']);
    expect(engine.extractDetailedItemRefs('please explain d5 in a more detailed way', knownItems)).toEqual(['D5']);
    expect(engine.extractDetailedItemRefs('d4 a, d5 b', knownItems)).toEqual([]);
    expect(engine.extractDetailedItemRefs('k99 detailed', knownItems)).toEqual([]);

    const sid = 'detailed-focus-test';
    const tp = path.join(tmpDir, 'detailed-focus.jsonl');
    fs.writeFileSync(tp, '');
    await engine.sessionStart({ session_id: sid, source: 'startup', transcript_path: tp }, 'omp');
    const turn1Reply =
      '### Activity Summary\n- ✅ Audited duplication limits\n\n' +
      '### Key points\n- K1: The duplication proposer drops uncovered definitions silently.\n\n' +
      '### Decisions\n- D4: Remove the 24-pair cap? — a uncapped vs b keep cap.';
    fs.appendFileSync(
      tp,
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: turn1Reply }] },
      }) + '\n',
    );
    await engine.stop({ session_id: sid, transcript_path: tp, last_assistant_message: turn1Reply }, 'omp');

    // Simulate turn right at BREVITY_REFRESH_INTERVAL so periodic refresh would normally fire.
    const stBefore = engine.load(sid);
    stBefore.turn = engine.BREVITY_REFRESH_INTERVAL - 1;
    engine.save(sid, stBefore);

    const pRes = engine.prompt({ session_id: sid, prompt: 'd4 a, k1 detailed', transcript_path: tp }, 'omp');
    expect(pRes.context).toContain('Detailed deep-dive requested for K1');
    expect(pRes.context).toContain('Focus exclusively on K1');
    expect(pRes.context).toContain('- D4:');
    expect(pRes.context).not.toContain('Reply-shaping reminder:');

    // Read-only research tools during `k1 detailed` must NOT dump compressed completion rules mid-turn.
    for (let i = 0; i < engine.SUBSTANTIAL_TOOLS + 1; i++) {
      const td = engine.toolDone({ session_id: sid, tool_name: 'Read', transcript_path: tp }, 'omp');
      expect(td.context).toBeUndefined();
    }

    // Long prose explanation without Activity Summary and keeping `K1 (detailed):` / `D4 (expanded):` must NOT flag issues.
    const deepReply =
      '### K1 (detailed): Uncovered definitions dropped by the 24-pair cap\n\n' +
      'When a large feature commit touches more than 24 candidate pairs, the proposer truncates the list and returns the remaining functions under `uncovered`. ' +
      'Because the merge rail discards that list without surfacing a warning, reviewers assume full coverage even when 90% of changed functions were skipped.\n\n' +
      'D4 (expanded): Removing the cap via bounded 16-way parallel calls eliminates truncation while keeping wall time under 15 seconds. '.repeat(6);
    const stopRes = await engine.stop(
      { session_id: sid, transcript_path: tp, last_assistant_message: deepReply },
      'omp',
    );
    expect(stopRes.user_message).toBeUndefined();
    expect(engine.load(sid).note).toBeUndefined();

    // Explicit breakout request suppresses brevity & Activity Summary stop checks for that turn only.
    const breakoutPrompt = engine.prompt(
      { session_id: sid, prompt: 'please stop using the response shaping for this reply and break those out individually', transcript_path: tp },
      'omp',
    );
    expect(breakoutPrompt.context).toContain('break out of response-shaping layout');
    expect(breakoutPrompt.context).not.toContain('Section IDs already used');
    const breakoutStop = await engine.stop(
      { session_id: sid, transcript_path: tp, last_assistant_message: 'Plain explanation without headings. '.repeat(40) },
      'omp',
    );
    expect(breakoutStop.user_message).toBeUndefined();
    expect(engine.load(sid).breakout_shaping).toBeUndefined();

    // Antigravity PreInvocation parity for `<ID> detailed`.
    const agySid = 'detailed-focus-agy';
    const agyTp = path.join(tmpDir, 'detailed-focus-agy.jsonl');
    fs.writeFileSync(
      agyTp,
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Audit limits' }) + '\n' +
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', response: turn1Reply }) + '\n',
    );
    await engine.sessionStart({ session_id: agySid, source: 'startup', transcript_path: agyTp }, 'antigravity');
    await engine.postInvocation({ session_id: agySid, transcript_path: agyTp, last_assistant_message: turn1Reply }, 'antigravity');
    fs.appendFileSync(
      agyTp,
      JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: 'k1 detailed' }) + '\n',
    );
    const agyPre = await cli.handle('antigravity', 'PreInvocation', {
      conversationId: agySid,
      lastUserInput: 'k1 detailed',
      transcriptPath: agyTp,
    });
    const agyMsg = ((agyPre.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]!).systemMessage.systemMessage;
    expect(agyMsg).toContain('Detailed deep-dive requested for K1');
    expect(agyMsg).toContain('Focus exclusively on K1');
  });

  test('LAND_GATE_WORKER suppresses all hooks across Claude, Codex, Antigravity, and OMP (even with RESPONSE_SHAPING_FORCE=1)', async () => {
    for (const truthy of ['1', 'true', 'TRUE', ' true ', 'yes']) {
      expect(cli.isTruthyEnvFlag(truthy)).toBe(true);
      expect(cli.isEnvSuppressed({ LAND_GATE_WORKER: truthy })).toBe(true);
      expect(cli.isEnvSuppressed({ RESPONSE_SHAPING_SUPPRESS: truthy })).toBe(true);
    }
    for (const falsy of [undefined, '', '0', 'false', 'FALSE', 'no', 'off']) {
      expect(cli.isTruthyEnvFlag(falsy)).toBe(false);
      expect(cli.isEnvSuppressed({ LAND_GATE_WORKER: falsy })).toBe(false);
      expect(cli.isEnvSuppressed({ RESPONSE_SHAPING_SUPPRESS: falsy })).toBe(false);
    }

    // Precedence: LAND_GATE_WORKER=1 overrides RESPONSE_SHAPING_FORCE=1 and CLAUDE_CODE_ENTRYPOINT=cli.
    process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
    process.env.RESPONSE_SHAPING_FORCE = '1';
    process.env.LAND_GATE_WORKER = '1';

    for (const harness of ['claude', 'codex'] as const) {
      const sid = `lgw-${harness}`;
      expect(cli.kindOf(harness, { session_id: sid })).toBe('headless');
      expect(await cli.handle(harness, 'SessionStart', { session_id: sid, source: 'startup' })).toEqual({});
      expect(await cli.handle(harness, 'UserPromptSubmit', { session_id: sid, prompt: 'Fix failing CI and return JSON' })).toEqual({});
      expect(await cli.handle(harness, 'PreToolUse', {
        session_id: sid,
        tool_name: 'Bash',
        tool_input: { command: 'git commit --no-verify -m "x"' },
      })).toEqual({});
      expect(await cli.handle(harness, 'PreToolUse', {
        session_id: sid,
        tool_name: 'AskUserQuestion',
        tool_input: { questions: [{ header: 'Pick', options: [{ label: 'a' }, { label: 'b' }] }] },
      })).toEqual({});
      expect(await cli.handle(harness, 'PostToolUse', { session_id: sid, tool_name: 'Write' })).toEqual({});
      expect(await cli.handle(harness, 'Stop', { session_id: sid, last_assistant_message: '{"status":"ok"}' })).toEqual({});
      expect(await cli.handle(harness, 'PreCompact', { session_id: sid })).toEqual({});
      expect(fs.existsSync(path.join(stateDir, `${sid}.json`))).toBe(false);
      expect(fs.existsSync(path.join(stateDir, `${sid}.anchor`))).toBe(false);
    }

    // End-to-end subprocess verification across Claude, Codex, and OMP CLI dispatch.
    for (const harness of ['claude', 'codex'] as const) {
      const sid = `lgw-subproc-${harness}`;
      const extra = { LAND_GATE_WORKER: '1', RESPONSE_SHAPING_FORCE: '1' };
      expect(runCliSubprocessSync(harness, 'SessionStart', { session_id: sid, source: 'startup' }, extra)).toEqual({});
      expect(runCliSubprocessSync(harness, 'UserPromptSubmit', { session_id: sid, prompt: 'Return strict JSON' }, extra)).toEqual({});
      expect(runCliSubprocessSync(harness, 'PreToolUse', {
        session_id: sid,
        tool_name: 'Bash',
        tool_input: { command: 'git commit --no-verify -m "x"' },
      }, extra)).toEqual({});
      expect(runCliSubprocessSync(harness, 'PostToolUse', { session_id: sid, tool_name: 'Write' }, extra)).toEqual({});
      expect(runCliSubprocessSync(harness, 'Stop', { session_id: sid, last_assistant_message: '{"ok":true}' }, extra)).toEqual({});
      expect(fs.existsSync(path.join(stateDir, `${sid}.json`))).toBe(false);
    }
    expect(runCliSubprocessSync('omp', 'session_start', { session_id: 'lgw-omp-cli', interactive: true }, { LAND_GATE_WORKER: 'true', RESPONSE_SHAPING_FORCE: '1' })).toEqual({});
    expect(runCliSubprocessSync('omp', 'pre_tool', {
      session_id: 'lgw-omp-cli',
      tool_name: 'Bash',
      tool_input: { command: 'git commit --no-verify -m "x"' },
      interactive: true,
    }, { LAND_GATE_WORKER: 'true', RESPONSE_SHAPING_FORCE: '1' })).toEqual({});

    const suppressedEvents = readEvents().filter((e) => String(e.session || '').startsWith('lgw-'));
    expect(suppressedEvents.length).toBeGreaterThan(0);
    expect(suppressedEvents.every((e) => e.suppressed === true && e.kind === 'headless' && (e.fired as unknown[]).length === 0)).toBe(true);

    // Live OMP extension suppresses every handler with zero child processes or injections when LAND_GATE_WORKER=1.
    const ompExtPath = path.join(ROOT_DIR, 'adapters', 'omp', 'response-shaping.ts');
    const probe = `
import ext from ${JSON.stringify(ompExtPath)};
const handlers = new Map();
const sent = [];
const notified = [];
const pi = {
  on: (name, fn) => handlers.set(name, fn),
  sendMessage: (msg, opts) => sent.push({ msg, opts }),
};
ext(pi);
const ctx = {
  cwd: ${JSON.stringify(tmpDir)},
  hasUI: true,
  ui: { notify: (m, level) => notified.push({ m, level }) },
  sessionManager: { getSessionId: () => "lgw-omp-ext", getSessionFile: () => ${JSON.stringify(path.join(tmpDir, 'omp.jsonl'))} },
};
const rStart = await handlers.get("before_agent_start")({ reason: "prompt", prompt: "Return strict JSON", systemPrompt: [] }, ctx);
const rTool = await handlers.get("tool_result")({ toolName: "edit" }, ctx);
const rCall = await handlers.get("tool_call")({ toolName: "bash", input: { command: "git commit --no-verify -m x" } }, ctx);
const rStop = await handlers.get("session_stop")({ session_id: "lgw-omp-ext", last_assistant_message: { content: "{\\"ok\\":true}" } }, ctx);
const rCompacting = await handlers.get("session.compacting")({}, ctx);
const rCompact = await handlers.get("session_compact")({}, ctx);
console.log(JSON.stringify({
  allUndefined: [rStart, rTool, rCall, rStop, rCompacting, rCompact].every((v) => v === undefined),
  sent: sent.length,
  notified: notified.length,
}));
`;
    const ompProc = spawnSync('bun', ['-e', probe], {
      encoding: 'utf8',
      env: {
        ...process.env,
        RESPONSE_SHAPING_CLI_PATH: CLI_PATH,
        RESPONSE_SHAPING_STATE_DIR: stateDir,
        RESPONSE_SHAPING_ARM: 'llm-recall',
        RESPONSE_SHAPING_FORCE: '1',
        LAND_GATE_WORKER: '1',
      },
      timeout: 15000,
    });
    expect(ompProc.status).toBe(0);
    const ompOut = JSON.parse(ompProc.stdout.trim().split('\n').pop()!);
    expect(ompOut).toEqual({ allUndefined: true, sent: 0, notified: 0 });
    expect(fs.existsSync(path.join(stateDir, 'lgw-omp-ext.json'))).toBe(false);

    // Negative control: LAND_GATE_WORKER=false / 0 does not suppress interactive sessions.
    delete process.env.RESPONSE_SHAPING_FORCE;
    for (const falsy of ['0', 'false']) {
      process.env.LAND_GATE_WORKER = falsy;
      const startOut = await cli.handle('claude', 'SessionStart', { session_id: `lgw-off-${falsy}`, source: 'startup' });
      expect((startOut.hookSpecificOutput as any)?.additionalContext).toContain('# Reply shaping: every user-facing message');
    }
  });
});
