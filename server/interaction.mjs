/** Coordinate trusted desktop input with preconditions and verified outcomes in the selected top document. */
import { randomUUID } from 'node:crypto';
import { BridgeError } from './bridge.mjs';
import { interactionPage } from './interaction-page.mjs';
import { makeCommand, nativeDriver, sendNative } from './native-input.mjs';

let busy=false;
const body='return await ('+interactionPage.toString()+')(sm,...args);';

/**
 * One interaction, pinned to a fresh document ID and the caller's tab claim. No retries after an uncertain action.
 * @param {object} context Selected host, profile, caller and access-checked request adapter.
 * @param {object} p Validated action arguments. @returns {Promise<object>} Bounded evidence or refusal.
 * @throws {BridgeError} Invalid scope, busy desktop, policy change or unavailable helper.
 */
export async function interact({host,peer,caller,request,check},p) {
    const start=Date.now(), native=p.mode==='native' && p.action!=='inspect';
    const locked=p.action!=='inspect';
    if (native && !caller.local) throw new BridgeError('FORBIDDEN','Native input is available only to local MCP clients.');
    if (locked && busy) throw new BridgeError('BUSY','Another interaction is in progress. No input was sent.');
    check();
    const session = native ? host.inputPolicy.begin(peer,p.action) : null;
    if (locked) busy=true;
    const nonce='ScriptMCP-'+randomUUID(), id=p.tabId;
    let documentId, origin, prepared=false, dispatched=false;
    const ensureActive = () => {
        if (session?.signal.aborted) throw new BridgeError('INPUT_STOPPED', 'Native input was stopped.');
        check();
    };
    const result=data=>({browser:peer.browser,profileId:peer.profileId,tabId:id,documentId:documentId || null,
        action:p.action,mode:p.mode,durationMs:Date.now()-start,dispatched,...data});
    /** @returns {Promise<void>} Resolve and then recheck the current top frame. Never activate or wake a tab. */
    async function current() {
        ensureActive();
        const tab=(await request('browser.tabs',{tabId:id,limit:1})).tabs[0];
        if (!tab || tab.tabId!==id) throw new BridgeError('TAB_NOT_FOUND','The selected tab is gone.');
        if (tab.discarded || tab.restricted || !/^https?:/.test(tab.url)) throw new BridgeError('UNAVAILABLE_TAB','Select an awake HTTP(S) tab.');
        if (native && !tab.active) throw new BridgeError('TAB_NOT_ACTIVE','Native input requires the selected tab in the foreground.');
        const framed=(await request('browser.tabs',{tabId:id,includeFrames:true,limit:1})).tabs[0];
        const top=framed?.frames?.find(f=>f.frameId===0);
        if (!top?.documentId || (documentId && top.documentId!==documentId) || (p.documentId && p.documentId!==top.documentId))
            throw new BridgeError('TARGET_NOT_FOUND','The selected document has changed.');
        documentId=top.documentId;
        origin=new URL(tab.url).origin;
        ensureActive();
    }
    /** @param {string} stage Observer phase. @returns {Promise<object>} Only the exact isolated top frame may answer. */
    async function page(stage) {
        check();
        const reply=await request('browser.evaluate',{tabId:id,documentIds:[documentId],world:'USER_SCRIPT',
            code:body,args:[stage,nonce,...(stage==='prepare'?[p]:[])],waitMs:15000});
        check();
        const frame=reply.results?.[0];
        if (!reply.ok || !frame?.ok || frame.documentId!==documentId || frame.frameId!==0 || !frame.result)
            throw new BridgeError(frame?.error?.code || 'DOCUMENT_CHANGED','Interaction interrupted in the original document. Check the page before retrying.');
        return frame.result;
    }
    try {
        await current();
        if (native) {
            await host.inputPolicy.authorize(session,p,origin,documentId);
            ensureActive();
        }
        const exe=native ? await nativeDriver(host) : null;
        if (native) await current();
        prepared=p.action!=='inspect';
        const before=await page('prepare');
        if (!before.ok || !prepared) return result(before);
        let receipt;
        if (native) {
            const cmd=makeCommand(p,peer.browser,nonce,before.geometry);
            receipt=await sendNative(exe,cmd,async () => {
                await current();
                const guard=await page('guard');
                ensureActive();
                if (guard.ok) dispatched=true;
                return guard;
            },session.signal);
            dispatched=receipt.sent;
        } else {
            dispatched=true;
            receipt=await page('perform');
        }
        if (!receipt.ok && !dispatched) return result({ok:false,verified:false,reason:receipt.reason});
        const proof=await page('verify');
        if (!receipt.ok) return result({...proof,ok:false,verified:false,reason:receipt.reason,...(receipt.typed!=null?{typed:receipt.typed}:{})});
        return result(proof);
    } catch(error) {
        if (!dispatched) throw error;
        return result({ok:false,verified:false,reason:error.code || 'OUTCOME_UNKNOWN',executionMayContinue:true});
    } finally {
        if (prepared && documentId) await page('dispose').catch(()=>{});
        if (session) host.inputPolicy.finish(session);
        if (locked) busy=false;
    }
}
