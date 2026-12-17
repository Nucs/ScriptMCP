/** Create an accessible, dismissible example notice. @param {string} text Message. @returns {HTMLElement} Notice. */
export function createNotice(text) {
  const notice = document.createElement('aside');
  notice.className = 'scriptmcp-example-notice';
  notice.setAttribute('role', 'status');
  const label = document.createElement('span');
  label.textContent = text;
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = 'Dismiss';
  close.addEventListener('click', () => notice.remove());
  notice.append(label, close);
  return notice;
}
