// Keep the original log private and preserve status evidence before reducing output.
import fs from 'node:fs';
import {status} from './wk-test-status.mjs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const diagnostic = /^(?:not ok\b|FAIL\b|FAILED\b|[✖×]|E\s+|Traceback|error\b)|\b(?:[A-Za-z]*Error|panic|expected|actual|assertion failed)\b|[.:]\d+[:(]\d+/i;
const totals = /^(?:[ℹ#] (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) |Tests:|Test Suites:|Ran \d+ tests?|OK\b|(?:=+\s*)?\d+ (?:passed|failed|errors?|skipped)\b|WK_IMPACT )/;
const secret = /(?:\b(?:authorization|password|passwd|cookie|token|secret|api[_-]?key|access[_-]?token)\b["']?\s*[:=]|\bbearer\s+\S|(?:sk-|ghp_|AKIA|eyJ)[\w-]{10,}|-----BEGIN .*PRIVATE KEY-----)/i;
const clean = s => secret.test(s) ? '[sensitive line omitted]' :
  s.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/WK_(?:LOG|EXIT)=/g, '[marker]').slice(0, 200);

export function compact(raw, rc, oversized=false) {
  const plain = raw.replace(/\x1b\[[0-9;]*m/g,'').replaceAll('\r','');
  const state = oversized ? 'unknown' : status('', {stdout:plain,exit_code:rc});
  const lines = plain.trimEnd().split('\n');
  const keep = new Set();
  if (lines.length <= 20) lines.forEach((_,i)=>keep.add(i));
  else {
    let n = 0;
    for (let i=0; i<lines.length && n<3; i++) {
      if (!keep.has(i) && diagnostic.test(lines[i])) {
        for (let j=i; j<Math.min(lines.length,i+3); j++) keep.add(j);
        n++;
      }
    }
    if (lines[0].startsWith('WK_IMPACT ')) keep.add(0);
    for (let i=lines.length-1; i>=0 && keep.size<20; i--) if (totals.test(lines[i])) keep.add(i);
    for (let i=lines.length-1; i>=0 && keep.size<(rc ? 20 : 10); i--) keep.add(i);
  }
  const output = [...keep].sort((a,b)=>a-b).map(i=>clean(lines[i]));
  if (!rc && state !== 'pass') output.unshift('WK_REPORT='+state);
  return output.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [file, code] = process.argv.slice(2);
  const size=fs.statSync(file).size, bound=4*1024*1024;
  if (size<=bound) console.log(compact(fs.readFileSync(file,'utf8'),Number(code)));
  else {
    const fd=fs.openSync(file,'r'), data=Buffer.alloc(bound);
    fs.readSync(fd,data,0,bound/2,0);
    fs.readSync(fd,data,bound/2,bound/2,size-bound/2);
    fs.closeSync(fd);
    console.log(compact(data.toString('utf8'),Number(code),true));
  }
}
