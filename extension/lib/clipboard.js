/** Write only caller-provided text in the extension's own DOM, never in a website document.
 * @param {Document} document Background document. @param {string} data Validated text. @param {string} mimeType Validated text/plain or text/html.
 * @returns {{written:boolean}} Actual copy acknowledgement. @throws {Error} Missing DOM or refused clipboard write.
 */
export function writeClipboardDocument(document, data, mimeType) {
  if (!document?.createElement || !document.execCommand) throw new Error('The Firefox background clipboard document is unavailable.');
  const input = document.createElement('textarea'); input.value = data;
  input.setAttribute('aria-hidden', 'true'); input.style.position = 'fixed'; input.style.left = '-10000px';
  const copy = event => { event.preventDefault(); event.clipboardData.setData(mimeType, data); if (mimeType === 'text/html') event.clipboardData.setData('text/plain', data); };
  try {
    (document.body || document.documentElement).append(input);
    document.addEventListener('copy', copy); input.select();
    if (!document.execCommand('copy')) throw new Error('Firefox refused the clipboard write.');
  } finally { document.removeEventListener('copy', copy); input.remove(); }
  return { written: true };
}
