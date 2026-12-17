import { urlMatches } from '../lib/metadata.js';

export const defaults = Object.freeze({
  theme: 'midnight',
  density: 'default',
  accent: 'Violet',
  font: 14,
  wrap: true,
  reduce: false,
  large: false,
  retention: 100,
  collapsed: false,
});
export function preferences(input = {}) {
  const out = { ...defaults };
  for (const [key, choices] of Object.entries({
    theme: ['midnight', 'graphite', 'contrast'],
    density: ['compact', 'default', 'roomy'],
    accent: ['Violet', 'Sky', 'Mint'],
    retention: [25, 50, 100, 250],
  }))
    if (choices.includes(input?.[key])) out[key] = input[key];
  for (const key of ['wrap', 'large', 'reduce', 'collapsed'])
    if (typeof input?.[key] === 'boolean') out[key] = input[key];
  if (Number.isInteger(input?.font)) out.font = Math.min(24, Math.max(11, input.font));
  return out;
}

export function domains(script) {
  const names = new Set();
  for (const rule of [...(script.matches || []), ...(script.includes || [])]) {
    const site = rule.replace(/^[\w*]+:\/\//, '').split('/')[0];
    names.add(site === '*' || rule === '<all_urls>' ? 'All sites' : site || rule);
  }
  return [...names];
}
export function matches(script, query) {
  const q = query.trim();
  if (!q) return true;
  if (/^https?:\/\//i.test(q)) {
    try {
      return urlMatches(script, q);
    } catch {
      return false;
    }
  }
  return [
    script.name,
    script.namespace,
    script.filename,
    script.filePath,
    script.version,
    script.description,
    ...(script.matches || []),
    ...(script.includes || []),
    ...(script.excludeMatches || []),
    ...(script.excludes || []),
  ].some((v) => v?.toLocaleLowerCase().includes(q.toLocaleLowerCase()));
}

/** Bounded recent receipts, never an extrapolated total. */
export function summarize(entries, now = Date.now()) {
  const daily = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - 6 + i);
    return { at: d.getTime(), count: 0 };
  });
  const byId = new Map();
  for (const entry of entries) {
    const time = Date.parse(entry.updatedAt);
    if (!Number.isFinite(time) || time > now + 60000) continue;
    const day = daily.findLast((d) => d.at <= time);
    if (day) day.count++;
    const existing = byId.get(entry.scriptId);
    const record = existing || { count: 0, time: 0 };
    record.count++;
    if (time > record.time) Object.assign(record, { time, entry });
    byId.set(entry.scriptId, record);
  }
  return { daily, byId };
}
export function relativeTime(t, now = Date.now()) {
  if (!t) return '—';
  const m = Math.max(0, Math.floor((now - t) / 60000));
  return m < 1
    ? 'Just now'
    : m < 60
      ? m + ' min ago'
      : m < 1440
        ? Math.floor(m / 60) + ' hr ago'
        : Math.floor(m / 1440) + 'd ago';
}

/** Never propagate an obsolete selection or replace a different revision during undo. */
export async function changeBatch(action, items, write) {
  const ok = [],
    failed = [];
  for (const item of items) {
    try {
      const toggle = action === 'Enable' || action === 'Disable';
      const op = toggle ? 'toggle' : { Trash: 'delete', Restore: 'restore', Delete: 'purge' }[action];
      if (!op) throw Error('Unknown operation.');
      const result = await write('scripts.' + op, {
        id: item.id,
        expectedRevision: item.revision,
        ...(toggle ? { enabled: action === 'Enable' } : {}),
      });
      ok.push({ id: item.id, revision: result.script?.revision, name: item.name, enabled: item.enabled });
    } catch (error) {
      failed.push({ name: item.name, message: error.message, id: item.id });
      if (['HOST_TIMEOUT', 'HOST_UNAVAILABLE', 'DISCONNECTED', 'NO_RESPONSE'].includes(error.code)) {
        for (const next of items.slice(ok.length + failed.length))
          failed.push({ name: next.name, message: 'Skipped after a connection failure.', id: next.id });
        break;
      }
    }
  }
  return { ok, failed };
}
