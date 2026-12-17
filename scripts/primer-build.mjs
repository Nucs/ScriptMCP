/** Copy pinned official Primer CSS/tokens/Octicons byte-for-byte; shared by build and staging verification. */
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGES = { '@primer/css': '22.3.3', '@primer/primitives': '11.10.0', '@primer/octicons': '19.42.0' };
const ICONS = ['file-code', 'file-directory', 'search', 'sync', 'pencil', 'x', 'check', 'plus', 'trash', 'gear', 'chevron-down', 'download', 'upload'];

/** Hash original package bytes. @param {Uint8Array|string} bytes Data. @returns {string} SHA-256 hex. */
function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

/** Produce locally loadable official assets and reproducible provenance without writing or making network requests.
 * Styles and SVGs are unmodified upstream package files, not a recreation of their appearance.
 * @param {string} project ScriptMCP root. @returns {Promise<Map<string,Uint8Array>>} Relative asset paths and exact bytes.
 * @throws {Error} Missing assets, unpinned package, unsupported remote CSS dependency, or filesystem failure.
 */
export async function primerArtifacts(project) {
  const declared = JSON.parse(await readFile(resolve(project, 'package.json'), 'utf8'));
  for (const [name, version] of Object.entries(PACKAGES)) {
    const installed = JSON.parse(await readFile(resolve(project, 'node_modules', name, 'package.json'), 'utf8'));
    if (declared.dependencies?.[name] !== version || installed.name !== name || installed.version !== version || installed.license !== 'MIT')
      throw new Error(`Primer package must match its exact MIT pin: ${name}@${version}`);
  }
  const sources = [
    ['@primer/css/dist/primer.css', 'vendor/primer.css'],
    ['@primer/css/dist/primer.css.map', 'vendor/primer.css.map'],
    ['@primer/primitives/dist/css/functional/themes/dark.css', 'vendor/primer-dark.css'],
    ...ICONS.map(name => [`@primer/octicons/build/svg/${name}-16.svg`, `vendor/octicons/${name}-16.svg`]),
  ];
  const files = new Map(), inputs = [];
  for (const [source, destination] of sources) {
    const bytes = await readFile(resolve(project, 'node_modules', source));
    if (destination.endsWith('.css')) {
      const css = bytes.toString('utf8');
      if (/@import\b/i.test(css) || /url\(\s*["']?(?:https?:|\/\/)/i.test(css)) throw new Error(`Unexpected external dependency in official stylesheet: ${source}`);
    }
    files.set(destination, bytes); inputs.push({ source, destination, bytes: bytes.length, sha256: hash(bytes) });
  }
  const licenses = [];
  for (const [name, version] of Object.entries(PACKAGES)) {
    const source = `${name}/LICENSE`, bytes = await readFile(resolve(project, 'node_modules', source));
    licenses.push(`${name} ${version}\n${'='.repeat(name.length + version.length + 1)}\n${bytes.toString('utf8')}`);
    inputs.push({ source, bytes: bytes.length, sha256: hash(bytes) });
  }
  files.set('vendor/PRIMER-LICENSES.txt', Buffer.from('Official GitHub Primer assets\n\n' + licenses.join('\n\n') + '\n'));
  const receipt = { schema: 1, packages: PACKAGES, transform: 'none; exact published package bytes',
    lockHash: hash(await readFile(resolve(project, 'package-lock.json'))),
    builderHash: hash(await readFile(fileURLToPath(import.meta.url))), inputs };
  files.set('vendor/primer-build.json', Buffer.from(JSON.stringify(receipt, null, 2) + '\n'));
  return files;
}
