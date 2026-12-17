/** Join saved metadata to the current top document only. A tab id survives a reload, so a tab's last
 * completion alone cannot say whether the saved code ran here. Missing evidence is not a failed run.
 * @param {object} script Saved metadata. @param {object[]} receipts Newest first.
 * @param {number} tabId Selected tab. @param {string|null} documentId Current top document, when known.
 * @returns {{text:string, tone:string}} Plain text plus an optional warning class for the popup.
 */
export function tabExecution(script, receipts, tabId, documentId) {
  if (!script.enabled) return { text: 'Disabled for future page loads', tone: '' };
  const run = documentId && receipts.find(r => r.scriptId === script.id && r.tabId === tabId &&
    r.frameId === 0 && r.documentId === documentId);
  if (!run || !Number.isSafeInteger(run.revision) || !run.sourceHash) {
    return { text: 'No verified version for this page yet', tone: '' };
  }
  const origin = run.trust === 'page-observed' ? ' · page-observed' : '';
  const page = run.scriptVersion ? 'v' + run.scriptVersion + ' (r' + run.revision + ')' : 'r' + run.revision;
  const saved = script.version ? 'v' + script.version + ' (r' + script.revision + ')' : 'r' + script.revision;
  if (run.revision !== script.revision || run.sourceHash !== script.sourceHash) {
    return { text: 'Reload needed · Page ' + page + ' · Saved ' + saved +
      (run.state === 'failed' ? ' · Initialization failed' : '') + origin, tone: 'is-stale' };
  }
  return { text: page + ' · Initialization ' + run.state + origin, tone: run.state === 'failed' ? 'is-failed' : '' };
}
