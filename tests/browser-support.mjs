/**
 * Runs real Chrome extension tests in a hidden, isolated browser.
 * Chrome is launched with a unique profile, CDP pipes and extension debugging;
 * the owner's browser/profile is never attached. Node 22, no browser library.
 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';

/** Wait without blocking Node. @param {number} ms Milliseconds. @returns {Promise<void>} Delay completion. */
export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Poll an async predicate with a finite deadline.
 * @param {Function} read Produces the observed value; transient errors are retried.
 * @param {Function} accept Tests that value.
 * @param {number} [timeout=5000] Maximum milliseconds.
 * @param {string} [label='condition'] Failure description.
 * @returns {Promise<*>} Accepted value.
 * @throws {Error} When no accepted value arrives before the deadline.
 */
export async function poll(read, accept = Boolean, timeout = 5000, label = 'condition') {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
        try { last = await read(); if (accept(last)) return last; } catch (error) { last = error.message; }
        await delay(60);
    }
    throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

/**
 * Decode null-delimited browser CDP messages and keep commands bounded.
 * @param {import('node:child_process').ChildProcess} process Owned Chrome child with fd 3/4 pipes.
 * @returns {object} send/subscribe/close transport methods.
 * @throws {Error} Protocol calls reject on errors, pipe closure or timeout.
 */
function pipeClient(process) {
    let buffer = Buffer.alloc(0), next = 0;
    const pending = new Map(), listeners = new Set();
    const receive = data => {
        buffer = Buffer.concat([buffer, data]);
        let end;
        while ((end = buffer.indexOf(0)) >= 0) {
            const part = buffer.subarray(0, end); buffer = buffer.subarray(end + 1);
            if (!part.length) continue;
            const message = JSON.parse(part.toString('utf8'));
            const task = pending.get(message.id);
            if (task) {
                pending.delete(message.id); clearTimeout(task.timer);
                if (message.error) task.reject(new Error(`${task.method}: ${message.error.message}`));
                else task.resolve(message.result);
            } else for (const listener of listeners) listener(message);
        }
    };
    process.stdio[4].on('data', receive);
    return {
        /** Send a command. @param {string} method CDP method. @param {object} params Arguments. @param {string} sessionId Flattened session. @param {number} timeout Deadline. @returns {Promise<object>} Result. */
        send(method, params = {}, sessionId, timeout = 12000) {
            const id = ++next;
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method}: protocol timeout`)); }, timeout);
                pending.set(id, {method,resolve,reject,timer});
                process.stdio[3].write(JSON.stringify({id,method,params,...sessionId?{sessionId}:{}}) + '\0');
            });
        },
        /** Observe events. @param {Function} listener CDP event receiver. @returns {Function} Unsubscribe. */
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        /** Reject pending calls and drop listeners. @returns {void} */
        close() { for (const task of pending.values()) { clearTimeout(task.timer); task.reject(new Error('Owned browser closed')); } pending.clear(); listeners.clear(); }
    };
}

/**
 * Start a private Chrome and load an unpacked extension over CDP.
 * @param {object} options Configuration.
 * @param {string} options.extensionPath Exact built extension directory.
 * @param {string} options.scratchRoot Owned output root; profiles use a checked local TEMP subdirectory.
 * @param {string} [options.downloadDirectory] Owned scratch subfolder for native download filename tests.
 * @param {boolean} [options.headed] Show the private browser only on a disposable test desktop.
 * @param {string} [options.chromePath] Installed Chrome executable override.
 * @returns {Promise<object>} Browser methods, extension ID, profile and close().
 * @throws {Error} If Chrome, extension loading, or a protocol operation fails.
 */
export async function startBrowser(options) {
    try {
        return await launchChrome(options);
    } catch (error) {
        // Some hosted Windows runners stall before the first CDP response.
        // Retry only this handshake, before loading any extension or running a test.
        if (options.headed || error.message !== 'Browser.getVersion: protocol timeout' ||
            !error.browserCleanup?.browserExited || !error.browserCleanup.profileRemoved) throw error;
        console.warn('Chrome startup timed out. Retrying once with a fresh disposable profile.');
        return launchChrome(options);
    }
}

async function launchChrome({extensionPath, scratchRoot, downloadDirectory, headed = false, chromePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'}) {
    const root = resolve(scratchRoot);
    await mkdir(root, {recursive:true});
    // Chrome makes many small profile files. Keep that disposable database on the
    // local temp volume instead of a potentially slow repository volume.
    const profileRoot=resolve(tmpdir(),'scriptmcp-browser-tests');
    await mkdir(profileRoot,{recursive:true});
    const profile = await mkdtemp(join(profileRoot, 'chrome-profile-'));
    if(downloadDirectory){
        const ownedDownload=resolve(downloadDirectory);
        if(!ownedDownload.toLowerCase().startsWith((root+sep).toLowerCase()))throw new Error('Test downloads must remain below the owned scratch directory.');
        await mkdir(ownedDownload,{recursive:true});await mkdir(join(profile,'Default'),{recursive:true});
        // DevTools downloadBehavior overrides extension-selected filenames. These ordinary
        // preferences are written only before launching this fresh disposable profile.
        await writeFile(join(profile,'Default','Preferences'),JSON.stringify({download:{default_directory:ownedDownload,prompt_for_download:false}}));
    }
    const chrome = spawn(chromePath, [...(headed ? ['--start-maximized'] : ['--headless=new']),'--remote-debugging-pipe','--enable-unsafe-extension-debugging',
        '--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update','--disable-sync',
        '--disable-default-apps','--no-service-autorun','--disable-features=OptimizationHints,MediaRouter,Translate',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
        '--mute-audio',`--user-data-dir=${profile}`,'about:blank'],
        {windowsHide:!headed,stdio:['ignore','ignore','pipe','pipe','pipe']});
    let stderr = '', spawnError;
    chrome.on('error', error => { spawnError = error; });
    chrome.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-4000); });
    const cdp = pipeClient(chrome);
    let closed = false;
    const browser = {
        cdp, profile, extensionId:null, version:null,
        /** Run script in target. @param {string} sessionId Target session. @param {string} expression JavaScript. @param {number} [timeout=40000] Protocol deadline; exceeds the host's 35-second request budget. @returns {Promise<*>} JSON value. @throws {Error} On evaluation failure. */
        async evaluate(sessionId, expression, timeout = 40000) {
            const callsite=new Error('Evaluation callsite').stack;
            let response;
            try{response = await cdp.send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sessionId,timeout);}
            catch(error){throw new Error(`${error.message}\n${callsite}`);}
            if (response.exceptionDetails) {
                const exception=response.exceptionDetails.exception;let detail;
                if(exception?.objectId)try{
                    const inspected=await cdp.send('Runtime.callFunctionOn',{objectId:exception.objectId,functionDeclaration:'function(){const result={};for(const [key,limit] of [["code",128],["name",128],["message",2000],["stack",6000]])try{const value=this[key];if(typeof value==="string")result[key]=value.slice(0,limit);}catch{}return result;}',returnByValue:true,silent:true},sessionId,5000);
                    if(inspected.result?.value)detail=inspected.result.value;
                }catch{/* Keep the original exception if its object has already gone away. */}
                const error=new Error((exception?.description||response.exceptionDetails.text)+(detail?'\n'+JSON.stringify(detail):'')+'\n'+callsite);
                if(detail?.code)error.code=detail.code;if(detail)error.details=detail;throw error;
            }
            return response.result.value;
        },
        /** Open a target in owned Chrome. @param {string} url Address. @returns {Promise<object>} Target/session. @throws {Error} On protocol/navigation failure. */
        async open(url) {
            const {targetId} = await cdp.send('Target.createTarget',{url});
            const {sessionId} = await cdp.send('Target.attachToTarget',{targetId,flatten:true});
            await cdp.send('Runtime.enable',{},sessionId);
            await cdp.send('Page.enable',{},sessionId);
            await poll(()=>browser.evaluate(sessionId,'({ready:document.readyState,url:location.href})'), x=>x.ready==='complete'&&x.url===url,5000,`load ${url}`);
            return {targetId,sessionId};
        },
        /** Reload a target. @param {object} tab Target/session. @returns {Promise<void>} Complete navigation. @throws {Error} On timeout. */
        async reload(tab) {
            await cdp.send('Page.reload',{},tab.sessionId); await delay(100);
            await poll(()=>browser.evaluate(tab.sessionId,'document.readyState'),x=>x==='complete',5000,'reload');
        },
        /** Click a CSS-selected element with actual CDP input. @param {object} tab Target. @param {string} selector CSS selector. @returns {Promise<void>} Input completion. @throws {Error} Missing element. */
        async click(tab, selector) {
            const point = await browser.evaluate(tab.sessionId,`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing element');e.scrollIntoView({block:'nearest',inline:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
            await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point},tab.sessionId);
            await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point},tab.sessionId);
        },
        /** Insert text through real input after caller focuses field. @param {object} tab Target. @param {string} text Text. @returns {Promise<void>} Input completion. */
        async type(tab, text) { await cdp.send('Input.insertText',{text},tab.sessionId); },
        /** Press a Control-letter shortcut. @param {object} tab Target. @param {string} letter ASCII letter. @returns {Promise<void>} Input completion. */
        async shortcut(tab, letter) {
            const key=letter.toLowerCase(), code='Key'+letter.toUpperCase(), windowsVirtualKeyCode=letter.toUpperCase().charCodeAt(0);
            await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key,code,windowsVirtualKeyCode,modifiers:2},tab.sessionId);
            await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode,modifiers:0},tab.sessionId);
        },
        /** Press a real keyboard key with optional CDP modifiers (Alt1,Ctrl2,Meta4,Shift8).
         * @param {object} tab Target. @param {string} key DOM key name.
         * @param {object} [options] modifiers/code/virtualKeyCode overrides.
         * @returns {Promise<void>} Key press/release dispatched. @throws {Error} Unknown key or protocol failure.
         */
        async key(tab, key, options = {}) {
            const keys={ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,Home:36,End:35,Tab:9,Escape:27,Enter:13,Backspace:8,Delete:46,' ':32};
            const windowsVirtualKeyCode=options.virtualKeyCode??keys[key]??(key.length===1?key.toUpperCase().charCodeAt(0):undefined);
            if(windowsVirtualKeyCode===undefined)throw new Error(`Unknown key: ${key}`);
            const code=options.code??(key===' '?'Space':key.length===1?'Key'+key.toUpperCase():key);
            await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key,code,windowsVirtualKeyCode,modifiers:options.modifiers??0},tab.sessionId);
            await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode,modifiers:0},tab.sessionId);
        },
        /** Capture a PNG. @param {object} tab Target. @param {string} path Output file. @returns {Promise<void>} Saved image. */
        async screenshot(tab, path) {
            await cdp.send('Target.activateTarget',{targetId:tab.targetId});
            await cdp.send('Page.bringToFront',{},tab.sessionId);
            await browser.evaluate(tab.sessionId,'scrollTo(0,0);new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
            const shot=await cdp.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false},tab.sessionId);
            await writeFile(path,Buffer.from(shot.data,'base64'));
        },
        /**
         * Enable the user's opt-in only in this disposable profile using Chrome's own settings page.
         * @returns {Promise<void>} Setting saved; caller must reload its extension context.
         * @throws {Error} If Chrome changes the test-only private settings API.
         */
        async enableUserScripts() {
            const page=await browser.open(`chrome://extensions/?id=${browser.extensionId}`);
            const versions=new Map(), workerErrors=[], prefix=`chrome-extension://${browser.extensionId}/`;
            const unsubscribe=cdp.subscribe(message=>{
                if(message.sessionId===page.sessionId&&message.method==='ServiceWorker.workerVersionUpdated')
                    for(const version of message.params.versions)if(version.scriptURL.startsWith(prefix))versions.set(version.versionId,version);
                if(message.sessionId===page.sessionId&&message.method==='ServiceWorker.workerErrorReported')workerErrors.push(message.params.errorMessage);
            });
            try {
                await cdp.send('ServiceWorker.enable',{},page.sessionId);
                // loadUnpacked returns before a module worker's first registration activates.
                // Stopping that installing worker can cancel registration (Chrome status5 =
                // not found), which is a harness race rather than an application exception.
                try { await poll(()=>[...versions.values()].find(version=>version.status==='activated'),Boolean,30000,'initial extension worker activation'); }
                catch(error){throw new Error(`${error.message}; versions=${JSON.stringify([...versions.values()])}; errors=${JSON.stringify(workerErrors)}`);}
                await browser.evaluate(page.sessionId,`chrome.developerPrivate.updateExtensionConfiguration({extensionId:${JSON.stringify(browser.extensionId)},userScriptsAccess:true})`);
                // Chrome caches API availability per script context. Stop the now-registered
                // worker and observe completion so the next wakeup sees the saved opt-in.
                await cdp.send('ServiceWorker.stopAllWorkers',{},page.sessionId);
                await poll(()=>[...versions.values()].filter(version=>version.status==='activated').every(version=>version.runningStatus==='stopped'),Boolean,5000,'owned worker stopped after opt-in');
            } finally { unsubscribe(); await cdp.send('Target.closeTarget',{targetId:page.targetId}); }
        },
        /** Close owned Chrome and delete only its validated profile. @returns {Promise<object>} Cleanup verdicts. @throws {Error} Escaped path or failed profile deletion. */
        async close() {
            if(closed) return {browserExited:true,profileRemoved:!existsSync(profile)};
            closed=true;
            await Promise.race([cdp.send('Browser.close').catch(()=>null),delay(2500)]);
            await poll(()=>chrome.exitCode!==null,Boolean,2500,'owned Chrome exit').catch(()=>{chrome.kill();});
            await delay(300); cdp.close();
            if(!resolve(profile).startsWith(profileRoot+sep)) throw new Error('Refusing cleanup outside test scratch');
            await rm(profile,{recursive:true,force:true,maxRetries:10,retryDelay:200});
            return {browserExited:chrome.exitCode!==null||chrome.killed,profileRemoved:!existsSync(profile),stderrTail:stderr};
        }
    };
    try {
        browser.version=await cdp.send('Browser.getVersion',{},undefined,30000);
        if(spawnError) throw spawnError;
        const loaded=await cdp.send('Extensions.loadUnpacked',{path:resolve(extensionPath)},undefined,30000);
        browser.extensionId=loaded.id;
        return browser;
    } catch(error) { error.browserCleanup=await browser.close().catch(cleanup=>({error:String(cleanup)}));throw error; }
}

/**
 * Serve deterministic synthetic pages/API endpoints on loopback only.
 * @returns {Promise<object>} origin, alternate host origin, requests and close().
 * @throws {Error} On listen failure.
 */
export async function fixtureServer() {
    const requests=[], timers=new Set();
    const librarySource='globalThis.smDependencyValue = 73;\n';
    const resourceText='ScriptMCP resource \u2713\n';
    let port;
    const server=createServer(async(req,res)=>{
        const url=new URL(req.url,'http://fixture.invalid');
        let body='';for await(const part of req)body+=part;
        requests.push({path:url.pathname,host:req.headers.host,headers:req.headers,body});
        if(url.pathname==='/dependency/library.js'){res.writeHead(200,{'Content-Type':'application/javascript; charset=utf-8'});res.end(librarySource);return;}
        if(url.pathname==='/dependency/resource.txt'){res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8'});res.end(resourceText);return;}
        if(url.pathname==='/api/redirect') {res.writeHead(302,{Location:`http://localhost:${port}/api/echo`});res.end();return;}
        if(url.pathname==='/api/delay') {const timer=setTimeout(()=>{timers.delete(timer);res.writeHead(200);res.end('late');},600);timers.add(timer);return;}
        if(url.pathname==='/api/echo') {res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({headers:req.headers,body,method:req.method}));return;}
        if(url.pathname==='/favicon.ico') {res.writeHead(204);res.end();return;}
        res.writeHead(200,{'Content-Type':'text/html','Set-Cookie':'sm_test_cookie=present; Path=/; SameSite=Lax'});
        const iframe=url.pathname.endsWith('/frames')?'<iframe id="child" src="/fixture/child"></iframe>':'';
        res.end(`<!doctype html><html><head><meta charset="utf-8"><title>ScriptMCP isolated fixture</title><script>window.pageSecret='page-only';window.pageBootSawMain=!!window.smMainAtStart;</script></head><body><h1>ScriptMCP isolated fixture</h1><div id="result"></div>${iframe}</body></html>`);
    });
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    port=server.address().port;
    return {origin:`http://127.0.0.1:${port}`,alternateOrigin:`http://localhost:${port}`,requests,librarySource,resourceText,
        /** Stop server/timers. @returns {Promise<void>} Closed listener. */
        async close(){for(const timer of timers)clearTimeout(timer);server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}};
}
