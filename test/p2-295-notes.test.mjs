import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { run } from '../bin/wk-notes.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'wk-notes.mjs');

const PAGE = `# Notes
## Needs you
- [ ] **Sign the release** (P2-900): passphrase needed. 25 Nov
  second line
- [ ] **Old plain item** from 1 Oct
- Plain bullet without a box, Q77
### Group A
* [ ] **Starred item** 2026-11-20

## Done
- **Finished work** (P2-800)
- [x] **Checked elsewhere**
`;
const NOW = new Date('2026-11-30T12:00:00Z');
function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'p295n-'));
  const proj = path.join(home, 'proj'); fs.mkdirSync(proj);
  const page = path.join(proj, 'NOTES_FOR_MASTER.md'); fs.writeFileSync(page, PAGE);
  const env = { ...process.env, WK_HOME: home };
  process.env.WK_HOME = home;
  const go = argv => { let o = ''; const code = run([...argv, '--project', proj], { now: NOW, out: s => { o += s; }, env }); return { code, o }; };
  return { home, proj, page, go };
}

test('scan finds every item shape and closes done ones', () => {
  const { go } = setup();
  const r = go(['scan', '--json']); assert.equal(r.code, 0);
  const j = JSON.parse(r.o); const items = j.items || j;
  assert.equal(items.length, 6);
  assert.equal(items.filter(i => i.open).length, 4);
  assert.ok(items.some(i => i.title === 'Sign the release' && i.refs.includes('P2-900')));
});

test('ids are stable across scans and the page is never modified', () => {
  const { go, page } = setup();
  const before = fs.readFileSync(page);
  const a = go(['next', '--json']); const b = go(['scan', '--quiet']); const c = go(['next', '--json']);
  assert.equal(b.code, 0);
  assert.deepEqual(JSON.parse(a.o).map(i => i.id), JSON.parse(c.o).map(i => i.id));
  go(['mark', JSON.parse(a.o)[0].id, '--class', 'owner', '--why', 'needs signature']); go(['report', '--md']);
  assert.ok(before.equals(fs.readFileSync(page)));
});

test('21-day suggestion, mark, changed body, check and brief', () => {
  const { go, page } = setup();
  go(['scan', '--quiet']);
  const next = JSON.parse(go(['next', '--json']).o);
  const old = next.find(i => i.title === 'Old plain item');
  assert.equal(old.suggest, 'stale');
  assert.notEqual(next.find(i => i.title === 'Sign the release').suggest, 'stale');
  assert.equal(go(['check']).code, 1);
  const id = next.find(i => i.title === 'Sign the release').id;
  assert.equal(go(['mark', id, '--class', 'owner', '--why', 'passphrase']).code, 0);
  assert.equal(go(['mark', id, '--class', 'bogus']).code, 2);
  fs.writeFileSync(page, fs.readFileSync(page, 'utf8').replace('second line', 'second line changed'));
  const again = JSON.parse(go(['next', '--json']).o).find(i => i.id === id);
  assert.equal(again.changed, true); assert.equal(again.was, 'owner');
  const brief = go(['brief']).o.trim(); assert.ok(brief.length <= 160 && brief.startsWith('Notes desk:'));
});

test('a long list through a pipe arrives whole, and the exit code still says what happened', () => {
  const { home, proj, page } = setup();
  const before = '# Notes\n## Needs you\n' + Array.from({ length: 700 }, (_, i) => `- [ ] **Item number ${i}** (P2-${i}): ${'words '.repeat(20)}25 Nov`).join('\n') + '\n';
  fs.writeFileSync(page, before);
  const env = { ...process.env, WK_HOME: home };
  const r = spawnSync(process.execPath, [CLI, 'list', '--json', '--project', proj], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.length > 200000, 'the list is longer than one pipe buffer');
  assert.equal(JSON.parse(r.stdout).length, 700);
  assert.equal(spawnSync(process.execPath, [CLI, 'check', '--project', proj], { encoding: 'utf8', env }).status, 1);
  assert.equal(spawnSync(process.execPath, [CLI, 'nonsense', '--project', proj], { encoding: 'utf8', env }).status, 2);
  assert.equal(fs.readFileSync(page, 'utf8'), before);
});

test('report lists stale once and never deletes; no page gives empty brief', () => {
  const { go, proj } = setup();
  const next = JSON.parse(go(['next', '--json']).o);
  const old = next.find(i => i.title === 'Old plain item');
  assert.equal(go(['mark', old.id, '--class', 'stale', '--why', 'overtaken']).code, 0);
  assert.match(go(['report']).o, /Old plain item/);
  assert.doesNotMatch(go(['report']).o, /Old plain item/);
  assert.equal(go(['show', old.id]).code, 0);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'p295e-'));
  let o = ''; run(['brief', '--project', empty], { now: NOW, out: s => { o += s; }, env: process.env });
  assert.equal(o, '');
});
