// ==UserScript==
// @name         Image Captions
// @namespace    https://example.test/scripts
// @version      1.5.0
// @description  Show image descriptions below figures.
// @match        https://image.example.test/*
// @exclude      https://*/private/*
// @run-at       document-idle
// @noframes
// @grant        none
// ==/UserScript==

for (const figure of document.querySelectorAll('figure')) {
  if (figure.querySelector('figcaption')) continue;
  const alt = figure.querySelector('img[alt]')?.alt;
  if (!alt) continue;
  const caption = document.createElement('figcaption');
  caption.textContent = alt;
  figure.append(caption);
}
