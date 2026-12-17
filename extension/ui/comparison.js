import { node } from './controls.js';
import { stableJSON } from '../lib/store.js';

/** Compare small changes with line numbers, retaining an exact full-text fallback. */
export function changes(from, to) {
  const a = from.split('\n'),
    b = to.split('\n');
  let start = 0,
    tail = 0;
  while (start < Math.min(a.length, b.length) && a[start] === b[start]) start++;
  while (start + tail < Math.min(a.length, b.length) && a.at(-tail - 1) === b.at(-tail - 1)) tail++;
  const x = a.length - start - tail,
    y = b.length - start - tail;
  if (x + y > 650 || (x + 1) * (y + 1) > 250000) return null;
  const matrix = Array.from({ length: x + 1 }, () => new Uint16Array(y + 1));
  for (let i = x - 1; i >= 0; i--)
    for (let j = y - 1; j >= 0; j--)
      matrix[i][j] =
        a[start + i] === b[start + j]
          ? matrix[i + 1][j + 1] + 1
          : Math.max(matrix[i + 1][j], matrix[i][j + 1]);
  let i = 0,
    j = 0;
  const lines = [];
  while (i < x || j < y) {
    if (i < x && j < y && a[start + i] === b[start + j]) {
      i++;
      j++;
    } else if (i < x && (j === y || matrix[i + 1][j] >= matrix[i][j + 1])) {
      lines.push({ kind: 'minus', line: start + i + 1, text: a[start + i++] });
    } else lines.push({ kind: 'plus', line: start + j + 1, text: b[start + j++] });
  }
  return lines;
}

function diff(root, from, to) {
  const lines = from.length + to.length > 160000 ? null : changes(from, to);
  if (!lines) {
    root.append(node('p', 'fine-print', 'Large change. Review both complete versions below.'));
    return;
  }
  if (!lines.length) {
    root.append(node('p', 'fine-print', 'No changes'));
    return;
  }
  const caption = node('div', 'diff-caption'),
    box = node('div', 'diff-block');
  caption.append(node('span', 'minus', '− Current'), node('span', 'plus', '+ Backup'));
  for (const { kind, line, text } of lines) {
    const item = node('div', 'delta ' + kind);
    item.append(
      node('span', '', String(line)),
      node('b', '', kind === 'plus' ? '+' : '−'),
      node('code', '', text || ' '),
    );
    box.append(item);
  }
  root.append(caption, box);
}
export function renderComparison(root, row) {
  if (row.target) diff(root, row.savedSource, row.entry.source);
  const full = node('details');
  full.append(node('summary', '', 'Full source'));
  if (row.target) full.append(node('strong', '', 'Saved source'), node('pre', '', row.savedSource));
  full.append(node('strong', '', 'Backup source'), node('pre', '', row.entry.source));
  if (!row.target) full.open = true;
  root.append(full);
  const a = row.savedValues || {},
    b = row.entry.values || {};
  if (stableJSON(a) !== stableJSON(b)) {
    const values = node('details');
    values.append(node('summary', '', 'Review stored values'));
    values.ontoggle = () => {
      if (!values.open || values.childElementCount > 1) return;
      const from = JSON.stringify(a, null, 2),
        to = JSON.stringify(b, null, 2);
      diff(values, from, to);
      values.append(
        node('strong', '', 'Current values'),
        node('pre', '', from),
        node('strong', '', 'Backup values'),
        node('pre', '', to),
      );
    };
    root.append(values);
  }
}
