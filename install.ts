#!/usr/bin/env bun
/**
 * Installer, uninstaller, and drift checker for the response-shaping plugin across
 * Claude Code, Codex, OMP, and Antigravity CLI.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import * as config from './core/config.ts';
import { utcNowIso } from './core/ledger.ts';
import { defaultStateDir } from './core/paths.ts';

export const ROOT = path.dirname(path.resolve(import.meta.filename));
export const HOME = os.homedir();
export const SECTION = '## Shaping Completion Response Messages';
export const MARKETPLACE = 'response-shaping-local';
export const LEGACY_MARKETPLACE = 'agents-local';
export const PLUGIN = `response-shaping@${MARKETPLACE}`;
export const LEGACY_PLUGIN = `response-shaping@${LEGACY_MARKETPLACE}`;
export const LAUNCHER_PATH = path.join(HOME, '.local', 'bin', 'response-shaping');
export const AGENTS_REPO = path.join(HOME, '.agents');
export const AGENTS: readonly [string, string, string] = [AGENTS_REPO, 'AGENTS.md', ''];
export const OMP_REPO = path.join(HOME, '.omp');
export const OMP_AGENTS: readonly [string, string, string] = [OMP_REPO, 'agent/AGENTS.md', '<!-- OMP_GLOBAL_RULES_END -->'];
export const OMP_CONFIG = path.join(OMP_REPO, 'agent', 'config.yml');
export const OMP_EXT = ROOT;
const HOME_REL_ROOT = ROOT.startsWith(`${HOME}${path.sep}`) ? `~/${path.relative(HOME, ROOT)}` : ROOT;
export const LEGACY_OMP_EXTS = [
  ...(HOME_REL_ROOT !== ROOT ? [HOME_REL_ROOT] : []),
  '~/.agents/response-shaping/adapters/omp/response-shaping.ts',
] as const;
export const CODEX_CONFIG = path.join(HOME, '.codex', 'config.toml');
export const AGY_PLUGIN_SRC = path.join(ROOT, 'adapters', 'antigravity');
export const AGY_PLUGIN_DST = path.join(HOME, '.gemini', 'config', 'plugins', 'response-shaping');
export const AGY_CONFIG = path.join(HOME, '.gemini', 'config', 'config.json');
export const AGY_FLAT_EVENTS = new Set(['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']);
export const AGY_GROUPED_EVENTS = new Set(['PreToolUse', 'PostToolUse']);
export const STATE_DIR = defaultStateDir();
export const INSTALL_REC = path.join(STATE_DIR, 'install.json');

export function renderLauncherScript(cliPath = path.join(ROOT, 'core', 'cli.ts')): string {
  const escapedCli = cliPath.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('$', '\\$').replaceAll('`', '\\`');
  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'probe_path="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:${PATH:-/usr/bin:/bin}"',
    'extra=""',
    'if PATH="$probe_path" command -v mise >/dev/null 2>&1; then',
    '  while IFS= read -r dir; do',
    '    if [[ -n "$dir" && -d "$dir" && "$dir" != */mise/shims && "$dir" != */mise/shims/ ]]; then',
    '      extra="${extra:+$extra:}$dir"',
    '    fi',
    '  done < <(PATH="$probe_path" mise bin-paths 2>/dev/null || true)',
    'fi',
    'export PATH="${extra:+$extra:}$probe_path:$HOME/.local/share/mise/shims"',
    `exec bun "${escapedCli}" "$@"`,
    '',
  ].join('\n');
}

export function installLauncher(dst = LAUNCHER_PATH, cliPath = path.join(ROOT, 'core', 'cli.ts')): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const script = renderLauncherScript(cliPath);
  const tmp = `${dst}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, script, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, dst);
  console.log(`launcher: installed ${dst} -> ${cliPath}`);
}

export function launcherHealthy(dst = LAUNCHER_PATH, cliPath = path.join(ROOT, 'core', 'cli.ts')): boolean {
  try {
    fs.accessSync(dst, fs.constants.X_OK);
    const text = fs.readFileSync(dst, 'utf8');
    return text.includes(cliPath);
  } catch {
    return false;
  }
}

export function uninstallLauncher(dst = LAUNCHER_PATH): void {
  let exists = false;
  try {
    fs.lstatSync(dst);
    exists = true;
  } catch {
    exists = false;
  }
  if (exists) {
    fs.rmSync(dst, { force: true });
    console.log(`launcher: removed ${dst}`);
  }
}

export function runCmd(cmd: string[], env?: Record<string, string>): [number, string] {
  const proc = spawnSync(cmd[0]!, cmd.slice(1), {
    encoding: 'utf8',
    env: { ...process.env, ...(env ?? {}) },
  });
  const code = proc.status ?? 1;
  let out = `${proc.stdout || ''}${proc.stderr || ''}`.trim();
  if (!out && proc.error) out = proc.error.message;
  return [code, out];
}

function lineStart(text: string, marker: string): number {
  const idx = text.indexOf(marker);
  if (idx === -1) return -1;
  return idx === 0 ? 0 : text.lastIndexOf('\n', idx - 1) + 1;
}

export function hasSection(doc: readonly [string, string, string]): boolean {
  const target = path.join(doc[0], doc[1]);
  if (!fs.existsSync(target)) return false;
  return fs.readFileSync(target, 'utf8').includes(SECTION);
}

function sectionEndIndex(text: string, startIdx: number, endMarker: string): number {
  const marked = endMarker ? lineStart(text, endMarker) : -1;
  if (marked > startIdx) return marked;
  const nextHeading = text.indexOf('\n## ', startIdx + SECTION.length);
  return nextHeading >= 0 ? nextHeading + 1 : text.length;
}

export function stripSection(doc: readonly [string, string, string]): void {
  const [repo, rel, end] = doc;
  const target = path.join(repo, rel);
  if (!fs.existsSync(target)) return;
  const text = fs.readFileSync(target, 'utf8');
  if (!text.includes(SECTION)) {
    console.log(`${rel}: section already absent`);
    return;
  }
  const startIdx = text.indexOf(SECTION);
  const endIdx = sectionEndIndex(text, startIdx, end);
  const before = text.slice(0, startIdx).trimEnd();
  const after = text.slice(endIdx).replace(/^\n+/, '');
  const updated = after ? (before ? `${before}\n\n${after}` : after) : (before ? `${before}\n` : '');
  fs.writeFileSync(target, updated, 'utf8');
  console.log(`${rel}: section removed (git history in ${repo} keeps it)`);
}

function sectionFromGit(repo: string, rel: string, end: string): string | null {
  const [, revs] = runCmd(['git', '-C', repo, 'log', `-S${SECTION}`, '--format=%H', '--', rel]);
  for (const rev of revs.split(/\s+/).filter(Boolean)) {
    for (const cand of [rev, `${rev}^`]) {
      const [code, text] = runCmd(['git', '-C', repo, 'show', `${cand}:${rel}`]);
      if (code === 0 && text.includes(SECTION)) {
        const startIdx = text.indexOf(SECTION);
        return text.slice(startIdx, sectionEndIndex(text, startIdx, end));
      }
    }
  }
  return null;
}

export function restoreSection(doc: readonly [string, string, string]): void {
  const [repo, rel, end] = doc;
  const target = path.join(repo, rel);
  if (!fs.existsSync(target)) return;
  const text = fs.readFileSync(target, 'utf8');
  if (text.includes(SECTION)) {
    console.log(`${rel}: section already present`);
    return;
  }
  const sec = sectionFromGit(repo, rel, end);
  if (!sec) {
    console.log(`${rel}: no earlier version with the section in ${repo} history`);
    return;
  }
  const i = lineStart(text, end);
  if (i < 0) {
    fs.writeFileSync(target, `${text.trimEnd()}\n\n${sec.trimEnd()}\n`, 'utf8');
    console.log(`${rel}: section restored from git history`);
    return;
  }
  fs.writeFileSync(target, `${text.slice(0, i)}${sec.trimEnd()}\n\n${text.slice(i)}`, 'utf8');
  console.log(`${rel}: section restored from git history`);
}

export function claudeDirs(): string[] {
  const dirs = [path.join(HOME, '.claude')];
  const profileBase = path.join(HOME, 'Library', 'Application Support', 'orca', 'claude-profiles');
  try {
    for (const entry of fs.readdirSync(profileBase).sort()) {
      dirs.push(path.join(profileBase, entry, 'home'));
    }
  } catch {
    // no orca profiles dir
  }
  return dirs.filter((d) => fs.existsSync(path.join(d, 'settings.json')));
}

export function claudeEnabled(dir: string): boolean {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as Record<string, unknown>;
    const enabled = (cfg.enabledPlugins ?? {}) as Record<string, unknown>;
    return Boolean(enabled[PLUGIN]);
  } catch {
    return false;
  }
}

function cleanupLegacyClaudeProfile(dir: string): void {
  const settingsPath = path.join(dir, 'settings.json');
  try {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const cfg = JSON.parse(raw) as Record<string, unknown>;
    let changed = false;
    if (cfg.extraKnownMarketplaces && typeof cfg.extraKnownMarketplaces === 'object' && !Array.isArray(cfg.extraKnownMarketplaces)) {
      const m = cfg.extraKnownMarketplaces as Record<string, unknown>;
      if (LEGACY_MARKETPLACE in m) {
        delete m[LEGACY_MARKETPLACE];
        changed = true;
      }
    }
    if (cfg.enabledPlugins && typeof cfg.enabledPlugins === 'object' && !Array.isArray(cfg.enabledPlugins)) {
      const ep = cfg.enabledPlugins as Record<string, unknown>;
      if (LEGACY_PLUGIN in ep) {
        delete ep[LEGACY_PLUGIN];
        changed = true;
      }
    }
    if (changed) {
      fs.writeFileSync(settingsPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      console.log(`claude: ${dir}: removed legacy ${LEGACY_MARKETPLACE} entries from settings.json`);
    }
  } catch {
    // ignore malformed or missing settings
  }
}

export function claudeInstall(): void {
  if (!config.defaultCommandExists('claude')) {
    throw new Error('claude CLI not found on PATH; install Claude Code first or omit claude from --harness.');
  }
  const [, listOut] = runCmd(['claude', 'plugin', 'marketplace', 'list']);
  if (listOut.includes(LEGACY_MARKETPLACE)) {
    for (const d of claudeDirs()) {
      runCmd(['claude', 'plugin', 'uninstall', LEGACY_PLUGIN, '--scope', 'user'], { CLAUDE_CONFIG_DIR: d });
    }
    runCmd(['claude', 'plugin', 'marketplace', 'remove', LEGACY_MARKETPLACE]);
  }
  for (const d of claudeDirs()) cleanupLegacyClaudeProfile(d);

  // Repoint marketplace cleanly if registered at another path, otherwise add/update.
  const kmPath = path.join(HOME, '.claude', 'plugins', 'known_marketplaces.json');
  let registeredPath: string | null = null;
  try {
    const km = JSON.parse(fs.readFileSync(kmPath, 'utf8')) as Record<string, { source?: { path?: string } }>;
    registeredPath = km[MARKETPLACE]?.source?.path ?? null;
  } catch {
    registeredPath = null;
  }
  if (listOut.includes(MARKETPLACE)) {
    if (registeredPath && path.resolve(registeredPath) !== path.resolve(ROOT)) {
      runCmd(['claude', 'plugin', 'marketplace', 'remove', MARKETPLACE]);
      const [addCode, addOut] = runCmd(['claude', 'plugin', 'marketplace', 'add', ROOT]);
      if (addCode !== 0) throw new Error(`claude plugin marketplace add failed: ${addOut}`);
    } else {
      runCmd(['claude', 'plugin', 'marketplace', 'update', MARKETPLACE]);
    }
  } else {
    const [addCode, addOut] = runCmd(['claude', 'plugin', 'marketplace', 'add', ROOT]);
    if (addCode !== 0) throw new Error(`claude plugin marketplace add failed: ${addOut}`);
  }
  const targets = claudeDirs();
  if (targets.length === 0) targets.push(path.join(HOME, '.claude'));
  let enabledCount = 0;
  let lastErr = '';
  for (const d of targets) {
    const env = { CLAUDE_CONFIG_DIR: d };
    const [code, res] = runCmd(['claude', 'plugin', 'install', PLUGIN, '--scope', 'user'], env);
    if (code !== 0 || res.toLowerCase().includes('already')) {
      runCmd(['claude', 'plugin', 'update', PLUGIN, '--scope', 'user'], env);
    }
    runCmd(['claude', 'plugin', 'enable', PLUGIN, '--scope', 'user'], env);
    const ok = claudeEnabled(d);
    if (ok) enabledCount += 1;
    else lastErr = res.slice(-200);
    console.log(`claude: ${d}: ${ok ? 'enabled' : 'NOT enabled: ' + lastErr}`);
  }
  if (enabledCount === 0) {
    throw new Error(`claude plugin ${PLUGIN} could not be enabled${lastErr ? `: ${lastErr}` : ''}`);
  }
}

export function claudeUninstall(): void {
  for (const d of claudeDirs()) {
    const [code, out] = runCmd(['claude', 'plugin', 'uninstall', PLUGIN, '--scope', 'user'], { CLAUDE_CONFIG_DIR: d });
    console.log(`claude: ${d}: uninstall -> ${code === 0 ? 'ok' : out.slice(-200)}`);
  }
  runCmd(['claude', 'plugin', 'marketplace', 'remove', MARKETPLACE]);
}

export function codexEnabled(configPath = CODEX_CONFIG): boolean {
  try {
    return fs.readFileSync(configPath, 'utf8').includes(`[plugins."${PLUGIN}"]`);
  } catch {
    return false;
  }
}

export function codexMarketplaceMatches(configPath = CODEX_CONFIG, root = ROOT): boolean {
  try {
    const cfg = fs.readFileSync(configPath, 'utf8');
    const secRe = new RegExp(`\\[marketplaces\\.${MARKETPLACE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]([\\s\\S]*?)(?:\\n\\[|$)`);
    const m = cfg.match(secRe);
    if (!m) return true;
    const srcMatch = m[1]!.match(/^\s*source\s*=\s*"([^"]+)"/m);
    if (!srcMatch) return true;
    return path.resolve(srcMatch[1]!) === path.resolve(root);
  } catch {
    return false;
  }
}

export function codexInstall(): void {
  if (!config.defaultCommandExists('codex')) {
    throw new Error('codex CLI not found on PATH; install Codex CLI first or omit codex from --harness.');
  }
  const [, out] = runCmd(['codex', 'plugin', 'marketplace', 'list']);
  if (out.includes(LEGACY_MARKETPLACE)) {
    runCmd(['codex', 'plugin', 'remove', LEGACY_PLUGIN]);
    runCmd(['codex', 'plugin', 'marketplace', 'remove', LEGACY_MARKETPLACE]);
  }
  if (out.includes(MARKETPLACE)) {
    if (!codexMarketplaceMatches()) {
      runCmd(['codex', 'plugin', 'marketplace', 'remove', MARKETPLACE]);
      const [addCode, addOut] = runCmd(['codex', 'plugin', 'marketplace', 'add', ROOT]);
      if (addCode !== 0) throw new Error(`codex plugin marketplace add failed: ${addOut}`);
    } else {
      runCmd(['codex', 'plugin', 'marketplace', 'upgrade', MARKETPLACE]);
    }
  } else {
    const [addCode, addOut] = runCmd(['codex', 'plugin', 'marketplace', 'add', ROOT]);
    if (addCode !== 0) throw new Error(`codex plugin marketplace add failed: ${addOut}`);
  }
  const [code, res] = runCmd(['codex', 'plugin', 'add', PLUGIN]);
  const lastLine = res ? res.split(/\r?\n/).pop() : String(code);
  console.log(`codex: plugin add -> ${lastLine}`);
  if (code !== 0 && !codexEnabled()) {
    throw new Error(`codex plugin add failed: ${res || `exit ${code}`}`);
  }
  console.log('codex: ACTION: open Codex and run /hooks once to trust the response-shaping hooks.');
}

export function codexUninstall(): void {
  const [code, out] = runCmd(['codex', 'plugin', 'remove', PLUGIN]);
  console.log(`codex: plugin remove -> ${code === 0 ? 'ok' : out.slice(-200)}`);
  runCmd(['codex', 'plugin', 'marketplace', 'remove', MARKETPLACE]);
}

function ompStaleEntries(extPath = OMP_EXT, prevRoot: string | null = recordedRoot()): string[] {
  const stale = new Set<string>(LEGACY_OMP_EXTS);
  if (prevRoot && path.resolve(prevRoot) !== path.resolve(extPath)) {
    stale.add(prevRoot);
    if (prevRoot.startsWith(`${HOME}${path.sep}`)) {
      stale.add(`~/${path.relative(HOME, prevRoot)}`);
    }
  }
  stale.delete(extPath);
  return [...stale];
}

function ompListed(text: string, extPath = OMP_EXT): boolean {
  return text.includes(extPath) || LEGACY_OMP_EXTS.some((entry) => text.includes(entry));
}

export function ompInstall(
  configPath = OMP_CONFIG,
  extPath = OMP_EXT,
  prevRoot: string | null = recordedRoot(),
): void {
  if (!fs.existsSync(configPath)) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `extensions:\n  - ${extPath}\n`, 'utf8');
    console.log(`omp: created ${configPath} with extension ${extPath}`);
    if (configPath === OMP_CONFIG) stripSection(OMP_AGENTS);
    return;
  }
  let text = fs.readFileSync(configPath, 'utf8');
  let changed = false;
  for (const stale of ompStaleEntries(extPath, prevRoot)) {
    if (text.includes(`  - ${stale}\n`)) {
      text = text.replaceAll(`  - ${stale}\n`, text.includes(extPath) ? '' : `  - ${extPath}\n`);
      changed = true;
      console.log(`omp: migrated config.yml entry to ${extPath}`);
    } else if (text.includes(`  - ${stale}`)) {
      text = text.replaceAll(`  - ${stale}`, text.includes(extPath) ? '' : `  - ${extPath}`);
      changed = true;
      console.log(`omp: migrated config.yml entry to ${extPath}`);
    }
  }
  if (!text.includes(extPath)) {
    if (/^extensions:[ \t]*\n/m.test(text)) {
      text = text.replace(/^extensions:[ \t]*\n/m, `extensions:\n  - ${extPath}\n`);
    } else {
      const prefix = text.trimEnd();
      text = prefix ? `${prefix}\nextensions:\n  - ${extPath}\n` : `extensions:\n  - ${extPath}\n`;
    }
    changed = true;
    console.log('omp: extension added to config.yml');
  }
  if (changed) fs.writeFileSync(configPath, text, 'utf8');
  if (configPath === OMP_CONFIG) stripSection(OMP_AGENTS);
}

export function ompUninstall(
  configPath = OMP_CONFIG,
  extPath = OMP_EXT,
  prevRoot: string | null = recordedRoot(),
): void {
  if (fs.existsSync(configPath)) {
    let text = fs.readFileSync(configPath, 'utf8');
    let changed = false;
    for (const entry of [extPath, ...ompStaleEntries(extPath, prevRoot)]) {
      const lineRe = new RegExp(`^[ \\t]*-[ \\t]+${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*\\r?\\n?`, 'gm');
      if (lineRe.test(text)) {
        text = text.replace(lineRe, '');
        changed = true;
      }
    }
    if (changed) {
      // Remove bare `extensions:` header if no list items remain beneath it.
      text = text.replace(/^extensions:[ \t]*\r?\n(?=(?:[^ \t\r\n-]|$))/gm, '');
      fs.writeFileSync(configPath, text, 'utf8');
      console.log('omp: extension removed from config.yml');
    }
  }
  if (configPath === OMP_CONFIG) restoreSection(OMP_AGENTS);
}

function validateAgyHandler(handler: unknown, label: string, errors: string[]): void {
  if (!handler || typeof handler !== 'object' || Array.isArray(handler)) {
    errors.push(`${label}: handler must be an object`);
    return;
  }
  const h = handler as Record<string, unknown>;
  const htype = 'type' in h ? h.type : 'command';
  if (htype !== 'command') {
    errors.push(`${label}: unsupported handler type ${JSON.stringify(htype)}`);
  }
  const cmd = h.command;
  if (typeof cmd !== 'string' || !cmd.trim()) {
    errors.push(`${label}: handler missing non-empty command`);
  }
  if ('timeout' in h) {
    const t = h.timeout;
    if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0) {
      errors.push(`${label}: timeout must be a positive number`);
    }
  }
}

export function validateAntigravityPlugin(pluginDir: string): string[] {
  const errors: string[] = [];
  let isDir = false;
  try {
    isDir = fs.statSync(pluginDir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return [`plugin directory not found: ${pluginDir}`];

  const manifestPath = path.join(pluginDir, 'plugin.json');
  if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
    errors.push(`missing plugin.json at ${manifestPath}`);
  } else {
    let manifest: unknown = undefined;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (exc) {
      errors.push(`invalid plugin.json: ${exc instanceof Error ? exc.message : String(exc)}`);
    }
    if (manifest !== undefined) {
      if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
        const name = (manifest as Record<string, unknown>).name;
        if (typeof name !== 'string' || !name.trim()) {
          errors.push('plugin.json: name must be a non-empty string');
        }
      } else {
        errors.push('plugin.json: root must be a JSON object');
      }
    }
  }

  const hooksPath = path.join(pluginDir, 'hooks.json');
  const nestedHooks = path.join(pluginDir, 'hooks', 'hooks.json');
  if (!fs.existsSync(hooksPath) || !fs.statSync(hooksPath).isFile()) {
    if (fs.existsSync(nestedHooks) && fs.statSync(nestedHooks).isFile()) {
      errors.push('native antigravity plugins must place hooks.json at the plugin root, not hooks/hooks.json');
    } else {
      errors.push(`missing hooks.json at ${hooksPath}`);
    }
  } else {
    let hooks: unknown = undefined;
    try {
      hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    } catch (exc) {
      errors.push(`invalid hooks.json: ${exc instanceof Error ? exc.message : String(exc)}`);
    }
    if (hooks !== undefined) {
      if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks) || Object.keys(hooks as object).length === 0) {
        errors.push('hooks.json: root must be a non-empty JSON object keyed by hook name');
      } else {
        const allowedKeys = new Set(['enabled', ...AGY_FLAT_EVENTS, ...AGY_GROUPED_EVENTS]);
        for (const [hookName, spec] of Object.entries(hooks as Record<string, unknown>)) {
          if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
            errors.push(`hooks.json[${hookName}]: hook spec must be an object`);
            continue;
          }
          for (const [key, val] of Object.entries(spec as Record<string, unknown>)) {
            if (!allowedKeys.has(key)) {
              errors.push(`hooks.json[${hookName}]: unknown event/field ${JSON.stringify(key)}`);
              continue;
            }
            if (key === 'enabled') {
              if (typeof val !== 'boolean') errors.push(`hooks.json[${hookName}].enabled: must be boolean`);
              continue;
            }
            if (!Array.isArray(val)) {
              errors.push(`hooks.json[${hookName}].${key}: must be a list`);
              continue;
            }
            if (AGY_FLAT_EVENTS.has(key)) {
              val.forEach((h, i) => validateAgyHandler(h, `hooks.json[${hookName}].${key}[${i}]`, errors));
            } else {
              val.forEach((grp, i) => {
                if (!grp || typeof grp !== 'object' || Array.isArray(grp)) {
                  errors.push(`hooks.json[${hookName}].${key}[${i}]: group must be an object`);
                  return;
                }
                const g = grp as Record<string, unknown>;
                if (typeof g.matcher !== 'string') {
                  errors.push(`hooks.json[${hookName}].${key}[${i}]: missing matcher string`);
                }
                if (!Array.isArray(g.hooks) || g.hooks.length === 0) {
                  errors.push(`hooks.json[${hookName}].${key}[${i}]: hooks must be a non-empty list`);
                  return;
                }
                g.hooks.forEach((h, j) => validateAgyHandler(h, `hooks.json[${hookName}].${key}[${i}].hooks[${j}]`, errors));
              });
            }
          }
        }
      }
    }
  }
  return errors;
}

export function antigravityEnabled(dst = AGY_PLUGIN_DST, configPath = AGY_CONFIG): boolean {
  if (validateAntigravityPlugin(dst).length > 0) return false;
  let enabledDefault = true;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dst, 'plugin.json'), 'utf8')) as Record<string, unknown>;
    if (manifest.disabled === true) enabledDefault = false;
  } catch {
    return false;
  }
  const pluginKey = path.basename(path.normalize(dst));
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    const plugins = cfg.plugins as Record<string, unknown> | undefined;
    const entry = plugins?.[pluginKey];
    if (entry && typeof entry === 'object' && !Array.isArray(entry) && 'enabled' in entry) {
      return Boolean((entry as Record<string, unknown>).enabled);
    }
  } catch {
    // config absent or unparseable -> default
  }
  return enabledDefault;
}

export function antigravityInstall(src = AGY_PLUGIN_SRC, dst = AGY_PLUGIN_DST): void {
  const errors = validateAntigravityPlugin(src);
  if (errors.length > 0) {
    throw new Error('Invalid Antigravity plugin source: ' + errors.join('; '));
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(src, dst, { recursive: true, dereference: true });
  const postErrors = validateAntigravityPlugin(dst);
  if (postErrors.length > 0) {
    throw new Error('Invalid installed Antigravity plugin: ' + postErrors.join('; '));
  }
  console.log(`antigravity: installed plugin to ${dst}`);
}

export function antigravityUninstall(dst = AGY_PLUGIN_DST): void {
  let exists = false;
  try {
    fs.lstatSync(dst);
    exists = true;
  } catch {
    exists = false;
  }
  if (exists) {
    fs.rmSync(dst, { recursive: true, force: true });
    console.log(`antigravity: removed ${dst}`);
  } else {
    console.log(`antigravity: already absent (${dst})`);
  }
}

const INSTALL_MAP: Record<string, () => void> = {
  claude: claudeInstall,
  codex: codexInstall,
  omp: ompInstall,
  antigravity: () => antigravityInstall(),
};

const UNINSTALL_MAP: Record<string, () => void> = {
  claude: claudeUninstall,
  codex: codexUninstall,
  omp: ompUninstall,
  antigravity: () => antigravityUninstall(),
};

export function installed(): Record<string, string> {
  if (!fs.existsSync(INSTALL_REC)) return {};
  try {
    const doc = JSON.parse(fs.readFileSync(INSTALL_REC, 'utf8')) as Record<string, unknown>;
    return (doc.harnesses && typeof doc.harnesses === 'object' ? doc.harnesses : {}) as Record<string, string>;
  } catch {
    return {};
  }
}

export function recordedRoot(installRecPath = INSTALL_REC): string | null {
  if (!fs.existsSync(installRecPath)) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(installRecPath, 'utf8')) as Record<string, unknown>;
    return typeof doc.root === 'string' && doc.root.trim() ? doc.root.trim() : null;
  } catch {
    return null;
  }
}

export function record(harnesses: string[], installing: boolean): void {
  const per = installed();
  const now = utcNowIso();
  for (const h of harnesses) {
    if (installing) {
      if (!(h in per)) per[h] = now;
    } else {
      delete per[h];
    }
  }
  const vals = Object.values(per).sort();
  fs.mkdirSync(path.dirname(INSTALL_REC), { recursive: true });
  fs.writeFileSync(
    INSTALL_REC,
    JSON.stringify({ installed_at: vals[0] ?? null, root: vals.length > 0 ? ROOT : null, harnesses: per }),
    'utf8',
  );
}

export function detectInstalledHarnesses(
  commandExists: (bin: string) => boolean = config.defaultCommandExists,
): string[] {
  const found: string[] = [];
  if (commandExists('claude') || claudeDirs().length > 0) found.push('claude');
  if (commandExists('codex') || fs.existsSync(path.dirname(CODEX_CONFIG))) found.push('codex');
  if (commandExists('omp') || fs.existsSync(OMP_CONFIG)) found.push('omp');
  if (commandExists('agy') || fs.existsSync(path.join(HOME, '.gemini'))) found.push('antigravity');
  return found;
}

export function status(check = false): number {
  const drift: string[] = [];
  const per = installed();
  const agentsExists = fs.existsSync(path.join(AGENTS[0], AGENTS[1]));
  if (agentsExists) {
    const section = hasSection(AGENTS);
    console.log(`AGENTS.md section: ${section ? 'present' : 'removed'}`);
    if (Object.keys(per).length > 0 && section) {
      drift.push('AGENTS.md section is back while the plugin is installed');
    }
  }
  if (Object.keys(per).some((h) => h === 'claude' || h === 'codex' || h === 'antigravity')) {
    const ok = launcherHealthy();
    console.log(`launcher ${LAUNCHER_PATH}: ${ok ? 'ok' : 'MISSING or stale'}`);
    if (!ok) drift.push(`launcher ${LAUNCHER_PATH} missing, not executable, or does not point to ${path.join(ROOT, 'core', 'cli.ts')}`);
  }
  if ('claude' in per) {
    const dirs = claudeDirs();
    if (dirs.length === 0) {
      const defDir = path.join(HOME, '.claude');
      console.log(`claude ${defDir}: not enabled (settings.json missing)`);
      drift.push(`claude plugin not enabled in ${defDir}`);
    }
    for (const d of dirs) {
      const on = claudeEnabled(d);
      console.log(`claude ${d}: ${on ? 'enabled' : 'not enabled'}`);
      if (!on) drift.push(`claude plugin not enabled in ${d}`);
    }
    const kmPath = path.join(HOME, '.claude', 'plugins', 'known_marketplaces.json');
    try {
      const km = JSON.parse(fs.readFileSync(kmPath, 'utf8')) as Record<string, { source?: { path?: string } }>;
      const reg = km[MARKETPLACE]?.source?.path;
      if (reg && path.resolve(reg) !== path.resolve(ROOT)) {
        drift.push(`claude marketplace ${MARKETPLACE} points to ${reg} instead of ${ROOT}`);
      }
    } catch {
      // known_marketplaces.json absent or unreadable
    }
  }
  if ('codex' in per) {
    const on = codexEnabled();
    const mpOk = codexMarketplaceMatches();
    console.log(`codex: ${on ? 'installed' : 'not installed'} (hooks run once trusted with /hooks)`);
    if (!on) drift.push('codex plugin not installed');
    else if (!mpOk) drift.push(`codex marketplace ${MARKETPLACE} does not point to ${ROOT}`);
  }
  if ('omp' in per) {
    const cfgExists = fs.existsSync(OMP_CONFIG);
    const cfgText = cfgExists ? fs.readFileSync(OMP_CONFIG, 'utf8') : '';
    const listed = cfgExists && ompListed(cfgText);
    const exactListed =
      cfgExists && (cfgText.includes(OMP_EXT) || (HOME_REL_ROOT !== ROOT && cfgText.includes(HOME_REL_ROOT)));
    const ompSection = hasSection(OMP_AGENTS);
    console.log(`omp: extension ${exactListed ? 'listed' : listed ? 'STALE path' : 'NOT listed'}; AGENTS.md section ${ompSection ? 'PRESENT' : 'removed'}`);
    if (!listed) drift.push('omp extension missing from config.yml');
    else if (!exactListed) drift.push(`omp extension in config.yml does not point to ${OMP_EXT}`);
    if (ompSection) drift.push('~/.omp/agent/AGENTS.md has the response-shaping section again');
    if (fs.existsSync(path.join(OMP_REPO, '.git'))) {
      const [, g] = runCmd(['git', '-C', OMP_REPO, 'status', '--porcelain', '--', 'agent/AGENTS.md', 'agent/config.yml']);
      if (g) console.log('omp: uncommitted in ~/.omp:\n  ' + g.replaceAll('\n', '\n  '));
    }
  }
  if ('antigravity' in per) {
    const on = antigravityEnabled();
    console.log(`antigravity ${AGY_PLUGIN_DST}: ${on ? 'enabled' : 'not enabled'}`);
    if (!on) drift.push(`antigravity plugin not enabled in ${AGY_PLUGIN_DST}`);
  }
  if (Object.keys(per).length > 0) console.log('installed:', JSON.stringify(per));
  const cfg = config.loadConfig(STATE_DIR);
  const available = config.detectAvailableBackends();
  console.log(
    `summarizer: backend=${cfg.summarizer.backend}${cfg.summarizer.model ? ` model=${cfg.summarizer.model}` : ''} ` +
      `deterministic_routine=${cfg.summarizer.deterministic_routine} (available CLIs: ${available.join(',') || 'none'})`,
  );
  for (const d of drift) console.log('DRIFT:', d);
  return check && drift.length > 0 ? 1 : 0;
}

const USAGE =
  'Usage: bun install.ts <install|configure|uninstall|status> ' +
  '[--harness claude,codex,omp,antigravity] [--summarizer auto|agy|claude|omp|codex|deterministic] ' +
  '[--summarizer-model <model>] [--no-deterministic-routine] [--check] [--help]';

export class CliUsageError extends Error {}

export interface ParsedInstallArgs {
  action: string;
  harness?: string;
  summarizer?: string;
  summarizerModel?: string;
  noDeterministicRoutine: boolean;
  check: boolean;
  help: boolean;
}

export function parseCliArgs(argv: string[]): ParsedInstallArgs {
  let values: {
    harness?: string;
    summarizer?: string;
    'summarizer-model'?: string;
    'no-deterministic-routine'?: boolean;
    check?: boolean;
    help?: boolean;
  };
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        harness: { type: 'string' },
        summarizer: { type: 'string' },
        'summarizer-model': { type: 'string' },
        'no-deterministic-routine': { type: 'boolean', default: false },
        check: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (exc) {
    throw new CliUsageError(`${exc instanceof Error ? exc.message : String(exc)}\n${USAGE}`);
  }
  if (values.help) {
    return {
      action: '',
      harness: values.harness,
      summarizer: values.summarizer,
      summarizerModel: values['summarizer-model'],
      noDeterministicRoutine: Boolean(values['no-deterministic-routine']),
      check: Boolean(values.check),
      help: true,
    };
  }
  if (positionals.length !== 1 || !['install', 'configure', 'uninstall', 'status'].includes(positionals[0]!)) {
    throw new CliUsageError(USAGE);
  }
  if (values.summarizer !== undefined && !config.isValidBackend(values.summarizer)) {
    throw new CliUsageError(`Unknown summarizer backend: ${values.summarizer}\n${USAGE}`);
  }
  return {
    action: positionals[0]!,
    harness: values.harness,
    summarizer: values.summarizer?.trim().toLowerCase(),
    summarizerModel: values['summarizer-model']?.trim(),
    noDeterministicRoutine: Boolean(values['no-deterministic-routine']),
    check: Boolean(values.check),
    help: false,
  };
}

export function configureSummarizer(
  opts: {
    backend?: string;
    model?: string;
    deterministicRoutine?: boolean;
    stateDir?: string;
  },
): config.ResponseShapingConfig {
  const targetDir = opts.stateDir ?? STATE_DIR;
  const cfg = config.loadConfig(targetDir);
  if (opts.backend && config.isValidBackend(opts.backend)) {
    cfg.summarizer.backend = opts.backend;
  }
  if (opts.model !== undefined) {
    cfg.summarizer.model = opts.model.trim() || null;
  }
  if (opts.deterministicRoutine !== undefined) {
    cfg.summarizer.deterministic_routine = opts.deterministicRoutine;
  }
  config.saveConfig(cfg, targetDir);
  return cfg;
}

export function main(argv = process.argv.slice(2)): number {
  const a = parseCliArgs(argv);
  if (a.help) {
    console.log(USAGE);
    return 0;
  }
  if (a.action === 'status') return status(a.check);
  if (a.action === 'configure') {
    const cfg = configureSummarizer({
      backend: a.summarizer,
      model: a.summarizerModel,
      deterministicRoutine: a.noDeterministicRoutine ? false : undefined,
    });
    console.log(
      `summarizer: saved ${config.configPath(STATE_DIR)} -> backend=${cfg.summarizer.backend}` +
        `${cfg.summarizer.model ? ` model=${cfg.summarizer.model}` : ''} deterministic_routine=${cfg.summarizer.deterministic_routine}`,
    );
    return 0;
  }
  const harnesses = a.harness !== undefined
    ? a.harness.split(',').map((h) => h.trim()).filter(Boolean)
    : a.action === 'install'
      ? detectInstalledHarnesses()
      : Object.keys(installed());
  if (harnesses.length === 0) {
    if (a.harness === undefined && a.action === 'install') {
      throw new CliUsageError('No supported harnesses detected (claude, codex, omp, antigravity). Pass --harness explicitly.\n' + USAGE);
    }
    if (a.harness === undefined && a.action === 'uninstall') {
      console.log('No harnesses currently installed.');
      return 0;
    }
    throw new CliUsageError('No harnesses specified.\n' + USAGE);
  }
  const map = a.action === 'install' ? INSTALL_MAP : UNINSTALL_MAP;
  for (const h of harnesses) {
    if (!Object.hasOwn(map, h)) throw new CliUsageError(`Unknown harness: ${h}`);
  }
  fs.mkdirSync(path.dirname(INSTALL_REC), { recursive: true });
  if (a.action === 'install' && harnesses.some((h) => h === 'claude' || h === 'codex' || h === 'antigravity')) {
    installLauncher();
  }
  for (const h of harnesses) {
    map[h]!();
  }
  record(harnesses, a.action === 'install');
  if (a.action === 'install') {
    const cfg = configureSummarizer({
      backend: a.summarizer,
      model: a.summarizerModel,
      deterministicRoutine: a.noDeterministicRoutine ? false : undefined,
    });
    console.log(
      `summarizer: backend=${cfg.summarizer.backend}${cfg.summarizer.model ? ` model=${cfg.summarizer.model}` : ''} deterministic_routine=${cfg.summarizer.deterministic_routine}`,
    );
    stripSection(AGENTS);
    console.log('Done. Only new sessions pick up the change.');
  } else if (Object.keys(installed()).length === 0) {
    uninstallLauncher();
    restoreSection(AGENTS);
  } else {
    console.log('AGENTS.md: section stays removed while other harnesses run the plugin.');
  }
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(main());
  } catch (exc) {
    console.error(exc instanceof Error ? exc.message : String(exc));
    process.exit(exc instanceof CliUsageError ? 2 : 1);
  }
}
