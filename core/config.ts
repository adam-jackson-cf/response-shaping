/**
 * Persistent onboarding/runtime configuration for response-shaping summarizer backends.
 */

import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { defaultStateDir } from './paths.ts';

export const CONFIG_SCHEMA_VERSION = 1;

export type ConcreteBackend = 'agy' | 'claude' | 'omp' | 'codex' | 'deterministic';
export type SummarizerBackend = 'auto' | ConcreteBackend;

export const VALID_BACKENDS = new Set<SummarizerBackend>([
  'auto',
  'agy',
  'claude',
  'omp',
  'codex',
  'deterministic',
]);

export const CONCRETE_BACKENDS = new Set<ConcreteBackend>([
  'agy',
  'claude',
  'omp',
  'codex',
  'deterministic',
]);

export const DEFAULT_BACKEND_MODELS: Record<ConcreteBackend, string> = {
  agy: 'gemini-4-neon-low',
  claude: 'haiku',
  omp: '',
  codex: '',
  deterministic: '',
};

const HARNESS_TO_BACKEND: Record<string, ConcreteBackend> = {
  antigravity: 'agy',
  agy: 'agy',
  claude: 'claude',
  'claude-code': 'claude',
  omp: 'omp',
  codex: 'codex',
};

const PROBE_ORDER: readonly ConcreteBackend[] = ['agy', 'claude', 'omp', 'codex'];

export interface HarnessSummarizerOverride {
  backend: ConcreteBackend;
  model?: string | null;
}

export interface SummarizerConfig {
  backend: SummarizerBackend;
  model?: string | null;
  per_harness?: Partial<Record<string, HarnessSummarizerOverride>>;
  deterministic_routine: boolean;
}

export interface ResponseShapingConfig {
  schema_version: number;
  summarizer: SummarizerConfig;
}

export interface ResolvedSummarizer {
  backend: ConcreteBackend;
  model: string;
  deterministicRoutine: boolean;
  source: string;
}

export function normalizeHarnessKey(harness: string | null | undefined): string {
  const h = (harness || '').trim().toLowerCase();
  if (h === 'claude-code') return 'claude';
  if (h === 'agy') return 'antigravity';
  return h;
}

export function configPath(stateDir = defaultStateDir()): string {
  return path.join(stateDir, 'config.json');
}

export function defaultConfig(): ResponseShapingConfig {
  return {
    schema_version: CONFIG_SCHEMA_VERSION,
    summarizer: {
      backend: 'auto',
      model: null,
      per_harness: {},
      deterministic_routine: true,
    },
  };
}

export function isValidBackend(value: unknown): value is SummarizerBackend {
  return typeof value === 'string' && VALID_BACKENDS.has(value.trim().toLowerCase() as SummarizerBackend);
}

export function isConcreteBackend(value: unknown): value is ConcreteBackend {
  return typeof value === 'string' && CONCRETE_BACKENDS.has(value.trim().toLowerCase() as ConcreteBackend);
}

export function loadConfig(stateDir = defaultStateDir()): ResponseShapingConfig {
  const base = defaultConfig();
  const target = configPath(stateDir);
  if (!fs.existsSync(target)) return base;
  try {
    const raw = JSON.parse(fs.readFileSync(target, 'utf8')) as Record<string, unknown>;
    const sum = (raw?.summarizer && typeof raw.summarizer === 'object' && !Array.isArray(raw.summarizer)
      ? raw.summarizer
      : {}) as Record<string, unknown>;
    const rawBackend = typeof sum.backend === 'string' ? sum.backend.trim().toLowerCase() : 'auto';
    const backend: SummarizerBackend = isValidBackend(rawBackend) ? rawBackend : 'auto';
    const model = typeof sum.model === 'string' && sum.model.trim() ? sum.model.trim() : null;
    const deterministicRoutine = typeof sum.deterministic_routine === 'boolean' ? sum.deterministic_routine : true;
    const perHarness: Partial<Record<string, HarnessSummarizerOverride>> = {};
    if (sum.per_harness && typeof sum.per_harness === 'object' && !Array.isArray(sum.per_harness)) {
      for (const [k, v] of Object.entries(sum.per_harness as Record<string, unknown>)) {
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
        const entry = v as Record<string, unknown>;
        const eb = typeof entry.backend === 'string' ? entry.backend.trim().toLowerCase() : '';
        if (!isConcreteBackend(eb)) continue;
        const em = typeof entry.model === 'string' && entry.model.trim() ? entry.model.trim() : null;
        perHarness[normalizeHarnessKey(k)] = { backend: eb, model: em };
      }
    }
    return {
      schema_version: CONFIG_SCHEMA_VERSION,
      summarizer: {
        backend,
        model,
        per_harness: perHarness,
        deterministic_routine: deterministicRoutine,
      },
    };
  } catch {
    return base;
  }
}

export function saveConfig(cfg: ResponseShapingConfig, stateDir = defaultStateDir()): string {
  const target = configPath(stateDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = path.join(path.dirname(target), `.tmp-cfg-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
  return target;
}

export function defaultCommandExists(bin: string): boolean {
  try {
    const proc = spawnSync('which', [bin], { stdio: 'ignore', timeout: 1500 });
    return proc.status === 0;
  } catch {
    return false;
  }
}

export function detectAvailableBackends(commandExists: (bin: string) => boolean = defaultCommandExists): ConcreteBackend[] {
  return PROBE_ORDER.filter((b) => commandExists(b));
}

export function resolveSummarizer(opts: {
  harness?: string | null;
  stateDir?: string;
  backendOverride?: string | null;
  modelOverride?: string | null;
  env?: NodeJS.ProcessEnv;
  checkBinaries?: boolean;
  commandExists?: (bin: string) => boolean;
} = {}): ResolvedSummarizer {
  const env = opts.env ?? process.env;
  const cfg = loadConfig(opts.stateDir);
  const normHarness = normalizeHarnessKey(opts.harness);
  const perEntry = normHarness ? cfg.summarizer.per_harness?.[normHarness] : undefined;

  let deterministicRoutine = cfg.summarizer.deterministic_routine;
  const envDet = (env.RESPONSE_SHAPING_DETERMINISTIC_ROUTINE || '').trim();
  if (envDet === '0' || envDet.toLowerCase() === 'false') deterministicRoutine = false;
  else if (envDet === '1' || envDet.toLowerCase() === 'true') deterministicRoutine = true;

  const envBackend = (env.RESPONSE_SHAPING_WRITEUP_BACKEND || '').trim().toLowerCase();
  const envModel = (env.RESPONSE_SHAPING_WRITEUP_MODEL || '').trim();
  const optBackend = (opts.backendOverride || '').trim().toLowerCase();
  const optModel = (opts.modelOverride || '').trim();

  let chosenBackend: SummarizerBackend = cfg.summarizer.backend;
  let source = 'config';
  if (isValidBackend(optBackend)) {
    chosenBackend = optBackend;
    source = 'option';
  } else if (isValidBackend(envBackend)) {
    chosenBackend = envBackend;
    source = 'env';
  } else if (perEntry?.backend && isConcreteBackend(perEntry.backend)) {
    chosenBackend = perEntry.backend;
    source = `config.per_harness.${normHarness}`;
  }

  let backend: ConcreteBackend;
  if (chosenBackend === 'auto') {
    const preferred: ConcreteBackend = (normHarness && HARNESS_TO_BACKEND[normHarness]) || 'agy';
    if (opts.checkBinaries) {
      const exists = opts.commandExists ?? defaultCommandExists;
      if (exists(preferred)) {
        backend = preferred;
        source = normHarness ? `auto:${normHarness}` : 'auto:default';
      } else {
        const fallback = PROBE_ORDER.find((b) => exists(b));
        backend = fallback ?? 'deterministic';
        source = fallback ? `auto:fallback:${fallback}` : 'auto:deterministic';
      }
    } else {
      backend = preferred;
      source = normHarness ? `auto:${normHarness}` : 'auto:default';
    }
  } else {
    backend = chosenBackend;
  }

  let model = '';
  if (backend !== 'deterministic') {
    if (optModel) model = optModel;
    else if (envModel) model = envModel;
    else if (perEntry?.model && perEntry.backend === backend) model = perEntry.model;
    else if (cfg.summarizer.model && (cfg.summarizer.backend === backend || cfg.summarizer.backend === 'auto')) {
      model = cfg.summarizer.model;
    } else {
      model = DEFAULT_BACKEND_MODELS[backend];
    }
  }

  return { backend, model, deterministicRoutine, source };
}
