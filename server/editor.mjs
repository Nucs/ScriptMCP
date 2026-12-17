/** Launch the locally installed stable VS Code editor for a library-owned source file. */
import { spawn } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve, win32 } from 'node:path';
import { fault, requireValid } from '../extension/lib/common.js';

/** Read a case-insensitive Windows environment variable. @param {object} env Host environment. @param {string} name Name. @returns {string} Value or empty string. */
function variable(env, name) {
  const key = Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase());
  return typeof env[key] === 'string' ? env[key] : '';
}

/** Resolve an installed stable Windows binary without executing PATH wrappers or searching the working directory.
 * @param {object} [options] Trusted host/test environment, never request arguments.
 * @param {object} [options.env] Host environment.
 * @param {string} [options.platform] Host platform.
 * @returns {Promise<string>} Absolute Code.exe path.
 * @throws {Error} EDITOR_UNAVAILABLE if no stable installation can be verified.
 */
export async function resolveVSCode({ env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') throw fault('EDITOR_UNAVAILABLE', 'Opening VS Code is currently supported by the Windows ScriptMCP host only.');
  const roots = [], add = value => {
    if (value && !value.includes('\0') && /^[a-z]:[/\\]/i.test(value)) roots.push(win32.normalize(value));
  };
  for (const [name, suffix] of [
    ['LOCALAPPDATA', 'Programs\\Microsoft VS Code'],
    ['ProgramFiles', 'Microsoft VS Code'],
    ['ProgramFiles(x86)', 'Microsoft VS Code']
  ]) {
    const base = variable(env, name);
    if (base && /^[a-z]:[/\\]/i.test(base)) add(win32.join(base, suffix));
  }
  for (const part of variable(env, 'PATH').split(';')) {
    const directory = part.trim().replace(/^"(.*)"$/, '$1');
    // Only absolute local directories qualify. Empty/relative PATH entries never search cwd.
    if (!directory || !/^[a-z]:[/\\]/i.test(directory)) continue;
    add(directory);
    if (win32.basename(directory).toLowerCase() === 'bin') add(win32.dirname(directory));
  }
  const seen = new Set();
  for (const root of roots) {
    const key = root.toLowerCase(); if (seen.has(key)) continue; seen.add(key);
    const executable = win32.join(root, 'Code.exe');
    try {
      if (!(await lstat(executable)).isFile()) continue;
      const product = JSON.parse(await readFile(win32.join(root, 'resources', 'app', 'product.json'), 'utf8'));
      if (product.quality === 'stable' && product.applicationName === 'code') return executable;
    } catch { /* Missing, inaccessible or unrecognized candidates are not executable choices. */ }
  }
  throw fault('EDITOR_UNAVAILABLE', 'Stable Visual Studio Code was not found. Install it in its standard Windows location or add its installation bin folder to PATH, then restart the ScriptMCP host.');
}

/** Ask the OS to launch VS Code for one saved script. The caller must first enforce library ownership.
 * Success means the native process was spawned; it does not claim the editor displayed the file.
 * @param {{filePath:string}} request Existing absolute script path supplied by the host library.
 * @param {object} [dependencies] JS-only test seams; never populated from a browser/MCP request.
 * @param {Function} [dependencies.resolveExecutable] Stable installation resolver.
 * @param {Function} [dependencies.spawnProcess] Node child-process spawn.
 * @param {object} [dependencies.env] Host environment.
 * @returns {Promise<{launched:true,editor:string,filePath:string}>} Accepted native launch.
 * @throws {Error} VALIDATION_ERROR, EDITOR_UNAVAILABLE or EDITOR_LAUNCH_FAILED.
 */
export async function openInVSCode(request, { resolveExecutable = resolveVSCode, spawnProcess = spawn, env = process.env } = {}) {
  requireValid(request && typeof request === 'object' && !Array.isArray(request) && Object.keys(request).every(key => key === 'filePath'), 'Only a saved script file path may be opened.');
  const { filePath } = request;
  requireValid(typeof filePath === 'string' && !filePath.includes('\0') && isAbsolute(filePath) && /\.js$/i.test(filePath), 'Opening VS Code requires an absolute saved JavaScript file path.');
  const path = resolve(filePath), file = await lstat(path).catch(() => null);
  requireValid(file?.isFile() && !file.isSymbolicLink(), 'The saved script must exist as a regular file before opening VS Code.');
  const executable = await resolveExecutable();
  requireValid(typeof executable === 'string' && isAbsolute(executable) && !executable.includes('\0'), 'The installed VS Code executable could not be resolved.');
  // Electron inherited from another desktop app must start as an editor, not as a Node host.
  const childEnvironment = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(ELECTRON_RUN_AS_NODE|VSCODE_DEV)$/i.test(key)));
  return new Promise((ok, bad) => {
    let settled = false;
    const fail = error => {
      if (settled) return; settled = true;
      bad(fault('EDITOR_LAUNCH_FAILED', error?.code === 'ENOENT' ? 'The installed VS Code executable is no longer available.' : 'Windows could not launch Visual Studio Code.'));
    };
    try {
      const child = spawnProcess(executable, ['--reuse-window', '--', path], {
        shell: false, windowsHide: true, detached: true, stdio: 'ignore', cwd: dirname(executable), env: childEnvironment
      });
      child.once('error', fail);
      child.once('spawn', () => {
        if (settled) return;
        child.unref(); settled = true;
        ok({ launched: true, editor: 'Visual Studio Code', filePath: path });
      });
    } catch (error) { fail(error); }
  });
}
