/** On-demand, one-action Windows driver. The Node host authorizes each step over a private pipe.
 * Only validated client commands select keys and gestures. Page output supplies bounded geometry alone.
 */
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { BridgeError } from './bridge.mjs';

const drivers = new WeakMap();
const keys = Object.freeze({ Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Space: 32, PageUp: 33, PageDown: 34,
    End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46 });

/** Only editing shortcuts and page keys. No arbitrary desktop hotkeys.
 * @param {string} key Key or chord. @returns {object|null} Driver key data, null for a disallowed key.
 */
export function keyCommand(key) {
    if (typeof key !== 'string') return null;
    const m = /^(Ctrl\+)?(Shift\+)?([A-Za-z0-9]+)$/.exec(key);
    if (!m) return null;
    const [, ctrl, shift, name] = m;
    if (ctrl && (!/^(a|z|y|ArrowLeft|ArrowRight|Home|End|Delete|Backspace)$/i.test(name) || shift)) return null;
    if (shift && ['Escape', 'Delete', 'Backspace'].includes(name)) return null;
    const vk = Object.hasOwn(keys, name) ? keys[name] : /^[a-z0-9]$/i.test(name) ? name.toUpperCase().charCodeAt(0) : 0;
    return vk ? { Key: vk, Ctrl: !!ctrl, Shift: !!shift } : null;
}

/** Build exactly the checked-in C# in a new host-private directory. No binaries are loaded from page or scratch paths.
 * @param {object} host Daemon. @returns {Promise<{directory:string,exe:string}>} Helper paths. @throws {BridgeError} Missing compiler.
 */
async function compile(host) {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw new BridgeError('UNSUPPORTED','Native input needs 64-bit Windows.');
    const fx = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
    const base = join(host.state.home, 'input-driver');
    await mkdir(base, { recursive: true });
    const directory = await mkdtemp(join(base, 'run-')), exe = join(directory, 'ScriptMCP-Input.exe');
    try {
        await promisify(execFile)(join(fx, 'csc.exe'), ['/nologo', '/platform:x64', '/target:exe', '/out:' + exe,
            ...['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase'].map(n => '/reference:' + join(fx, 'WPF', n + '.dll')),
            '/reference:' + join(fx, 'System.Web.Extensions.dll'), join(import.meta.dirname, 'NativeInput.cs')],
        { cwd: directory, windowsHide: true, timeout: 25000 });
        return { directory, exe };
    } catch {
        await rm(directory, { recursive: true, force: true }).catch(() => {});
        throw new BridgeError('NATIVE_UNAVAILABLE','Cannot build the Windows input helper. Check .NET Framework 4.x and UI Automation.');
    }
}

/** @param {object} host Daemon. @returns {Promise<string>} Session helper path. A failed build may be retried. */
export async function nativeDriver(host) {
    if (!drivers.has(host)) drivers.set(host, compile(host).catch(error => { drivers.delete(host); throw error; }));
    return (await drivers.get(host)).exe;
}

/** @param {object} host Daemon. @returns {Promise<void>} Remove only the temporary build made by this host. */
export async function closeNativeDriver(host) {
    const driver = await drivers.get(host)?.catch(() => null);
    drivers.delete(host);
    if (driver) await rm(driver.directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }).catch(() => {});
}

/** @param {object} p Trusted tool arguments. @param {string} browser Verified profile type.
 * @param {string} marker Host nonce. @param {object} box Untrusted page geometry. @returns {object} Constrained Windows action.
 * @throws {BridgeError} Invalid points, key or gesture.
 */
export function makeCommand(p, browser, marker, box) {
    const { width, height, x, y, x2=x, y2=y } = box || {};
    if (![width,height,x,y,x2,y2].every(Number.isFinite) || width < 1 || height < 1 || width > 65536 || height > 65536 ||
        Math.min(x,x2,y,y2) < 0 || Math.max(x,x2) >= width || Math.max(y,y2) >= height) {
        throw new BridgeError('INVALID_POINT','The interaction must stay in the current document viewport.');
    }
    const key = p.action === 'key' ? keyCommand(p.key) : {};
    if (!key) throw new BridgeError('INVALID_PARAMS','Unsupported key or chord.');
    return { Marker:marker, Browser:browser, Action:p.action, Text:p.action==='type' ? p.text : '', ...key,
        Width:width, Height:height, X:x, Y:y, X2:p.action==='pinch' ? p.radius ?? 35 : x2, Y2:y2,
        Duration:p.durationMs ?? (p.action==='longPress' ? 700 : 350), Scale:p.scale ?? 1.8,
        Horizontal:p.axis==='x', Ticks:p.ticks ?? 3 };
}

/**
 * Run a single bounded action. The helper waits before sending anything and again after a mouse move.
 * Never replay on a timeout. Input text stays off command lines, stderr and diagnostic messages.
 * @param {string} exe Private compiler output. @param {object} command Validated action.
 * @param {Function} confirm Revalidate access and the exact target. @returns {Promise<object>} Dispatch state.
 */
export async function sendNative(exe, command, confirm, signal) {
    if (signal?.aborted) return {ok:false,reason:'INPUT_STOPPED',sent:false};
    const child = spawn(exe, [], { windowsHide: true, stdio: ['pipe','pipe','ignore'] });
    let failure, sent = false;
    const timeout = setTimeout(() => { failure='NATIVE_TIMEOUT'; child.kill(); }, 30000);
    child.on('error', () => { failure='NATIVE_UNAVAILABLE'; });
    child.stdin.on('error', () => {});
    const ended = new Promise(resolve => child.once('close', resolve));
    const lines = createInterface({input:child.stdout});
    const stop = () => { failure='INPUT_STOPPED'; child.stdin.write('stop\n'); };
    signal?.addEventListener('abort', stop, {once:true});
    try {
        child.stdin.write(JSON.stringify(command)+'\n');
        for await (const line of lines) {
            const answer = JSON.parse(line.replace(/^\uFEFF/,''));
            if (answer.stage) {
                const guard = await confirm(answer.stage);
                if (signal?.aborted) return {ok:false,reason:'INPUT_STOPPED',sent};
                if (!guard.ok) return {ok:false,reason:guard.reason,sent};
                sent = true;
                child.stdin.write('continue\n');
            } else return answer;
        }
        return {ok:false,reason:failure || 'NATIVE_STOPPED',sent};
    } finally {
        signal?.removeEventListener('abort', stop);
        lines.close(); child.stdin.end();
        await ended;
        clearTimeout(timeout);
    }
}
