/** Bundled clipboard-only offscreen service. It accepts no code, URLs, or arbitrary DOM commands. */
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== 'scriptmcp:offscreen' || message.target !== 'clipboard') return;
  if (sender.id !== chrome.runtime.id || sender.url && !sender.url.startsWith(chrome.runtime.getURL(''))) { respond({ ok: false, error: 'Extension context required.' }); return; }
  if (message.action === 'ping') { respond({ ok: true, ready: true, service: 'clipboard' }); return; }
  if (typeof message.data !== 'string' || new TextEncoder().encode(message.data).length > 1024 * 1024 || !['text/plain', 'text/html'].includes(message.mimeType)) { respond({ ok: false, error: 'Unsupported clipboard content.' }); return; }
  const input = document.querySelector('#clipboard-buffer');
  const copy = event => { event.preventDefault(); event.clipboardData.setData(message.mimeType, message.data); if (message.mimeType === 'text/html') event.clipboardData.setData('text/plain', message.data); };
  try {
    input.value = message.data; input.select(); document.addEventListener('copy', copy, { once: true });
    if (!document.execCommand('copy')) throw new Error('Chrome refused the clipboard write.');
    respond({ ok: true });
  } catch (error) { respond({ ok: false, error: error.message }); }
  finally { document.removeEventListener('copy', copy); input.value = ''; }
});
