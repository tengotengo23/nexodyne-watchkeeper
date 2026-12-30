// Parse only. No linking, evaluation, repository imports or package resolution.
import fs from 'node:fs';
import vm from 'node:vm';
import {isBuiltin} from 'node:module';
import * as modules from 'node:module';

function dependencies({source, ts}) {
  try {
    // Opaque runtime readers stay in every selection, as do all of their callers.
    if (/\b(?:eval|Function|createRequire|process|fetch|globalThis|WebAssembly|Worker|Deno|Bun|module\.require)\b|\bimport\s*(?:\(|\/|\.|\\)|\\u[0-9a-f{]/i.test(source)) return null;
    // Only direct literal CommonJS calls. Any indirect reference, expression
    // or escaped identifier keeps the entire caller chain in the run.
    const common = [];
    const rest = source.replace(/\brequire\s*\(\s*(['"])([^'"\\\n]+)\1\s*\)/g,
      (_, quote, name) => { common.push(name); return ' '; });
    if (/\brequire\b/.test(rest)) return null;
    if (ts) source = modules.stripTypeScriptTypes(source, {mode:'strip'});
    const mod = new vm.SourceTextModule(source);
    const specs = mod.moduleRequests?.map(r => r.specifier) ?? mod.dependencySpecifiers;
    const local = [];
    for (const name of [...specs, ...common]) {
      if (isBuiltin(name)) {
        if (!/^(?:node:)?(?:assert(?:\/strict)?|test(?:\/reporters)?|util|path|url|events|buffer|crypto|os|string_decoder|timers(?:\/promises)?|querystring|stream|zlib|perf_hooks)$/.test(name)) return null;
      } else if (/^\.\.?\//.test(name)) local.push(name);
      else return null;
    }
    return local;
  } catch { return null; }
}
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(input.map(dependencies)));
