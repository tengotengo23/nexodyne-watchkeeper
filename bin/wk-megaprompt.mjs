#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const agents = ['codex', 'claude', 'gemini'];
const valid = x => typeof x === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(x);
const check = (ok, why) => { if (!ok) throw Error(why); };
const subset = (a, b) => a.filter(x => b.includes(x));
const minus = (a, b) => a.filter(x => !b.includes(x));
function list(items) {
  check(Array.isArray(items) && items.every(valid) && new Set(items).size === items.length, 'invalid-list');
  return items;
}

// Only local, already-approved skill identifiers enter this planner. The active
// client resolves and reads its own SKILL.md when the corresponding step starts.
export function plan({mode, tasks}) {
  check(['solo','trio'].includes(mode) && Array.isArray(tasks) && tasks.length && tasks.length <= 150, 'invalid-plan');
  const ids = list(tasks.map(t => t.id));
  const owners = new Set();
  for (const t of tasks) {
    check(agents.includes(t.agent), 'invalid-client');
    owners.add(t.agent);
    check(list(t.skills ?? []).length <= 2, 'split-skills');
    check(list(t.after ?? []).every(x => ids.includes(x)), 'missing-dependency');
  }
  check(owners.size === (mode === 'solo' ? 1 : 3), 'wrong-team');
  function schedule(group) {
    const completed = new Set(), active = new Map(), steps = [];
    let loads = 0;
    while (completed.size < tasks.length) {
      const ready = tasks.filter(t => !completed.has(t.id) && (t.after ?? []).every(x => completed.has(x)));
      check(ready.length, 'dependency-cycle');
      // Never move another client's job ahead to improve local skill reuse.
      const first = ready[0], previous = active.get(first.agent) ?? [];
      let task = first;
      if (group && previous.length) {
        const cost = t => minus(t.skills ?? [],previous).length + minus(previous,t.skills ?? []).length;
        for (const t of ready) {
          if (t.agent === first.agent && subset(previous,t.skills ?? []).length && cost(t) < cost(task)) task = t;
        }
      }
      const {id,agent,skills = [],after = []} = task;
      const load = minus(skills,previous);
      steps.push({id,agent,after,unload:minus(previous,skills),keep:subset(previous,skills),load});
      active.set(agent,skills);
      loads += load.length;
      completed.add(id);
    }
    return {steps,loads,release:Object.fromEntries(active)};
  }
  const base = schedule(false), grouped = schedule(true);
  const selected = grouped.loads < base.loads ? grouped : base;
  // One local lookup for the entire schedule. Never forward briefs or task text.
  const coding = tasks.filter(t => t.kind != null || t.target != null || t.language != null);
  if (coding.length) {
    const script = fileURLToPath(new URL('../reprompt/scripts/wk_language.py', import.meta.url));
    const input = JSON.stringify(coding.map(({kind, target, language}) => ({kind, target, language})));
    const p = spawnSync(process.platform === 'darwin' ? '/usr/bin/python3' : 'python3',
      ['-IBS', script], {input, encoding:'utf8', timeout:3000});
    check(p.status === 0, 'invalid-language-plan');
    const choices = JSON.parse(p.stdout);
    const byId = new Map(coding.map(({id}, i) => [id, choices[i]]));
    for (const step of selected.steps) if (byId.has(step.id)) Object.assign(step, byId.get(step.id));
  }
  return {mode,originalLoads:base.loads,...selected};
}

// Offline scheduling and language selection. Never start a worker.
if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  try {
    const home = process.env.WK_HOME || path.join(os.homedir(),'.wk');
    for (const dir of [home, path.join(os.homedir(),'.wk'), path.resolve('.wk')])
      check(!fs.lstatSync(path.join(dir,'KILL'),{throwIfNoEntry:false}), 'stopped');
    check(process.argv.length===3 && process.argv[2]==='plan','usage');
    console.log(JSON.stringify(plan(JSON.parse(fs.readFileSync(0,'utf8')))));
  } catch { console.error('Plan unavailable. Check inputs and stop switch.'); process.exitCode=1; }
}
