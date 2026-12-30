// Use structured process and runner evidence. No inference from words in test names.
// Normalise only a quoted absolute runner path, never arbitrary shell syntax.
function runnerCommand(command) {
  return String(command).replace(/^\s*(["'])(?:\/[\w. /-]+\/wk-run|\$HOME\/\.wk\/codex-runtime\/current\/bin\/wk-run)\1(?=\s)/, 'wk-run');
}
export function status(command,r) {
  command=runnerCommand(command);
  const codes=[r?.exit_code,r?.exitCode,r?.metadata?.exit_code,r?.code].filter(Number.isInteger);
  if (r?.is_error===true || r?.interrupted===true || r?.cancelled===true || r?.timedOut===true || r?.killed===true || (typeof r?.signal==='string' && r.signal.length>0) || codes.some(x=>x!==0)) return 'fail';
  const out=(typeof r==='string'?r:[r?.stdout,r?.stderr,r?.output,r?.content].filter(x=>typeof x==='string').join('\n'))
    .replace(/\x1b\[[0-9;]*m/g,'').replaceAll('\r','').trim();
  const wrapper=/^\s*(?:[\w./-]+\/)?wk-run\s/.test(command);
  const tail=wrapper && /(?:^|\n)WK_EXIT=(\d+) WK_LOG=\.wk\/logs\/[\w.-]+$/.exec(out);
  if (tail && +tail[1]!==0) return 'fail';
  const report=tail?out.slice(0,tail.index).trimEnd():out;
  if (wrapper && /^WK_REPORT=fail$/m.test(report)) return 'fail';
  if (wrapper && /^WK_REPORT=unknown$/m.test(report)) return 'unknown';
  if (/^\s*(?:[\w./-]+\/)?wk-run\s+--affected\s/.test(command)) {
    if (!tail || !/^WK_IMPACT (?:focused |full command, )/m.test(report)) return 'unknown';
    if (!/^(?:[ℹ#] pass [1-9]\d*$|(?:=+\s*)?[1-9]\d* passed\b)/m.test(report)) return 'unknown';
  }
  if (/^(?:[ℹ#] (?:fail|cancelled) [1-9]\d*|not ok \d+.*|Tests:\s+.*\b[1-9]\d*\s+failed.*|FAILED(?: \(.*\))?|FAIL(?:\s+.*)?)$/m.test(report) ||
      /^(?:=+ )?[1-9]\d* (?:failed|errors?)(?:,| in |$)/m.test(report) || /^(?:=+ )?[\d ,\w]*, [1-9]\d* (?:failed|errors?)(?:,| in |$)/m.test(report)) return 'fail';
  if (/^(?:[ℹ#] (?:tests|pass) 0|Ran 0 tests?.*|no tests ran.*|Tests:\s+0 total.*|(?:=+\s*)?0 passed(?:,| in |$))/mi.test(report)) return 'unknown';
  const jestLine=/^Tests:\s+([^\n]*?\b(\d+)\s+total)\s*$/m.exec(report);
  if (jestLine) {
    const total=+jestLine[2];
    const parts=[...jestLine[1].matchAll(/\b(\d+)\s+(?:passed|failed|skipped|pending|todo)\b/g)].map(m=>+m[1]);
    if (total===0 || (parts.length && parts.reduce((a,b)=>a+b,0)!==total)) return 'unknown';
  }
  const tapTests=/^[ℹ#] tests (\d+)$/m.exec(report);
  if (tapTests) {
    const nVal=name=>{const m=new RegExp(`^[ℹ#] ${name} (\\d+)$`,'m').exec(report); return m?+m[1]:null;};
    const pass=nVal('pass'), fail=nVal('fail'), cancel=nVal('cancelled'), skip=nVal('skipped'), todo=nVal('todo');
    if (+tapTests[1]===0 || pass===null) return 'unknown';
    if (pass+(fail??0)+(cancel??0)+(skip??0)+(todo??0)!==+tapTests[1]) return 'unknown';
  }
  const uniRan=/(?:^|\n)Ran ([1-9]\d*) tests? in [\d.]+s(?:\n+([^\n]*))?/.exec(report);
  if (uniRan && !/^(?:OK|FAILED)(?: \(.*\))?$/.test((uniRan[2]||'').trim())) return 'unknown';
  const node=/(?:^|\n)[ℹ#] tests (\d+)\n[ℹ#] suites \d+\n[ℹ#] pass (\d+)\n[ℹ#] fail 0\n[ℹ#] cancelled 0\n[ℹ#] skipped (\d+)\n[ℹ#] todo (\d+)\n[ℹ#] duration_ms [\d.]+$/.exec(report);
  if (node && +node[1]!==+node[2]+ +node[3]+ +node[4]) return 'unknown';
  if (tail || codes.length) return 'pass';
  if (wrapper) return 'unknown';
  if (node && +node[2]>0) return 'pass';
  if (typeof r==='object' && /^# pass [1-9]\d*\n# fail 0$/.test(report)) return 'pass';
  if (/(?:^|\n)Ran [1-9]\d* tests? in [\d.]+s\s+OK(?: \(skipped=\d+\))?$/.test(report) ||
      /(?:^|\n)(?:=+\s*)?(?:0 failed, )?[1-9]\d* passed(?:, \d+ (?:skipped|warnings?|deselected|xfailed|xpassed|failed))* in [\d.]+s(?:\s*=+)?$/.test(report)) return 'pass';
  return 'unknown';
}

export function testCommand(cmd) {
  if (typeof cmd==='string') cmd=runnerCommand(cmd);
  if (typeof cmd!=='string' || /[\n;&|\x60<>]|\$\(/.test(cmd)) return false;
  if (/^(?:[\w./-]+\/)?wk-run\s+--affected\s/.test(cmd.trim()))
    return /^(?:[\w./-]+\/)?wk-run\s+--affected\s+(?:node\s+--test|pytest|python3?\s+-m\s+pytest)$/.test(cmd.trim());
  const naked=cmd.trim().replace(/^(?:[\w./-]+\/)?wk-run\s+(?:(?:[\w./-]+\/)?isolated\s+)?/,'');
  return /^(?:[\w./-]+\/)?(?:node\s+--test|npm\s+(?:run\s+)?test|pytest|go\s+test|cargo\s+test|swift\s+test|xcodebuild|vitest|jest|python(?:3(?:\.\d+)?)?\s+(?:-[IBS]+\s+)*(?:-m\s+(?:unittest|pytest)|[\w./-]*(?:test|spec)[\w./-]*\.py))(?:\s|$)/.test(naked);
}
