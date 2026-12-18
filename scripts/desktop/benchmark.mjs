import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

import { compare, compareMixed } from './baseline.mjs';
import emptyBaseline from './baseline.json' with { type: 'json' };
import mixedBaseline from './mixed-baseline.json' with { type: 'json' };

const mixed = process.argv.includes('--mixed');
const baseline = mixed ? mixedBaseline : emptyBaseline;
const binary = process.env.OBSIDIAN_BIN || '/Applications/Obsidian.app/Contents/MacOS/Obsidian';
if (process.platform !== 'darwin' || !existsSync(binary)) throw new Error('Requires macOS and Obsidian Desktop');
const id = 'oh-my-claudian';
const write = (file, value) => writeFileSync(file, JSON.stringify(value));

async function sample(root) {
  const vault = path.join(root, 'ArchitectureQA');
  const profile = path.join(root, 'profile');
  const home = path.join(root, 'home');
  const config = path.join(vault, '.obsidian');
  const plugin = path.join(config, 'plugins', id);
  const probe = path.join(config, 'plugins', 'qa');
  for (const dir of [profile, home, plugin, probe]) mkdirSync(dir, { recursive: true });
  for (const file of ['main.js', 'styles.css', 'manifest.json']) copyFileSync(file, path.join(plugin, file));
  copyFileSync(new URL(mixed ? './mixed.cjs' : './probe.cjs', import.meta.url), path.join(probe, 'main.js'));
  write(path.join(probe, 'manifest.json'), {
    id: 'qa', name: 'Desktop probe', version: '1.0.0', minAppVersion: '1.7.2',
    author: 'QA', description: 'Temporary benchmark', isDesktopOnly: true,
  });
  write(path.join(config, 'community-plugins.json'), ['qa']);
  write(path.join(config, 'app.json'), {});
  write(path.join(profile, 'obsidian.json'), {
    vaults: { archqa: { path: vault, open: true, ts: Date.now() } }, language: 'en',
  });
  const child = spawn(binary, ['--user-data-dir=' + profile,
    ...(mixed ? ['--js-flags=--expose-gc'] : []), '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--use-mock-keychain'], {
    cwd: root, stdio: 'ignore',
    env: {
      HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8',
      CLAUDE_CONFIG_DIR: path.join(root, 'claude-fixtures'),
    },
  });
  await once(child, 'spawn');
  const exit = once(child, 'exit');
  const output = path.join(vault, 'smoke.json');
  try {
    for (let i = 0; i < 180; i++) {
      await wait(500);
      if (existsSync(output)) {
        const result = JSON.parse(readFileSync(output, 'utf8'));
        if (!result.done) throw new Error(result.error);
        return result;
      }
      if (child.exitCode !== null || child.signalCode) throw new Error('Desktop exited before reporting');
    }
    throw new Error('Desktop probe timed out in temporary vault');
  } finally {
    child.kill();
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exit;
    clearTimeout(timer);
  }
}

mkdirSync('.context', { recursive: true });
const samples = [];
for (let i = 0; i < baseline.samples.length; i++) {
  const root = mkdtempSync(path.resolve('.context/tmp'));
  console.log('Disposable test vault:', root);
  try {
    samples.push(await sample(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const summary = (mixed ? compareMixed : compare)(samples, baseline.samples);
write(mixed ? '.context/mixed-results.json' : '.context/desktop-results.json', { samples, summary });
console.log(summary);
