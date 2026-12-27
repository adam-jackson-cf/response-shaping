#!/usr/bin/env bun
/**
 * Updates rules/migration.json and writes per-run summary JSON from pooled 7-day plugin eval windows.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseArgs } from 'node:util';

export const HERE = path.dirname(path.resolve(import.meta.filename));
export const ROOT = path.dirname(HERE);
export const MIGRATION = path.join(ROOT, 'rules', 'migration.json');
export const REGRESSION = 0.5;
export const HOLD = 0.15;
export const MIN_N = 10;
export const WINDOW_MS = 7 * 86400 * 1000;

interface CriterionMean {
  mean: number;
  n: number;
}

interface JudgeRow {
  index: number;
  per_criterion?: Array<{ id: string; applicable?: boolean; score: number }>;
}

interface RunDoc {
  sample?: string;
  means?: Record<string, CriterionMean>;
  judges?: JudgeRow[];
  sampled_completions?: number;
  judged_completions?: number;
  judge_results?: number;
  by_harness_counts?: Record<string, unknown>;
  by_arm?: Record<string, unknown>;
  matched_ab_by_arm?: Record<string, unknown>;
  by_harness_arm?: Record<string, unknown>;
  cost_latency_by_arm?: Record<string, unknown>;
  user_correction_rate?: number | null;
  replied?: number;
  hidden_count?: number | null;
  hidden_kinds?: Record<string, number>;
  mechanisms?: Record<string, unknown> | object | null;
  judge_tokens?: number;
}

interface MigrationAspect {
  id: string;
  status: string;
  criteria: string[];
  rules?: string | null;
  mechanism?: string[] | null;
  evidence?: Record<string, Record<string, number | null>>;
}

interface MigrationDoc {
  note?: string;
  baseline: string;
  aspects: MigrationAspect[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function meanVal(arr: number[]): number {
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

export function runDate(filePath: string): Date {
  const m = /^(\d{4}-\d\d-\d\d)/.exec(path.basename(filePath));
  if (m) return new Date(`${m[1]}T00:00:00.000Z`);
  return new Date(fs.statSync(filePath).mtimeMs);
}

export function resolveSamplePath(samplePath: string | undefined): string | null {
  if (!samplePath) return null;
  if (fs.existsSync(samplePath)) return samplePath;
  const fallback = path.join(HERE, 'samples', path.basename(samplePath));
  return fs.existsSync(fallback) ? fallback : null;
}

export function pluginRuns(runsDir: string): Array<[Date, string, RunDoc]> {
  const out: Array<[Date, string, RunDoc]> = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(runsDir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (!name.endsWith('-neon.json')) continue;
    const p = path.join(runsDir, name);
    try {
      const run = JSON.parse(fs.readFileSync(p, 'utf8')) as RunDoc;
      const sampleFile = resolveSamplePath(run.sample);
      if (!sampleFile) continue;
      const regimes = new Set(
        fs.readFileSync(sampleFile, 'utf8')
          .split(/\r?\n/)
          .filter((l) => l.trim())
          .map((l) => (JSON.parse(l) as { regime?: string }).regime),
      );
      if (regimes.size === 1 && regimes.has('plugin')) {
        out.push([runDate(p), name.slice(0, -5), run]);
      }
    } catch {
      continue;
    }
  }
  return out.sort((a, b) => a[0].getTime() - b[0].getTime() || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
}

export function pooled(runs: Array<[Date, string, RunDoc]>): Record<string, CriterionMean> {
  const scores: Record<string, number[]> = {};
  for (const [, , run] of runs) {
    for (const j of run.judges ?? []) {
      for (const c of j.per_criterion ?? []) {
        if (c.applicable) {
          scores[c.id] = scores[c.id] ?? [];
          scores[c.id]!.push(Number(c.score));
        }
      }
    }
  }
  const out: Record<string, CriterionMean> = {};
  for (const [k, v] of Object.entries(scores)) {
    out[k] = { mean: round2(meanVal(v)), n: v.length };
  }
  return out;
}

export function writeSummary(
  targetPath: string,
  mig: MigrationDoc,
  base: Record<string, CriterionMean>,
  runs: Array<[Date | null, string, RunDoc]>,
  windows: Array<[string, Record<string, CriterionMean>]>,
  before: Record<string, string>,
): void {
  const latest: RunDoc | null = runs.length > 0 ? runs[runs.length - 1]![2] : null;
  const prev: RunDoc | null = runs.length >= 2 ? runs[runs.length - 2]![2] : null;
  const win: Record<string, Record<string, CriterionMean>> = {};
  for (const [n, m] of windows) {
    win[n.startsWith('last') ? 'last7' : 'prev7'] = m;
  }

  const crit: Record<string, Record<string, unknown>> = {};
  for (const c of Object.keys(base).sort()) {
    const row: Record<string, unknown> = {
      baseline: base[c]!.mean,
      baseline_n: base[c]!.n,
      today: latest?.means?.[c]?.mean ?? null,
      today_n: latest?.means?.[c]?.n ?? 0,
    };
    for (const k of ['last7', 'prev7'] as const) {
      row[k] = win[k]?.[c]?.mean ?? null;
      row[`${k}_n`] = win[k]?.[c]?.n ?? 0;
    }
    const ref = (row.last7 !== null ? row.last7 : row.today) as number | null;
    row.delta_vs_baseline = ref !== null ? round2(ref - (row.baseline as number)) : null;
    const count = ((row.last7_n as number) || (row.today_n as number));
    row.state =
      count < MIN_N || ref === null
        ? 'insufficient'
        : (row.delta_vs_baseline as number) <= -REGRESSION
          ? 'regressed'
          : (row.delta_vs_baseline as number) < -HOLD
            ? 'below'
            : 'holding';
    crit[c] = row;
  }

  const byHarness: Record<string, number> = {};
  let baselineSignals: Record<string, unknown> = {};
  try {
    const b = JSON.parse(fs.readFileSync(path.join(ROOT, `${mig.baseline}.json`), 'utf8')) as RunDoc;
    baselineSignals = {
      user_correction_rate: b.user_correction_rate ?? null,
      hidden_count: b.hidden_count ?? null,
      completions: new Set((b.judges ?? []).map((j) => j.index)).size,
    };
  } catch {
    // optional
  }
  try {
    const sampleFile = resolveSamplePath(latest?.sample);
    if (sampleFile) {
      const hs = fs
        .readFileSync(sampleFile, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((l) => (JSON.parse(l) as { harness?: string }).harness || 'unknown');
      for (const h of [...new Set(hs)].sort()) {
        byHarness[h] = hs.filter((x) => x === h).length;
      }
    }
  } catch {
    // optional
  }

  const out = {
    latest_run: runs.length > 0 ? runs[runs.length - 1]![1] : null,
    previous_run: runs.length >= 2 ? runs[runs.length - 2]![1] : null,
    baseline: mig.baseline,
    windows: windows.map(([n]) => n),
    thresholds: { hold: HOLD, regression: REGRESSION, min_n: MIN_N },
    criteria: crit,
    aspects: mig.aspects.map((x) => ({
      id: x.id,
      status: x.status,
      previous_status: before[x.id] ?? null,
      criteria: x.criteria,
      rules: x.rules ?? null,
      mechanism: x.mechanism ?? null,
    })),
    today: {
      completions: latest ? new Set((latest.judges ?? []).map((j) => j.index)).size : 0,
      sampled_completions: latest?.sampled_completions ?? null,
      judged_completions: latest?.judged_completions ?? null,
      judgments: latest?.judge_results ?? null,
      by_harness: byHarness,
      by_harness_counts: latest?.by_harness_counts ?? null,
      by_arm: latest?.by_arm ?? null,
      matched_ab_by_arm: latest?.matched_ab_by_arm ?? null,
      by_harness_arm: latest?.by_harness_arm ?? null,
      cost_latency_by_arm: latest?.cost_latency_by_arm ?? null,
      user_correction_rate: latest?.user_correction_rate ?? null,
      replied: latest?.replied ?? null,
      hidden_count: latest?.hidden_count ?? null,
      hidden_kinds: latest?.hidden_kinds ?? null,
      mechanisms: latest?.mechanisms ?? null,
      judge_tokens: latest?.judge_tokens ?? null,
      sample: latest?.sample ?? null,
    },
    previous: {
      user_correction_rate: prev?.user_correction_rate ?? null,
      hidden_count: prev?.hidden_count ?? null,
      mechanisms: prev?.mechanisms ?? null,
    },
    baseline_signals: baselineSignals,
  };
  fs.writeFileSync(targetPath, JSON.stringify(out, null, 1), 'utf8');
}

const UPDATE_USAGE = 'Usage: bun eval/update_migration.ts [--runs <dir>] [--summary <path>] [--dry-run]';

export function main(argv = process.argv.slice(2)): number {
  let values: Record<string, string | boolean | undefined>;
  try {
    const parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        runs: { type: 'string', default: path.join(HERE, 'runs') },
        summary: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    values = parsed.values as Record<string, string | boolean | undefined>;
  } catch (exc) {
    console.error(`${exc instanceof Error ? exc.message : String(exc)}\n${UPDATE_USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(UPDATE_USAGE);
    return 0;
  }
  const runsDir = String(values.runs || path.join(HERE, 'runs'));
  const summaryPath = typeof values.summary === 'string' ? values.summary : null;
  const dryRun = Boolean(values['dry-run']);

  const mig = JSON.parse(fs.readFileSync(MIGRATION, 'utf8')) as MigrationDoc;
  const baseDoc = JSON.parse(fs.readFileSync(path.join(ROOT, `${mig.baseline}.json`), 'utf8')) as { means: Record<string, CriterionMean> };
  const base = baseDoc.means;
  const runs = pluginRuns(runsDir);
  const windows: Array<[string, Record<string, CriterionMean>]> = [];
  if (runs.length > 0) {
    const end = runs[runs.length - 1]![0].getTime();
    const cur = runs.filter((r) => end - r[0].getTime() < WINDOW_MS);
    const prev = runs.filter((r) => end - r[0].getTime() >= WINDOW_MS && end - r[0].getTime() < 2 * WINDOW_MS);
    for (const [label, rs] of [['previous 7 days', prev], ['last 7 days', cur]] as const) {
      if (rs.length > 0) {
        windows.push([`${label} (${rs[0]![1]} .. ${rs[rs.length - 1]![1]}, ${rs.length} runs)`, pooled(rs)]);
      }
    }
  }

  const before: Record<string, string> = {};
  for (const asp of mig.aspects) before[asp.id] = asp.status;

  const ok = (m: Record<string, CriterionMean>, c: string) => (m[c]?.n ?? 0) >= MIN_N && c in base;

  for (const asp of mig.aspects) {
    const crit = asp.criteria;
    const ev: Record<string, Record<string, number | null>> = {};
    for (const [name, m] of windows) {
      ev[name] = {};
      for (const c of crit) ev[name]![c] = m[c]?.mean ?? null;
    }
    asp.evidence = ev;
    if (asp.status === 'not-migratable' || windows.length === 0) continue;
    const last = windows[windows.length - 1]![1];
    if (crit.some((c) => ok(last, c) && base[c]!.mean - last[c]!.mean >= REGRESSION)) {
      asp.status = 'regressed';
    } else if (
      windows.length === 2
      && windows.every(([, m]) => crit.every((c) => ok(m, c) && m[c]!.mean >= base[c]!.mean - HOLD))
    ) {
      asp.status = 'proven';
    } else {
      asp.status = 'measuring';
    }
    console.log(`${asp.id}: ${asp.status}`);
  }
  console.log(`${runs.length} plugin run(s); windows: ${JSON.stringify(windows.map(([n]) => n))}`);
  if (summaryPath) writeSummary(summaryPath, mig, base, runs, windows, before);
  if (!dryRun) {
    fs.writeFileSync(MIGRATION, JSON.stringify(mig, null, 2) + '\n', 'utf8');
  }
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
