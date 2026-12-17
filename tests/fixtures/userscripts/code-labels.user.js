// ==UserScript==
// @name         Code Labels
// @namespace    https://example.test/scripts
// @version      1.1.0
// @description  Label code blocks with their language.
// @match        https://code.example.test/*
// @exclude      https://*/private/*
// @run-at       document-idle
// @noframes
// @grant        none
// ==/UserScript==

for (const block of document.querySelectorAll('pre[data-language]')) {
  const label = document.createElement('small');
  label.textContent = block.dataset.language;
  block.before(label);
}
