const { globSync } = require('node:fs');
const { spawnSync } = require('child_process');
const path = require('path');

const root = path.join(__dirname, '..');

function run(args) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: 'inherit',
  });

  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

run([
  path.join(__dirname, 'run-jest.js'),
  ...process.argv.slice(2),
]);
const checks = globSync('**/*.test.mjs', { cwd: __dirname })
  .sort().map(file => path.join(__dirname, file));
if (!checks.length) throw new Error('No engineering checks discovered');
run(['--test', ...checks]);
