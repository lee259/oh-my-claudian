import * as fs from 'node:fs';
import * as path from 'node:path';

function getPathModule(value: string): typeof path.posix {
  if (process.platform !== 'win32' && path.posix.isAbsolute(value) && !value.startsWith('//')) {
    return path.posix;
  }
  return value.includes('\\') || /^[A-Za-z]:/.test(value)
    ? path.win32
    : path.posix;
}

function isHostPath(pathModule: typeof path.posix): boolean {
  return process.platform === 'win32'
    ? pathModule === path.win32
    : pathModule === path.posix;
}

function resolveExistingPath(value: string, pathModule: typeof path.posix): string {
  if (!isHostPath(pathModule)) {
    return pathModule.resolve(value);
  }

  // A missing transcript can still have an existing symlinked ancestor.
  let current = pathModule.isAbsolute(value)
    ? value
    : `${process.cwd()}${pathModule.sep}${value}`;
  const suffix: string[] = [];
  for (;;) {
    try {
      return pathModule.join(fs.realpathSync.native(current), ...suffix.reverse());
    } catch {
      const parent = pathModule.dirname(current);
      if (parent === current) return pathModule.resolve(value);
      suffix.push(pathModule.basename(current));
      current = parent;
    }
  }
}

// Win32 can collapse "junction\.." before realpath observes the junction.
// Check the resolved prefix at each parent step as well as the final OS path.
function followsParentOutsideRoot(value: string, root: string): boolean {
  const rootPart = path.win32.parse(value).root;
  let current = rootPart || process.cwd();
  let inside = false;
  for (const part of value.slice(rootPart.length).split(/[\\/]+/)) {
    if (part === '..') {
      const parent = path.win32.dirname(resolveExistingPath(current, path.win32));
      if (inside && !contains(root, parent, path.win32)) return true;
      current = parent;
    } else {
      current = path.win32.join(current, part);
    }
    inside ||= contains(root, current, path.win32);
  }
  return !contains(root, resolveExistingPath(current, path.win32), path.win32);
}

function contains(root: string, candidate: string, paths: typeof path.posix): boolean {
  const relative = paths.relative(root, candidate);
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${paths.sep}`)
    && !paths.isAbsolute(relative)
  );
}

export function isPathWithinRoot(candidate: string, root: string): boolean {
  if (!candidate.trim() || !root.trim()) {
    return false;
  }

  const pathModule = getPathModule(root);
  if (getPathModule(candidate) !== pathModule) {
    return false;
  }

  const normalizedRoot = resolveExistingPath(root, pathModule);
  const normalizedCandidate = resolveExistingPath(candidate, pathModule);
  if (!contains(normalizedRoot, normalizedCandidate, pathModule)) return false;
  return process.platform !== 'win32' || pathModule !== path.win32
    || !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(candidate)
    || !followsParentOutsideRoot(candidate, normalizedRoot);
}

export function isSamePath(left: string, right: string): boolean {
  return isPathWithinRoot(left, right) && isPathWithinRoot(right, left);
}
