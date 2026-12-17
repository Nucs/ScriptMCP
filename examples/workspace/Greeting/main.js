// ==UserScript==
// @name         Workspace greeting
// @namespace    https://scriptmcp.local/examples
// @version      1.0.0
// @description  A folder entry using shared modules and a local stylesheet.
// @match        https://example.com/*
// @run-at       document-end
// @grant        GM_addStyle
// @grant        GM_getResourceText
// @require      /core/legacy.js
// @resource     theme /core/theme.css
// ==/UserScript==

import { createNotice } from '../core/dom.js';
import { message } from './message.js';

GM_addStyle(GM_getResourceText('theme'));
const notice = createNotice(workspaceLegacy.prefix + await message());
document.body.append(notice);
