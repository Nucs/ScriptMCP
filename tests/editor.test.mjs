/** VS Code resolution and native launch policy; no test launches an editor or changes owner files. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { openInVSCode, resolveVSCode } from '../server/editor.mjs';

/** Own a bounded temporary directory. @param {object} t Test context. @returns {Promise<string>} Root. */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'scriptmcp-editor-'));
  t.after(async () => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir())); assert.ok(root.includes('scriptmcp-editor-'));
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

/** Make inert installation files for the resolver; Code.exe is never executed. @param {string} directory Root. @param {object} [product] Product metadata. @returns {Promise<string>} Fake binary path. */
async function installation(directory, product = { quality: 'stable', applicationName: 'code' }) {
  await mkdir(join(directory, 'resources', 'app'), { recursive: true });
  await writeFile(join(directory, 'Code.exe'), 'not an executable');
  await writeFile(join(directory, 'resources', 'app', 'product.json'), JSON.stringify(product));
  return join(directory, 'Code.exe');
}

test('resolver prefers a verified stable user installation over machine and PATH copies', { skip: process.platform !== 'win32' }, async t => {
  const root = await fixture(t), local = join(root, 'local'), machine = join(root, 'machine'), path = join(root, 'portable');
  const user = await installation(join(local, 'Programs', 'Microsoft VS Code'));
  await installation(join(machine, 'Microsoft VS Code')); await installation(path);
  assert.equal(await resolveVSCode({ platform: 'win32', env: { LocalAppData: local, ProgramFiles: machine, Path: path } }), user);
});

test('resolver bypasses cmd wrappers and finds stable portable Code.exe from an absolute bin PATH', { skip: process.platform !== 'win32' }, async t => {
  const root = await fixture(t), portable = join(root, 'portable VS Code'), insiders = join(root, 'insiders');
  const expected = await installation(portable);
  await installation(insiders, { quality: 'insider', applicationName: 'code-insiders' });
  await mkdir(join(portable, 'bin')); await writeFile(join(portable, 'bin', 'code.cmd'), 'must never execute');
  const env = { PATH: `.;relative;\\root-relative;C:drive-relative;${insiders};"${join(portable, 'bin')}"` };
  assert.equal(await resolveVSCode({ platform: 'win32', env }), expected);
});

test('resolver refuses unverified binaries and reports unsupported platforms explicitly', { skip: process.platform !== 'win32' }, async t => {
  const root = await fixture(t);
  await installation(root, { quality: 'stable', applicationName: 'another-editor' });
  await assert.rejects(resolveVSCode({ platform: 'win32', env: { PATH: root } }), error => error.code === 'EDITOR_UNAVAILABLE' && /Stable Visual Studio Code/.test(error.message));
  await assert.rejects(resolveVSCode({ platform: 'linux', env: {} }), error => error.code === 'EDITOR_UNAVAILABLE' && /Windows/.test(error.message));
});

test('launch keeps metacharacters as one path argument and removes inherited Electron Node mode', async t => {
  const root = await fixture(t), filePath = join(root, '--fixture ; $(never-run) & test.user.js'), executable = join(root, 'Code.exe');
  await writeFile(filePath, '// fixture');
  const env = { PATH: 'retained', Electron_Run_As_Node: '1', VSCODE_DEV: '1', SAFE_VALUE: 'yes' };
  let call, unreferenced = false, settled = false, child, notifySpawn;
  const spawnCalled = new Promise(resolve => { notifySpawn = resolve; });
  const promise = openInVSCode({ filePath }, {
    env, resolveExecutable: async () => executable,
    spawnProcess: (...args) => { call = args; child = new EventEmitter(); child.unref = () => { unreferenced = true; }; notifySpawn(); return child; }
  }).then(value => { settled = true; return value; });
  await spawnCalled;
  assert.equal(settled, false, 'Do not report success before the native spawn event.');
  assert.deepEqual(call[0], executable); assert.deepEqual(call[1], ['--reuse-window', '--', filePath]);
  assert.deepEqual(call[2], { shell: false, windowsHide: true, detached: true, stdio: 'ignore', cwd: root, env: { PATH: 'retained', SAFE_VALUE: 'yes' } });
  assert.equal(env.Electron_Run_As_Node, '1', 'Do not mutate the host environment.');
  child.emit('spawn');
  assert.deepEqual(await promise, { launched: true, editor: 'Visual Studio Code', filePath });
  assert.equal(unreferenced, true);
});

test('launch rejects unsaved, directory, URI, non-JavaScript and command-selection input before spawning', async t => {
  const root = await fixture(t), filePath = join(root, 'saved.user.js'); await writeFile(filePath, '// fixture');
  const directory = join(root, 'directory.js'); await mkdir(directory);
  let resolved = 0, spawned = 0;
  const dependencies = { resolveExecutable: async () => { resolved++; return join(root, 'Code.exe'); }, spawnProcess: () => { spawned++; } };
  for (const input of [
    undefined, [], { filePath: 'relative.user.js' }, { filePath: 'vscode://file/test.user.js' },
    { filePath: filePath + '\0' }, { filePath: join(root, 'missing.js') }, { filePath: directory },
    { filePath: join(root, 'text.txt') }, { filePath, executable: 'other.exe' }, { filePath, command: 'code' }
  ]) await assert.rejects(openInVSCode(input, dependencies), error => error.code === 'VALIDATION_ERROR');
  assert.equal(resolved, 0); assert.equal(spawned, 0);
});

test('missing editor and native spawn failures never return successful launches', async t => {
  const root = await fixture(t), filePath = join(root, 'saved.js'); await writeFile(filePath, '// fixture');
  const unavailable = Object.assign(new Error('Missing stable VS Code'), { code: 'EDITOR_UNAVAILABLE' });
  await assert.rejects(openInVSCode({ filePath }, { resolveExecutable: async () => { throw unavailable; }, spawnProcess: () => assert.fail('Must not spawn') }), error => error === unavailable);
  for (const code of ['ENOENT', 'EACCES']) {
    const dependencies = {
      resolveExecutable: async () => join(root, 'Code.exe'),
      spawnProcess: () => { const child = new EventEmitter(); queueMicrotask(() => child.emit('error', Object.assign(new Error('private native detail'), { code }))); return child; }
    };
    await assert.rejects(openInVSCode({ filePath }, dependencies), error => error.code === 'EDITOR_LAUNCH_FAILED' && !error.message.includes('private native detail'));
  }
  await assert.rejects(openInVSCode({ filePath }, { resolveExecutable: async () => join(root, 'Code.exe'), spawnProcess: () => { throw new Error('Synchronous native failure'); } }), error => error.code === 'EDITOR_LAUNCH_FAILED');
});
