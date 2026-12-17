import path from 'node:path';
import { compileFunction } from 'node:vm';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import esbuild from 'esbuild';

import renderer from './rendererSafeUnref.js';

// Obsidian only installs main.js, styles.css and manifest.json. Keep esbuild's
// split graph in memory and package the reachable modules in the one entry.
export const splitOptions = {
  format: 'esm',
  splitting: true,
  outdir: '.context/parts',
  chunkNames: 'part-[hash]',
  legalComments: 'external',
  write: false,
  metafile: true,
};

const parameters = ['module', 'exports', 'require', '__filename', '__dirname'];

// Serialized into main.js. Only build-time literals from the private factory
// table are compiled. Host modules still use the original Obsidian require.
function startPlugin(factories, hostRequire, filename, dirname) {
  const cache = new Map();
  function load(id) {
    if (!Object.hasOwn(factories, id)) return hostRequire(id);
    if (cache.has(id)) return cache.get(id).exports;
    const local = { exports: {}, require: load };
    cache.set(id, local);
    try {
      factories[id](local, local.exports, load, filename, dirname);
      return local.exports;
    } catch (error) {
      cache.delete(id);
      throw error;
    }
  }
  Object.assign(load, hostRequire);
  return load('./main.js');
}

function reachable(outputs, includeLazy) {
  const files = new Set([splitOptions.outdir + '/main.js']);
  for (const file of files) {
    for (const edge of outputs[file].imports) {
      if (!edge.external && (includeLazy || edge.kind !== 'dynamic-import')) files.add(edge.path);
    }
  }
  return files;
}

async function makeFactory(file, source, eager) {
  const { code } = await esbuild.transform(source, {
    format: 'cjs', target: 'es2022', minify: true, charset: 'ascii',
    // Lower dynamic imports to promise-wrapped calls to the same local require.
    supported: { 'dynamic-import': false },
  });
  const { contents } = renderer.patchRendererUnsafeUnrefSites(code);
  const unsafe = renderer.findUnsafeTimerUnrefSites(contents);
  if (unsafe.length) throw new Error(`Unsafe timer in ${file}: ${unsafe[0].snippet}`);
  const id = JSON.stringify('./' + path.posix.basename(file));
  if (eager) return `${id}:function(${parameters}){\n${contents}\n}`;

  const encoded = deflateRawSync(contents, { level: 9 }).toString('base64');
  // Validate the exact bytes and parameter names before shipping the plugin.
  compileFunction(inflateRawSync(Buffer.from(encoded, 'base64')).toString(), parameters, { filename: file });
  return `${id}:function(...args){
    const source=require('node:zlib').inflateRawSync(Buffer.from('${encoded}','base64')).toString();
    const init=require('node:vm').compileFunction(source,${JSON.stringify(parameters)},{filename:${id}});
    init(...args);
  }`;
}

export async function packPlugin(result, root) {
  const { outputs } = result.metafile;
  const files = new Map(result.outputFiles.map(file => [path.relative(root, file.path).split(path.sep).join('/'), file]));
  const eager = reachable(outputs, false);
  const modules = [...reachable(outputs, true)].sort();
  const factories = await Promise.all(modules.map(file => makeFactory(file, files.get(file).text, eager.has(file))));
  const notices = new Set(modules.map(file => files.get(file + '.LEGAL.txt')?.text).filter(Boolean));
  const licenses = [...notices].map(text => '/*!\n' + text.replaceAll('*/', '* /') + '\n*/').join('\n');
  const entry = outputs[splitOptions.outdir + '/main.js'].entryPoint;
  // esbuild represents a CommonJS entry in an ESM graph as a single default export.
  const unwrap = result.metafile.inputs[entry].format === 'cjs' ? '.default' : '';
  const contents = `${licenses}
module.exports=(${startPlugin.toString()})({
${factories.join(',\n')}
},require,typeof __filename === 'string' ? __filename : module.filename,typeof __dirname === 'string' ? __dirname : module.path)${unwrap};
`;
  return { contents, modules };
}
