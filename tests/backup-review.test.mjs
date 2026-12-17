/** Backup preview policy. Only explicit choices may reach the separate restore route. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewBackup, backupSelection } from '../extension/ui/backup-review.js';

const source = name => ['// ==UserScript==','// @name '+name,'// @namespace example','// @match https://example.org/*','// ==/UserScript==','void 1;'].join('\n');
const known = { id:'real', name:'Demo', namespace:'example', filename:'Demo.js', source:source('Demo'), enabled:true,
  revision:3, valuesRevision:7, values:{ b:true, a:3 }, localDependencies:[] };
const review = entries => reviewBackup({format:'scriptmcp-backup',version:1,scripts:entries},[known],async()=>known);

test('backup comparison ignores object order and never preselects replacements',async()=>{
  const [same] = await review([{source:known.source,values:{a:3,b:true}}]);
  assert.equal(same.kind,'Unchanged');
  const rows = await review([{source:known.source,values:{a:8},enabled:false},{source:source('New')},
    {source:source('Unrelated'),filename:'DEMO.js'},{source:known.source},{source:'invalid'}]);
  assert.deepEqual(rows.map(r=>r.kind),['Changed','New','Conflict','Conflict','Conflict']);
  assert.equal(backupSelection(rows).targets.length,0);
  rows[0].selected = rows[3].selected = true;
  const selected = backupSelection(rows);
  assert.deepEqual(selected.targets,[{id:'real',revision:3,valuesRevision:7}]);
  assert.equal(selected.backup.scripts.length,1);
});

test('review flags moved files, archived entries and shared dependency mismatches',async()=>{
  for(const entry of [{filename:'Renamed.js'},{deleted:true},{localFiles:[{path:'helper.js',sourceHash:'different'}]}]){
    const [row] = await review([{source:known.source,...entry}]);
    assert.equal(row.kind,'Conflict');
  }
  await assert.rejects(reviewBackup({format:'wrong',scripts:[]},[],async()=>null),/supported/);
});
