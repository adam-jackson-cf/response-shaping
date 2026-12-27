#!/usr/bin/env bun
/**
 * Fixture-driven test and eval harness for message-shaping rules, engine checks, Jev tags, and Arm B writeups.
 *
 * Modes:
 *   offline      (default) Deterministic check, ledger, and judge-blinding verification (zero API calls).
 *   live-jev     Runs live TypeSafe Jev (jev-1.14.0) signal check across fixtures (never mutates thresholds.json).
 *   live-writeup Runs live Arm B writeup synthesis via agy on writeup_case fixtures and validates output.
 *   live-score   Converts fixtures to a sample JSONL and scores good vs bad examples with eval/score.ts.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import * as engine from '../core/engine.ts';
import * as jt from '../core/jev_tagger.ts';
import * as ledger from '../core/ledger.ts';
import * as tf from '../core/turn_facts.ts';
import * as writeup from '../core/writeup.ts';
import * as score from './score.ts';

export const HERE = path.dirname(path.resolve(import.meta.filename));
export const DEFAULT_FIXTURES = path.join(HERE, 'fixtures', 'message_shaping_cases.jsonl');

export interface FixtureTool {
  name: string;
  input?: Record<string, unknown>;
  is_error?: boolean;
  output?: string;
}

export interface MessageShapingFixture {
  id: string;
  category: string;
  criteria_focus: string[];
  user_request: string;
  tools?: FixtureTool[];
  reply: string;
  seed_state?: Partial<engine.SessionState>;
  expected_issues?: string[];
  expected_prefilter_skip?: boolean;
  expected_jev?: Record<string, number>;
  writeup_case?: boolean;
}

export function loadFixtures(filePath = DEFAULT_FIXTURES): MessageShapingFixture[] {
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as MessageShapingFixture);
}

export function buildEventsFromFixture(fx: MessageShapingFixture, tsBase = '2026-12-19T12:00:'): tf.TranscriptEvent[] {
  const events: tf.TranscriptEvent[] = [['user', fx.user_request, `${tsBase}00Z`]];
  (fx.tools ?? []).forEach((t, i) => {
    const idx = i + 1;
    const tid = `t-${idx}`;
    const ts = `${tsBase}${String(idx).padStart(2, '0')}Z`;
    events.push(['tool', t.name, JSON.stringify(t.input ?? {}), ts, tid, {}]);
    events.push(['result', tid, Boolean(t.is_error), t.output ?? '', ts]);
  });
  events.push(['text', fx.reply, `${tsBase}55Z`]);
  return events;
}

export function writeClaudeTranscript(filePath: string, fx: MessageShapingFixture): void {
  const records: Record<string, unknown>[] = [
    { type: 'user', timestamp: '2026-12-19T12:00:00Z', message: { content: fx.user_request } },
  ];
  (fx.tools ?? []).forEach((t, i) => {
    const idx = i + 1;
    const tid = `t-${idx}`;
    const ts = `2026-12-19T12:00:${String(idx).padStart(2, '0')}Z`;
    records.push({
      type: 'assistant',
      timestamp: ts,
      message: { content: [{ type: 'tool_use', id: tid, name: t.name, input: t.input ?? {} }] },
    });
    records.push({
      type: 'user',
      timestamp: ts,
      message: { content: [{ type: 'tool_result', tool_use_id: tid, is_error: Boolean(t.is_error), content: t.output ?? '' }] },
    });
  });
  records.push({
    type: 'assistant',
    timestamp: '2026-12-19T12:00:55Z',
    message: { content: [{ type: 'text', text: fx.reply }] },
  });
  fs.writeFileSync(filePath, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

export async function evaluateOffline(
  fixtures: MessageShapingFixture[],
): Promise<{ rows: Array<{ id: string; ok: boolean; issues: string; errors: string[] }>; failures: Array<[string, string[]]> }> {
  const failures: Array<[string, string[]]> = [];
  const rows: Array<{ id: string; ok: boolean; issues: string; errors: string[] }> = [];
  const origState = engine.runtime.stateDir;
  const origKind = engine.runtime.kind;
  const origSuppressed = engine.runtime.suppressed;
  const origArm = process.env.RESPONSE_SHAPING_ARM;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-fx-eval-'));

  try {
    process.env.RESPONSE_SHAPING_ARM = 'llm-recall';
    engine.runtime.kind = 'interactive';
    engine.runtime.suppressed = false;
    engine.runtime.stateDir = path.join(tmp, 'state');

    for (const fx of fixtures) {
      const sid = fx.id;
      const tp = path.join(tmp, `${sid}.jsonl`);
      engine.sessionStart({ session_id: sid }, 'claude');
      if (fx.seed_state) {
        const st = engine.load(sid);
        Object.assign(st, fx.seed_state);
        engine.save(sid, st);
      }
      engine.prompt({ session_id: sid, prompt: fx.user_request }, 'claude');
      for (const t of fx.tools ?? []) {
        engine.toolDone({ session_id: sid, tool_name: t.name }, 'claude');
      }
      writeClaudeTranscript(tp, fx);
      const stopOut = await engine.stop(
        { session_id: sid, transcript_path: tp, last_assistant_message: fx.reply },
        'claude',
      );
      const userMsg = stopOut.user_message || '';
      const expected = fx.expected_issues ?? [];
      const caseErrs: string[] = [];
      if (expected.length === 0) {
        if (userMsg.includes('Response-shaping check:')) {
          caseErrs.push(`unexpected stop check: ${userMsg}`);
        }
      } else {
        for (const needle of expected) {
          if (!userMsg.includes(needle)) {
            caseErrs.push(`missing expected issue ${JSON.stringify(needle)} in ${JSON.stringify(userMsg)}`);
          }
        }
      }

      const events = buildEventsFromFixture(fx);
      const f = tf.facts(events);
      const blind = score.buildJudgeSample({
        user_request: fx.user_request,
        response: fx.reply + (userMsg ? `\n${userMsg}` : ''),
        user_reply: null,
        stratum: fx.reply.length >= 1200 ? 'substantial' : 'short',
        turn_facts: f,
        arm: 'llm-recall',
      });
      if (String(blind.response || '').includes('Response-shaping check:')) {
        caseErrs.push('judge blinding leaked Response-shaping check marker');
      }
      const blindTf = (blind.turn_facts ?? {}) as Record<string, unknown>;
      if ('files_touched' in blindTf) {
        caseErrs.push('judge blinding leaked Arm B ledger field files_touched');
      }

      const rec = ledger.buildLedger('claude', sid, engine.load(sid) as Record<string, unknown>, f, 'log-writeup');
      const prefilterSkip = jt.shouldPrefilterSkip(rec, fx.reply);
      if (fx.expected_prefilter_skip !== undefined && prefilterSkip !== fx.expected_prefilter_skip) {
        caseErrs.push(`prefilter_skip=${prefilterSkip} != expected ${fx.expected_prefilter_skip}`);
      }

      rows.push({ id: sid, ok: caseErrs.length === 0, issues: userMsg, errors: caseErrs });
      if (caseErrs.length > 0) failures.push([sid, caseErrs]);
    }
  } finally {
    engine.runtime.stateDir = origState;
    engine.runtime.kind = origKind;
    engine.runtime.suppressed = origSuppressed;
    if (origArm === undefined) delete process.env.RESPONSE_SHAPING_ARM;
    else process.env.RESPONSE_SHAPING_ARM = origArm;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { rows, failures };
}

export async function evaluateLiveJev(fixtures: MessageShapingFixture[]) {
  const perQ: Record<
    string,
    { tp: number; fp: number; tn: number; fn: number; errors: number; scores: Array<[string, number, number, number]> }
  > = {};
  for (const q of jt.QUESTIONS) perQ[q.id] = { tp: 0, fp: 0, tn: 0, fn: 0, errors: 0, scores: [] };
  const results: Array<{ id: string; res: jt.JevTagResult; expected: Record<string, number> }> = [];
  for (const fx of fixtures) {
    const events = buildEventsFromFixture(fx);
    const f = tf.facts(events);
    const rec = ledger.buildLedger('antigravity', fx.id, { turn: 1, ids_max: {} }, f, 'log-writeup');
    const trace = ledger.buildTraceExcerpt(events);
    const res = await jt.tagTurn({
      harness: 'antigravity',
      sid: fx.id,
      turn: 1,
      userRequest: fx.user_request,
      agentReply: fx.reply,
      ledgerRec: rec,
      traceExcerpt: trace,
      stateDir: null,
    });
    const exp = fx.expected_jev ?? {};
    results.push({ id: fx.id, res, expected: exp });
    for (const q of jt.QUESTIONS) {
      const qid = q.id;
      if (!(qid in exp)) continue;
      if (!res.ok) {
        perQ[qid]!.errors += 1;
        continue;
      }
      const pred = res.active_tags.includes(qid) ? 1 : 0;
      const gold = Math.trunc(exp[qid]!);
      const sc = res.scores[qid] ?? 0;
      perQ[qid]!.scores.push([fx.id, gold, sc, pred]);
      if (pred === 1 && gold === 1) perQ[qid]!.tp += 1;
      else if (pred === 1 && gold === 0) perQ[qid]!.fp += 1;
      else if (pred === 0 && gold === 0) perQ[qid]!.tn += 1;
      else perQ[qid]!.fn += 1;
    }
  }
  return { results, perQ };
}

export async function evaluateLiveWriteup(fixtures: MessageShapingFixture[]) {
  const cases = fixtures.filter((fx) => fx.writeup_case);
  const out: Array<{ id: string; active_tags: string[]; result: writeup.SynthesizeResult }> = [];
  for (const fx of cases) {
    const events = buildEventsFromFixture(fx);
    const f = tf.facts(events);
    const rec = ledger.buildLedger('antigravity', fx.id, { turn: 1, ids_max: {} }, f, 'log-writeup');
    const activeTags = Object.entries(fx.expected_jev ?? {})
      .filter(([, v]) => Boolean(v))
      .map(([k]) => k);
    const result = await writeup.synthesize({
      userRequest: fx.user_request,
      agentReply: fx.reply,
      ledgerRec: rec,
      activeJevTags: activeTags,
      nextIds: ledger.nextIdsMap({}),
    });
    out.push({ id: fx.id, active_tags: activeTags, result });
  }
  return out;
}

const VALID_MODES = new Set(['offline', 'live-jev', 'live-writeup', 'live-score']);
const FIXTURE_USAGE = 'Usage: bun eval/run_fixture_eval.ts [--mode offline|live-jev|live-writeup|live-score] [--fixtures <path>] [--out <prefix>] [--judges 1]';

export async function main(argv = process.argv.slice(2)): Promise<number> {
  let values: Record<string, string | boolean | undefined>;
  try {
    const parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        fixtures: { type: 'string', default: DEFAULT_FIXTURES },
        mode: { type: 'string', default: 'offline' },
        out: { type: 'string' },
        judges: { type: 'string', default: '1' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    values = parsed.values as Record<string, string | boolean | undefined>;
  } catch (exc) {
    console.error(`${exc instanceof Error ? exc.message : String(exc)}\n${FIXTURE_USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(FIXTURE_USAGE);
    return 0;
  }
  const fixturesPath = String(values.fixtures || DEFAULT_FIXTURES);
  const mode = String(values.mode || 'offline');
  const outPrefix = typeof values.out === 'string' ? values.out : null;
  const rawJudges = String(values.judges ?? '1').trim();
  if (!VALID_MODES.has(mode)) {
    console.error(`Invalid --mode: ${mode} (expected one of ${[...VALID_MODES].join(', ')})\n${FIXTURE_USAGE}`);
    return 2;
  }
  if (!/^\d+$/.test(rawJudges) || Number.parseInt(rawJudges, 10) <= 0) {
    console.error(`Invalid --judges: ${rawJudges}\n${FIXTURE_USAGE}`);
    return 2;
  }
  const judges = Number.parseInt(rawJudges, 10);
  const fixtures = loadFixtures(fixturesPath);

  if (mode === 'offline') {
    const { rows, failures } = await evaluateOffline(fixtures);
    console.log(`Offline fixture eval: ${rows.length - failures.length}/${rows.length} passed`);
    for (const [sid, errs] of failures) console.log(`  FAIL ${sid}: ${errs.join('; ')}`);
    return failures.length > 0 ? 1 : 0;
  }

  if (mode === 'live-jev') {
    const { results, perQ } = await evaluateLiveJev(fixtures);
    console.log(`Live Jev signal check (${results.length} fixtures, model=${jt.PINNED_MODEL}):`);
    for (const [qid, st] of Object.entries(perQ)) {
      const prec = st.tp + st.fp > 0 ? st.tp / (st.tp + st.fp) : 0;
      const rec = st.tp + st.fn > 0 ? st.tp / (st.tp + st.fn) : 0;
      console.log(
        `  ${qid.padEnd(24)} tp=${st.tp} fp=${st.fp} tn=${st.tn} fn=${st.fn} err=${st.errors} prec=${prec.toFixed(2)} rec=${rec.toFixed(2)}`,
      );
      for (const [cid, g, sc, p] of st.scores) {
        if (p !== g) console.log(`    mismatch ${cid}: expected=${g} score=${sc.toFixed(4)}`);
      }
    }
    return 0;
  }

  if (mode === 'live-writeup') {
    const outs = await evaluateLiveWriteup(fixtures);
    let bad = 0;
    for (const row of outs) {
      const r = row.result;
      const status = r.ok ? 'OK' : `FAIL (${r.error})`;
      console.log(`=== ${row.id} tags=${JSON.stringify(row.active_tags)} -> ${status} (${r.writeup_ms}ms) ===`);
      if (r.markdown) console.log(r.markdown);
      else bad += 1;
    }
    return bad > 0 ? 1 : 0;
  }

  if (mode === 'live-score') {
    const targetPrefix = outPrefix || path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rs-fx-score-')), 'fixtures-neon');
    const samplePath = `${targetPrefix}.sample.jsonl`;
    const lines = fixtures.map((fx, idx) => {
      const f = tf.facts(buildEventsFromFixture(fx));
      return JSON.stringify({
        index: idx,
        harness: 'antigravity',
        session: `fixture:${fx.id}`,
        timestamp: '2026-12-19T12:00:55Z',
        user_request: fx.user_request,
        response: fx.reply,
        raw_agent_reply: fx.reply,
        user_reply: null,
        stratum: fx.reply.length >= 1200 ? 'substantial' : 'short',
        arm: 'llm-recall',
        turn_facts: f,
        category: fx.category,
      });
    });
    fs.writeFileSync(samplePath, lines.join('\n') + '\n', 'utf8');
    const proc = spawnSync(
      process.execPath,
      [path.join(HERE, 'score.ts'), '--sample', samplePath, '--out', targetPrefix, '--judges', String(judges), '--jobs', '6'],
      { stdio: 'inherit' },
    );
    if (proc.error) {
      console.error(`live-score spawn failed: ${proc.error.message}`);
    }
    return proc.status ?? 1;
  }
  return 0;
}

if (import.meta.main) {
  main().then((code) => process.exit(code));
}
