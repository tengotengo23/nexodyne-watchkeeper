// P2-298: the short how-to after install. One text (config/howto.json) for every place that shows it: wk setup, wk help,
// wk-antigravity install, wk-graphify install, the start hook (core/hook_bus.py reads the same file) and the W panel.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOWTO_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'config', 'howto.json');
const line = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n) : '');

// { edition, title, steps } or null when the file is missing or not as expected.
export function howto(file = HOWTO_FILE) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const steps = (Array.isArray(j && j.steps) ? j.steps : []).map(s => line(s, 300)).filter(Boolean).slice(0, 8);
    if (!steps.length || !Number.isInteger(j.edition) || j.edition < 1) return null;
    return { edition: j.edition, title: line(j.title, 80) || 'How to use Watchkeeper', steps };
  } catch { return null; }
}

// The title and the numbered steps; '' when there is no how-to.
export function howtoText(h = howto()) {
  return h ? [h.title, ...h.steps.map((s, i) => `${i + 1}. ${s}`)].join('\n') : '';
}
