// ==UserScript==
// @name         Reading Time
// @namespace    https://example.test/scripts
// @version      1.7.0
// @description  Estimate the time to read a page.
// @match        https://reading.example.test/*
// @exclude      https://*/private/*
// @run-at       document-idle
// @noframes
// @grant        none
// ==/UserScript==

const story = document.querySelector('article');
if (story) {
  const words = story.innerText.match(/\S+/gu)?.length ?? 0;
  const estimate = document.createElement('small');
  estimate.textContent = Math.ceil(words / 220) + ' min read';
  story.prepend(estimate);
}
