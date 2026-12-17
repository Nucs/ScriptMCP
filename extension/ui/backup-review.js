/** Compare untrusted backup entries with the current library. No writes or dependency fetches during review. */
import { parseMetadata } from '../lib/metadata.js';
import { MAX_SCRIPTS, stableJSON } from '../lib/store.js';
import { valueObject } from '../lib/common.js';

const identity = s => JSON.stringify([s.namespace, s.name]);
const pathKey = s => s.replaceAll('\\','/').toLowerCase();

/** @param {object} backup Parsed file. @param {object[]} library Includes Trash.
 * @param {Function} read Read one full current record from the replica.
 * @returns {Promise<object[]>} Rows with independently captured revisions, never IDs supplied by the file.
 */
export async function reviewBackup(backup, library, read) {
  if (backup?.format !== 'scriptmcp-backup' || backup.version !== 1 || !Array.isArray(backup.scripts) ||
      backup.scripts.length > MAX_SCRIPTS) throw new Error('Choose a supported ScriptMCP backup with up to ' + MAX_SCRIPTS + ' scripts.');
  const records = new Map(library.map(s => [identity(s), s]));
  const paths = new Map(library.filter(s => s.filename).map(s => [pathKey(s.filename), s]));
  const rows = [], seen = new Set();
  for (const [index, entry] of backup.scripts.entries()) {
    let name = 'Entry ' + (index + 1);
    try {
      const meta = parseMetadata(entry.source);
      name = meta.name;
      const key = identity(meta);
      if (seen.has(key)) throw new Error('Repeated script in this backup.');
      seen.add(key);
      if (entry.deleted) throw new Error('Archived copy. Recover this script from Trash separately.');
      if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') throw new Error('Invalid enabled state.');
      const values = valueObject(entry.values ?? {});
      const match = records.get(key);
      if (entry.filename !== undefined) {
        if (typeof entry.filename !== 'string' || !entry.filename) throw new Error('Invalid filename.');
        const conflict = paths.get(pathKey(entry.filename));
        if (conflict && conflict.id !== match?.id) throw new Error('Filename belongs to another script. Rename that file first.');
        if (match && match.filename !== entry.filename) throw new Error('Current file is ' + match.filename + '. Resolve the filename difference first.');
      }
      const row = { name, entry, target:null, selected:false, kind:'New', detail:entry.enabled === false ? 'Disabled' : 'Enabled' };
      if (match) {
        const current = await read(match.id);
        if (identity(current) !== key || current.revision !== match.revision) throw new Error('Library changed. Reopen the backup.');
        const files = (entry.localFiles ?? []).map(({path,sourceHash}) => ({path,sourceHash}));
        if (stableJSON(files) !== stableJSON(current.localDependencies || [])) {
          throw new Error('Local dependencies differ. Check the shared files before restoring.');
        }
        const changes = [];
        if (current.deletedAt) changes.push('Return from Trash');
        if (current.source !== entry.source) changes.push('Replace source');
        if (current.enabled !== (entry.enabled ?? true)) changes.push(entry.enabled === false ? 'Disable script' : 'Enable script');
        if (stableJSON(values) !== stableJSON(current.values)) changes.push('Replace stored values');
        row.target = { id:current.id, revision:current.revision, valuesRevision:current.valuesRevision };
        row.kind = changes.length ? 'Changed' : 'Unchanged';
        row.detail = changes.length ? changes.join(' · ') : 'Already in your library';
        row.savedSource = current.source;
        row.savedValues = current.values;
      }
      rows.push(row);
    } catch (error) {
      rows.push({ name, kind:'Conflict', detail:error.message, selected:false });
    }
  }
  return rows;
}

/** Build the write request from explicit choices. Originals stay immutable and preview-only rows stay out.
 * @param {object[]} rows Reviewed entries. @returns {object} Versioned backup subset and aligned guards.
 */
export function backupSelection(rows) {
  const chosen = rows.filter(row => row.selected && ['New','Changed'].includes(row.kind));
  return { backup:{format:'scriptmcp-backup',version:1,scripts:chosen.map(row => row.entry)}, targets:chosen.map(row => row.target) };
}
