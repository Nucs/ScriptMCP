/** Deterministic local editor bundle shared by build and deployment verification. No network or browser IO. */
import { build } from 'esbuild';
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Hash exact build inputs/outputs. @param {string|Uint8Array} bytes Input. @returns {string} SHA-256 hex. */
function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

/** Compile the editor and collect every bundled package's license notice without writing files.
 * Acorn remains the already-verified local vendor/acorn.mjs shared with the worker.
 * @param {string} project ScriptMCP root. @returns {Promise<Map<string,Uint8Array>>} Relative output paths and exact bytes.
 * @throws {Error} Missing/mismatched inputs, bundler failure, or missing dependency license.
 */
export async function editorArtifacts(project) {
  const result = await build({ absWorkingDir: project, entryPoints: ['extension/ui/code-editor.js'], outfile: 'vendor/code-editor.js',
    bundle: true, write: false, platform: 'browser', format: 'esm', target: ['chrome138', 'firefox153'], minify: true,
    charset: 'utf8', legalComments: 'none', metafile: true, logLevel: 'silent',
    banner: { js: '// ScriptMCP local editor. Third-party notices: EDITOR-LICENSES.txt.' },
    plugins: [{ name: 'shared-acorn', setup(builder) { builder.onResolve({ filter: /^acorn$/ }, () => ({ path: './acorn.mjs', external: true })); } }],
  });
  const packages = new Map();
  for (const input of Object.keys(result.metafile.inputs)) {
    const absolute = resolve(project, input).replaceAll('\\', '/');
    const boundary = absolute.lastIndexOf('/node_modules/');
    if (boundary < 0) continue;
    const relative = absolute.slice(boundary + '/node_modules/'.length).split('/');
    const packageName = relative[0].startsWith('@') ? relative.slice(0, 2).join('/') : relative[0];
    packages.set(packageName, absolute.slice(0, boundary + '/node_modules/'.length) + packageName);
  }
  const notices = [], versions = {};
  for (const [name, directory] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
    const manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
    const licenseFiles = (await readdir(directory)).filter(file => /^licen[cs]e(?:[.-]|$)/i.test(file)).sort();
    if (!licenseFiles.length) throw new Error(`Missing bundled dependency license: ${name}`);
    versions[name] = manifest.version;
    notices.push(`${name} ${manifest.version}\n${'='.repeat(name.length + manifest.version.length + 1)}\n` +
      (await Promise.all(licenseFiles.map(file => readFile(resolve(directory, file), 'utf8')))).join('\n'));
  }
  const bundle = result.outputFiles.find(file => basename(file.path) === 'code-editor.js')?.contents;
  if (!bundle) throw new Error('The local editor bundle was not produced.');
  const helper = fileURLToPath(import.meta.url);
  const receipt = { schema: 1, entry: 'extension/ui/code-editor.js',
    entryHash: hash(await readFile(resolve(project, 'extension/ui/code-editor.js'))),
    lockHash: hash(await readFile(resolve(project, 'package-lock.json'))),
    builderHash: hash(await readFile(resolve(dirname(helper), 'editor-build.mjs'))),
    bundleHash: hash(bundle), packages: versions };
  return new Map([
    ['vendor/code-editor.js', bundle],
    ['vendor/EDITOR-LICENSES.txt', Buffer.from('CodeMirror editor and bundled dependencies\n\n' + notices.join('\n\n') + '\n')],
    ['vendor/editor-build.json', Buffer.from(JSON.stringify(receipt, null, 2) + '\n')],
  ]);
}
