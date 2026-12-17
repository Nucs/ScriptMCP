/**
 * Per-document observer for scriptmcp_interact, injected into the isolated browser-tools world only. The host
 * picks a unique nonce and binds all calls to one top document. A lost connection leaves a self-expiring observer.
 * @param {object} sm ScriptMCP toolkit. @param {string} stage prepare, guard, perform, verify or dispose.
 * @param {string} nonce Temporary marker. @param {object} p Validated argument object (prepare only).
 * @returns {Promise<object>} Geometry, confirmation or a bounded report without field values or page text.
 */
export async function interactionPage(sm, stage, nonce, p) {
    const slot = Symbol.for(nonce);
    if (stage !== 'prepare') {
        const session = globalThis[slot];
        if (!session) return { ok:false, reason:'DOCUMENT_CHANGED' };
        return session[stage]();
    }
    const native = p.mode === 'native' && p.action !== 'inspect';
    const keyboard = p.action === 'type' || p.action === 'key';
    const fail = reason => ({ ok:false, reason });
    /** @returns {Element|null} The active control inside open shadow roots. */
    function active() {
        let el = document.activeElement;
        while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
        return el;
    }
    /** @param {Element} el Element. @returns {Element|null} Parent in the composed tree. */
    function parent(el) { return el.assignedSlot || el.parentElement || el.getRootNode().host || null; }
    /** @param {Element} el Target. @returns {boolean} Layout and visibility checks through composed ancestors. */
    function visible(el) {
        return !!el?.isConnected && el.checkVisibility({ checkOpacity:true, checkVisibilityCSS:true, contentVisibilityAuto:true });
    }
    /** @param {string} selector CSS selector. @returns {Element|null} The unique visible match or a single hidden match. */
    function select(selector) {
        const all = sm.findAll(selector), shown = all.filter(visible);
        if (shown.length > 1) return null;
        return shown[0] || (all.length === 1 ? all[0] : null);
    }
    /** @param {Element} el Control. @param {object} point Viewport coordinates. @returns {boolean} Hit in control. */
    function hit(el, point) {
        let node = document.elementFromPoint(point.x,point.y);
        while (node?.shadowRoot) {
            const inside = node.shadowRoot.elementFromPoint(point.x,point.y);
            if (!inside || inside === node) break;
            node = inside;
        }
        for (; node; node=parent(node)) {
            if (node.matches(':disabled,[inert],[aria-disabled="true" i]')) return false;
            if (node === el) return true;
        }
        return false;
    }
    /** @param {Element} el Element. @param {object} [offset] Target-local CSS pixels.
     * @returns {object} Facts for an action and the inspect result.
     */
    function inspect(el,offset) {
        const r = el.getBoundingClientRect();
        const x = r.left+(offset?.x ?? r.width/2), y = r.top+(offset?.y ?? r.height/2);
        const inView = x>=0 && y>=0 && x<innerWidth && y<innerHeight && x>=r.left && x<r.right && y>=r.top && y<r.bottom;
        let disabled = false, readOnly = !!el.readOnly;
        for (let n=el; n; n=parent(n)) {
            if (n.matches(':disabled,[inert],[aria-disabled="true" i]')) disabled=true;
            if (n.matches('[aria-readonly="true" i]')) readOnly=true;
        }
        const shown=visible(el), focused=active()===el;
        const editable= !disabled && !readOnly && (el.isContentEditable || el.tagName==='TEXTAREA' ||
            el.tagName==='INPUT' && ['text','search','url','number','email','tel','password'].includes(el.type));
        return { x,y, width:r.width,height:r.height,visible:shown,inView,disabled,readOnly,editable,focused,
            clickable:shown && inView && !disabled && hit(el,{x,y}) };
    }
    /** @param {object} s Inspection result. @returns {string|null} Reason to stop before sending input. */
    function barrier(s) {
        if (s.disabled) return 'DISABLED';
        if (!s.visible) return 'HIDDEN';
        if (!s.inView) return 'OUTSIDE_VIEWPORT';
        if (!s.clickable) return 'OBSCURED';
        return null;
    }
    const el=select(p.target), dest=p.to ? select(p.to) : el;
    if (!el || !dest) return fail('MISSING_OR_AMBIGUOUS_TARGET');
    const initial=inspect(el,p.offset), end=inspect(dest,p.endOffset || (!p.to ? p.offset : undefined));
    if (p.action==='inspect') return {ok:true,...initial,documentFocused:document.hasFocus(),hidden:document.hidden};
    if (barrier(initial) || barrier(end)) return fail(barrier(initial) || barrier(end));
    if (native && (document.hidden || !document.hasFocus())) return fail('DOCUMENT_NOT_FOCUSED');
    // Native focus positions the caret by clicking. Never use it to activate a button, link or checkbox.
    if (native && p.action==='focus' && !initial.editable) return fail('USE_DOM_FOCUS');
    if (p.action==='type' && !initial.editable) return fail('NOT_EDITABLE');
    if (p.action==='key' && !initial.focused) return fail('TARGET_NOT_FOCUSED');
    if (p.action==='pinch') {
        const radius=(p.radius ?? 35)*Math.max(1,p.scale ?? 1.8);
        for (const dx of [-radius,radius]) if (!hit(el,{x:initial.x+dx,y:initial.y})) return fail('PINCH_OUTSIDE_TARGET');
    }

    const text = () => el.matches('input,textarea') ? el.value : el.textContent;
    const selection = () => el.selectionStart == null ? '' : [el.selectionStart,el.selectionEnd].join(':');
    const scroll = () => [el.scrollLeft,el.scrollTop,window.scrollX,window.scrollY];
    const state = () => [el.checked,el.open,el.selectedIndex,el.getAttribute('aria-expanded'),el.getAttribute('aria-pressed'),el.getAttribute('aria-selected')];
    /** @returns {boolean} The user's explicit postcondition. Only the boolean is returned to the host. */
    function matches() {
        const e=p.expect;
        if (!e) return false;
        const nodes=e.selector ? sm.findAll(e.selector) : [el].filter(n=>n.isConnected);
        if (e.state==='absent') return !nodes.length;
        if (e.state==='hidden') return !nodes.some(visible);
        if (nodes.length!==1) return false;
        const node=nodes[0];
        switch (e.state) {
            case 'visible': return visible(node);
            case 'focused': return active()===node;
            case 'checked': return node.checked===e.value;
            case 'text': return node.textContent.trim()===e.value;
            case 'contains': return node.textContent.includes(e.value);
            case 'value': return node.value===e.value;
            case 'attribute': return node.getAttribute(e.attribute)===e.value;
            case 'hovered': return node.matches(':hover');
            default: return false;
        }
    }
    const oldText=text(), oldFocus=active(), oldScroll=scroll(), oldState=state(), already=matches();
    const oldParent=el.parentElement, oldSibling=el.nextElementSibling;
    const oldSelection=selection();
    if (already) return fail('ALREADY_MATCHED');
    if (p.action==='type') {
        el.focus({preventScroll:true});
        if (active()!==el || !inspect(el,p.offset).editable) return fail('FOCUS_CHANGED');
        if (p.replace) {
            if (el.tagName==='INPUT' && el.selectionStart==null) return fail('SELECTION_UNSUPPORTED');
            sm.select(el,'all');
        } else if (!el.isContentEditable && el.selectionStart!=null) sm.select(el,'end');
    }
    const marker=document.createElement('div');
    if (native) {
        // No painted content or mouse interception. Windows resolves the nonce under the focused web document,
        // then maps CSS points via the physical rectangle, including non-primary monitors and browser zoom.
        marker.setAttribute('role','img');
        marker.setAttribute('aria-label',nonce);
        marker.style.cssText='all:initial!important;display:block!important;position:fixed!important;inset:0!important;pointer-events:none!important;background:transparent!important;z-index:2147483647!important;';
        document.body.prepend(marker);
    }
    const rect=native ? marker.getBoundingClientRect() : {width:innerWidth,height:innerHeight};
    const geometry={width:rect.width,height:rect.height,x:initial.x,y:initial.y,x2:end.x,y2:end.y};
    const events={}, trusted={}, contacts=new Set();
    const abort=new AbortController();
    const watched=['click','pointermove','pointerdown','pointerup','pointercancel','keydown','beforeinput','input',
        'change','wheel','dragstart','drop','touchstart','touchmove','touchend','focusin','contextmenu'];
    for (const name of watched) window.addEventListener(name,e=>{
        const path=e.composedPath();
        if (!path.includes(el) && !(name==='drop' && path.includes(dest))) return;
        events[name]=(events[name]||0)+1;
        if (e.isTrusted) {
            trusted[name]=(trusted[name]||0)+1;
            if (e.pointerType==='touch') contacts.add(e.pointerId);
        }
    },{capture:true,passive:true,signal:abort.signal});

    /** @returns {object} Guard the same connected targets and physical points before committing input. */
    function guard() {
        if (native && (document.hidden || !document.hasFocus() || !marker.isConnected)) return fail('DOCUMENT_CHANGED');
        if (native) {
            const now=marker.getBoundingClientRect();
            if (now.x || now.y || now.width!==rect.width || now.height!==rect.height) return fail('VIEWPORT_CHANGED');
        }
        for (const [node,saved,offset] of [[el,initial,p.offset],[dest,end,p.endOffset || (!p.to?p.offset:undefined)]]) {
            if (!node.isConnected) return fail('TARGET_CHANGED');
            const s=inspect(node,offset);
            if (barrier(s)) return fail(barrier(s));
            if (Math.abs(s.x-saved.x)>0.5 || Math.abs(s.y-saved.y)>0.5) return fail('TARGET_MOVED');
            if (node===el && keyboard && (!s.focused || p.action==='type' && !s.editable)) return fail('FOCUS_CHANGED');
        }
        return {ok:true};
    }
    /** @returns {Promise<object>} DOM-only operation, never substituted for requested native input. */
    async function perform() {
        const ready=guard();
        if (!ready.ok) return ready;
        if (p.action==='click') {
            const r=await sm.click(el,{x:initial.x,y:initial.y});
            return {ok:r.clicked,reason:r.reason || null};
        }
        if (p.action==='focus') { el.focus({preventScroll:true}); return {ok:active()===el,reason:'FOCUS_CHANGED'}; }
        const r=await sm.type(p.text,p.replace ? {} : {into:el});
        return {ok:r.complete,reason:r.reason || null,typed:r.typed};
    }
    /** @returns {object} Separate observed event delivery from the requested effect. */
    function outcome() {
        const after=text(), moved=scroll().some((v,i)=>v!==oldScroll[i]);
        const changed=state().some((v,i)=>v!==oldState[i]);
        const expected = p.action==='type' ? (p.replace?'':oldText)+p.text : null;
        const entered=p.action==='type' && el.isConnected && after!==oldText && after===expected;
        const prefix=p.replace?'':oldText;
        const partial=p.action==='type' && el.isConnected && after!==oldText && after.startsWith(prefix) && expected.startsWith(after)
            ? after.length-prefix.length : 0;
        const receipts=native ? trusted : events;
        let delivered=false, effect=false;
        switch(p.action) {
            case 'type': delivered=!!receipts.input && (!native || !!trusted.keydown); effect=entered; break;
            case 'key': delivered=!!receipts.keydown; effect=active()!==oldFocus || after!==oldText || changed || moved || oldSelection!==selection(); break;
            case 'focus': delivered=!!receipts.focusin || (oldFocus===el && !!receipts.click); effect=active()===el; break;
            case 'hover': delivered=!!receipts.pointermove; effect=el.matches(':hover'); break;
            case 'scroll': delivered=!!receipts.wheel; effect=moved; break;
            case 'click': delivered=!!receipts.click; effect=changed; break;
            case 'drag':
                delivered=!!receipts.pointerdown && !!(receipts.drop || receipts.pointermove);
                effect=el.isConnected && (el.parentElement!==oldParent || el.nextElementSibling!==oldSibling);
                break;
            case 'pinch':
                delivered=contacts.size>=2 && receipts.pointerdown>=2 && !!receipts.pointermove;
                effect=changed;
                break;
            case 'tap': case 'swipe': case 'longPress':
                delivered=contacts.size>0 && !!receipts.pointerdown;
                effect=changed || moved; break;
        }
        const resultingChange=p.expect ? matches() : effect;
        const success=delivered && resultingChange && (p.action!=='type' || entered);
        return {ok:success,delivered,verified:success,trusted:native && delivered,events,trustedEvents:trusted,
            contacts:contacts.size,focused:active()===el,focusChanged:active()!==oldFocus,selectionChanged:oldSelection!==selection(),
            textChanged:after!==oldText,scrolled:moved,controlChanged:changed,expectedChange:resultingChange,
            ...(p.action==='type' ? {attempted:p.text.length,typed:entered?p.text.length:partial} : {}),
            ...(!success ? {reason:delivered?'EFFECT_NOT_VERIFIED':'EVENT_NOT_OBSERVED'} : {})};
    }
    /** @returns {Promise<object>} Wait for asynchronous UI changes without repeating the action. */
    async function verify() {
        marker.remove();
        const start=performance.now();
        let r;
        do {
            await sm.sleep(35);
            r=outcome();
            if(r.ok) break;
        } while(performance.now()-start<(p.timeoutMs ?? 1500));
        return r;
    }
    /** @returns {object} Remove the observers and temporary marker even on a refused input. */
    function dispose() { abort.abort(); marker.remove(); clearTimeout(timer); delete globalThis[slot]; return {ok:true}; }
    const timer=setTimeout(dispose,45000);
    Object.defineProperty(globalThis,slot,{configurable:true,value:{guard,perform,verify,dispose}});
    return { ...guard(), geometry, initial };
}
