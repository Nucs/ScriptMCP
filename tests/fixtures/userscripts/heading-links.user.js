// ==UserScript==
// @name         Heading Links
// @namespace    https://example.test/scripts
// @version      1.4.0
// @description  Make article headings linkable.
// @match        https://heading.example.test/*
// @run-at       document-idle
// @noframes
// @grant        none
// ==/UserScript==

for (const title of document.querySelectorAll('article h2[id]')) {
  const link = document.createElement('a');
  link.href = '#' + encodeURIComponent(title.id);
  link.textContent = ' #';
  link.setAttribute('aria-label', 'Link to ' + title.textContent);
  title.append(link);
}
