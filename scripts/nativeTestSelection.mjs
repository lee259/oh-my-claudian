import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';

// Most suites belong to a platform-sensitive area. Outside those areas, use
// .native.test.ts[x] for indirect fixtures and detect direct Node I/O below.
export function selectNativeTests(files, read = () => '') {
  const selected = new Set();
  for (const file of files) {
    const name = file.replaceAll('\\', '/');
    if (!/^tests\/(unit|integration)\/.+\.test\.tsx?$/.test(name)) continue;
    if (/\/(?:core\/(?:process|storage|bootstrap|providers\/cli)|app\/obsidian|providers\/[^/]+\/runtime)\//.test(name)
      || /\.(?:native|windows|posix)\.test\.tsx?$/.test(name)
      || /(?:CliLifecycle(?:Service)?|CliResolver|LaunchSpec|AcpSessionKernel|AcpSubprocess|Paths)\.test\.tsx?$/.test(name)
      || /\/utils\/(?:path|utils|env)\.test\.tsx?$/.test(name)
      || usesNativeIO(read(name))) selected.add(name);
  }
  return [...selected].sort();
}

function usesNativeIO(source) {
  return /['"](?:node:)?child_process['"]/.test(source)
    || /\b(?:mkdtemp|symlink|link|spawn|execFile)(?:Sync)?\s*\(/.test(source);
}

export function nativeTestInventory(root) {
  const files = globSync('tests/{unit,integration}/**/*.test.{ts,tsx}', { cwd: root });
  return selectNativeTests(files, name => readFileSync(path.join(root, name), 'utf8'));
}
