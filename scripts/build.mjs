/** Build a loadable extension with its pinned parser, code editor, and official Primer assets.
 * Usage: npm run build. No parameters. Outputs Chrome and Firefox directories/archives under dist/.
 * Throws for missing files, invalid manifest, or filesystem/package failures; never touches Chrome.
 */
import { mkdir, cp, readFile, writeFile, readdir, rm, lstat, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, dirname, sep } from 'node:path';
import { deflateSync, deflateRawSync } from 'node:zlib';
import { editorArtifacts } from './editor-build.mjs';
import { primerArtifacts } from './primer-build.mjs';
import { firefoxManifest } from './firefox-manifest.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const dist = resolve(root, 'dist');
const distExisting = await lstat(dist).catch(error => { if (error.code !== 'ENOENT') throw error; });
if (distExisting && (distExisting.isSymbolicLink() || (await realpath(dist)).toLowerCase() !== resolve(await realpath(root), 'dist').toLowerCase())) throw new Error('Unsafe build directory.');
const output = resolve(root, 'dist/extension');
const existing = await lstat(output).catch(error => { if (error.code !== 'ENOENT') throw error; });
// Only delete this generated destination; never traverse a replaced/junction target.
if (existing) {
  const actual = await realpath(output), parent = await realpath(root);
  if (existing.isSymbolicLink() || !actual.toLowerCase().startsWith((parent + sep + 'dist' + sep).toLowerCase())) throw new Error('Unsafe build output path.');
  await rm(output, { recursive: true, force: true });
}
await mkdir(output, { recursive: true });
await cp(resolve(root, 'extension'), output, { recursive: true });
await cp(resolve(root, 'LICENSE'), resolve(output, 'LICENSE'));
await mkdir(resolve(output, 'vendor'), { recursive: true });
await cp(resolve(root, 'node_modules/acorn/dist/acorn.mjs'), resolve(output, 'vendor/acorn.mjs'));
await cp(resolve(root, 'node_modules/acorn/LICENSE'), resolve(output, 'vendor/ACORN-LICENSE'));
for (const [name, bytes] of await editorArtifacts(root)) await writeFile(resolve(output, name), bytes);
for (const [name, bytes] of await primerArtifacts(root)) { const destination = resolve(output, name); await mkdir(dirname(destination), { recursive: true }); await writeFile(destination, bytes); }
const manifest = JSON.parse(await readFile(resolve(output, 'manifest.json'), 'utf8'));
if (manifest.name !== 'ScriptMCP' || manifest.manifest_version !== 3) throw new Error('Invalid ScriptMCP manifest.');

/** Calculate standard CRC32 for generated PNG/ZIP containers. @param {Uint8Array} bytes Bytes. @returns {number} Unsigned checksum. */
function crc32(bytes) { let crc = 0xffffffff; for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1; } return (crc ^ 0xffffffff) >>> 0; }

/** Encode a PNG chunk. @param {string} type Chunk type. @param {Buffer} data Payload. @returns {Buffer} PNG chunk. */
function pngChunk(type, data) { const bytes = Buffer.concat([Buffer.from(type), data]), header = Buffer.alloc(4), end = Buffer.alloc(4); header.writeUInt32BE(data.length); end.writeUInt32BE(crc32(bytes)); return Buffer.concat([header, bytes, end]); }

/** Draw the code-native ScriptMCP S icon, with no external assets. @param {number} size Square size. @returns {Buffer} PNG. */
function icon(size) {
  const rows = ['01111', '11000', '11000', '01110', '00011', '00011', '11110'];
  const pixels = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const offset = y * (size * 4 + 1) + 1 + x * 4;
    const gx = Math.floor((x / size - 0.23) / 0.108), gy = Math.floor((y / size - 0.15) / 0.1);
    const letter = rows[gy]?.[gx] === '1';
    pixels[offset] = letter ? 230 : 22;
    pixels[offset + 1] = letter ? 237 : 27;
    pixels[offset + 2] = letter ? 243 : 34;
    const dx = Math.max(0, 0.19 * size - x, x - 0.81 * size), dy = Math.max(0, 0.19 * size - y, y - 0.81 * size);
    pixels[offset + 3] = dx * dx + dy * dy <= (0.19 * size) ** 2 ? 255 : 0;
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0))]);
}
await mkdir(resolve(output, 'icons'), { recursive: true });
for (const size of [16, 32, 48, 128]) await writeFile(resolve(output, `icons/${size}.png`), icon(size));

/** List generated files in stable order. @param {string} directory Base. @param {string} [prefix] Relative path. @returns {Promise<string[]>} POSIX-relative file names. */
async function files(directory, prefix = '') { const result = []; for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) { const name = prefix + entry.name; if (entry.isDirectory()) result.push(...await files(resolve(directory, entry.name), name + '/')); else if (entry.isFile()) result.push(name); else throw new Error('Build output contains a non-file entry.'); } return result; }

/** Package a deterministic ZIP of the loadable extension. @returns {Promise<Buffer>} Archive bytes. @throws {Error} File IO or ZIP32 limits. */
async function archive(directoryPath = output) {
  const local = [], central = []; let offset = 0;
  const names = await files(directoryPath);
  for (const name of names) {
    const data = await readFile(resolve(directoryPath, name)), compressed = deflateRawSync(data), filename = Buffer.from(name), crc = crc32(data);
    const entry = Buffer.alloc(30); entry.writeUInt32LE(0x04034b50); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(0x800, 6); entry.writeUInt16LE(8, 8); entry.writeUInt16LE(33, 12); entry.writeUInt32LE(crc, 14); entry.writeUInt32LE(compressed.length, 18); entry.writeUInt32LE(data.length, 22); entry.writeUInt16LE(filename.length, 26);
    const index = Buffer.alloc(46); index.writeUInt32LE(0x02014b50); index.writeUInt16LE(20, 4); index.writeUInt16LE(20, 6); index.writeUInt16LE(0x800, 8); index.writeUInt16LE(8, 10); index.writeUInt16LE(33, 14); index.writeUInt32LE(crc, 16); index.writeUInt32LE(compressed.length, 20); index.writeUInt32LE(data.length, 24); index.writeUInt16LE(filename.length, 28); index.writeUInt32LE(offset, 42);
    local.push(entry, filename, compressed); central.push(index, filename); offset += entry.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(names.length, 8); end.writeUInt16LE(names.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
const zip = resolve(root, 'dist/scriptmcp-extension.zip');
await writeFile(zip, await archive());
const firefox = resolve(root, 'dist/firefox');
const firefoxExisting = await lstat(firefox).catch(error => { if (error.code !== 'ENOENT') throw error; });
if (firefoxExisting) {
  const actual = await realpath(firefox), parent = await realpath(root);
  if (firefoxExisting.isSymbolicLink() || !actual.toLowerCase().startsWith((parent + sep + 'dist' + sep).toLowerCase())) throw new Error('Unsafe Firefox build output path.');
  await rm(firefox, { recursive: true, force: true });
}
await cp(output, firefox, { recursive: true });
await writeFile(resolve(firefox, 'manifest.json'), JSON.stringify(firefoxManifest(manifest), null, 2) + '\n');
const firefoxXpi = resolve(root, 'dist/scriptmcp-firefox.xpi');
await writeFile(firefoxXpi, await archive(firefox));
console.log(JSON.stringify({ extension: output, zip, firefox, firefoxXpi, version: manifest.version }));
