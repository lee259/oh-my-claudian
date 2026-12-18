#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { inflateRawSync } from 'node:zlib';

const root = process.cwd();
const metafilePath = path.join(root, '.context', 'esbuild-meta.json');

if (!fs.existsSync(metafilePath)) {
  console.error('Bundle metafile is missing. Run `pnpm run build` first.');
  process.exitCode = 1;
} else {
  const metafile = JSON.parse(fs.readFileSync(metafilePath, 'utf8'));
  const inputs = Object.entries(metafile.outputs ?? {})
    .flatMap(([, output]) => Object.entries(output.inputs ?? {}))
    .map(([file, info]) => ({
      file,
      bytes: info.bytesInOutput ?? 0,
    }))
    .sort((left, right) => right.bytes - left.bytes);
  const outputBytes = metafile.packedBytes ?? Object.values(metafile.outputs ?? {})
    .reduce((total, output) => total + (output.bytes ?? 0), 0);

  console.log(`main.js ${(outputBytes / 1024 / 1024).toFixed(2)} MiB`);
  console.log('Largest inputs before packing:');
  for (const input of inputs.slice(0, 25)) {
    console.log(`${String(input.bytes).padStart(9)} ${input.file}`);
  }
}

// Inspect the shipped bytes without loading the plugin or evaluating any module.
if (process.argv.includes('--unpack')) {
  const bundle = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const destination = fs.mkdtempSync(path.join(root, '.context', 'unpacked-'));
  const factories = /"\.\/([\w.-]+\.js)":function\(\.\.\.args\)\{\s*const source=require\('node:zlib'\)\.inflateRawSync\(Buffer\.from\('([a-zA-Z0-9+/=]+)'/g;
  let count = 0;
  for (const [, name, data] of bundle.matchAll(factories)) {
    fs.writeFileSync(path.join(destination, name), inflateRawSync(Buffer.from(data, 'base64')));
    count++;
  }
  if (!count) throw new Error('No deferred modules found. Run the production build first.');
  console.log(`Extracted ${count} deferred modules to ${destination}`);
}
