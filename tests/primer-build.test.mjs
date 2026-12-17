import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { primerArtifacts } from '../scripts/primer-build.mjs';

test('Primer receipts record the exact dependencies used in this checkout', async () => {
  const project = join(import.meta.dirname, '..');
  const declared = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'));
  const files = await primerArtifacts(project);
  const receipt = JSON.parse(files.get('vendor/primer-build.json'));
  for (const name of ['@primer/css', '@primer/primitives', '@primer/octicons']) {
    assert.equal(receipt.packages[name], declared.dependencies[name]);
    assert.match(receipt.packages[name], /^\d+\.\d+\.\d+$/);
  }
});

test('Primer rejects ranges, mismatched lockfiles and unverified installed packages', async t => {
  const root = await mkdtemp(join(tmpdir(), 'scriptmcp-primer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = '@primer/css';
  await mkdir(join(root, 'node_modules', name), { recursive: true });
  const save = (path, value) => writeFile(join(root, path), JSON.stringify(value));
  for (const [declared, locked, installed, license] of [
    ['^1.2.3', '^1.2.3', '^1.2.3', 'MIT'],
    ['1.2.3', '1.2.4', '1.2.3', 'MIT'],
    ['1.2.3', '1.2.3', '1.2.4', 'MIT'],
    ['1.2.3', '1.2.3', '1.2.3', 'UNLICENSED'],
  ]) {
    const dependencies = { [name]: declared };
    await save('package.json', { dependencies });
    await save('package-lock.json', { packages: {
      '': { dependencies }, ['node_modules/' + name]: { version: locked },
    } });
    await save('node_modules/' + name + '/package.json', { name, version: installed, license });
    await assert.rejects(primerArtifacts(root), /must match its exact MIT pin/);
  }
});
