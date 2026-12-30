// Loaded only for Node checks under wk-run in the restricted macOS shell.
// Match the executable at launch, including when a test imports a browser indirectly.
if (process.platform === 'darwin' && process.env.CODEX_SANDBOX === 'seatbelt') {
  const child = require('node:child_process');
  const {basename} = require('node:path');
  const browsers = new Set(['Google Chrome', 'Google Chrome for Testing', 'Chromium',
    'chromium', 'chrome', 'chrome-headless-shell']);
  for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
    child[method] = new Proxy(child[method], {
      apply(original, receiver, args) {
        if (typeof args[0] === 'string' && browsers.has(basename(args[0]))) {
          const error = new Error('Chrome needs macOS desktop access. Request approval for the isolated browser check.');
          error.code = 'WK_CHROME_DESKTOP_REQUIRED';
          throw error;
        }
        return Reflect.apply(original, receiver, args);
      }
    });
  }
  require('node:module').syncBuiltinESMExports();
}
