/** Build all untrusted content with DOM properties, including filenames, logs and editor metadata. */
export const $ = (id) => document.getElementById(id);
export function node(tag, cls = '', text = '') {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== '' && text != null) el.textContent = String(text);
  return el;
}
export function icon(name) {
  const el = node('span', 'ico wi wi-' + name);
  el.setAttribute('aria-hidden', 'true');
  return el;
}
export function button(label, run, ic = '', cls = 'btn btn-sm') {
  const el = node('button', cls);
  el.type = 'button';
  if (ic) el.append(icon(ic));
  if (label) el.append(node('span', '', label));
  el.addEventListener('click', run);
  return el;
}
export function glyph(name, label, action) {
  const el = button('', action, name, 'iconbtn');
  el.title = label;
  el.setAttribute('aria-label', label);
  return el;
}
export function openDialog(title, body, actions = [], drawer = false) {
  closeMenu();
  const d = $('dialog');
  d.className = drawer ? 'drawer' : '';
  const head = node('div', 'modalhead'),
    heading = node('h2', '', title);
  heading.id = 'dialogTitle';
  head.append(
    heading,
    glyph('x', 'Close', () => d.close()),
  );
  const content = node('div', 'modalscroll');
  content.append(body);
  const foot = node('div', 'modalfoot');
  foot.append(...actions);
  d.replaceChildren(head, content);
  if (actions.length) d.append(foot);
  if (!d.open) d.showModal();
  content.scrollTop = 0;
  return d;
}
let anchor;
export function closeMenu(refocus = false) {
  const p = $('pop');
  p.hidden = true;
  p.replaceChildren();
  anchor?.setAttribute('aria-expanded', 'false');
  if (refocus) anchor?.focus({ preventScroll: true });
  anchor = null;
}
export function menu(control, options) {
  if (control === anchor) {
    closeMenu(true);
    return;
  }
  closeMenu();
  anchor = control;
  control.setAttribute('aria-expanded', 'true');
  const p = $('pop');
  p.hidden = false;
  for (const [label, ic, run, destructive = false] of options) {
    const item = button(
      label,
      () => {
        closeMenu(true);
        run();
      },
      ic,
      'option' + (destructive ? ' danger' : ''),
    );
    item.setAttribute('role', 'menuitem');
    p.append(item);
  }
  const r = control.getBoundingClientRect();
  p.style.left = Math.max(8, Math.min(innerWidth - p.offsetWidth - 8, r.right - p.offsetWidth)) + 'px';
  p.style.top =
    Math.max(6, r.bottom + p.offsetHeight + 8 > innerHeight ? r.top - 6 - p.offsetHeight : r.bottom + 6) +
    'px';
  p.firstElementChild?.focus({ preventScroll: true });
}

export function bindMenus() {
  const p = $('pop');
  document.addEventListener('pointerdown', (event) => {
    if (anchor && !p.contains(event.target) && !anchor.contains(event.target)) closeMenu();
  });
  document.addEventListener('focusin', (event) => {
    if (anchor && !p.contains(event.target) && !anchor.contains(event.target)) closeMenu();
  });
  p.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeMenu(true);
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    const items = [...p.children],
      i = items.indexOf(document.activeElement);
    e.preventDefault();
    items[
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? items.length - 1
          : (i + items.length + (e.key === 'ArrowDown' ? 1 : -1)) % items.length
    ]?.focus();
  });
  $('surface').addEventListener('scroll', () => closeMenu());
  addEventListener('resize', () => closeMenu());
  $('dialog').addEventListener('click', (e) => {
    if (e.target !== $('dialog')) return;
    const r = e.target.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
      e.target.close();
  });
}
let timer;
export function toast(message, undo) {
  const target = $('alerts'),
    box = node('div', 'toast');
  clearTimeout(timer);
  box.append(icon('check-circle-fill'), node('span', '', message));
  if (undo)
    box.append(
      button('Undo', () => {
        target.replaceChildren();
        undo();
      }),
    );
  box.append(glyph('x', 'Dismiss', () => target.replaceChildren()));
  target.replaceChildren(box);
  const dismiss = () => {
    if (box.matches(':focus-within,:hover')) timer = setTimeout(dismiss, 1000);
    else box.remove();
  };
  timer = setTimeout(dismiss, undo ? 10000 : 4800);
}
