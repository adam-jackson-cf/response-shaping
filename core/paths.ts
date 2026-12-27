/**
 * Shared path resolution for response-shaping (checkout root and XDG runtime state directory).
 */

import * as os from 'node:os';
import * as path from 'node:path';

export const ROOT = path.dirname(path.dirname(path.resolve(import.meta.filename)));

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.RESPONSE_SHAPING_STATE_DIR?.trim();
  if (override) return path.resolve(override);
  const xdg = env.XDG_STATE_HOME?.trim();
  if (xdg) return path.join(path.resolve(xdg), 'response-shaping');
  return path.join(os.homedir(), '.local', 'state', 'response-shaping');
}
