#!/usr/bin/env bun
/**
 * Stratified, arm-balanced completion sampler across OMP, Claude Code, Codex, and Antigravity CLI.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { defaultStateDir } from '../core/paths.ts';
import * as tf from '../core/turn_facts.ts';

export const HERE = path.dirname(path.resolve(import.meta.filename));
export const HOME = os.homedir();
export const CLIP = 2500;
export const AB_ARMS = ['llm-recall', 'log-writeup'] as const;
export const MATCH_WINDOW_S = 120;
export const MIX: Record<string, number> = { substantial: 0.5, anomaly: 0.25, short: 0.25 };
export const STRATA_ORDER = ['substantial', 'anomaly', 'short'] as const;

function walkJsonl(dir: string, predicate?: (fullPath: string) => boolean): string[] {
  const out: string[] = [];
  const visit = (d: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(d, ent.name);
      let isDir = ent.isDirectory();
      let isFile = ent.isFile();
      if (ent.isSymbolicLink()) {
        try {
          const st = fs.statSync(full);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      }
      if (isDir) visit(full);
      else if (isFile && ent.name.endsWith('.jsonl')) {
        if (!predicate || predicate(full)) out.push(full);
      }
    }
  };
  visit(dir);
  return out;
}

function globTwoLevelJsonl(baseDir: string): string[] {
  const out: string[] = [];
  try {
    for (const sub of fs.readdirSync(baseDir)) {
      if (sub.startsWith('.')) continue;
      const subDir = path.join(baseDir, sub);
      try {
        if (!fs.statSync(subDir).isDirectory()) continue;
        for (const f of fs.readdirSync(subDir)) {
          if (!f.startsWith('.') && f.endsWith('.jsonl')) out.push(path.join(subDir, f));
        }
      } catch {
        // skip
      }
    }
  } catch {
    // baseDir absent
  }
  return out;
}

function globAntigravityTranscripts(): string[] {
  const baseDir = path.join(HOME, '.gemini', 'antigravity-cli', 'brain');
  const out: string[] = [];
  try {
    for (const entry of fs.readdirSync(baseDir)) {
      if (entry.startsWith('.')) continue;
      const candidate = path.join(baseDir, entry, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(candidate)) out.push(candidate);
    }
  } catch {
    // baseDir absent
  }
  return out;
}

export const FINDERS: Record<string, () => string[]> = {
  omp: () => globTwoLevelJsonl(path.join(HOME, '.omp', 'agent', 'sessions')),
  'claude-code': () => globTwoLevelJsonl(path.join(HOME, '.claude', 'projects')),
  codex: () => walkJsonl(path.join(HOME, '.codex', 'sessions')),
  antigravity: globAntigravityTranscripts,
};

export interface CompletionRow {
  timestamp: tf.TimestampVal;
  user_request: string;
  response: string;
  user_reply: string | null;
  turn_facts: tf.TurnFacts;
  start_offset?: number;
  end_offset?: number;
  harness?: string;
  session?: string;
  regime?: string;
  raw_agent_reply?: string;
  stratum?: string;
  arm?: string;
  has_writeup?: boolean;
  rendered_card?: boolean;
  writeup_fallback?: boolean;
  jev_attempted?: boolean;
  jev_ok?: boolean | null;
  jev_error?: string | null;
  jev_ms?: number | null;
  model_writeup_attempted?: boolean;
  model_writeup_ok?: boolean;
  model_writeup_error?: string | null;
  writeup_ms?: number | null;
  writeup_tokens?: number | null;
  index?: number;
  [key: string]: unknown;
}

function sanitizeSid(sid: string | null | undefined): string {
  return (sid || 'x').replace(/[^A-Za-z0-9_-]/g, '_');
}

function replySha(text: string | null | undefined): string {
  return crypto.createHash('sha256').update((text || '').trim(), 'utf8').digest('hex');
}

export function stratum(c: CompletionRow): string {
  const f = c.turn_facts;
  if (
    (f.denials?.length ?? 0) > 0
    || (f.bypasses?.length ?? 0) > 0
    || (f.high_error_workers?.length ?? 0) > 0
    || (f.duration_s ?? 0) > 300
    || (f.tool_errors ?? 0) >= 5
  ) {
    return 'anomaly';
  }
  const raw = c.raw_agent_reply !== undefined && c.raw_agent_reply !== null ? c.raw_agent_reply : (c.response || '');
  return raw.length >= 1200 ? 'substantial' : 'short';
}

function fileStat(filePath: string): [number, number, number] | null {
  try {
    const s = fs.statSync(filePath);
    return [s.dev, s.ino, s.size];
  } catch {
    return null;
  }
}

function validStopSpans(filePath: string, stopEvents?: Record<string, unknown>[] | null): Array<[number, number]> {
  const meta = fileStat(filePath);
  if (meta === null || !stopEvents || stopEvents.length === 0) return [];
  const [dev, ino, size] = meta;
  const spans: Array<[number, number]> = [];
  const seen = new Set<string>();
  for (const ev of stopEvents) {
    const sOff = ev.start_offset;
    const eOff = ev.end_offset;
    if (typeof sOff !== 'number' || typeof eOff !== 'number' || !Number.isInteger(sOff) || !Number.isInteger(eOff)) {
      continue;
    }
    if (sOff < 0 || eOff <= sOff || eOff > size) continue;
    const oid = ev.offset_id;
    if (Array.isArray(oid) && (oid.length !== 2 || oid[0] !== dev || oid[1] !== ino)) continue;
    const key = `${sOff}:${eOff}`;
    if (seen.has(key)) continue;
    seen.add(key);
    spans.push([sOff, eOff]);
  }
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return spans;
}

function completionsUserDelimited(
  events: tf.TranscriptEvent[],
  filePath: string,
  harness: string,
  since: Date,
): CompletionRow[] {
  const out: CompletionRow[] = [];
  let turn: tf.TranscriptEvent[] = [];
  let request: string | null = null;

  const close = (reply: string | null) => {
    const texts = turn.filter((e): e is Extract<tf.TranscriptEvent, ['text', ...unknown[]]> => e[0] === 'text');
    if (request && texts.length > 0) {
      const lastText = texts[texts.length - 1]!;
      const ts = tf.parseTs(lastText[2]);
      if (ts && ts.getTime() >= since.getTime()) {
        out.push({
          timestamp: lastText[2],
          user_request: request.slice(0, CLIP),
          response: lastText[1],
          user_reply: reply ? reply.slice(0, CLIP) : null,
          turn_facts: tf.facts(turn, harness === 'claude-code' ? filePath : null),
        });
      }
    }
  };

  for (const e of events) {
    if (e[0] === 'user') {
      close(e[1]);
      turn = [];
      request = e[1];
    } else {
      turn.push(e);
    }
  }
  close(null);
  return out;
}

export function completions(
  filePath: string,
  harness: string,
  since: Date,
  stopEvents?: Record<string, unknown>[] | null,
): CompletionRow[] {
  const parser = tf.PARSERS[harness]!;
  const spans = validStopSpans(filePath, stopEvents);
  if (spans.length === 0) {
    return completionsUserDelimited(parser(filePath), filePath, harness, since);
  }

  const out: CompletionRow[] = [];
  const firstStart = spans[0]![0];
  let lastRequest: string | null = null;
  if (firstStart > 0) {
    const preEvents = parser(filePath, 0, firstStart);
    out.push(...completionsUserDelimited(preEvents, filePath, harness, since));
    for (const e of preEvents) {
      if (e[0] === 'user') lastRequest = e[1];
    }
  }

  const meta = fileStat(filePath);
  const fileSize = meta ? meta[2] : 0;

  for (let idx = 0; idx < spans.length; idx++) {
    const [sOff, eOff] = spans[idx]!;
    const spanEvents = parser(filePath, sOff, eOff);
    for (const e of spanEvents) {
      if (e[0] === 'user') lastRequest = e[1];
    }
    const texts = spanEvents.filter((e): e is Extract<tf.TranscriptEvent, ['text', ...unknown[]]> => e[0] === 'text');
    if (texts.length === 0 || !lastRequest) continue;
    const lastText = texts[texts.length - 1]!;
    const ts = tf.parseTs(lastText[2]);
    if (!ts || ts.getTime() < since.getTime()) continue;
    const nextLimit = idx + 1 < spans.length ? spans[idx + 1]![1] : fileSize;
    let nextUser: string | null = null;
    if (eOff < nextLimit) {
      for (const e of parser(filePath, eOff, nextLimit)) {
        if (e[0] === 'user') {
          nextUser = e[1];
          break;
        }
      }
    }
    out.push({
      timestamp: lastText[2],
      user_request: lastRequest.slice(0, CLIP),
      response: lastText[1],
      user_reply: nextUser ? nextUser.slice(0, CLIP) : null,
      turn_facts: tf.facts(spanEvents, harness === 'claude-code' ? filePath : null),
      start_offset: sOff,
      end_offset: eOff,
    });
  }

  const lastEnd = spans[spans.length - 1]![1];
  if (lastEnd < fileSize) {
    out.push(...completionsUserDelimited(parser(filePath, lastEnd, fileSize), filePath, harness, since));
  }
  return out;
}

export function startedAt(filePath: string): Date | null {
  for (const o of tf.readHeadRecords(filePath, 20)) {
    const rawTs = o.timestamp || o.created_at;
    const ts = rawTs ? tf.parseTs(rawTs) : null;
    if (ts) return ts;
  }
  for (const o of tf.readJsonLines(filePath)) {
    const rawTs = o.timestamp || o.created_at;
    const ts = rawTs ? tf.parseTs(rawTs) : null;
    if (ts) return ts;
  }
  return null;
}

export function hookSessions(eventsPath?: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  const target = eventsPath || path.join(defaultStateDir(), 'events.jsonl');
  try {
    for (const line of fs.readFileSync(target, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const e = JSON.parse(line) as Record<string, unknown>;
      if (e.event === 'session_start' && !e.suppressed && typeof e.session === 'string') {
        out[e.session] = typeof e.kind === 'string' ? e.kind : 'unknown';
      }
    }
  } catch {
    // ignore
  }
  return out;
}

export function loadStopEvents(eventsPath?: string | null): Map<string, Record<string, unknown>[]> {
  const bySid = new Map<string, Record<string, unknown>[]>();
  const target = eventsPath || path.join(defaultStateDir(), 'events.jsonl');
  try {
    for (const line of fs.readFileSync(target, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (
        e.event === 'stop'
        && !e.suppressed
        && !e.dedup_skipped
        && (e.kind == null || e.kind === 'interactive')
      ) {
        const sid = typeof e.session === 'string' ? e.session : '';
        if (sid) {
          const arr = bySid.get(sid) ?? [];
          arr.push(e);
          bySid.set(sid, arr);
        }
      }
    }
  } catch {
    // ignore
  }
  return bySid;
}

export function loadWriteups(sid: string, stateDir?: string | null): Record<string, unknown>[] {
  const base = stateDir || defaultStateDir();
  const target = path.join(base, 'writeups', `${sanitizeSid(sid)}.jsonl`);
  if (!fs.existsSync(target)) return [];
  const out: Record<string, unknown>[] = [];
  try {
    for (const line of fs.readFileSync(target, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // skip
      }
    }
  } catch {
    // ignore
  }
  return out;
}

function tsDeltaS(tsA: unknown, tsB: unknown): number | null {
  const dtA = tf.parseTs(tsA);
  const dtB = tf.parseTs(tsB);
  if (!dtA || !dtB) return null;
  return Math.abs(dtA.getTime() - dtB.getTime()) / 1000;
}

function twoPassMatch(
  comps: CompletionRow[],
  records: Record<string, unknown>[],
  shaGetter: (rec: Record<string, unknown>) => string | null,
  tsGetter: (rec: Record<string, unknown>) => unknown,
  windowS = MATCH_WINDOW_S,
): Map<number, number> {
  const matched = new Map<number, number>();
  const usedRecs = new Set<number>();

  // Pass 1: exact reply_sha256 AND tight timestamp window, greedy by smallest delta.
  const exactPairs: Array<[number, number, number]> = [];
  for (let ci = 0; ci < comps.length; ci++) {
    const c = comps[ci]!;
    const cSha = replySha(c.raw_agent_reply !== undefined && c.raw_agent_reply !== null ? c.raw_agent_reply : c.response);
    const cTs = c.timestamp;
    for (let ri = 0; ri < records.length; ri++) {
      const rec = records[ri]!;
      const rSha = shaGetter(rec);
      if (!rSha || rSha !== cSha) continue;
      const delta = tsDeltaS(cTs, tsGetter(rec));
      if (delta === null || delta > windowS) continue;
      exactPairs.push([delta, ci, ri]);
    }
  }
  exactPairs.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  for (const [, ci, ri] of exactPairs) {
    if (!matched.has(ci) && !usedRecs.has(ri)) {
      matched.set(ci, ri);
      usedRecs.add(ri);
    }
  }

  // Pass 2: ONLY legacy records with no stored reply_sha256, within tight timestamp window.
  const legacyPairs: Array<[number, number, number]> = [];
  for (let ci = 0; ci < comps.length; ci++) {
    if (matched.has(ci)) continue;
    const cTs = comps[ci]!.timestamp;
    for (let ri = 0; ri < records.length; ri++) {
      if (usedRecs.has(ri) || shaGetter(records[ri]!)) continue;
      const delta = tsDeltaS(cTs, tsGetter(records[ri]!));
      if (delta === null || delta > windowS) continue;
      legacyPairs.push([delta, ci, ri]);
    }
  }
  legacyPairs.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  for (const [, ci, ri] of legacyPairs) {
    if (!matched.has(ci) && !usedRecs.has(ri)) {
      matched.set(ci, ri);
      usedRecs.add(ri);
    }
  }
  return matched;
}

function initTurnMetadata(c: CompletionRow): void {
  const rawReply = c.raw_agent_reply !== undefined && c.raw_agent_reply !== null ? c.raw_agent_reply : (c.response || '');
  c.raw_agent_reply = rawReply;
  c.arm = 'unknown';
  c.has_writeup = false;
  c.rendered_card = false;
  c.writeup_fallback = false;
  c.jev_attempted = false;
  c.jev_ok = null;
  c.jev_error = null;
  c.jev_ms = null;
  c.model_writeup_attempted = false;
  c.model_writeup_ok = false;
  c.model_writeup_error = null;
  c.writeup_ms = null;
  c.writeup_tokens = null;
}

export function joinSessionCompletions(
  comps: CompletionRow[],
  stopEvents?: Record<string, unknown>[] | null,
  writeups?: Record<string, unknown>[] | null,
  windowS = MATCH_WINDOW_S,
): CompletionRow[] {
  const stops = [...(stopEvents ?? [])];
  const wus = [...(writeups ?? [])];
  for (const c of comps) {
    initTurnMetadata(c);
    c.stratum = stratum(c);
  }

  const stopMatches = twoPassMatch(
    comps,
    stops,
    (ev) => (typeof ev.reply_sha256 === 'string' && ev.reply_sha256 ? ev.reply_sha256 : null),
    (ev) => ev.timestamp_hint || ev.stop_ts || ev.ts,
    windowS,
  );

  for (const [ci, si] of stopMatches.entries()) {
    const c = comps[ci]!;
    const ev = stops[si]!;
    const arm = typeof ev.arm === 'string' && (AB_ARMS as readonly string[]).includes(ev.arm) ? ev.arm : 'unknown';
    c.arm = arm;
    if (arm === 'log-writeup') {
      const fired = Array.isArray(ev.fired) ? ev.fired.map(String) : [];
      c.jev_attempted = 'jev_attempted' in ev ? Boolean(ev.jev_attempted) : (fired.includes('jev') || fired.includes('jev-failed'));
      c.jev_ok = (ev.jev_ok as boolean | null | undefined) ?? null;
      c.jev_error = (ev.jev_error as string | null | undefined) ?? null;
      c.jev_ms = (ev.jev_ms as number | null | undefined) ?? null;
      c.model_writeup_attempted = 'model_attempted' in ev
        ? Boolean(ev.model_attempted)
        : (fired.includes('writeup') || fired.includes('writeup-failed'));
      c.model_writeup_ok = 'model_ok' in ev ? Boolean(ev.model_ok) : fired.includes('writeup');
      c.model_writeup_error = (ev.model_error as string | null | undefined) ?? null;
      c.writeup_ms = (ev.writeup_ms as number | null | undefined) ?? null;
      c.writeup_tokens = (ev.writeup_tokens as number | null | undefined) ?? null;
      c.writeup_fallback = Boolean(ev.fallback_used);
    }
  }

  const wuEligible: Array<[number, CompletionRow]> = [];
  for (let ci = 0; ci < comps.length; ci++) {
    const c = comps[ci]!;
    if (c.arm === 'log-writeup' || (c.arm === 'unknown' && stops.length === 0)) {
      wuEligible.push([ci, c]);
    }
  }
  if (wuEligible.length > 0 && wus.length > 0) {
    const subComps = wuEligible.map(([, c]) => c);
    const wuMatches = twoPassMatch(
      subComps,
      wus,
      (wu) => {
        const s = wu.reply_sha256 || wu.agent_reply_sha;
        return typeof s === 'string' && s ? s : null;
      },
      (wu) => wu.timestamp_hint || wu.stop_ts || wu.ts,
      windowS,
    );
    for (const [subI, wi] of wuMatches.entries()) {
      const ci = wuEligible[subI]![0];
      const c = comps[ci]!;
      const wu = wus[wi]!;
      if (c.arm === 'unknown' && typeof wu.arm === 'string' && (AB_ARMS as readonly string[]).includes(wu.arm)) {
        c.arm = wu.arm;
      }
      if (c.arm !== 'log-writeup') continue;
      const md = typeof wu.writeup_markdown === 'string' ? wu.writeup_markdown.trim() : '';
      const rendered = Boolean('rendered' in wu ? wu.rendered : Boolean(md)) && Boolean(md);
      if (rendered) {
        const raw = c.raw_agent_reply || '';
        c.response = raw.trim() ? `${raw.trimEnd()}\n\n${md}` : md;
        c.has_writeup = true;
        c.rendered_card = true;
      }
      if (wu.jev_ms != null) c.jev_ms = wu.jev_ms as number;
      if (wu.jev_ok != null) c.jev_ok = wu.jev_ok as boolean;
      if (wu.jev_error != null) c.jev_error = wu.jev_error as string;
      if ('model_attempted' in wu) c.model_writeup_attempted = Boolean(wu.model_attempted);
      else if (rendered && !wu.fallback_used) c.model_writeup_attempted = true;
      if ('model_ok' in wu) c.model_writeup_ok = Boolean(wu.model_ok);
      else if (rendered && !wu.fallback_used) c.model_writeup_ok = true;
      if (wu.model_error != null) c.model_writeup_error = wu.model_error as string;
      if (wu.writeup_ms != null) c.writeup_ms = wu.writeup_ms as number;
      if (wu.writeup_tokens != null) c.writeup_tokens = wu.writeup_tokens as number;
      if (wu.fallback_used) c.writeup_fallback = true;
      if (c.jev_ms != null || c.jev_error != null || c.jev_ok != null) c.jev_attempted = true;
    }
  }
  return comps;
}

export function attachWriteup(
  completion: CompletionRow,
  arm: string,
  writeups?: Record<string, unknown>[] | null,
  stopEvents?: Record<string, unknown>[] | null,
): CompletionRow {
  const synStop: Record<string, unknown>[] =
    (AB_ARMS as readonly string[]).includes(arm) && (!stopEvents || stopEvents.length === 0)
      ? [{ arm, reply_sha256: replySha(completion.response || ''), timestamp_hint: completion.timestamp }]
      : [...(stopEvents ?? [])];
  joinSessionCompletions([completion], synStop, writeups);
  return completion;
}

export function rank(seed: string, c: Pick<CompletionRow, 'session' | 'timestamp'>): string {
  return crypto.createHash('sha256').update(`${seed}|${c.session}|${c.timestamp}`, 'utf8').digest('hex');
}

function allocateStrata(limit: number): Record<string, number> {
  const out: Record<string, number> = { substantial: 0, anomaly: 0, short: 0 };
  if (limit <= 0) return out;
  const exact: Record<string, number> = {};
  const floors: Record<string, number> = {};
  for (const s of STRATA_ORDER) {
    exact[s] = limit * MIX[s]!;
    floors[s] = Math.floor(exact[s]!);
  }
  const rem = limit - Object.values(floors).reduce((a, b) => a + b, 0);
  const tiePref: Record<string, number> = { substantial: 0, anomaly: 1, short: 2 };
  const order = [...STRATA_ORDER].sort(
    (a, b) => (exact[b]! - floors[b]!) - (exact[a]! - floors[a]!) || tiePref[b]! - tiePref[a]!,
  );
  for (const s of order.slice(0, rem)) floors[s]! += 1;
  return floors;
}

function compareRank<T extends { session?: string; timestamp: tf.TimestampVal }>(seed: string, a: T, b: T): number {
  const ra = rank(seed, a);
  const rb = rank(seed, b);
  return ra < rb ? -1 : ra > rb ? 1 : 0;
}

export function stratifiedPick<T extends { session?: string; timestamp: tf.TimestampVal; stratum?: string }>(
  pool: T[],
  limit: number,
  seed: string,
  stratumQuotas?: Record<string, number> | null,
): T[] {
  if (limit <= 0 || pool.length === 0) return [];
  const want = stratumQuotas ? { ...stratumQuotas } : allocateStrata(limit);
  const picked: T[] = [];
  for (const s of STRATA_ORDER) {
    const group = pool
      .filter((c) => c.stratum === s)
      .sort((a, b) => compareRank(seed, a, b));
    picked.push(...group.slice(0, want[s] ?? 0));
  }
  let result = picked.length > limit
    ? [...picked].sort((a, b) => compareRank(seed, a, b)).slice(0, limit)
    : picked;
  const pickedSet = new Set(result);
  if (result.length < limit) {
    const rest = pool
      .filter((c) => !pickedSet.has(c))
      .sort((a, b) => compareRank(seed, a, b));
    result = [...result, ...rest.slice(0, limit - result.length)];
  }
  return result;
}

export function pickSamplesWithReport<T extends { session?: string; timestamp: tf.TimestampVal; stratum?: string; arm?: string }>(
  pool: T[],
  perHarness: number,
  seed: string,
): [T[], { arms_present: string[]; arm_limits?: Record<string, number>; shortages: Record<string, number> }] {
  const armsPresent = AB_ARMS.filter((arm) => pool.some((c) => c.arm === arm));
  if (armsPresent.length < 2) {
    const picked = stratifiedPick(pool, perHarness, seed);
    return [picked, { arms_present: [...armsPresent], shortages: {} }];
  }

  const byArm: Record<string, T[]> = {};
  for (const arm of armsPresent) byArm[arm] = pool.filter((c) => c.arm === arm);
  const totalStrata = allocateStrata(perHarness);

  const perArmStrata: Record<string, Record<string, number>> = {};
  for (const arm of armsPresent) perArmStrata[arm] = { substantial: 0, anomaly: 0, short: 0 };

  let oddTurn = 0;
  for (const s of STRATA_ORDER) {
    const q = totalStrata[s]!;
    const base = Math.floor(q / armsPresent.length);
    const rem = q - base * armsPresent.length;
    for (const arm of armsPresent) perArmStrata[arm]![s] = base;
    for (let rI = 0; rI < rem; rI++) {
      const targetArm = armsPresent[(oddTurn + rI) % armsPresent.length]!;
      perArmStrata[targetArm]![s]! += 1;
    }
    if (rem > 0) oddTurn += 1;
  }

  const armLimits: Record<string, number> = {};
  for (const arm of armsPresent) {
    armLimits[arm] = Object.values(perArmStrata[arm]!).reduce((a, b) => a + b, 0);
  }

  const picked: T[] = [];
  const pickedSet = new Set<T>();
  const shortages: Record<string, number> = {};
  for (const arm of armsPresent) {
    const chosen = stratifiedPick(byArm[arm]!, armLimits[arm]!, seed, perArmStrata[arm]!);
    if (chosen.length < armLimits[arm]!) {
      shortages[arm] = armLimits[arm]! - chosen.length;
    }
    for (const c of chosen) {
      picked.push(c);
      pickedSet.add(c);
    }
  }
  if (picked.length < perHarness) {
    const leftover = pool
      .filter((c) => !pickedSet.has(c))
      .sort((a, b) => compareRank(seed, a, b));
    picked.push(...leftover.slice(0, perHarness - picked.length));
  }
  return [picked, { arms_present: [...armsPresent], arm_limits: armLimits, shortages }];
}

export function pickSamples<T extends { session?: string; timestamp: tf.TimestampVal; stratum?: string; arm?: string }>(
  pool: T[],
  perHarness: number,
  seed: string,
): T[] {
  return pickSamplesWithReport(pool, perHarness, seed)[0];
}

function isoWeekSeed(d = new Date()): string {
  const dt = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((dt.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${dt.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function parsePositiveInt(flag: string, raw: string): number {
  if (!/^\d+$/.test(raw.trim())) throw new Error(`Invalid integer for ${flag}: ${raw}`);
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} must be a positive integer (got ${raw})`);
  return n;
}

const SAMPLE_USAGE = 'Usage: bun eval/sample_completions.ts [--days 7] [--per-harness 20] [--seed <seed>] [--out <path>] [--after install|<iso>] [--before install|<iso>]';

export function main(argv = process.argv.slice(2)): number {
  let values: Record<string, string | boolean | undefined>;
  try {
    const parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        days: { type: 'string', default: '7' },
        'per-harness': { type: 'string', default: '20' },
        seed: { type: 'string', default: isoWeekSeed() },
        out: { type: 'string' },
        after: { type: 'string' },
        before: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    values = parsed.values as Record<string, string | boolean | undefined>;
  } catch (exc) {
    console.error(`${exc instanceof Error ? exc.message : String(exc)}\n${SAMPLE_USAGE}`);
    return 2;
  }

  if (values.help) {
    console.log(SAMPLE_USAGE);
    return 0;
  }

  let days: number;
  let perHarness: number;
  try {
    days = parsePositiveInt('--days', String(values.days ?? '7'));
    perHarness = parsePositiveInt('--per-harness', String(values['per-harness'] ?? '20'));
  } catch (exc) {
    console.error(`${exc instanceof Error ? exc.message : String(exc)}\n${SAMPLE_USAGE}`);
    return 2;
  }
  const seed = String(values.seed || isoWeekSeed());
  const outPath = typeof values.out === 'string' ? values.out : null;
  const afterArg = typeof values.after === 'string' ? values.after : null;
  const beforeArg = typeof values.before === 'string' ? values.before : null;

  let since = new Date(Date.now() - days * 86400 * 1000);
  const stateDir = defaultStateDir();
  const instPath = path.join(stateDir, 'install.json');
  let installedAt: Date | null = null;
  if (fs.existsSync(instPath)) {
    const doc = JSON.parse(fs.readFileSync(instPath, 'utf8')) as { installed_at?: string };
    installedAt = doc.installed_at ? tf.parseTs(doc.installed_at) : null;
  }
  if (afterArg) {
    const after = afterArg === 'install' ? installedAt : tf.parseTs(afterArg);
    if (!after) {
      console.error('--after install: no state/install.json');
      return 1;
    }
    if (after.getTime() > since.getTime()) since = after;
  }
  let until: Date | null = null;
  if (beforeArg) {
    until = beforeArg === 'install' ? installedAt : tf.parseTs(beforeArg);
    if (!until) {
      console.error('--before install: no state/install.json');
      return 1;
    }
  }

  const hooked = hookSessions();
  const stopsBySid = loadStopEvents();
  const targetOut = outPath || path.join(HERE, 'samples', `${seed}.jsonl`);
  fs.mkdirSync(path.dirname(targetOut), { recursive: true });

  const rows: CompletionRow[] = [];
  for (const [name, finder] of Object.entries(FINDERS)) {
    const pool: CompletionRow[] = [];
    const skipped: Record<string, number> = {};
    const bumpSkip = (k: string) => {
      skipped[k] = (skipped[k] ?? 0) + 1;
    };
    for (const f of finder()) {
      try {
        if (fs.statSync(f).mtimeMs < since.getTime()) continue;
      } catch {
        continue;
      }
      const sid = tf.sessionIdOf(name, f);
      let kind = tf.sessionKind(name, f);
      if (kind === 'interactive' && hooked[sid] && hooked[sid] !== 'interactive' && hooked[sid] !== 'unknown') {
        kind = hooked[sid]!;
      }
      if (kind !== 'interactive') {
        bumpSkip(kind);
        continue;
      }
      if (afterArg === 'install') {
        const started = startedAt(f) ?? since;
        if (!installedAt || started.getTime() < installedAt.getTime() || !(sid in hooked)) {
          bumpSkip('no plugin firing');
          continue;
        }
      }
      const sessStops = stopsBySid.get(sid) ?? [];
      const sessComps: CompletionRow[] = [];
      for (const c of completions(f, name, since, sessStops)) {
        const cts = tf.parseTs(c.timestamp);
        if (until && cts && cts.getTime() >= until.getTime()) continue;
        c.harness = name;
        c.session = f;
        c.regime = installedAt && cts && cts.getTime() >= installedAt.getTime() ? 'plugin' : 'agents-md';
        sessComps.push(c);
      }
      if (sessComps.length > 0) {
        joinSessionCompletions(sessComps, sessStops, loadWriteups(sid, stateDir));
        pool.push(...sessComps);
      }
    }
    const [picked, rep] = pickSamplesWithReport(pool, perHarness, seed);
    const counts: Record<string, number> = {};
    for (const s of STRATA_ORDER) counts[s] = picked.filter((c) => c.stratum === s).length;
    const armCounts: Record<string, number> = {};
    for (const c of picked) {
      const a = c.arm || 'unknown';
      armCounts[a] = (armCounts[a] ?? 0) + 1;
    }
    const shortageNote = Object.keys(rep.shortages).length > 0 ? ` shortages=${JSON.stringify(rep.shortages)}` : '';
    console.error(
      `${name}: ${pool.length} completions in window; sampled ${picked.length} ${JSON.stringify(counts)} arms=${JSON.stringify(armCounts)}${shortageNote}; sessions skipped ${JSON.stringify(skipped)}`,
    );
    rows.push(...picked);
  }

  fs.writeFileSync(
    targetOut,
    rows.map((r, i) => JSON.stringify({ ...r, index: i })).join('\n') + (rows.length > 0 ? '\n' : ''),
    'utf8',
  );
  console.log(targetOut);
  console.error(`TOTAL ${rows.length}`);
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
