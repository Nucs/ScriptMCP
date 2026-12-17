import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

/** Isolated test reports, browser profiles and logs stay outside the source tree. */
export function devOutput(name) { return join(root, '.test-output', name); }

/** Shareable userscripts for parser, dashboard and import tests. */
export function keptUserscriptsDirectory() { return join(root, 'tests', 'fixtures', 'userscripts'); }
