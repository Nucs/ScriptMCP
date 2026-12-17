/**
 * Host routing for MCP-only browser operations (0.10.0). No retries or extension-selected identity.
 *
 * Besides profile selection and response checks this layer owns what the browser cannot: reading codeFile/argsFile/
 * files from agentscratch (offered to the browser part by part), bundling .mjs codeFile modules, tab claims, the job and
 * watch registries that route follow-up calls to the right profile, and saving screenshots into agentscratch.
 */
import { createHash, randomUUID } from 'node:crypto';
import { dirname, resolve as resolvePath } from 'node:path';
import { BridgeError } from './bridge.mjs';
import { interact } from './interaction.mjs';
import { budgets } from '../extension/lib/common.js';

/** Every host action that reaches a browser profile (extension peers may never call these). */
export const BROWSER_ACTIONS = Object.freeze(['browser.tabs', 'browser.evaluate', 'browser.job', 'browser.navigate', 'browser.activate', 'browser.screenshot', 'browser.network', 'browser.claim', 'browser.interact']);
/** Actions that change a tab and therefore respect claims (screenshot only when it switches tabs, network only to start). */
const CHANGING = new Set(['browser.evaluate', 'browser.navigate', 'browser.activate']);

/**
 * Select connected profiles in connection order; an explicit missing profile never yields empty success.
 * @param {object} host Running daemon with its authenticated profile map.
 * @param {object} selector Validated optional profile/browser filters.
 * @param {string} [selector.profileId] Exact connected profile ID.
 * @param {'chrome'|'firefox'} [selector.browser] Browser identity to narrow the selection.
 * @returns {object[]} Matching authenticated peers without changing their connection order.
 * @throws {BridgeError} PROFILE_NOT_FOUND when an explicitly selected profile is disconnected.
 */
export function selectProfiles(host, { profileId, browser }) {
    const profiles = [...host.profiles.values()].filter(peer => (!profileId || peer.profileId === profileId) && (!browser || peer.browser === browser));
    if (profileId && !profiles.length) throw new BridgeError('PROFILE_NOT_FOUND', 'The selected browser profile is not connected. List profiles and select a current profile.');
    return profiles;
}

/**
 * Exactly one profile for a single-tab action.
 * @param {object} host Daemon. @param {object} params {profileId, browser?}.
 * @param {string} action Browser action (0.10-only actions refuse a 0.9 extension).
 * @returns {object} The peer.
 * @throws {BridgeError} PROFILE_NOT_FOUND, AMBIGUOUS_PROFILE, or UNSUPPORTED for a 0.9 extension that lacks 0.10 tools.
 */
function onePeer(host, params, action) {
    const peers = selectProfiles(host, params);
    if (peers.length !== 1) throw new BridgeError('AMBIGUOUS_PROFILE', 'This profile ID exists in more than one browser. Specify browser as chrome or firefox.');
    if (action !== 'browser.evaluate' && action !== 'browser.tabs' && !peers[0].parts) throw new BridgeError('UNSUPPORTED', `This ${peers[0].browser} profile runs ScriptMCP ${peers[0].version}; ${action.slice(8)} needs 0.10.0 or later.`);
    return peers[0];
}

/**
 * Reject late replies even after Off→On, disconnect or profile replacement.
 * @param {object} host Running daemon and current MCP policy.
 * @param {number} epoch Access generation captured before dispatch.
 * @param {object} [peer] Exact selected peer whose connection must still be current.
 * @returns {void} Returns only while the original request remains authorized.
 * @throws {BridgeError} MCP_DISABLED after a policy change, or DISCONNECTED after shutdown/replacement.
 */
function checkAccess(host, epoch, peer) {
    if (!host.state.config.enabled || host.browserAccessEpoch !== epoch) throw new BridgeError('MCP_DISABLED', 'MCP access changed while this request was pending. Code already dispatched may continue; it was not retried.');
    if (host.closed || peer && host.profiles.get(peer.key) !== peer) throw new BridgeError('DISCONNECTED', 'The selected profile disconnected. Execution was not retried; effects may already have occurred.');
}

/**
 * Make one profile request and bound failures before MCP or HTTP serialization, without retrying.
 * @param {object} host Daemon providing the authenticated profile request transport.
 * @param {object} peer Exact connected browser peer.
 * @param {string} action Allowlisted browser operation.
 * @param {object} payload Validated extension parameters without host-only profile selectors.
 * @param {number} [timeoutMs] Transport deadline; omission uses the daemon's configured default.
 * @returns {Promise<object>} Browser result, still requiring operation-specific validation.
 * @throws {BridgeError} Bounded profile/transport failure; arbitrary native error details are omitted.
 */
async function requestProfile(host, peer, action, payload, timeoutMs) {
    try { return await host.profileRequest(peer, action, payload, timeoutMs); }
    catch (error) {
        const code = typeof error?.code === 'string' ? error.code.slice(0, 80) : 'PROFILE_ERROR';
        const message = typeof error?.message === 'string' ? error.message.slice(0, 2048) : 'The browser profile could not complete the request.';
        // Details can contain unbounded page/native data. The explicit frame result
        // contract is the place for bounded evaluation stacks, not transport errors.
        throw new BridgeError(code, message);
    }
}

/**
 * Bundle a .mjs codeFile with its relative imports (inside agentscratch or the scripts folder only) into code that
 * registers the module's default export with the page runtime.
 * @param {object} host Daemon (scratch path checks). @param {string} path Checked entry path.
 * @returns {Promise<{hash: string, code: string}>} The bundle, keyed by the SHA-256 of its code.
 * @throws {BridgeError} PATH_NOT_ALLOWED for imports outside the folders (also ones a glob import or require would
 * expand), VALIDATION_ERROR for bare imports or build errors.
 */
async function bundleModule(host, path) {
    const { build } = await import('esbuild');
    let result;
    try {
        result = await build({
            entryPoints: [path], bundle: true, write: false, format: 'iife', globalName: '__scriptmcpModule', platform: 'browser', target: 'es2022', charset: 'utf8', logLevel: 'silent', sourcemap: false, tsconfigRaw: {},
            plugins: [{ name: 'scriptmcp-agentscratch', setup(builder) {
                // Each refusal carries its code in `detail` (esbuild passes a plugin message's detail through), so the
                // caller gets PATH_NOT_ALLOWED for an escape, NOT_FOUND for a missing file and VALIDATION_ERROR for a bare
                // import, never a code guessed from words in the message (a bare import used to read as PATH_NOT_ALLOWED).
                builder.onResolve({ filter: /.*/ }, async args => {
                    if (args.kind === 'entry-point') return { path: args.path };
                    if (!/^\.{1,2}\//.test(args.path)) return { errors: [{ text: `Bare imports are not supported, only relative ones (./ or ../) inside agentscratch or the scripts folder: ${args.path}`, detail: 'VALIDATION_ERROR' }] };
                    try { const file = await host.scratch.readable(resolvePath(dirname(args.importer), args.path)); return { path: file.path }; }
                    catch (error) { return { errors: [{ text: `${args.path}: ${error.message}`, detail: typeof error.code === 'string' ? error.code : 'PATH_NOT_ALLOWED' }] }; }
                });
                // onResolve alone is not a boundary: esbuild expands glob-style dynamic imports and requires
                // (import(`../../${name}.json`)) itself and loads every matching file without asking onResolve. Measured
                // 2026-12-17: such a module bundled the home's config.json (the bearer token) into page code. So every
                // file esbuild loads must pass the same check; returning undefined lets the default loader read it.
                builder.onLoad({ filter: /.*/ }, async args => {
                    try { await host.scratch.readable(args.path); return undefined; }
                    catch (error) { return { errors: [{ text: `Files outside agentscratch and the scripts folder cannot be bundled (${error.message})`, detail: 'PATH_NOT_ALLOWED' }] }; }
                });
            } }]
        });
    } catch (error) {
        const items = Array.isArray(error?.errors) ? error.errors : [];
        const text = items.map(item => item.text).join('; ') || String(error?.message || error);
        // The most serious code wins: an escape attempt is reported as such even next to other build errors.
        const codes = items.map(item => item.detail).filter(code => typeof code === 'string');
        const code = ['PATH_NOT_ALLOWED', 'NOT_FOUND', 'BUDGET_EXCEEDED', 'VALIDATION_ERROR'].find(item => codes.includes(item)) || 'VALIDATION_ERROR';
        throw new BridgeError(code, 'codeFile module: ' + text.slice(0, 1000));
    }
    const bundle = result.outputFiles[0].text;
    const hash = createHash('sha256').update(bundle).digest('hex');
    // The bundle's var is wrapped in a function, so nothing leaks onto the page's global object. The code runs inside the
    // extension's runtimeCall, which binds the page runtime as R: naming R instead of a versioned global key (0.10.0 named
    // runtime.1) keeps bundles working with any runtime version, so the host and the extension can update separately.
    const code = `(() => { ${bundle}\n const fn = __scriptmcpModule && __scriptmcpModule.default; R.defineModule(${JSON.stringify(hash)}, fn); })();`;
    return { hash, code };
}

/**
 * Resolve evaluate's file inputs into what the extension needs: code text or a module bundle, and part-by-part file
 * transfers the extension pulls from the host.
 * @param {object} host Daemon. @param {object} peer Target profile. @param {object} payload evaluate parameters.
 * @returns {Promise<{payload: object, bytes: number}>} Extension parameters and the total file bytes it will pull.
 * @throws {BridgeError} PATH_NOT_ALLOWED, NOT_FOUND, BUDGET_EXCEEDED, VALIDATION_ERROR.
 */
async function evaluateInputs(host, peer, payload) {
    const next = { ...payload }; let bytes = 0;
    if (next.codeFile !== undefined) {
        const file = await host.scratch.readable(next.codeFile);
        if (/\.mjs$/i.test(file.path)) next.module = await bundleModule(host, file.path);
        else next.code = await host.scratch.readText(next.codeFile, 'fileBytes', 'codeFile');
        delete next.codeFile;
    }
    if (next.argsFile !== undefined) {
        const file = await host.scratch.describe(next.argsFile);
        next.argsFile = { ...host.offerFile(peer, file), size: file.size }; bytes += file.size;
    }
    if (next.files !== undefined) {
        const list = [];
        for (const [name, path] of Object.entries(next.files)) {
            const file = await host.scratch.describe(path);
            list.push({ name, ...host.offerFile(peer, file), size: file.size, type: file.type, sha256: file.sha256, fileName: file.path.split(/[\\/]/).pop() });
            bytes += file.size;
        }
        if (bytes > budgets().fileBytes * 4) throw new BridgeError('BUDGET_EXCEEDED', 'The files of one call exceed four times the file budget (config.json budgets.fileBytes).');
        next.files = list;
    }
    return { payload: next, bytes };
}

/**
 * Prune the host's job/watch registries.
 * @param {Map} map Registry with createdAt/touched times. @param {number} maxAgeMs Age limit.
 * @returns {void}
 */
function prune(map, maxAgeMs) { const now = Date.now(); for (const [id, value] of map) if (now - (value.touched || value.createdAt) > maxAgeMs) map.delete(id); }

/**
 * Find the connected profile that still holds a job or a request watch the host has no record of. The host keeps its
 * id -> profile table in memory only, while a job lives on in its page (and the extension's storage.session) and a
 * watch in the extension: after a host restart (every update) both were unreachable until 2026-12-17, so an update
 * cut every running agent job off. Each 0.10 profile gets one probe that does not wait and changes nothing; the
 * profile that knows the id answers, the others answer JOB_NOT_FOUND / WATCH_NOT_FOUND.
 * @param {object} host Daemon (profiles). @param {string} action browser.job or browser.network.
 * @param {object} probe Read-only parameters for that action ({jobId, waitMs: 0} or {action: 'read', watchId, waitMs: 0, max: 1}).
 * @returns {Promise<{peer: object, result: object}|null>} The profile that knows the id and its answer, or null.
 * @throws {never} Probe failures count as "not here".
 */
async function rediscover(host, action, probe) {
    const peers = [...host.profiles.values()].filter(peer => peer.parts);
    const answers = await Promise.all(peers.map(peer => requestProfile(host, peer, action, probe, 15000).then(result => ({ peer, result }), () => null)));
    return answers.find(answer => answer && answer.result && typeof answer.result === 'object') || null;
}

/**
 * Dispatch validated browser parameters once, preserving profile identity and bounded partial results.
 * @param {object} host Running daemon with current MCP policy, peers, claims, scratch and registries.
 * @param {string} action One of BROWSER_ACTIONS, already authorized by the MCP-only dispatcher.
 * @param {object} params Parameters accepted by the tool schema, including profile selectors.
 * @param {object} [caller] Calling client {id, label} (claims, job and watch ownership).
 * @returns {Promise<object>} The action's attested result.
 * @throws {BridgeError} Missing/ambiguous profile, TAB_CLAIMED, changed authorization, disconnection, invalid response,
 * path/budget refusal or transport failure. Already dispatched page code is not cancelled.
 */
export async function browserRequest(host, action, params, caller = { id: 'anonymous', label: 'an unnamed client' }) {
    const epoch = host.browserAccessEpoch;
    host.jobs ||= new Map(); host.watches ||= new Map();
    prune(host.jobs, 24 * 60 * 60 * 1000); prune(host.watches, 60 * 60 * 1000);
    checkAccess(host, epoch);
    if (action === 'browser.tabs') return tabsRequest(host, epoch, params, caller);
    if (action === 'browser.job') {
        let job = host.jobs.get(params.jobId);
        if (!job) {
            // Unknown here (typically: the host restarted while the job ran). The profile that runs it can say so.
            const found = await rediscover(host, action, { jobId: params.jobId, waitMs: 0 });
            if (!found) throw new BridgeError('JOB_NOT_FOUND', 'No such job: it finished and was read more than a minute ago, or it never existed.');
            checkAccess(host, epoch, found.peer);
            job = { peerKey: found.peer.key, owner: caller.id, tabId: found.result.tabId, createdAt: Date.now() };
            host.jobs.set(params.jobId, job);
        }
        const peer = host.profiles.get(job.peerKey);
        if (!peer) throw new BridgeError('DISCONNECTED', 'The browser profile running this job disconnected.');
        if (params.cancel) host.claims.check(caller, peer.key, job.tabId, params.force);
        const { force, ...payload } = params;
        const result = await requestProfile(host, peer, action, payload, (payload.waitMs ?? 10000) + 30000);
        checkAccess(host, epoch, peer);
        job.touched = Date.now();
        if (result?.state !== 'running') setTimeout(() => host.jobs.delete(params.jobId), 60000).unref?.();
        return { ...result, profileId: peer.profileId, browser: peer.browser };
    }
    if (action === 'browser.claim') {
        const peer = onePeer(host, params, action);
        const view = await requestProfile(host, peer, 'browser.tabs', { tabId: params.tabId, limit: 1 }, 15000);
        if (!view?.tabs?.length) throw new BridgeError('TAB_NOT_FOUND', 'No such tab in this profile.');
        if (params.release) return { ok: true, ...host.claims.release(caller, peer.key, params.tabId, params.force), tabId: params.tabId, profileId: peer.profileId, browser: peer.browser };
        const claim = host.claims.claim(caller, peer.key, params.tabId, { label: params.label, ttlMinutes: params.ttlMinutes, force: params.force });
        return { ok: true, claim: { ...claim, title: view.tabs[0].title, url: view.tabs[0].url }, profileId: peer.profileId, browser: peer.browser };
    }
    if (action === 'browser.network' && params.action !== 'start') {
        if (params.action === 'list') {
            const peer = onePeer(host, params, action);
            const result = await requestProfile(host, peer, action, { action: 'list' }, 15000);
            return { ...result, profileId: peer.profileId, browser: peer.browser };
        }
        let watch = host.watches.get(params.watchId);
        if (!watch) {
            // As for jobs: after a host restart the extension still runs the watch; find it there.
            const found = await rediscover(host, action, { action: 'read', watchId: params.watchId, waitMs: 0, max: 1 });
            if (!found) throw new BridgeError('WATCH_NOT_FOUND', 'No such watch: it was stopped or expired.');
            checkAccess(host, epoch, found.peer);
            watch = { peerKey: found.peer.key, owner: caller.id, tabId: found.result.tabId, createdAt: Date.now() };
            host.watches.set(params.watchId, watch);
        }
        const peer = host.profiles.get(watch.peerKey);
        if (!peer) throw new BridgeError('DISCONNECTED', 'The browser profile of this watch disconnected.');
        const { profileId, browser, force, ...payload } = params;
        const result = await requestProfile(host, peer, action, payload, (payload.waitMs ?? 0) + 30000);
        checkAccess(host, epoch, peer);
        watch.touched = Date.now();
        if (params.action === 'stop') host.watches.delete(params.watchId);
        return { ...result, profileId: peer.profileId, browser: peer.browser };
    }

    const peer = onePeer(host, params, action);
    if (action === 'browser.interact') {
        const check = () => {
            checkAccess(host, epoch, peer);
            host.claims.check(caller, peer.key, params.tabId, params.force);
        };
        return interact({ host, peer, caller, check, request: (method, data) => requestProfile(host, peer, method, data, 20000) }, params);
    }
    const { profileId, browser, force, ...payload } = params;
    if (CHANGING.has(action) || action === 'browser.screenshot' && payload.activate || action === 'browser.network' && payload.action === 'start') host.claims.check(caller, peer.key, payload.tabId, force);

    if (action === 'browser.evaluate') {
        const waitMs = payload.waitMs ?? payload.timeoutMs ?? 10000;
        if (!peer.parts) return legacyEvaluate(host, epoch, peer, payload);
        const { payload: extension, bytes } = await evaluateInputs(host, peer, { ...payload, jobId: 'j-' + randomUUID().replaceAll('-', '').slice(0, 16) });
        // Inputs are staged before the body starts, so the deadline covers waitMs plus transfer time at >= 20 MB/s.
        const result = await requestProfile(host, peer, action, extension, waitMs + 30000 + Math.ceil(bytes / (20 * 1024 * 1024)) * 1000);
        checkAccess(host, epoch, peer);
        if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.ok !== 'boolean' || !Array.isArray(result.results) || result.results.length > 32 || result.tabId !== payload.tabId)
            throw new BridgeError('INVALID_PROFILE_RESPONSE', 'Profile returned an invalid evaluation response.');
        if (typeof result.jobId === 'string') {
            // Every answer names its jobId, so every job is routable: one that already finished stays readable (a
            // re-read after a lost answer) as long as its page keeps it, two minutes. Registering only running jobs made
            // a read of a just-finished one answer JOB_NOT_FOUND, depending on timing (2026-12-17, 20 parallel jobs).
            host.jobs.set(result.jobId, { peerKey: peer.key, owner: caller.id, tabId: payload.tabId, createdAt: Date.now() });
            if (result.state !== 'running') setTimeout(() => host.jobs.delete(result.jobId), 120000).unref?.();
        }
        return { ...result, profileId: peer.profileId, browser: peer.browser };
    }
    if (action === 'browser.navigate') {
        const result = await requestProfile(host, peer, action, payload, (payload.timeoutMs ?? 15000) + 15000);
        checkAccess(host, epoch, peer);
        return { ...result, tabId: payload.tabId, profileId: peer.profileId, browser: peer.browser };
    }
    if (action === 'browser.activate') {
        const result = await requestProfile(host, peer, action, payload, 15000);
        checkAccess(host, epoch, peer);
        return { ...result, profileId: peer.profileId, browser: peer.browser };
    }
    if (action === 'browser.screenshot') {
        const result = await requestProfile(host, peer, action, payload, 60000);
        checkAccess(host, epoch, peer);
        if (!result?.ok || typeof result.data !== 'string' || typeof result.preview?.data !== 'string') throw new BridgeError('INVALID_PROFILE_RESPONSE', 'Profile returned an invalid screenshot.');
        const bytes = Buffer.from(result.data, 'base64');
        const written = await host.scratch.write(host.scratch.newPath('shots', `${peer.browser}-${payload.tabId}`, result.format === 'jpeg' ? 'jpg' : 'png'), bytes);
        const { data, ...rest } = result;
        return { ...rest, file: written.path, bytes: written.bytes, sha256: written.sha256, tabId: payload.tabId, profileId: peer.profileId, browser: peer.browser };
    }
    // browser.network start
    const result = await requestProfile(host, peer, action, payload, 15000);
    checkAccess(host, epoch, peer);
    if (result?.watchId) host.watches.set(result.watchId, { peerKey: peer.key, owner: caller.id, tabId: payload.tabId, createdAt: Date.now() });
    return { ...result, profileId: peer.profileId, browser: peer.browser };
}

/**
 * Evaluate on a 0.9 extension: the 0.9 wire
 * format, its 20 s wait and 256 KiB limits. A plain .js codeFile still works; 0.10-only inputs are refused clearly.
 * @param {object} host Daemon. @param {number} epoch Access epoch. @param {object} peer 0.9 peer. @param {object} payload evaluate parameters.
 * @returns {Promise<object>} The 0.9 evaluation reply with attested profile identity.
 * @throws {BridgeError} UNSUPPORTED for files, argsFile, .mjs modules or waits over 20 s; transport failures as usual.
 */
async function legacyEvaluate(host, epoch, peer, payload) {
    const unsupported = ['files', 'argsFile'].find(key => payload[key] !== undefined);
    const waitMs = payload.waitMs ?? payload.timeoutMs ?? 10000;
    if (unsupported || waitMs > 20000 || /\.mjs$/i.test(payload.codeFile || '')) throw new BridgeError('UNSUPPORTED', `This ${peer.browser} profile runs ScriptMCP ${peer.version}; ${unsupported || (waitMs > 20000 ? 'waitMs over 20000' : 'a .mjs codeFile')} needs 0.10.0 or later in that browser.`);
    const { waitMs: _wait, codeFile, ...rest } = payload;
    const legacy = { ...rest, ...(codeFile !== undefined ? { code: await host.scratch.readText(codeFile, 'fileBytes', 'codeFile') } : {}), timeoutMs: waitMs };
    const result = await requestProfile(host, peer, 'browser.evaluate', legacy, waitMs + 1500);
    checkAccess(host, epoch, peer);
    if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.ok !== 'boolean' || !Array.isArray(result.results) || result.results.length > 32 || result.tabId !== payload.tabId)
        throw new BridgeError('INVALID_PROFILE_RESPONSE', 'Profile returned an invalid evaluation response.');
    // A 0.9 extension promised to honor maxResultBytes; a reply far beyond it means a misbehaving profile.
    if (Buffer.byteLength(JSON.stringify(result)) > (payload.maxResultBytes ?? 262144) + 65536) throw new BridgeError('RESULT_TOO_LARGE', 'Profile evaluation response exceeds the requested result budget.');
    return { ...result, profileId: peer.profileId, browser: peer.browser };
}

/**
 * Tab inventories of every selected profile, each tab marked with its claim.
 * @param {object} host Daemon. @param {number} epoch Access epoch. @param {object} params Tool parameters. @param {object} caller Viewer.
 * @returns {Promise<object>} {ok, profiles:[{profileId, browser, tabs, total, offset, nextOffset} | {error}]}.
 * @throws {BridgeError} PROFILE_NOT_FOUND or MCP_DISABLED.
 */
async function tabsRequest(host, epoch, params, caller) {
    const peers = selectProfiles(host, params).sort((a, b) => a.browser.localeCompare(b.browser) || a.profileId.localeCompare(b.profileId));
    const { profileId, browser, ...payload } = params;
    const profiles = await Promise.all(peers.map(async peer => {
        try {
            const result = await requestProfile(host, peer, 'browser.tabs', payload);
            checkAccess(host, epoch, peer);
            if (!result || !Array.isArray(result.tabs) || result.tabs.length > (payload.limit ?? 100) || !Number.isSafeInteger(result.total) || result.total < result.tabs.length ||
                result.offset !== (payload.offset ?? 0) || result.nextOffset !== (result.offset + result.tabs.length < result.total ? result.offset + result.tabs.length : null) ||
                result.nextOffset !== null && result.tabs.length === 0)
                throw new BridgeError('INVALID_PROFILE_RESPONSE', 'Profile returned an invalid tab inventory.');
            const claims = new Map(host.claims.forProfile(peer.key, caller).map(claim => [claim.tabId, claim]));
            const tabs = result.tabs.map(tab => claims.has(tab.tabId) ? { ...tab, claim: claims.get(tab.tabId) } : tab);
            return { ...result, tabs, profileId: peer.profileId, browser: peer.browser };
        } catch (error) {
            return { profileId: peer.profileId, browser: peer.browser, error: { code: error.code || 'PROFILE_ERROR', message: error.code ? error.message : 'Profile could not return its tab inventory.' } };
        }
    }));
    checkAccess(host, epoch);
    return { ok: profiles.every(item => !item.error), profiles };
}

/**
 * Capability metadata for scriptmcp_status, versioned independently from the transport protocol.
 * @param {object} current Active budgets.
 * @returns {object} Tools, worlds, limits and semantics of the browser API.
 */
export function browserApiStatus(current) {
    return Object.freeze({ version: 3, tools: ['scriptmcp_tabs', 'scriptmcp_evaluate', 'scriptmcp_job', 'scriptmcp_navigate', 'scriptmcp_activate', 'scriptmcp_claim', 'scriptmcp_screenshot', 'scriptmcp_network', 'scriptmcp_interact'],
        interactions: { native: process.platform === 'win32' && process.arch === 'x64', foregroundOnly: true, document: 'top',
            verification: true, nativeDriver: 'win32', domActions: ['inspect', 'focus', 'click', 'type'] },
        codeFormat: 'async-function-body', modules: 'codeFile .mjs (default export (args, {sm, job, files}))', worlds: ['MAIN', 'USER_SCRIPT'], defaultWorld: 'MAIN', maxFrames: 32,
        defaultWaitMs: 10000, maxWaitMs: 300000, jobs: 'automatic', toolkit: 'sm', sizeless: true, maxFileBytes: current.fileBytes, maxStagedPageBytes: current.stagedPageBytes,
        inlineResultBytes: current.inlineResultBytes, timeoutCancelsExecution: false, retries: false, pagination: 'per-profile', minExtensionVersion: '0.10.0', agentScratchOnly: true });
}
