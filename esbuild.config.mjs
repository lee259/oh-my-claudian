import esbuild from 'esbuild';
import { builtinModules, createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import path from 'path';
import process from 'process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  promises as fsPromises,
  readFileSync,
  rmSync,
} from 'fs';
import rendererSafeUnrefHelpers from './scripts/rendererSafeUnref.js';
import sdkImportMetaHelpers from './scripts/sdkImportMeta.js';
import compressedStaticAssetsHelpers from './scripts/compressedStaticAssets.js';
import { getDevelopmentWatchFiles } from './scripts/devWatchFiles.mjs';
import { packPlugin, splitOptions } from './scripts/singleFilePlugin.mjs';
import { resolveObsidianPluginPath } from './scripts/obsidianPluginPath.mjs';

const {
  findUnsafeTimerUnrefSites,
  patchRendererUnsafeUnrefSites,
} = rendererSafeUnrefHelpers;
const { SDK_IMPORT_META_FILTER, patchSdkImportMetaUrl } = sdkImportMetaHelpers;
const { createCompressedStaticAssetsPlugin } = compressedStaticAssetsHelpers;

// Load .env.local if it exists
if (existsSync('.env.local')) {
  const envContent = readFileSync('.env.local', 'utf-8');
  for (const line of envContent.split('\n')) {
    const match = line.match(/^([^=]+)=["']?(.+?)["']?$/);
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = match[2];
    }
  }
}

const prod = process.argv[2] === 'production';

const patchSdkImportMeta = {
  name: 'patch-sdk-import-meta',
  setup(build) {
    build.onLoad(
      {
        filter: SDK_IMPORT_META_FILTER,
      },
      async (args) => {
        const contents = await fsPromises.readFile(args.path, 'utf8');
        return {
          contents: patchSdkImportMetaUrl(contents),
          loader: 'js',
        };
      },
    );
  },
};

function createPatchRendererUnsafeUnref(outputPaths) {
  return {
    name: 'patch-renderer-unsafe-unref',
    setup(build) {
      build.onEnd(async (result) => {
        if (result.errors.length > 0) return;

        for (const outputPath of outputPaths) {
          if (!existsSync(outputPath)) continue;
          const bundlePath = path.join(process.cwd(), outputPath);
          const originalContents = await fsPromises.readFile(bundlePath, 'utf8');
          const patchedBundle = patchRendererUnsafeUnrefSites(originalContents);

          if (patchedBundle.contents !== originalContents) {
            await fsPromises.writeFile(bundlePath, patchedBundle.contents, 'utf8');
          }

          const unsafeMatches = findUnsafeTimerUnrefSites(patchedBundle.contents);
          if (unsafeMatches.length > 0) {
            const details = unsafeMatches
              .slice(0, 5)
              .map((match) => `line ${match.line}: ${match.snippet}`)
              .join('\n');

            throw new Error(
              `Renderer-unsafe timer .unref() calls remain in ${outputPath}:\n${details}`,
            );
          }
        }
      });
    },
  };
}

// Obsidian plugin folder path (set via OBSIDIAN_VAULT env var or .env.local)
const OBSIDIAN_VAULT = process.env.OBSIDIAN_VAULT;
const PLUGIN_MANIFEST = JSON.parse(readFileSync('manifest.json', 'utf-8'));
const OBSIDIAN_PLUGIN_PATH = OBSIDIAN_VAULT && existsSync(OBSIDIAN_VAULT)
  ? resolveObsidianPluginPath(OBSIDIAN_VAULT, PLUGIN_MANIFEST)
  : null;
const DEVELOPMENT_WATCH_FILES = prod ? [] : getDevelopmentWatchFiles(process.cwd());
const DISTRIBUTED_LICENSE_BANNER = [
  '/*!',
  readFileSync(new URL('./LICENSE', import.meta.url), 'utf-8').trim(),
  '',
  'Hermes Agent desktop mark',
  readFileSync(new URL('./src/shared/assets/hermes-brand-LICENSE.txt', import.meta.url), 'utf-8').trim(),
  '*/',
].join('\n');

if (prod) {
  mkdirSync(path.join(process.cwd(), '.context'), { recursive: true });
}

const watchDevelopmentResources = {
  name: 'watch-development-resources',
  setup(build) {
    if (prod) return;

    build.onLoad({ filter: /[\\/]src[\\/]main\.ts$/ }, async (args) => ({
      contents: await fsPromises.readFile(args.path, 'utf8'),
      loader: 'ts',
      resolveDir: path.dirname(args.path),
      watchFiles: DEVELOPMENT_WATCH_FILES,
    }));
  },
};

const packageProductionPlugin = {
  name: 'package-production-plugin',
  setup(build) {
    build.onEnd(async result => {
      if (result.errors.length) return;
      const { contents, modules } = await packPlugin(result, process.cwd());
      const bundle = DISTRIBUTED_LICENSE_BANNER + '\n' + contents;
      await fsPromises.writeFile('main.js', bundle);
      await fsPromises.writeFile('.context/esbuild-meta.json', JSON.stringify({
        ...result.metafile,
        packedBytes: Buffer.byteLength(bundle),
        outputs: Object.fromEntries(modules.map(file => [file, result.metafile.outputs[file]])),
      }));
    });
  },
};

// Plugin to copy built files to Obsidian plugin folder
const copyToObsidian = {
  name: 'copy-to-obsidian',
  setup(build) {
    build.onEnd((result) => {
      if (result.errors.length > 0) return;
      if (!prod) {
        execFileSync(process.execPath, ['scripts/build-css.mjs'], {
          cwd: process.cwd(),
          stdio: 'inherit',
        });
      }
      rmSync(path.join(process.cwd(), '.codex-vendor'), { recursive: true, force: true });

      if (!OBSIDIAN_PLUGIN_PATH) return;

      if (!existsSync(OBSIDIAN_PLUGIN_PATH)) {
        mkdirSync(OBSIDIAN_PLUGIN_PATH, { recursive: true });
      }

      const files = ['main.js', 'manifest.json', 'styles.css'];
      for (const file of files) {
        if (existsSync(file)) {
          copyFileSync(file, path.join(OBSIDIAN_PLUGIN_PATH, file));
          console.log(`Copied ${file} to Obsidian plugin folder`);
        }
      }

      const pluginVendorRoot = path.join(OBSIDIAN_PLUGIN_PATH, '.codex-vendor');
      rmSync(pluginVendorRoot, { recursive: true, force: true });
    });
  }
};

const external = [
  'obsidian',
  'electron',
  '@codemirror/autocomplete',
  '@codemirror/collab',
  '@codemirror/commands',
  '@codemirror/language',
  '@codemirror/lint',
  '@codemirror/search',
  '@codemirror/state',
  '@codemirror/view',
  '@lezer/common',
  '@lezer/highlight',
  '@lezer/lr',
  ...builtinModules,
  'node:*',
];

const mainContext = await esbuild.context({
  entryPoints: ['src/main.ts'],
  // Obsidian is a Node-enabled renderer. ws's browser export cannot authenticate native loopback sockets.
  alias: { ws: createRequire(import.meta.url).resolve('ws') },
  bundle: true,
  // The plugin does not ship ws's optional native peers. Use its Node/JavaScript fallbacks.
  define: {
    'process.env.WS_NO_BUFFER_UTIL': 'true',
    'process.env.WS_NO_UTF_8_VALIDATE': 'true',
  },
  plugins: [
    patchSdkImportMeta,
    ...(prod ? [createCompressedStaticAssetsPlugin()] : []),
    watchDevelopmentResources,
    prod ? packageProductionPlugin : createPatchRendererUnsafeUnref(['main.js']),
    copyToObsidian,
  ],
  external,
  format: 'cjs',
  target: 'es2022',
  charset: 'utf8',
  logLevel: 'info',
  minify: prod,
  banner: prod ? {} : { js: DISTRIBUTED_LICENSE_BANNER },
  sourcemap: prod ? false : 'inline',
  treeShaking: true,
  ...(prod ? splitOptions : { outfile: 'main.js' }),
});

if (prod) {
  await mainContext.rebuild();
  process.exit(0);
} else {
  await mainContext.watch();
}
