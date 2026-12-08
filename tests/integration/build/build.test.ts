import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

describe('build script', () => {
  it('leaves prefix-only Node modules to the runtime when the build host omits them from builtinModules', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'claudian-node-builtins-'));
    try {
      await mkdir(path.join(root, 'src'));
      await copyFile(path.resolve('manifest.json'), path.join(root, 'manifest.json'));
      await writeFile(
        path.join(root, 'src', 'main.ts'),
        "export function loadSqlite() { return require('node:sqlite'); }\n",
      );

      const preload = `
        import module from 'node:module';
        module.builtinModules = module.builtinModules.filter(name => !name.startsWith('node:'));
        module.syncBuiltinESMExports();
      `;
      execFileSync(
        process.execPath,
        [
          '--import',
          `data:text/javascript,${encodeURIComponent(preload)}`,
          path.resolve('esbuild.config.mjs'),
          'production',
        ],
        {
          cwd: root,
          env: { ...process.env, OBSIDIAN_VAULT: '' },
          stdio: 'pipe',
        },
      );

      const pluginModule = { exports: {} as { loadSqlite(): unknown } };
      const sqlite = { DatabaseSync: class {} };
      Function(
        'require',
        'module',
        'exports',
        await readFile(path.join(root, 'main.js'), 'utf8'),
      )(
        (name: string) => {
          if (name === 'node:sqlite') return sqlite;
          throw new Error(`Unexpected runtime dependency: ${name}`);
        },
        pluginModule,
        pluginModule.exports,
      );

      expect(pluginModule.exports.loadSqlite()).toBe(sqlite);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it('bundles WebSocket without native peer probes and can still mask frames', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'claudian-websocket-build-'));
    try {
      await mkdir(path.join(root, 'src'));
      await copyFile(path.resolve('manifest.json'), path.join(root, 'manifest.json'));
      await writeFile(path.join(root, 'src', 'main.ts'), "module.exports = require('ws');\n");

      execFileSync(process.execPath, [path.resolve('esbuild.config.mjs'), 'production'], {
        cwd: root,
        env: { ...process.env, OBSIDIAN_VAULT: '' },
        stdio: 'pipe',
      });

      const loadModule = createRequire(path.resolve('esbuild.config.mjs'));
      const requested: string[] = [];
      const pluginModule = {
        exports: {} as { Sender: { frame(payload: Buffer, options: Record<string, unknown>): Buffer[] } },
      };
      Function(
        'require',
        'module',
        'exports',
        'process',
        await readFile(path.join(root, 'main.js'), 'utf8'),
      )(
        (name: string) => {
          requested.push(name);
          if (name === 'bufferutil' || name === 'utf-8-validate') {
            throw new Error(`Optional native peer is unavailable: ${name}`);
          }
          // Exercise the branch taken when the runtime lacks Node's UTF-8 helper.
          return name === 'buffer' ? { ...loadModule(name), isUtf8: undefined } : loadModule(name);
        },
        pluginModule,
        pluginModule.exports,
        { ...process, env: { ...process.env, WS_NO_BUFFER_UTIL: undefined, WS_NO_UTF_8_VALIDATE: undefined } },
      );

      expect(requested).not.toContain('bufferutil');
      expect(requested).not.toContain('utf-8-validate');
      const payload = Buffer.from(Array.from({ length: 64 }, (_, index) => index));
      const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
      const [, maskedPayload] = pluginModule.exports.Sender.frame(Buffer.from(payload), {
        fin: true,
        generateMask: (buffer: Buffer) => { mask.copy(buffer); },
        mask: true,
        maskBuffer: Buffer.alloc(4),
        opcode: 2,
        readOnly: false,
        rsv1: false,
      });
      expect(maskedPayload).toEqual(payload.map((byte, index) => byte ^ mask[index % mask.length]));
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it('forwards build arguments without evaluating them as shell commands', async () => {
    if (process.platform === 'win32') return;

    const root = await mkdtemp(path.join(tmpdir(), 'claudian-build-script-'));
    try {
      const scriptsDirectory = path.join(root, 'scripts');
      const binaryDirectory = path.join(root, 'bin');
      await mkdir(scriptsDirectory, { recursive: true });
      await mkdir(binaryDirectory, { recursive: true });
      await copyFile(
        path.resolve('scripts/build.mjs'),
        path.join(scriptsDirectory, 'build.mjs'),
      );
      await writeFile(path.join(scriptsDirectory, 'build-css.mjs'), '');
      await writeFile(path.join(root, 'esbuild.config.mjs'), '');
      await writeFile(path.join(binaryDirectory, 'node'), '#!/bin/sh\nexit 0\n', {
        mode: 0o755,
      });

      execFileSync(
        process.execPath,
        [path.join(scriptsDirectory, 'build.mjs'), '; touch injected-by-shell; #'],
        {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${binaryDirectory}:${process.env.PATH ?? ''}`,
          },
          stdio: 'pipe',
        },
      );

      await expect(stat(path.join(root, 'injected-by-shell')))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
