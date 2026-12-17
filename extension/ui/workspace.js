import { $, node, icon, glyph, button, openDialog, bindMenus, menu, closeMenu, toast } from './controls.js';
import {
  defaults,
  preferences,
  domains,
  matches,
  relativeTime,
  summarize,
  changeBatch,
} from './workspace-model.js';
import { listSnapshots, createSnapshot, getSnapshot, removeSnapshot } from './snapshots.js';
import { extensionApi as browser } from '../lib/platform.js';

const prefKey = 'scriptmcp.ui.preferences.v1';
const sortLabels = { last: 'Last run', name: 'Name', edited: 'Recently edited', runs: 'Most runs' };
const filters = {
  all: 'All scripts',
  enabled: 'Enabled',
  disabled: 'Disabled',
  issue: 'Needs attention',
  draft: 'With drafts',
};
const ask = (id, handler) => $(id).addEventListener('click', handler);
const plural = (n, term) => n + ' ' + term + (n === 1 ? '' : 's');
const time = (t) => (t ? new Date(t).toLocaleString() : 'No report retained');
const checked = (id, on) => $(id).setAttribute('aria-checked', String(Boolean(on)));
function picture(script) {
  const first = domains(script)[0] || script.name;
  const logo = node('span', 'site-logo');
  logo.setAttribute('aria-hidden', 'true');
  if (/^(?:\*\.)?github\.com$/i.test(first)) {
    logo.classList.add('gh');
    logo.append(icon('mark-github'));
  } else {
    const name = first.replace(/^(?:\*\.|www\.)/, '');
    logo.textContent = Array.from(name)[0]?.toLocaleUpperCase() || '•';
    const hue = [...name].reduce((acc, ch) => (acc * 37 + ch.codePointAt(0)) % 360, 0);
    logo.style.color = 'hsl(' + hue + ' 76% 77%)';
  }
  return logo;
}
function sparkline(root, daily) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = (tag, attrs) => {
    const item = document.createElementNS(ns, tag);
    for (const [name, val] of Object.entries(attrs)) item.setAttribute(name, val);
    return item;
  };
  const title = daily
    .map((d) => new Date(d.at).toLocaleDateString(undefined, { weekday: 'short' }) + ' ' + d.count)
    .join(', ');
  root.setAttribute('role', 'img');
  root.setAttribute('aria-label', 'Retained initial reports, last seven days. ' + title);
  root.title = title;
  const chart = svg('svg', { viewBox: '-3 0 318 68', preserveAspectRatio: 'none' });
  const max = Math.max(1, ...daily.map((d) => d.count));
  const points = daily.map((d, i) => [(i * 310) / 6, 61 - (52 * d.count) / max]);
  let path = 'M' + points[0].join(' ');
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i],
      mid = (x + points[i - 1][0]) / 2;
    path += ' C' + mid + ' ' + points[i - 1][1] + ' ' + mid + ' ' + y + ' ' + x + ' ' + y;
  }
  chart.append(
    svg('path', { d: path + ' L310 68 H0 Z', fill: 'currentColor', opacity: '.1' }),
    svg('path', {
      d: path,
      stroke: 'currentColor',
      'stroke-width': '2',
      'vector-effect': 'non-scaling-stroke',
      fill: 'none',
    }),
  );
  root.replaceChildren(chart);
}
function pill(text, kind) {
  const p = node('span', 'status ' + kind);
  p.append(kind === 'error' ? icon('alert') : node('i'), document.createTextNode(text));
  return p;
}

export function createWorkspace(api) {
  const {
    state,
    manage,
    runTask,
    refreshOverview,
    dirty,
    selectScript,
    editCode,
    openHistory,
    openSettingsPanel,
    announce,
    editors,
  } = api;
  let prefs = { ...defaults },
    page = 'scripts',
    tab = 'general',
    query = '',
    filter = 'all',
    sort = 'last',
    direction = 1,
    gridKey = '',
    listKey = '',
    policy = null;
  let runs = [],
    logs = [],
    summary = summarize([]),
    profiles = [],
    loadError = '',
    policyError = '',
    receiptError = '',
    dataEpoch = 0;
  let selected = new Set(),
    visible = [],
    previousList = 'scripts',
    savedScroll = 0,
    loaded = false;
  const views = new Map();
  const isList = () => page === 'scripts' || page === 'trash';
  const active = () => state.scripts.filter((s) => !s.deletedAt);
  const get = (id) => state.scripts.find((s) => s.id === id);
  const bridge = () => state.status?.bridge;
  const online = () => !!bridge()?.connected;
  const mobile = () => matchMedia('(max-width:880px)').matches;
  const execute = (fn, lockEditor = false) => runTask(fn, { lockEditor });
  const draftIds = () =>
    new Set(
      [...state.recoveryEntries.map((e) => e.scriptId), ...(dirty().any ? [state.draft?.id] : [])].filter(
        Boolean,
      ),
    );
  const recent = (s) => summary.byId.get(s.id);
  const issues = () => [
    ...(bridge()?.errors || []),
    ...(bridge()?.warnings || []),
    ...(bridge()?.error ? [bridge().error] : []),
  ];
  function problems(s) {
    return (
      issues().some((e) => e.path && e.path === s.filename) ||
      (recent(s)?.entry.state === 'failed' && recent(s).time >= Date.parse(s.updatedAt))
    );
  }
  function health(s) {
    if (s.deletedAt) return pill('In Trash', 'disabled');
    if (problems(s)) return pill('Needs review', 'error');
    if (!s.enabled) return pill('Disabled', 'disabled');
    if (!online()) return pill('Cached', 'disabled');
    if (!state.status?.engine?.synchronized || !bridge()?.synchronized) return pill('Pending', 'disabled');
    return pill('Ready', 'enabled');
  }

  function rail(open) {
    const shown = open && mobile();
    document.body.classList.toggle('menuopen', shown);
    $('workspace').inert = shown;
    $('rail').inert = mobile() && !shown;
    $('expand-rail').setAttribute('aria-expanded', String(mobile() ? shown : !prefs.collapsed));
    if (shown) $('rail').querySelector('[aria-current]')?.focus();
  }
  function route(value, push = true) {
    const [name, child] = value.split('/');
    const next = ['scripts', 'editor', 'trash', 'activity', 'connections', 'settings', 'split'].includes(name)
      ? name
      : 'scripts';
    if (isList() && loaded) {
      previousList = page;
      savedScroll = $('surface').scrollTop;
      views.set(page, { query, filter, sort, direction, top: savedScroll });
    }
    if ($('dialog').open) $('dialog').close();
    closeMenu();
    rail(false);
    page = next;
    tab = ['editor', 'native', 'access', 'backups'].includes(child) ? child : 'general';
    const edit = ['split', 'editor'].includes(page);
    if (push && location.hash !== '#' + value) history.pushState(null, '', '#' + value);
    document.body.dataset.view = page;
    const title = page === 'split' ? 'Editor' : page;
    document.title = title[0].toUpperCase() + title.slice(1) + ' · ScriptMCP';
    for (const a of $('rail').querySelectorAll('[data-page]')) {
      if (a.dataset.page === title && a.classList.contains('navrow')) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
    $('surface').hidden = edit;
    $('edit-tools').hidden = !edit;
    $('editor-nav').hidden = !edit;
    document.querySelector('.workspace').hidden = !edit;
    $('library-page').hidden = !isList();
    for (const key of ['settings', 'activity', 'connections']) $(key + '-page').hidden = key !== page;
    $('editor-split').setAttribute('aria-pressed', String(page === 'split'));
    $('editor-split').classList.toggle('pressed', page === 'split');
    $('editor-split').title = page === 'split' ? 'Hide file list' : 'Show a resizable file list';
    $('main').scrollTop = 0;
    if (!state.busy && loaded) $('notice').hidden = true;
    const view = views.get(page);
    if (isList()) {
      query = view?.query || '';
      filter = view?.filter || 'all';
      sort = view?.sort || 'last';
      direction = view?.direction || 1;
      selected.clear();
      $('query').value = query;
      gridKey = '';
      const trash = page === 'trash';
      $('list-title').textContent = trash ? 'Trash' : 'Scripts';
      for (const id of ['overview', 'create-script', 'import-file', 'filter-grid']) $(id).hidden = trash;
      $('empty-trash').hidden = !trash;
      $('switch-heading').textContent = trash ? '' : 'On';
      $('library-page').classList.toggle('in-trash', trash);
      renderList();
    } else if (page === 'settings') {
      for (const control of document.querySelectorAll('.settings-tabs button')) {
        const current = control.dataset.page === 'settings/' + tab;
        if (current) control.setAttribute('aria-current', 'page');
        else control.removeAttribute('aria-current');
        $('settings-' + control.dataset.page.split('/')[1]).hidden = !current;
      }
      if (tab === 'backups') showSnapshots().catch((e) => announce(e.message, true));
      renderSettings();
    } else if (page === 'activity') showEvents();
    else if (page === 'connections') showProfiles();
    else if (edit) requestAnimationFrame(() => editors[state.pane]?.requestMeasure());
    syncControls();
    $('surface').scrollTop = view?.top || 0;
    if (loaded) $('main').focus({ preventScroll: true });
    fitSearch();
    if (loaded && !state.busy) refreshData();
  }
  function goBack() {
    route(previousList);
    const el = $('grid').querySelector('[data-open="' + CSS.escape(state.draft?.id || '') + '"]');
    if (el) {
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: 'nearest' });
    } else $('query').focus({ preventScroll: true });
  }

  async function openScript(id, mode = 'view') {
    const record = get(id);
    if (!record) return;
    if ($('dialog').open) $('dialog').close();
    const opened = await selectScript(id);
    if (opened === false || state.draft?.id !== id) return;
    state.collection = record.deletedAt ? 'trash' : 'library';
    api.renderLibrary();
    if (page !== 'split') route('editor');
    if (mode === 'edit') editCode();
    if (mode === 'history') await openHistory();
  }
  function newScript() {
    const form = node('form');
    const title = node('input', 'form-control'),
      domain = node('input', 'form-control');
    const error = node('p', 'form-error');
    error.setAttribute('role', 'alert');
    for (const [label, field, placeholder] of [
      ['Script name', title, 'Reading mode'],
      ['Website', domain, 'example.org'],
    ]) {
      const wrap = node('label', 'field', label);
      field.required = true;
      field.maxLength = label === 'Website' ? 256 : 100;
      field.placeholder = placeholder;
      wrap.append(field);
      form.append(wrap);
    }
    form.append(node('p', 'muted', 'Review the new file in the editor. It starts disabled.'), error);
    const d = openDialog('New script', form, [
      button('Cancel', () => $('dialog').close()),
      button('Continue', () => form.requestSubmit(), 'arrow-right', 'btn btn-primary'),
    ]);
    title.focus();
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const name = title.value.trim();
      if (!name || /[\\/:*?"<>|]/.test(name)) {
        error.textContent = 'Use a valid file name.';
        return;
      }
      if (state.scripts.some((s) => s.name === name && s.namespace === 'https://scriptmcp.local/user')) {
        error.textContent = 'Choose a unique script name.';
        return;
      }
      let site;
      try {
        const url = new URL(/^https?:\/\//i.test(domain.value) ? domain.value : 'https://' + domain.value);
        if (!url.hostname || url.username || url.password || url.port) throw Error();
        site = url.origin + '/*';
      } catch {
        error.textContent = 'Use a website such as example.org.';
        return;
      }
      d.close();
      execute(() => api.startDraft(name, site), true);
    });
  }

  function listData() {
    const drafts = draftIds();
    const rows = state.scripts.filter(
      (s) =>
        Boolean(s.deletedAt) === (page === 'trash') &&
        matches(s, query) &&
        (filter === 'all' ||
          (filter === 'issue' && problems(s)) ||
          (filter === 'draft' && drafts.has(s.id)) ||
          (filter === 'enabled' && s.enabled) ||
          (filter === 'disabled' && !s.enabled)),
    );
    function compare(a, b) {
      if (sort === 'name') return a.name.localeCompare(b.name);
      if (sort === 'edited') return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      if (sort === 'runs') return (recent(b)?.count || 0) - (recent(a)?.count || 0);
      return (recent(b)?.time || 0) - (recent(a)?.time || 0);
    }
    return rows.sort((a, b) => direction * compare(a, b) || a.name.localeCompare(b.name));
  }
  function overview() {
    const all = active(),
      on = all.filter((s) => s.enabled).length;
    const errors = issues().length,
      failed = all.filter(
        (s) => recent(s)?.entry.state === 'failed' && recent(s).time >= Date.parse(s.updatedAt),
      ).length;
    const count = errors + failed;
    $('enabled-total').replaceChildren(
      document.createTextNode(String(on)),
      node('small', '', '/ ' + all.length),
    );
    const segments = Array.from({ length: Math.min(16, all.length) }, (_, i) =>
      node('i', i < Math.round((on * Math.min(16, all.length)) / all.length) ? 'yes' : ''),
    );
    $('segments').replaceChildren(...segments);
    $('run-total').textContent = receiptError ? '—' : runs.length.toLocaleString();
    sparkline($('trend'), summary.daily);
    $('review-health').classList.toggle('has-issue', !!count);
    $('health-label').replaceChildren(
      icon(count ? 'alert' : 'check-circle'),
      document.createTextNode(count ? 'Needs attention' : 'Library health'),
    );
    $('issue-total').replaceChildren(
      document.createTextNode(state.status ? String(count) : '—'),
      node('small', '', count === 1 ? 'issue' : 'issues'),
    );
    $('review-link').replaceChildren(
      document.createTextNode(count ? 'Review' : 'Activity'),
      icon('arrow-right'),
    );
    $('notifications').classList.toggle('warn', count > 0);
  }
  function renderList() {
    if (!isList()) return;
    const rows = listData(),
      drafts = draftIds();
    const ids = new Set(rows.map((s) => s.id));
    selected = new Set([...selected].filter((id) => ids.has(id)));
    visible = rows;
    const trash = page === 'trash';
    const key = JSON.stringify([
      page,
      query,
      filter,
      sort,
      direction,
      [...drafts],
      state.status?.engine?.synchronized,
      bridge()?.synchronized,
      online(),
      issues(),
      rows.map((s) => [
        s.id,
        s.revision,
        s.filename,
        s.enabled,
        s.deletedAt,
        recent(s)?.time,
        recent(s)?.entry.state,
      ]),
    ]);
    overview();
    $('empty-trash').disabled = !online() || !state.scripts.some((s) => s.deletedAt);
    if (key === gridKey) {
      selection();
      return;
    }
    const focus = document.activeElement;
    const oldId = focus.closest('[data-record]')?.dataset.record;
    const action = focus.dataset.action;
    gridKey = key;
    const name = $('by-name'),
      last = $('by-last'),
      asc = sort === 'name' ? direction === 1 : direction === -1;
    for (const [btn, field, title] of [
      [name, 'name', 'Script'],
      [last, 'last', 'Last run'],
    ]) {
      btn.textContent = title;
      btn.parentElement.removeAttribute('aria-sort');
      if (sort === field) {
        btn.append(icon(asc ? 'arrow-up' : 'arrow-down'));
        btn.parentElement.setAttribute('aria-sort', asc ? 'ascending' : 'descending');
      }
    }
    $('filter-grid').replaceChildren(
      icon('filter'),
      document.createTextNode(filter === 'all' ? 'Filter' : filters[filter]),
    );
    $('filter-grid').classList.toggle('pressed', filter !== 'all');
    $('sort-grid').replaceChildren(
      icon(asc ? 'sort-asc' : 'sort-desc'),
      document.createTextNode(sortLabels[sort]),
      icon('chevron-down'),
    );
    $('sort-grid').setAttribute(
      'aria-label',
      'Sort by ' + sortLabels[sort] + (asc ? ', ascending' : ', descending'),
    );
    $('matchbar').hidden = !query && filter === 'all';
    $('match-count').textContent = plural(rows.length, 'script') + ' found';
    $('grid-count').textContent = plural(rows.length, 'script');
    $('grid').replaceChildren(...rows.map((s) => makeRow(s, trash, drafts.has(s.id))));
    document.querySelector('.scripts-table').hidden = !rows.length;
    $('blank-grid').hidden = !!rows.length;
    if (!rows.length) {
      const filtered = query || filter !== 'all';
      $('blank-grid').replaceChildren(
        icon(trash ? 'trash' : 'search'),
        node(
          'h3',
          '',
          filtered
            ? 'No matching scripts'
            : trash
              ? 'Trash is empty'
              : loaded
                ? 'Your library is empty'
                : 'Reading your library…',
        ),
      );
      if (!filtered && loaded)
        $('blank-grid').append(
          trash
            ? button('Back to scripts', () => route('scripts'))
            : button('New script', newScript, 'plus', 'btn btn-primary'),
        );
    }
    selection();
    if (oldId && action)
      $('grid')
        .querySelector('[data-record="' + CSS.escape(oldId) + '"] [data-action="' + CSS.escape(action) + '"]')
        ?.focus({ preventScroll: true });
  }
  function makeRow(s, trash, draft) {
    const tr = node('tr');
    tr.dataset.record = s.id;
    const td = (cls, content) => {
      const el = node('td', cls);
      if (content) el.append(content);
      tr.append(el);
      return el;
    };
    const pick = node('input', 'check');
    pick.type = 'checkbox';
    pick.dataset.action = 'select';
    pick.setAttribute('aria-label', 'Select ' + s.name);
    pick.onchange = () => {
      if (pick.checked) selected.add(s.id);
      else selected.delete(s.id);
      selection();
    };
    td('pick', pick);
    const sites = domains(s),
      target = sites.join(', ') || '—';
    const open = button('', () => details(s), '', 'rowname');
    open.title = [s.name, s.filename, s.namespace].filter(Boolean).join('\n');
    open.dataset.open = s.id;
    open.dataset.action = 'details';
    open.setAttribute('aria-label', s.name + ' · Script details');
    const text = node('span', 'namecopy');
    text.append(node('strong', '', s.name), node('small', '', target));
    open.append(picture(s), text);
    if (draft) open.append(node('em', 'dirty', 'Draft'));
    td('identity', open);
    const domain = td('site', node('span', '', sites[0] || '—'));
    domain.title = target;
    if (sites.length > 1) domain.append(node('small', '', '+' + (sites.length - 1)));
    td('version', s.version || '—').title = s.version || 'No version';
    const when = recent(s)?.time;
    td('last', relativeTime(when)).title = time(when);
    td('health', health(s));
    if (!trash) {
      const toggle = button('', () => execute(() => api.toggleRow(s)), '', 'sw');
      toggle.dataset.action = 'switch';
      toggle.setAttribute('aria-checked', String(s.enabled));
      toggle.setAttribute('role', 'switch');
      toggle.setAttribute('aria-label', s.name + ' enabled');
      toggle.append(node('span'));
      td('togglecell', toggle);
    } else
      td(
        'togglecell',
        glyph('history', 'Restore ' + s.name, () => batch('Restore', [s])),
      );
    const actions = td('rowactions');
    if (!trash) {
      const edit = glyph('pencil', 'Edit ' + s.name, () => execute(() => openScript(s.id, 'edit'), true));
      edit.dataset.action = 'edit';
      actions.append(edit);
    }
    const more = glyph('kebab-horizontal', 'Actions for ' + s.name, () => rowMenu(more, s));
    more.dataset.action = 'more';
    more.setAttribute('aria-haspopup', 'menu');
    actions.append(more);
    return tr;
  }
  function selection() {
    $('selection').hidden = !selected.size;
    $('selected-count').textContent = selected.size + ' selected';
    $('check-all').checked = !!visible.length && selected.size === visible.length;
    $('check-all').indeterminate = !!selected.size && !$('check-all').checked;
    document.querySelectorAll('[data-batch]').forEach((b) => {
      b.hidden = (page === 'trash') !== ['Delete', 'Restore'].includes(b.dataset.batch);
    });
    for (const tr of $('grid').children) {
      const checked = selected.has(tr.dataset.record);
      tr.querySelector('input').checked = checked;
      tr.classList.toggle('checked', checked);
      const toggle = tr.querySelector('.sw');
      if (toggle)
        toggle.disabled =
          state.busy || !online() || (state.conflict && tr.dataset.record === state.draft?.id);
    }
  }

  function rowMenu(control, s) {
    const load = (mode) => () => execute(() => openScript(s.id, mode), true);
    menu(
      control,
      s.deletedAt
        ? [
            ['Script details', 'info', () => details(s)],
            ['Restore', 'history', () => batch('Restore', [s])],
            ['Delete permanently', 'trash', () => batch('Delete', [s]), true],
          ]
        : [
            ['Script details', 'info', () => details(s)],
            ['Open editor', 'code', load('view')],
            ['Edit source', 'pencil', load('edit')],
            ['Source history', 'history', load('history')],
            ['Open in VS Code', 'file-code', () => execute(() => manage('scripts.openEditor', { id: s.id }))],
            [
              'Duplicate',
              'copy',
              () =>
                execute(async () => {
                  const copy = (await manage('scripts.get', { id: s.id })).script;
                  let name = s.name + ' copy',
                    i = 2;
                  while (state.scripts.some((v) => v.name === name && v.namespace === s.namespace))
                    name = s.name + ' copy ' + i++;
                  api.copyDraft(
                    name,
                    copy.source.replace(/^([ \t]*\/\/[ \t]*@name[ \t]+).+$/m, (_, prefix) => prefix + name),
                  );
                }, true),
            ],
            ['Move to Trash', 'trash', () => batch('Trash', [s]), true],
          ],
    );
  }
  function batch(action, records, undo = false) {
    if (!records.length || state.busy) return;
    if (!online()) {
      announce('Reconnect the host to change scripts.', true);
      return;
    }
    const count = plural(records.length, 'script');
    if (['Delete', 'Trash'].includes(action) && records.some((r) => draftIds().has(r.id))) {
      announce('Save or discard open drafts before removing these scripts.', true);
      return;
    }
    if (
      action === 'Delete' &&
      !confirm('Permanently delete ' + count + ' and their stored values? This cannot be undone.')
    )
      return;
    if (
      action === 'Restore' &&
      !undo &&
      records.some((r) => r.enabled) &&
      !confirm(
        'Restore ' +
          count +
          ' with their saved switches? Enabled scripts will run on future matching page loads.',
      )
    )
      return;
    execute(async () => {
      const result = await changeBatch(action, records, manage);
      for (const r of result.ok) {
        if (state.draft?.id !== r.id) continue;
        if (action === 'Delete' || action === 'Trash') api.installDraft(null);
        else if (action === 'Restore') api.installDraft((await manage('scripts.get', { id: r.id })).script);
        else state.draft.meta = { ...state.draft.meta, revision: r.revision, enabled: action === 'Enable' };
      }
      selected.clear();
      await refreshOverview();
      const removed = result.ok.filter((r) => r.revision && get(r.id)?.deletedAt);
      if (action === 'Trash' && removed.length)
        toast('Moved ' + plural(removed.length, 'script') + ' to Trash', () =>
          batch('Restore', removed, true),
        );
      else if (result.ok.length)
        toast(
          { Enable: 'Enabled', Disable: 'Disabled', Delete: 'Deleted', Restore: 'Restored' }[action] +
            ' ' +
            plural(result.ok.length, 'script'),
        );
      if (result.failed.length) {
        const content = node('div');
        for (const r of result.failed) content.append(node('p', 'problem', r.name + ' · ' + r.message));
        openDialog(plural(result.failed.length, 'script') + ' could not be updated', content);
      }
    }, true);
  }

  function details(script) {
    const s = get(script.id);
    if (!s) return;
    const content = node('div'),
      top = node('div', 'inline split');
    top.append(health(s), node('span', 'muted mono', s.version ? 'v' + s.version : 'No version'));
    content.append(top);
    const rows = node('div', 'detail-list');
    function detail(key, value) {
      const el = node('div');
      el.append(node('span', '', key), typeof value === 'string' ? node('strong', '', value) : value);
      rows.append(el);
    }
    if (!s.deletedAt) {
      const toggle = button(
        '',
        async () => {
          toggle.disabled = true;
          await execute(() => api.toggleRow(s));
          if ($('dialog').open) {
            details(s);
            $('dialog').querySelector('.sw')?.focus();
          }
        },
        '',
        'sw',
      );
      toggle.disabled = state.busy || !online() || (state.draft?.id === s.id && state.conflict);
      toggle.setAttribute('role', 'switch');
      toggle.setAttribute('aria-checked', String(s.enabled));
      toggle.setAttribute('aria-label', s.name + ' enabled');
      toggle.append(node('span'));
      detail('Enabled', toggle);
    }
    if (problems(s))
      content.append(
        node(
          'div',
          'problem',
          recent(s)?.entry.lastError || 'Check the library diagnostics and review the script source.',
        ),
      );
    detail('Runs on', domains(s).join(', ') || '—');
    detail('Retained runs', String(recent(s)?.count || 0));
    detail('Last report', time(recent(s)?.time));
    detail('Updated', time(s.updatedAt));
    detail('Filename', node('code', '', s.filename || s.name));
    detail('Namespace', s.namespace || '—');
    detail('Grants', s.grants?.join(', ') || 'none');
    content.append(rows, node('h3', '', 'Recent activity'));
    const events = node('div', 'eventlist mini');
    events.append(
      ...eventRows()
        .filter((e) => e.id === s.id)
        .slice(0, 4)
        .map((e) => eventNode(e, true)),
    );
    if (!events.childElementCount)
      events.append(node('p', 'muted', 'No reports for this script in this profile.'));
    content.append(events);
    const open = (mode) => () => execute(() => openScript(s.id, mode), true);
    const actions = s.deletedAt
      ? [
          button(
            'Restore',
            () => {
              $('dialog').close();
              batch('Restore', [s]);
            },
            'history',
            'btn btn-primary',
          ),
        ]
      : [
          button('History', open('history'), 'history', 'btn'),
          button('Open editor', open('view'), 'code', 'btn btn-primary'),
        ];
    openDialog(s.name, content, actions, true);
  }
  function eventRows() {
    return [
      ...logs.map((l) => ({
        kind: l.level === 'error' ? 'error' : 'log',
        id: l.scriptId,
        title: l.scriptName || get(l.scriptId)?.name || 'Script engine',
        detail: l.message,
        context: l.url,
        at: Date.parse(l.timestamp),
        stack: l.stack,
        trust: l.trust,
      })),
      ...runs.map((e) => ({
        kind: e.state === 'failed' ? 'error' : 'run',
        receipt: true,
        id: e.scriptId,
        title: e.scriptName || get(e.scriptId)?.name || 'Script',
        detail: 'Initial body ' + e.state + (e.lastError ? ' · ' + e.lastError : ''),
        context: e.url,
        at: Date.parse(e.updatedAt),
        trust: e.trust,
      })),
    ].sort((a, b) => b.at - a.at);
  }
  function eventNode(e, mini = false) {
    const row = node('div', 'event'),
      badge = node('div', 'eventicon ' + e.kind);
    badge.append(icon(e.kind === 'error' ? 'alert' : e.receipt ? 'check' : 'log'));
    const main = node('div', 'eventcopy');
    main.append(node('strong', '', e.title), node('small', '', e.detail));
    const origin =
      e.trust === 'page-observed'
        ? 'Page observation'
        : e.trust === 'authenticated'
          ? 'Confirmed by runtime'
          : '';
    if (origin || e.context) main.append(node('small', '', [origin, e.context].filter(Boolean).join(' · ')));
    if (e.stack) {
      const detail = node('details');
      detail.append(node('summary', '', 'Stack trace'), node('pre', '', e.stack));
      main.append(detail);
    }
    const t = node('time', '', relativeTime(e.at));
    t.title = time(e.at);
    row.append(badge, main, t);
    if (!mini && get(e.id)) row.append(glyph('chevron-right', 'View ' + e.title, () => details(get(e.id))));
    return row;
  }
  function filteredEvents() {
    const key = $('event-query').value.trim().toLowerCase(),
      kind = $('event-kind').value;
    return eventRows()
      .filter(
        (e) =>
          (kind === 'all' ||
            (kind === 'errors' && e.kind === 'error') ||
            (kind === 'runs' && e.receipt) ||
            (kind === 'logs' && !e.receipt)) &&
          (!key || [e.title, e.detail, e.context].join(' ').toLowerCase().includes(key)),
      )
      .slice(0, prefs.retention);
  }
  let eventKey = '';
  function showEvents() {
    $('event-total').textContent = receiptError ? '—' : String(runs.length);
    $('coverage').textContent =
      receiptError ||
      'This profile · Up to 500 recent runs. The chart shows retained reports from the last seven days. Missing reports are not counted.';
    sparkline($('activity-trend'), summary.daily);
    const events = filteredEvents(),
      key = JSON.stringify(events);
    if (key === eventKey) return;
    eventKey = key;
    $('events').replaceChildren(...events.map((e) => eventNode(e)));
    if (!events.length) $('events').append(node('div', 'blank', 'No matching events in this profile.'));
  }
  function showProfiles() {
    function device(name, detail, ic, label, ok) {
      const row = node('div', 'devicepanel'),
        badge = node('span', 'largeicon'),
        copy = node('div', 'eventcopy');
      badge.append(icon(ic));
      copy.append(node('strong', '', name), node('small', '', detail));
      row.append(badge, copy, pill(label, ok ? 'enabled' : 'disabled'));
      return row;
    }
    $('connection-summary').replaceChildren(
      device(
        'Local host',
        bridge()?.directory || 'No folder reported',
        'server',
        online() ? 'Connected' : 'Unavailable',
        online(),
      ),
    );
    const rows = profiles.map((p) => {
      const current = bridge()?.profileId === p.profileId;
      const name =
        (p.browser === 'firefox' ? 'Firefox' : 'Chrome') +
        ' · ' +
        p.profileId.slice(0, 8) +
        (current ? ' · This profile' : '');
      const synced = !p.syncError && p.syncedGeneration != null;
      return device(
        name,
        'v' + p.version + ' · ' + (p.syncError?.message || 'Last seen ' + time(p.lastSeen)),
        'browser',
        synced ? 'Synced' : 'Pending',
        synced,
      );
    });
    $('profiles').replaceChildren(
      ...(rows.length ? rows : [node('p', 'blank', loadError || 'No profiles connected.')]),
    );
    const claims = online() ? bridge()?.claims || [] : [];
    $('claims').replaceChildren(
      ...(claims.length
        ? claims.map((c) =>
            device(
              c.owner || 'MCP session',
              'Tab ' + c.tabId + ' · Expires ' + time(c.expiresAt),
              'terminal',
              c.label || 'Claimed',
              true,
            ),
          )
        : [node('p', 'blank', 'No active tab claims reported.')]),
    );
  }
  async function refreshData() {
    const epoch = ++dataEpoch;
    const connected = online(),
      available = connected && bridge()?.features?.includes('input-policy');
    const [a, b, c, d] = await Promise.allSettled([
      manage('executions.list', { limit: 500 }),
      manage('logs.list', { limit: 500 }),
      connected ? manage('profiles.list') : null,
      available ? manage('host.inputStatus') : null,
    ]);
    if (epoch !== dataEpoch) return;
    receiptError = a.reason?.message || b.reason?.message || a.value?.error || b.value?.error || '';
    runs = a.value?.entries || [];
    logs = b.value?.entries || [];
    summary = summarize(runs);
    loadError = c.reason?.message || '';
    profiles = c.value?.profiles || [];
    policyError = d.reason?.message || '';
    policy = d.value || null;
    if (isList()) renderList();
    if (page === 'activity') showEvents();
    if (page === 'connections') showProfiles();
    syncControls();
  }
  function renderSettings() {
    const body = document.body;
    body.dataset.theme = prefs.theme;
    body.dataset.density = prefs.density;
    body.classList.toggle('big', prefs.large);
    body.classList.toggle('still', prefs.reduce);
    body.classList.toggle('collapsed', prefs.collapsed);
    body.style.setProperty('--accent', { Violet: '#aa98ff', Sky: '#75b8ff', Mint: '#5ad8b4' }[prefs.accent]);
    body.style.setProperty('--editor-size', prefs.font + 'px');
    for (const [attr, value] of [
      ['theme-value', prefs.theme],
      ['accent', prefs.accent],
      ['density', prefs.density],
    ]) {
      document
        .querySelectorAll('button[data-' + attr + ']')
        .forEach((b) => b.setAttribute('aria-pressed', String(b.getAttribute('data-' + attr) === value)));
    }
    for (const b of document.querySelectorAll('[data-setting]')) checked(b.id, prefs[b.dataset.setting]);
    $('font-size').textContent = prefs.font + ' px';
    $('smaller').disabled = prefs.font <= 11;
    $('larger').disabled = prefs.font >= 24;
    $('retention').value = String(prefs.retention);
    document.querySelector('.previewcode').classList.toggle('wrapped', prefs.wrap);
    for (const editor of Object.values(editors)) {
      if (editor.position().wrapped !== prefs.wrap) editor.toggleWrap();
      editor.requestMeasure();
    }
  }
  function savePreferences(next) {
    prefs = preferences({ ...prefs, ...next });
    renderSettings();
    rail(false);
    browser.storage.local
      .set({ [prefKey]: prefs })
      .catch((e) => announce('Could not save preferences. ' + e.message, true));
  }
  function syncControls() {
    const connected = online(),
      enabled = connected && bridge().enabled;
    const count = profiles.length;
    $('host-link').classList.toggle('offline', !connected);
    $('host-summary').replaceChildren(
      document.createTextNode(connected ? 'Host connected' : 'Host unavailable'),
      node(
        'small',
        '',
        connected
          ? count
            ? plural(count, 'profile') + ' connected'
            : 'View connections'
          : 'Check connections',
      ),
    );
    $('folder').textContent = bridge()?.directory || 'Waiting for the local host…';
    const canChange = connected && !state.busy;
    $('sync-here').disabled = !canChange;
    if (isList()) selection();
    for (const id of ['quick-mcp', 'access-switch']) {
      checked(id, enabled);
      $(id).disabled = !canChange;
    }
    $('rail-scripts-count').textContent = String(active().length);
    $('rail-trash-count').textContent = String(state.scripts.length - active().length);
    const scripts = state.scripts.filter((s) => !!s.deletedAt === !!state.draft?.meta.deletedAt);
    const key = JSON.stringify([state.draft?.id, scripts.map((s) => [s.id, s.name, s.filename])]);
    if (key !== listKey) {
      listKey = key;
      $('choose-script').replaceChildren(...scripts.map((s) => new Option(s.name, s.id)));
      if (!state.draft?.id)
        $('choose-script').prepend(new Option(state.draft ? 'New draft' : 'Open script', ''));
    }
    $('choose-script').value = state.draft?.id || '';
    $('choose-script').disabled = state.busy || !scripts.length;
    $('editor-history').disabled = !state.draft?.id || !canChange;
    const supported = connected && !!policy?.supported;
    const conf = policy?.settings;
    if (!connected) policy = null;
    $('policy-status').textContent =
      policyError ||
      (!connected
        ? 'Reconnect the local host.'
        : !policy
          ? 'Update the host to configure native input.'
          : !supported
            ? 'Native input requires Windows x64.'
            : !enabled
              ? 'Turn on MCP access first.'
              : conf.enabled
                ? 'Native input is on'
                : 'Native input is off');
    for (const b of document.querySelectorAll('[data-input]')) {
      const k = b.dataset.input;
      checked(b.id, !!conf?.[k]);
      b.disabled = !supported || !enabled || state.busy || (k !== 'enabled' && !conf?.enabled);
    }
    $('test-input').disabled = !policy;
    $('stop-input').hidden = !connected || !conf?.enabled;
    $('stop-native').disabled = !connected || !conf?.enabled;
    for (const b of document.querySelectorAll('[data-batch]')) b.disabled = !canChange;
  }
  async function setPolicy(patch, stop = false) {
    if (!policy) return;
    const payload = stop ? {} : { settings: { ...policy.settings, ...patch }, revision: policy.revision };
    const rev = ++dataEpoch;
    $('permissionResult').hidden = true;
    try {
      const fresh = await manage(stop ? 'host.stopInput' : 'host.setInput', payload);
      if (rev === dataEpoch) policy = fresh;
      if (stop) toast('Native input stopped across profiles.');
    } finally {
      await refreshData();
    }
  }
  async function showSnapshots() {
    const rows = await listSnapshots();
    $('snapshots').replaceChildren(
      ...rows.map((s) => {
        const row = node('div', 'setting'),
          copy = node('div', 'setting-copy'),
          controls = node('div', 'control');
        copy.append(node('strong', '', time(s.created)), node('p', '', plural(s.count, 'script')));
        controls.append(
          button(
            'Review',
            () =>
              execute(async () => {
                const bytes = await getSnapshot(s.id);
                if (!bytes) throw Error('Snapshot no longer available.');
                await api.importBackup(new Blob([bytes]));
              }),
            'history',
          ),
          glyph('trash', 'Delete snapshot', () =>
            execute(async () => {
              if (confirm('Delete this local snapshot? The live scripts will not change.')) {
                await removeSnapshot(s.id);
                await showSnapshots();
              }
            }),
          ),
        );
        row.append(copy, controls);
        return row;
      }),
    );
    if (!rows.length)
      $('snapshots').append(node('p', 'setting muted', 'No snapshots saved in this browser.'));
  }

  function palette() {
    const content = node('div'),
      search = node('input', 'form-control'),
      list = node('div');
    search.placeholder = 'Find a script or command…';
    search.setAttribute('aria-label', 'Command search');
    list.id = 'results';
    content.append(search, list);
    const d = openDialog('Commands', content);
    function fill() {
      const items = [
        ['New script', newScript, 'plus'],
        ...['Scripts', 'Editor', 'Activity', 'Connections', 'Settings', 'Trash', 'Split view'].map((n) => [
          n,
          () => route(n.split(' ')[0].toLowerCase()),
          'arrow-right',
        ]),
        ['Backups', () => route('settings/backups'), 'archive'],
        ['Native input', () => route('settings/native'), 'cursor'],
        ['Keyboard shortcuts', help, 'question'],
        ...active().map((s) => [s.name, () => execute(() => openScript(s.id), true), 'file-code', s]),
      ];
      const q = search.value.trim().toLowerCase();
      list.replaceChildren(
        ...items
          .filter(([n, , , s]) => n.toLowerCase().includes(q) || (s && matches(s, q)))
          .map(([label, run, ic]) =>
            button(
              label,
              () => {
                d.close();
                run();
              },
              ic,
              'option',
            ),
          ),
      );
      if (!list.children.length) list.append(node('p', 'muted', 'No results'));
    }
    search.oninput = fill;
    content.onkeydown = (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && e.target === search) {
        e.preventDefault();
        list.querySelector('button')?.click();
      }
      if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
        const options = [search, ...list.querySelectorAll('button')];
        const i = options.indexOf(e.target);
        e.preventDefault();
        options[(i + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length].focus();
      }
    };
    fill();
    search.focus();
  }
  function help() {
    const content = node('div');
    for (const [key, label] of [
      ['Ctrl+K', 'Commands'],
      ['/', 'Search scripts or activity'],
      ['Enter', 'Open the first result'],
      ['Ctrl+S', 'Save the current editor'],
      ['Ctrl+F', 'Find in the editor'],
      ['Esc then Tab', 'Leave the code editor'],
      ['Esc', 'Close a menu or dialog'],
      ['?', 'Keyboard shortcuts'],
    ]) {
      const row = node('div', 'shortcut');
      row.append(node('span', '', label), node('kbd', '', key));
      content.append(row);
    }
    openDialog('Keyboard shortcuts', content);
  }
  function filterBy(value) {
    filter = value;
    selected.clear();
    renderList();
  }
  function sortBy(field) {
    direction = sort === field ? -direction : 1;
    sort = field;
    renderList();
  }
  function reviewHealth() {
    if (issues().length) {
      openSettingsPanel();
      $('problem-title').focus();
    } else if (active().some(problems)) {
      route('scripts');
      query = '';
      $('query').value = '';
      filterBy('issue');
    } else route('activity');
  }
  function showResult() {
    const k = $('trial').value;
    const target = $('permissionResult'),
      ok =
        online() && bridge().enabled && policy?.supported && policy?.settings.enabled && policy.settings[k];
    const reason = !online()
      ? 'Disconnected'
      : !bridge().enabled
        ? 'MCP access is off'
        : !policy?.supported
          ? 'Unsupported platform'
          : !policy.settings.enabled
            ? 'Native input is off'
            : !ok
              ? 'This type is off'
              : policy.settings.confirm
                ? 'Requires approval'
                : 'Allowed by policy';
    target.textContent = $('trial').selectedOptions[0].textContent + ' · ' + reason + '. No input was sent.';
    target.classList.toggle('blocked', !ok);
    target.hidden = false;
    target.scrollIntoView({ block: 'nearest' });
  }
  function bind() {
    bindMenus();
    document
      .querySelectorAll('[data-page]')
      .forEach((b) => b.addEventListener('click', () => route(b.dataset.page)));
    ask('back-list', goBack);
    ask('collapse-rail', () => {
      if (mobile()) rail(false);
      else savePreferences({ collapsed: true });
      $('expand-rail').focus();
    });
    ask('expand-rail', () => {
      if (mobile()) rail(true);
      else if (page === 'split') goBack();
      else savePreferences({ collapsed: false });
    });
    $('shade').onclick = () => rail(false);
    addEventListener('resize', () => {
      rail(false);
      fitSearch();
    });
    ask('editor-split', () => route(page === 'split' ? 'editor' : 'split'));
    ask('editor-history', () => execute(openHistory));
    $('choose-script').onchange = () => {
      const id = $('choose-script').value;
      if (id) execute(() => openScript(id), true);
    };
    ask('create-script', newScript);
    ask('import-file', () => $('script-file-input').click());
    ask('reload-grid', () =>
      execute(async () => {
        await refreshOverview();
        await refreshData();
        toast('Library refreshed.');
      }),
    );
    ask('show-enabled', () => filterBy(filter === 'enabled' ? 'all' : 'enabled'));
    ask('review-health', reviewHealth);
    ask('notifications', reviewHealth);
    ask('commands', palette);
    ask('help', help);
    ask('by-name', () => sortBy('name'));
    ask('by-last', () => sortBy('last'));
    ask('filter-grid', () =>
      menu(
        $('filter-grid'),
        Object.entries(filters).map(([key, name]) => [
          name,
          key === filter ? 'check' : 'circle',
          () => filterBy(key),
        ]),
      ),
    );
    ask('sort-grid', () =>
      menu($('sort-grid'), [
        ...Object.entries(sortLabels).map(([key, name]) => [
          name,
          key === sort ? 'check' : 'circle',
          () => sortBy(key),
        ]),
        ['Reverse order', 'sort-asc', () => sortBy(sort)],
      ]),
    );
    $('query').oninput = () => {
      query = $('query').value;
      renderList();
    };
    $('query').onkeydown = (e) => {
      if (e.isComposing) return;
      if (e.key === 'Escape' && (query || filter !== 'all')) {
        e.preventDefault();
        $('clear-query').click();
      }
      if (e.key === 'Enter' && visible.length) {
        e.preventDefault();
        execute(() => openScript(visible[0].id), true);
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        $('grid').querySelector('.rowname')?.focus();
      }
    };
    ask('clear-query', () => {
      query = '';
      $('query').value = '';
      filterBy('all');
      $('query').focus();
    });
    $('check-all').onchange = () => {
      selected = new Set($('check-all').checked ? visible.map((s) => s.id) : []);
      selection();
    };
    ask('deselect', () => {
      selected.clear();
      selection();
    });
    document.querySelectorAll('[data-batch]').forEach(
      (b) =>
        (b.onclick = () =>
          batch(
            b.dataset.batch,
            visible.filter((s) => selected.has(s.id)),
          )),
    );
    ask('empty-trash', () =>
      batch(
        'Delete',
        state.scripts.filter((s) => s.deletedAt),
      ),
    );
    for (const id of ['quick-mcp', 'access-switch'])
      ask(id, () =>
        execute(async () => {
          try {
            await api.toggleMcp();
          } finally {
            await refreshData();
            $('permissionResult').hidden = true;
          }
        }),
      );
    ask('connections-refresh', () =>
      execute(async () => {
        await refreshOverview();
        await refreshData();
      }),
    );
    ask('sync-here', () =>
      execute(async () => {
        await manage('engine.reconcile');
        await refreshOverview();
        await refreshData();
        toast('This profile is synchronized.');
      }),
    );
    ask('events-refresh', () => execute(refreshData));
    ask('events-export', () =>
      api.download('scriptmcp-activity.json', JSON.stringify(filteredEvents(), null, 2), 'application/json'),
    );
    $('event-query').oninput = showEvents;
    $('event-kind').onchange = showEvents;
    ask('save-snapshot', () =>
      execute(async () => {
        const rows = await listSnapshots();
        if (rows.length >= 8 && !confirm('Saving another snapshot replaces the oldest one. Continue?'))
          return;
        await createSnapshot(await manage('scripts.export'));
        await showSnapshots();
        toast('Snapshot saved in this browser.');
      }),
    );
    ask('export-library', () => execute(api.exportBackup));
    ask('import-library', () => $('backup-file-input').click());
    ask('view-drafts', () =>
      execute(async () => {
        await api.refreshRecovery();
        if (!state.recoveryEntries.length) {
          if (dirty().any) route('editor');
          else toast('No unsaved drafts.');
          return;
        }
        $('recovery-panel').open = true;
        $('recovery-select').focus();
        $('recovery-panel').scrollIntoView({ block: 'nearest' });
      }),
    );
    for (const [attr, key] of [
      ['theme-value', 'theme'],
      ['density', 'density'],
      ['accent', 'accent'],
    ]) {
      document
        .querySelectorAll('button[data-' + attr + ']')
        .forEach((b) => (b.onclick = () => savePreferences({ [key]: b.getAttribute('data-' + attr) })));
    }
    document
      .querySelectorAll('[data-setting]')
      .forEach(
        (b) => (b.onclick = () => savePreferences({ [b.dataset.setting]: !prefs[b.dataset.setting] })),
      );
    document
      .querySelectorAll('[data-input]')
      .forEach(
        (b) =>
          (b.onclick = () =>
            execute(() => setPolicy({ [b.dataset.input]: !policy.settings[b.dataset.input] }))),
      );
    for (const id of ['stop-native', 'stop-input'])
      ask(id, () => setPolicy({}, true).catch((error) => announce(error.message, true)));
    ask('test-input', () =>
      execute(async () => {
        await refreshData();
        showResult();
      }),
    );
    $('trial').onchange = () => {
      $('permissionResult').hidden = true;
    };
    $('retention').onchange = () => savePreferences({ retention: Number($('retention').value) });
    ask('smaller', () => savePreferences({ font: prefs.font - 1 }));
    ask('larger', () => savePreferences({ font: prefs.font + 1 }));
    ask('reset-settings', () => {
      if (
        confirm(
          'Reset appearance, editor and activity settings? Your access policy, scripts and snapshots stay unchanged.',
        )
      )
        savePreferences(defaults);
    });
    addEventListener('popstate', () => {
      if (location.hash !== '#connection') route(location.hash.slice(1), false);
    });
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.isComposing || document.querySelector('dialog[open]')) return;
        if (document.body.classList.contains('menuopen')) {
          if (e.key === 'Escape') {
            rail(false);
            $('expand-rail').focus();
          }
          if (e.key === 'Tab') {
            const buttons = [...$('rail').querySelectorAll('button')].filter((b) => b.offsetWidth);
            if (e.shiftKey && e.target === buttons[0]) {
              e.preventDefault();
              buttons.at(-1).focus();
            } else if (!e.shiftKey && e.target === buttons.at(-1)) {
              e.preventDefault();
              buttons[0].focus();
            }
          }
          return;
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
          e.preventDefault();
          palette();
          return;
        }
        if (e.target.closest('input,select,textarea,[contenteditable]') || e.ctrlKey || e.altKey || e.metaKey)
          return;
        if (e.key === '?') help();
        if (e.key === '/') {
          const field = isList()
            ? 'query'
            : page === 'activity'
              ? 'event-query'
              : page === 'split'
                ? 'script-search'
                : null;
          if (field) {
            e.preventDefault();
            $(field).focus();
          }
        }
      },
      true,
    );
  }
  function fitSearch() {
    $('query').placeholder = $('query').clientWidth < 230 ? 'Search scripts…' : 'Search scripts or sites…';
  }
  return {
    async start() {
      try {
        prefs = preferences((await browser.storage.local.get(prefKey))[prefKey]);
      } catch (error) {
        announce('Could not read appearance. ' + error.message, true);
      }
      bind();
      renderSettings();
      route(location.hash.slice(1), false);
      loaded = true;
      fitSearch();
      if (page === 'editor' || page === 'split') editors[state.pane].requestMeasure();
      await refreshData();
      gridKey = '';
      renderList();
    },
    refresh() {
      if (!loaded) return;
      syncControls();
      renderList();
      if (page === 'connections') showProfiles();
    },
    poll() {
      if (loaded) refreshData().catch((error) => announce(error.message, true));
    },
    controls() {
      if (loaded) syncControls();
    },
    editor() {
      if (page !== 'split') route('editor');
    },
    activeEditor() {
      return ['editor', 'split'].includes(page);
    },
    home() {
      if (page !== 'split') route('scripts');
    },
    toggleWrap() {
      savePreferences({ wrap: !prefs.wrap });
    },
  };
}
