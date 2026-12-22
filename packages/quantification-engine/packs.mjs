/**
 * Loads the methodology packs shipped in config/methodologies/ (one JSON file per exact version).
 * The only I/O of the quantification engine; the registry and the calculation stay pure.
 */
import {readdirSync, readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createMethodologyRegistry} from './methodology-registry.mjs';

export const PACK_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'config', 'methodologies');
export function readPacks(dir = PACK_DIR) {
  return readdirSync(dir).filter(n => n.endsWith('.json')).sort().map(n => JSON.parse(readFileSync(join(dir, n), 'utf8')));
}
export function loadMethodologyRegistry(dir = PACK_DIR) { return createMethodologyRegistry(readPacks(dir)); }
