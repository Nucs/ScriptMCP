// ==UserScript==
// @name         Article Focus
// @namespace    https://example.test/scripts
// @version      1.0.0
// @description  Keep the reading column centered and limit line length.
// @match        https://*.example.test/*
// @run-at       document-end
// @noframes
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const article = document.querySelector('article, main');
  if (!article) return;

  const style = document.createElement('style');
  style.textContent = `
    [data-reading-column] {
      max-inline-size: 68ch;
      margin-inline: auto;
      padding-inline: 1rem;
      line-height: 1.65;
    }

    [data-reading-column] img {
      max-inline-size: 100%;
      height: auto;
    }
  `;

  document.head.append(style);
  article.dataset.readingColumn = '';
})();
