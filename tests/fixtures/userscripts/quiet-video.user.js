// ==UserScript==
// @name         Quiet Video
// @namespace    https://example.test/scripts
// @version      1.6.0
// @description  Pause videos when the tab is hidden.
// @match        https://quiet.example.test/*
// @run-at       document-end
// @noframes
// @grant        none
// ==/UserScript==

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    for (const video of document.querySelectorAll('video')) video.pause();
  }
});
