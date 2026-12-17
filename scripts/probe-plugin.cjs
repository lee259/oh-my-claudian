const Module = require('node:module');
const { performance } = require('node:perf_hooks');
const mainPath = process.argv[2];
const mode = process.argv[3];
let universal;
universal = new Proxy(function () { return universal; }, {
  construct() { return {}; },
  get(_target, property) {
    if (property === 'isWin' || property === 'isMacOS' || property === 'isLinux') return false;
    if (property === 'then') return undefined;
    return universal;
  },
});
const obsidian = new Proxy({}, {
  get(_target, property) {
    if (property === 'Platform') return { isWin: false, isMacOS: true, isLinux: false };
    if (property === 'normalizePath') return value => value;
    if (property === 'setIcon') return () => {};
    return universal;
  },
});
const originalLoad = Module._load;
let markdownRequire;
Module._load = function (request, parent, isMain) {
  if (request === 'obsidian') return obsidian;
  if (request === 'electron') return { shell: universal };
  if (request === '@lezer/common' || request === '@lezer/highlight') {
    // Obsidian supplies these externals; strict pnpm installs keep them under Markdown.
    markdownRequire ??= Module.createRequire(require.resolve('@lezer/markdown'));
    return originalLoad.call(this, markdownRequire.resolve(request), parent, isMain);
  }
  return originalLoad.call(this, request, parent, isMain);
};

// Install guards only inside the disposable probe process. Even a swallowed
// error must fail the check, including work queued in a microtask.
function forbid(target, names) {
  for (const name of names) {
    target[name] = () => {
      const error = new Error('Forbidden startup side effect: ' + name);
      process.exitCode = 1;
      console.error(error.message);
      throw error;
    };
  }
}
forbid(require('node:child_process'), ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']);
forbid(require('node:net').Server.prototype, ['listen']);
forbid(require('node:net').Socket.prototype, ['connect']);
forbid(require('node:dgram').Socket.prototype, ['bind', 'connect', 'send']);
Module.syncBuiltinESMExports();

if (mode === 'preloaded') {
  for (const name of ['@codemirror/state', '@codemirror/view', '@codemirror/commands',
    '@lezer/common', '@lezer/highlight']) require(name);
}
if (mode === 'factories') {
  // Exercise the private cache and every lazy factory in a separate, instrumented
  // copy. The timing runs and the desktop probe use untouched release bytes.
  const source = require('node:fs').readFileSync(mainPath, 'utf8');
  const marker = "return load('./main.js');";
  if (source.split(marker).length !== 2) throw new Error('Missing or ambiguous plugin loader');
  const probe = new Module(mainPath, module);
  probe.filename = mainPath;
  probe.paths = module.paths;
  probe._compile(source.replace(marker, `
    const entry = load('./main.js');
    const ids = Object.keys(factories);
    for (const id of ids) load(id);
    if (ids.length < 2 || cache.size !== ids.length) throw new Error('Incomplete factory coverage');
    process.stdout.write(String(ids.length));
    return entry;
  `), mainPath);
} else {
  const startedAt = performance.now();
  const plugin = require(mainPath);
  const elapsed = performance.now() - startedAt;
  if (mode === 'preloaded') {
    const prototype = plugin.default?.prototype;
    if (typeof prototype?.onload !== 'function' || typeof prototype?.onunload !== 'function') {
      throw new Error('Invalid plugin lifecycle');
    }
  }
  process.stdout.write(String(elapsed));
}
