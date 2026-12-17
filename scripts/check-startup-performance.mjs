#!/usr/bin/env node

import { existsSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mainPath = path.join(root, 'main.js');
const requiredArtifacts = ['main.js', 'manifest.json', 'styles.css'];
const mainBudgetBytes = 5_000_000;
const evaluationIndicatorMs = 50;

for (const relativePath of requiredArtifacts) {
  const artifactPath = path.join(root, relativePath);
  if (!existsSync(artifactPath)) {
    throw new Error(`Missing production artifact: ${relativePath}`);
  }
  if (relativePath.endsWith('.js')) {
    const syntaxCheck = spawnSync(process.execPath, ['--check', artifactPath], {
      cwd: root,
      encoding: 'utf8',
    });
    if (syntaxCheck.status !== 0) {
      throw new Error(`Invalid production artifact ${relativePath}: ${syntaxCheck.stderr}`);
    }
  }
}

const mainContents = readFileSync(mainPath, 'utf8');
const unsupportedChunkReferences = [
  './chunks/providers/',
  './chunks/locales/',
  './chunks/optional/',
].filter(reference => mainContents.includes(reference));
if (unsupportedChunkReferences.length > 0) {
  throw new Error(
    `main.js depends on files the Obsidian Community Plugin installer does not fetch: ${unsupportedChunkReferences.join(', ')}`,
  );
}

const mainBytes = statSync(mainPath).size;
if (mainBytes > mainBudgetBytes) {
  throw new Error(`main.js is ${mainBytes} bytes; budget is ${mainBudgetBytes} bytes.`);
}

function probe(mode) {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts/probe-plugin.cjs'), mainPath, mode], {
    cwd: root, encoding: 'utf8', timeout: 15000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Module evaluation harness failed: ' + result.stderr);
  const value = Number(result.stdout);
  if (!result.stdout.trim() || !Number.isFinite(value)) throw new Error('Invalid probe output: ' + result.stdout);
  return value;
}

function median(mode) {
  return Array.from({ length: 7 }, () => probe(mode)).sort((a, b) => a - b)[3];
}

const medianMs = median('cold');
console.log(`main.js ${(mainBytes / 1024 / 1024).toFixed(2)} MiB; median cold evaluation ${medianMs.toFixed(1)} ms`);
if (medianMs > evaluationIndicatorMs) {
  console.warn(
    `Performance warning: median cold module evaluation is ${medianMs.toFixed(1)} ms; indicator is ${evaluationIndicatorMs} ms.`,
  );
}

if (process.argv.includes('--production')) {
  console.log('Median with host dependencies preloaded: ' + median('preloaded').toFixed(1) + ' ms');
  console.log('Loaded plugin factories: ' + probe('factories'));
}
