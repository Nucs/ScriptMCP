// ==UserScript==
// @name         Focus Ring
// @namespace    https://example.test/scripts
// @version      1.3.0
// @description  Make keyboard focus easier to see.
// @match        https://focus.example.test/*
// @exclude      https://*/private/*
// @run-at       document-end
// @noframes
// @grant        none
// ==/UserScript==

const style = document.createElement('style');
style.textContent = ':focus-visible { outline: 3px solid #0969da; outline-offset: 4px; }';
document.head.append(style);
