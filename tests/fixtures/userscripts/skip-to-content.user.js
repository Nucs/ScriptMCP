// ==UserScript==
// @name         Skip to Content
// @namespace    https://example.test/scripts
// @version      1.8.0
// @description  Add a shortcut to the main region.
// @match        https://skip.example.test/*
// @run-at       document-idle
// @noframes
// @grant        none
// ==/UserScript==

const main = document.querySelector('main[id]');
if (main) {
  const skip = document.createElement('a');
  skip.href = '#' + encodeURIComponent(main.id);
  skip.textContent = 'Skip to content';
  document.body.prepend(skip);
}
