/** Local, app-owned Git source history. No worktree, global configuration, hooks, remotes or pushes. */
import { spawn } from 'node:child_process';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { BUDGET_CEILINGS, fault, requireValid } from '../extension/lib/common.js';
import { noLinks, ownedPath, stat } from './library-files.mjs';

const REF = 'refs/heads/main', MARKER = 'scriptmcp-owner.json';
const identifier = value => typeof value === 'string' && /^[a-z\d][a-z\d._-]{0,127}$/i.test(value);
const hash = value => createHash('sha256').update(value).digest('hex');

/** Version saved entry sources, their declared local dependency bytes, and stable metadata in a private bare repository. */
export class GitHistory {
  /** @param {string} home Profile directory. @param {object} [options] Local configuration. @param {string} [options.executable='git'] Git executable (test override). */
  constructor(home, { executable = 'git' } = {}) {
    this.repo = resolve(home, 'history.git'); this.executable = executable; this.ready = false;
    this.head = null; this.signature = null; this.error = null; this.pending = false; this.retryAt = 0; this.failures = 0;
  }
  /** Return non-secret history health. @returns {object} Health/path and newest commit. */
  status() { return { available: this.ready && !this.error, repo: this.repo, head: this.head, error: this.error, pending: this.pending }; }
  /** Run Git without a shell or inherited Git overrides. @param {string[]} args Arguments. @param {Buffer|string} [input] stdin. @param {number[]} [accepted] Accepted exit codes. @param {boolean} [binary=false] Preserve exact output bytes. @returns {Promise<string|Buffer>} Bounded stdout. @throws {Error} Bounded process/IO failure. */
  command(args, input = '', accepted = [0], binary = false) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' });
    const prefix = ['--no-pager', '--git-dir=' + this.repo, '-c', 'core.hooksPath=' + join(this.repo, 'no-hooks'), '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', '-c', 'log.showSignature=false', '-c', 'protocol.allow=never'];
    return new Promise((ok, bad) => {
      const child = spawn(this.executable, [...prefix, ...args], { windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
      const out = [], err = []; let bytes = 0, failed;
      const timer = setTimeout(() => { failed = fault('HISTORY_TIMEOUT', 'Local Git history timed out.'); child.kill(); }, 15000);
      child.on('error', error => { failed = fault('HISTORY_UNAVAILABLE', error.code === 'ENOENT' ? 'Git is not installed or is not on the host PATH.' : 'Could not start local Git.'); });
      child.stdout.on('data', value => { bytes += value.length; if (bytes > BUDGET_CEILINGS.sourceBytes + BUDGET_CEILINGS.dependenciesBytes) { failed = fault('HISTORY_LIMIT', 'Git history result exceeds the source and dependency ceilings.'); child.kill(); } else out.push(value); });
      child.stderr.on('data', value => { if (Buffer.concat(err).length < 16384) err.push(value); });
      child.stdin.on('error', () => {});
      child.on('close', code => { clearTimeout(timer); if (failed) bad(failed); else if (!accepted.includes(code)) bad(fault('HISTORY_ERROR', 'Local Git history failed: ' + Buffer.concat(err).toString('utf8').trim().slice(0, 1200))); else ok(binary ? Buffer.concat(out) : Buffer.concat(out).toString('utf8')); });
      child.stdin.end(input);
    });
  }
  /** Verify repository ownership before writing any Git object. @returns {Promise<void>} Initialized local repository. @throws {Error} Unsafe/unowned repository or unavailable Git. */
  async init() {
    if (this.ready) return;
    await noLinks(this.repo, true);
    const existing = await stat(this.repo);
    if (existing) {
      requireValid(existing.isDirectory(), 'Git history path must be a directory.');
      await noLinks(join(this.repo, MARKER), true);
      const marker = JSON.parse(await readFile(join(this.repo, MARKER), 'utf8').catch(() => 'null'));
      requireValid(marker?.owner === 'scriptmcp' && marker.schema === 1, 'Refusing to use an existing Git repository not owned by ScriptMCP.');
    } else {
      await mkdir(this.repo, { mode: 0o700 });
      await writeFile(join(this.repo, MARKER), JSON.stringify({ owner: 'scriptmcp', schema: 1 }) + '\n', { flag: 'wx', mode: 0o600 });
    }
    await mkdir(join(this.repo, 'no-hooks'), { recursive: true });
    await this.command(['init', '--bare', '--initial-branch=main', '--object-format=sha1', this.repo]);
    // The private directory is the only writable Git state. An existing configured remote is never used.
    this.head = (await this.command(['rev-parse', '--verify', '--quiet', REF], '', [0, 1])).trim() || null;
    if (this.head) {
      const marker = JSON.parse(await this.command(['show', this.head + ':snapshot.json']));
      requireValid(marker.schema === 1 && typeof marker.signature === 'string', 'Unrecognized Git history snapshot.');
      this.signature = marker.signature;
    }
    this.ready = true;
  }
  /** Capture entry sources and declared local dependencies; GM values, host credentials and editor drafts never enter Git. @param {object} state Durable file-library state. @returns {object} Sorted snapshot entries/signature. */
  snapshot(state) {
    const entries = Object.values(state.db.scripts).sort((a, b) => a.id.localeCompare(b.id)).map(record => {
      requireValid(identifier(record.id), 'Invalid history script ID.');
      const metadata = { id: record.id, name: record.metadata.name, namespace: record.metadata.namespace, path: state.files[record.id].path, deleted: Boolean(record.deletedAt), sourceHash: record.sourceHash };
      if (!record.executionHash) return { metadata, source: record.source };
      const localFiles = (record.localFiles || []).map(file => {
        ownedPath(this.repo, file.path);
        const bytes = Buffer.from(file.base64, 'base64');
        requireValid(bytes.toString('base64') === file.base64 && hash(bytes) === file.sourceHash, 'Invalid local dependency archive.');
        return { path: file.path, sourceHash: file.sourceHash, base64: file.base64 };
      });
      Object.assign(metadata, { executionHash: record.executionHash, localFiles: localFiles.map(({ path, sourceHash }) => ({ path, sourceHash })) });
      return { metadata, source: record.source, localFiles };
    });
    return { entries, signature: hash(JSON.stringify(entries)) };
  }
  /** Catch up Git after a durable change or crash; never claim a source save failed because its optional history failed.
   * @param {object} state Durable state. @param {string} [reason] Commit description. @param {boolean} [force] Retry immediately.
   * @returns {Promise<object>} Truthful history health; failures remain visible and retry later.
   */
  async record(state, reason = 'Saved userscript sources', force = false) {
    if (!force && this.error && Date.now() < this.retryAt) return this.status();
    try {
      const snapshot = this.snapshot(state);
      if (!this.ready && !snapshot.entries.length && !await stat(this.repo) && !force) return this.status();
      await this.init();
      if (snapshot.signature !== this.signature) {
        const blocks = [], push = value => blocks.push(Buffer.from(value)), data = value => { const bytes = Buffer.from(value); push(`data ${bytes.length}\n`); blocks.push(bytes); push('\n'); };
        push(`commit ${REF}\nmark :1\ncommitter ScriptMCP <scriptmcp@localhost> ${Math.floor(Date.now() / 1000)} +0000\n`);
        data('ScriptMCP: ' + String(reason).replace(/[\r\n]/g, ' ').slice(0, 200));
        if (this.head) push(`from ${this.head}\n`);
        push('deleteall\nM 100644 inline snapshot.json\n'); data(JSON.stringify({ schema: 1, signature: snapshot.signature }) + '\n');
        for (const entry of snapshot.entries) {
          push(`M 100644 inline ${entry.metadata.id}.json\n`); data(JSON.stringify(entry.metadata) + '\n');
          push(`M 100644 inline ${entry.metadata.id}.user.js\n`); data(entry.source);
          for (const [sourceHash, base64] of new Map((entry.localFiles || []).map(file => [file.sourceHash, file.base64]))) {
            push(`M 100644 inline ${entry.metadata.id}.files/${sourceHash}\n`); data(Buffer.from(base64, 'base64'));
          }
        }
        push('\nget-mark :1\ndone\n');
        const output = await this.command(['fast-import', '--quiet', '--done'], Buffer.concat(blocks));
        const head = output.trim(); requireValid(/^[a-f0-9]{40}$/.test(head), 'Git did not return a saved history commit.');
        this.head = head; this.signature = snapshot.signature;
      }
      this.error = null; this.pending = false; this.retryAt = 0;
    } catch (error) { this.ready = false; this.error = error.message; this.pending = true; this.retryAt = Date.now() + 5000; this.failures++; }
    return this.status();
  }
  /** Require available Git without inventing a successful history result. @returns {Promise<void>} Ready. @throws {Error} Missing/failed Git. */
  async requireReady() { if (this.error) throw fault('HISTORY_UNAVAILABLE', this.error); await this.init(); }
  /** Validate an owned reachable commit; arbitrary refs/revisions are rejected. @param {string} commit Full SHA-1. @returns {Promise<void>} Reachable. @throws {Error} Invalid commit. */
  async commit(commit) {
    requireValid(typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit), 'A complete Git commit ID is required.');
    await this.requireReady();
    await this.command(['merge-base', '--is-ancestor', commit, REF]);
  }
  /** List commits that changed one script source/path/lifecycle. @param {string} id Script ID. @param {number} [limit] Maximum entries. @returns {Promise<object>} Health and entries. @throws {Error} Invalid IDs or Git read failure. */
  async list(id, limit = 50) {
    requireValid(identifier(id) && Number.isInteger(limit) && limit > 0 && limit <= 100, 'Invalid history query.');
    await this.requireReady(); if (!this.head) return { ...this.status(), entries: [] };
    const output = await this.command(['log', '--max-count=' + limit, '--format=%H%x00%aI%x00%s', REF, '--', id + '.user.js', id + '.json']);
    const entries = output.trim().split('\n').filter(Boolean).map(line => { const [commit, timestamp, message] = line.split('\0'); return { commit, timestamp, message }; });
    return { ...this.status(), entries };
  }
  /** Read an exact historical source without checkout or source execution. @param {string} id Script ID. @param {string} commit Commit SHA. @returns {Promise<object>} Exact source and metadata. @throws {Error} Missing historical record. */
  async get(id, commit) {
    requireValid(identifier(id), 'Invalid history script ID.'); await this.commit(commit);
    const metadata = JSON.parse(await this.command(['show', `${commit}:${id}.json`]));
    const source = await this.command(['show', `${commit}:${id}.user.js`]);
    requireValid(metadata.id === id && hash(source) === metadata.sourceHash, 'Historical source integrity failed.');
    if (!metadata.localFiles) return { commit, ...metadata, source };
    requireValid(Array.isArray(metadata.localFiles) && metadata.localFiles.length <= 64, 'Invalid historical dependency manifest.');
    for (const file of metadata.localFiles) { ownedPath(this.repo, file.path); requireValid(/^[a-f0-9]{64}$/.test(file.sourceHash), 'Invalid historical dependency hash.'); }
    const hashes = [...new Set(metadata.localFiles.map(file => file.sourceHash))], contents = new Map();
    if (hashes.length) {
      const output = await this.command(['cat-file', '--batch'], hashes.map(hash => `${commit}:${id}.files/${hash}\n`).join(''), [0], true);
      let offset = 0;
      for (const expected of hashes) {
        const end = output.indexOf(10, offset), header = end < 0 ? '' : output.subarray(offset, end).toString('ascii');
        const match = /^[a-f0-9]{40} blob (\d+)$/.exec(header); requireValid(Boolean(match), 'Historical dependency blob is missing.');
        const length = Number(match[1]); requireValid(length <= BUDGET_CEILINGS.dependencyBytes && end + 1 + length < output.length, 'Invalid historical dependency size.');
        const bytes = output.subarray(end + 1, end + 1 + length);
        requireValid(hash(bytes) === expected && output[end + 1 + length] === 10, 'Historical dependency integrity failed.');
        contents.set(expected, bytes.toString('base64')); offset = end + 2 + length;
      }
      requireValid(offset === output.length, 'Unexpected historical dependency output.');
    }
    return { commit, ...metadata, source, restoreScope: 'entry-source', localFiles: metadata.localFiles.map(file => ({ ...file, base64: contents.get(file.sourceHash) })) };
  }
  /** Git-generated unified diff from an old version to the newest source snapshot. @param {string} id Script ID. @param {string} commit Older commit. @returns {Promise<string>} Unified diff. @throws {Error} Invalid/rejected commit. */
  async diff(id, commit) {
    requireValid(identifier(id), 'Invalid history script ID.'); await this.commit(commit);
    return this.command(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3', commit, REF, '--', id + '.user.js']);
  }
}
