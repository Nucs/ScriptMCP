/** Refresh the installed AGENTS.md from this package; honors SCRIPTMCP_HOME without starting the host. */
import { hostHome } from '../server/config.mjs';
import { installWorkspaceInstructions } from '../server/workspace-instructions.mjs';
import { isEntryPoint } from '../server/entry-point.mjs';

/** Synchronize exact packaged guidance through the shared cross-process installer.
 * @param {object} [env] Host environment; an explicit private SCRIPTMCP_HOME isolates tests.
 * @returns {Promise<object>} Installed path, sourceHash, updated flag and optional backup path.
 * @throws {Error} Invalid guidance, unsafe paths, concurrent edits or filesystem failure.
 */
export async function syncInstructions(env = process.env) {
  return installWorkspaceInstructions(hostHome(env));
}

// Real paths on both sides (case-insensitive on Windows, as before): `npm run sync:instructions` started from a
// linked checkout folder passes a linked argv[1], and a plain comparison would skip the synchronization yet exit 0.
if (isEntryPoint(import.meta.url)) {
  const main = async () => {
    if (process.argv.length !== 2) throw new Error('Usage: node scripts/sync-instructions.mjs (no arguments; SCRIPTMCP_HOME selects the host home).');
    return syncInstructions();
  };
  main().then(result => console.log(JSON.stringify(result)), error => {
    console.error(`ScriptMCP instructions synchronization failed: ${error.message}`);
    process.exitCode = 1;
  });
}
