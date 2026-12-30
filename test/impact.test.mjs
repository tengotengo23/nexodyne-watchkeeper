import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {testCommand, status} from '../bin/wk-test-status.mjs';
import {compact} from '../bin/wk-diagnostics.mjs';
import {plan} from '../bin/wk-megaprompt.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const script = root + 'bin/wk-run';
// Use a valid shell command spelling for evidence. The raw filesystem path
// passed to spawnSync can itself contain spaces and is not a shell command.
const invocation = '/opt/watchkeeper/bin/wk-run --affected node --test';
const suite = ['node','--test'];
// These fixtures execute the Unix Bash entry point with /usr/bin/git.
const shellTest = (name, fn) => test(name, {
  skip: process.platform === 'win32' && 'requires a POSIX shell and file permissions'
}, fn);
const sample = {
  'src/add.mjs': 'export const add = x => x + 1',
  'src/index.mjs': 'export {add} from "./add.mjs"',
  'math.test.mjs': 'import {add} from "./src/index.mjs"; import test from "node:test"; import assert from "node:assert/strict"; test("math rule",()=>assert.equal(add(1),2));',
  'other.test.mjs': 'import test from "node:test"; test("unrelated check",()=>{});',
};
function fixture(t, files=sample) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'wk impact-')));
  t.after(()=>fs.rmSync(dir,{recursive:true, force:true}));
  const cwd=path.join(dir,'repo'), wk=path.join(dir,'.wk');
  fs.mkdirSync(cwd); fs.mkdirSync(wk);
  fs.writeFileSync(path.join(wk,'selective.json'),'{"enabled":true}');
  const env={HOME:dir,WK_HOME:wk,PATH:path.dirname(process.execPath)+':/usr/bin:/bin',REPROMPT_DATA_DIR:dir,PLUGIN_DATA:dir,
    GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',PYTHONDONTWRITEBYTECODE:'1'};
  function run(exe, args, {extra={},input,rc=0}={}) {
    const p=spawnSync(exe,args,{cwd,env:{...env,...extra},encoding:'utf8',timeout:15000,input});
    assert.equal(p.status,rc,p.stdout+'\n'+p.stderr);
    return p.stdout;
  }
  function put(name, body) {
    fs.mkdirSync(path.dirname(path.join(cwd,name)),{recursive:true});
    fs.writeFileSync(path.join(cwd,name), body);
  }
  for(const [f,s] of Object.entries(files)) put(f,s);
  const git=(...args)=>run('/usr/bin/git',['-c','core.hooksPath=/dev/null',...args]);
  git('init','-q'); git('add','.');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','baseline');
  const change=()=>put('src/add.mjs',sample['src/add.mjs']+';\n');
  const preview=(args=suite,extra={})=>run(script,['--plan',...args],{extra});
  return {dir,cwd,run,put,git,change,preview,wk};
}

shellTest('the runner keeps its log private and respects the command’s file creation mask',t=>{
  const {run,cwd}=fixture(t);
  const out=run('/bin/bash',['-c','umask 027 && exec "$@"','test-runner',script,
    process.execPath,'-e','require("node:fs").writeFileSync("created","ok")']);
  const mode=file=>fs.statSync(path.join(cwd,file)).mode & 0o777;
  assert.equal(mode('created'),0o640);
  assert.equal(mode(out.match(/WK_LOG=([^\n]+)/)[1]),0o600);
});

shellTest('plan is read-only, traces re-exports, selects tests and keeps ordinary commands unchanged',t=>{
  const {run,change,preview,git,cwd}=fixture(t);
  assert.match(preview(), /full command, no local delta/);
  change();
  assert.match(preview(), /focused 1\/2.*\ndependents .*index.mjs.*\ntests .*math.test.mjs/);
  assert.ok(!fs.existsSync(path.join(cwd,'.wk')));
  git('add','src/add.mjs');
  const report=run(script,['--affected',...suite]);
  assert.match(report,/focused 1\/2/);
  assert.match(report,/(?:#|ℹ) tests 1/);
  assert.equal(status(invocation,report),'pass');
  assert.equal(status('"'+script+'" --affected node --test',report),'pass');
  assert.ok(testCommand('"$HOME/.wk/codex-runtime/current/bin/wk-run" --affected python3 -m pytest'));
  assert.ok(testCommand('"'+script+'" --affected node --test'));
  assert.ok(!testCommand('"'+script+'" --plan node --test'));
  assert.ok(!testCommand('"'+script+'" --affected node --test | head'));
  assert.match(run(script,suite),/(?:#|ℹ) tests 2/);
  assert.match(preview(suite,{CI:'true'}),/full command/);
});

shellTest('unknown readers and declared dependents are retained without running modules at plan time',t=>{
  const {preview,change,cwd}=fixture(t,{...sample,
    'dynamic.test.mjs':'import("./src/add.mjs"); throw Error("never execute this")',
    'side.test.mjs':'import fs from "node:fs"; fs.writeFileSync("touched","true")',
    'extra.test.mjs':'export {}',
    'invariant.test.mjs':'export {}',
    '.wk-impact.json':JSON.stringify({depends:{'extra.test.mjs':['src/add.mjs']},always:['invariant.test.mjs']})});
  change();
  const text=preview();
  assert.match(text,/focused 5\/6/);
  for(const word of ['extra.test','dynamic.test','invariant.test','math.test','side.test'])assert.ok(text.includes(word));
  assert.doesNotMatch(text,/other.test/);
  assert.ok(!fs.existsSync(path.join(cwd,'touched')));
});

shellTest('new tests, untested edits, config, deletions, stop and invalid suite',t=>{
  const {put,preview,run,wk,cwd}=fixture(t);
  put('new.test.mjs',sample['other.test.mjs']);
  assert.match(preview(),/focused 1\/3/);
  put('unused.mjs','export const a=1');
  assert.match(preview(),/full command, change without a known test/);
  put('package.json','{}');
  assert.match(preview(),/full command/);
  fs.unlinkSync(path.join(cwd,'src/add.mjs'));
  assert.match(preview(),/full command/);
  assert.match(run(script,['--affected','node','--test','other.test.mjs'],{rc:64}),/original|explicit/);
  fs.writeFileSync(path.join(wk,'KILL'),'');
  assert.match(run(script,['--affected',...suite],{rc:77}),/paused/);
});

shellTest('failed focused test preserves true exit and first useful error',t=>{
  const {put,run}=fixture(t);
  put('src/add.mjs','export const add = () => 99');
  const out=run(script,['--affected',...suite],{rc:1});
  assert.match(out,/focused 1\/2/);
  assert.match(out,/AssertionError|Expected|math rule/);
  assert.match(out,/WK_EXIT=1/);
  assert.equal(status(invocation,out),'fail');
});

shellTest('reject stale success after a test edits the source tree',t=>{
  const {change,run}=fixture(t,{...sample,'mutates.test.mjs':'import fs from "node:fs"; fs.appendFileSync("src/add.mjs", "\\n")'});
  change();
  assert.match(run(script,['--affected',...suite],{rc:75}),/changed while testing/);
});

shellTest('CommonJS and type-stripped modules are parsed without project loaders',t=>{
  const {put,preview}=fixture(t,{
    'add.cjs':'module.exports = 1', 'math.test.cjs':'const n = require("./add.cjs");',
    'other.test.cjs':'const strict = require("node:assert/strict");',
    'a.ts':'export const x: number = 1;', 'a.test.ts':'import {x} from "./a.ts";',
    'dynamic.test.cjs':'require(name);'});
  put('add.cjs','module.exports = 2');
  put('a.ts','export const x: number = 2;');
  const summary=preview();
  if (Number(process.versions.node.split('.')[0])>=24) assert.match(summary,/focused 3\/4/);
  else assert.match(summary,/focused 3\/4|full command/);
  assert.doesNotMatch(summary,/other.test.cjs/);
});

shellTest('malformed maps, ignored tests and CI cannot narrow a suite',t=>{
  const {change,preview,put}=fixture(t,{...sample,'.gitignore':'ignored.test.mjs\n','.wk-impact.json':'{"always":["missing.test.mjs"]}'});
  change();
  assert.match(preview(),/full command, invalid contract/);
  put('ignored.test.mjs','export {}');
  assert.match(preview(),/full command/);
  assert.match(preview(suite,{CI:'1'}),/full command, CI/);
});

shellTest('an ignored test alone prevents narrowing',t=>{
  const {change,preview,put}=fixture(t,{...sample,'.gitignore':'ignored.test.mjs\n'});
  change();
  put('ignored.test.mjs','export {}');
  assert.match(preview(),/full command, ignored tests/);
});

shellTest('Python AST resolves transitive and relative imports and keeps opaque tests',t=>{
  const {put,preview}=fixture(t,{
    'lib/__init__.py':'', 'lib/leaf.py':'x=2', 'lib/mod.py':'from .leaf import x',
    'tests/test_a.py':'from lib.mod import x\ndef test_ok(): assert x==2',
    'tests/test_b.py':'def test_b(): assert True', 'io_test.py':'import importlib'});
  put('lib/leaf.py','x=3');
  const res=preview(['python3','-m','pytest']);
  assert.match(res,/focused 2\/3/);
  assert.match(res,/test_a.py/);
  assert.match(res,/io_test.py/);
  put('conftest.py','');
  assert.match(preview(['pytest']),/full command/);
});

test('concise messages retain failure or unknown signals obscured by long output',()=>{
  const noise='progress\n'.repeat(150);
  const report=compact('password' + '=' + 'synthetic-value\nError: first problem\n'+noise+'# fail 2\n'+noise,0);
  assert.match(report,/first problem/);
  assert.doesNotMatch(report,/synthetic-value/);
  assert.ok(report.length < 400);
  assert.equal(status('wk-run node --test',{exit_code:0,stdout:report}),'fail');
  assert.match(compact('# tests 0\n'+noise,0),/WK_REPORT=unknown/);
  assert.equal(status('wk-run --affected node --test',{exit_code:0}),'unknown');
  for (const s of ['wk-run --plan node --test','wk-run --affected echo node --test','wk-run --affected pytest --help'])
    assert.ok(!testCommand(s));
  assert.ok(testCommand(invocation));
});

shellTest('per-step language choice stays with its task during scheduling, rejects traversal',t=>{
  const {run,put}=fixture(t);
  put('api/go.mod','module example');
  const choices=JSON.parse(run(script,['--language'],{input:JSON.stringify([
    {kind:'ios'}, {kind:'web'}, {kind:'automation'}, {kind:'service',target:'api'},
    {target:'x.swift'}, {target:'x.swift',language:'Rust'}, {kind:'systems'}])}));
  assert.deepEqual(choices.map(r=>r.language),['Swift','TypeScript','Python','Go','Swift','Rust','Rust']);
  const tasks=['a','b','c'].map((id,i)=>({id,agent:'codex',target:['app.kt','main.py','ui.ts'][i],skills:[id==='b'?'two':'one']}));
  assert.deepEqual(plan({mode:'solo',tasks}).steps.map(s=>s.language),['Kotlin','TypeScript','Python']);
  assert.throws(()=>plan({mode:'solo',tasks:[{...tasks[0],target:'../other'}]}));
});

shellTest('project-aware suggestions reach Claude and Gemini intake adapters and stay out of chat and raw messages',t=>{
  const {put,run,cwd}=fixture(t);
  put('tsconfig.json','{}');
  for (const [client,file] of Object.entries({
      claude:'reprompt/claude-code-plugin/bin/run-inline-hook.py', gemini:'reprompt/scripts/reprompt_inline_hook.py'})){
    let i=0;
    const send=prompt=>run('/usr/bin/python3',['-B',root+file],{input:JSON.stringify({
      hook_event_name:'UserPromptSubmit',cwd,prompt,lastUserInput:prompt,session_id:client,turn_id:String(++i),conversationId:client})});
    assert.doesNotMatch(send('How does an iOS app work?'),/--affected/);
    assert.doesNotMatch(send(':raw Build a dashboard'),/--affected/);
    assert.match(send('Build a dashboard'),/Consider TypeScript.*--affected/);
    assert.doesNotMatch(send('Build a dashboard'),/--affected/);
  }
});
