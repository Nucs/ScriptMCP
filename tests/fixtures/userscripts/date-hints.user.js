// ==UserScript==
// @name         Date Hints
// @namespace    https://example.test/scripts
// @version      1.2.0
// @description  Show full timestamps on hover.
// @match        https://date.example.test/*
// @run-at       document-idle
// @noframes
// @grant        none
// ==/UserScript==

for (const time of document.querySelectorAll('time[datetime]')) {
  const date = new Date(time.dateTime);
  if (Number.isFinite(+date)) time.title = date.toLocaleString();
}
