/**
 * Fixture pages for tests/agent-deep.mjs, served by its private HTTP server under /deep/. Each page is small and
 * deterministic; the scripts record what the toolkit did into window.log so a check can read the page's own view.
 */

/** A tall page for screenshot truncation: 40,000 CSS px, taller than Firefox's 32,000 px full-page cap. */
const TALL_BANDS = Array.from({ length: 400 }, (_, i) => `<div style="height:100px;background:hsl(${i * 9 % 360},60%,55%)">band ${i}</div>`).join('');

/** Pages by path. */
export const DEEP_PAGES = {
  '/deep/plain': '<!doctype html><meta charset="utf-8"><title>Deep plain</title><h1 id="title">plain</h1><p>text</p>',
  '/deep/tall': `<!doctype html><meta charset="utf-8"><title>Deep tall</title><body style="margin:0">${TALL_BANDS}</body>`,
  '/deep/next': '<!doctype html><meta charset="utf-8"><title>Deep next</title><h1 id="ready">next</h1>',
  '/deep/toolkit': `<!doctype html><meta charset="utf-8"><title>Deep toolkit</title>
<input id="name" type="text" value="">
<div id="host-open"></div><div id="host-closed"></div>
<button id="upload" type="button">Upload</button><span id="picked">none</span>
<script>
  window.log = [];
  // A "controlled" input as frameworks keep it: the page reads the value only from its input events.
  window.controlled = '';
  document.getElementById('name').addEventListener('input', e => { window.controlled = e.target.value; log.push('input:' + e.target.value); });
  const open = document.getElementById('host-open').attachShadow({ mode: 'open' });
  open.innerHTML = '<button id="inner-open" type="button">Deep open</button>';
  const closed = document.getElementById('host-closed').attachShadow({ mode: 'closed' });
  closed.innerHTML = '<button id="inner-closed" type="button">Deep closed</button>';
  // A site's upload button: it makes a file input of its own and clicks it, never attached to the page.
  document.getElementById('upload').addEventListener('click', () => {
    const input = document.createElement('input'); input.type = 'file';
    input.addEventListener('change', () => { document.getElementById('picked').textContent = [...input.files].map(f => f.name + '/' + f.size).join(','); });
    input.click();
  });
</script>`,
  '/deep/frames': `<!doctype html><meta charset="utf-8"><title>Deep frames</title><iframe id="child" src="/deep/plain"></iframe>`,
  '/deep/lib': '<!doctype html><meta charset="utf-8"><title>Deep lib</title><p>library target</p>'
};
