/** Null means run everything. Never turn an incomplete dependency graph into a green no-op. */
export function selectTests(changes, exists, related) {
  if (!changes.length || changes.length > 8) return null;
  const tests = new Set();
  for (const file of changes) {
    if (!exists(file)) return null;
    if (/^tests\/(unit|integration)\/.+\.test\.tsx?$/.test(file)) {
      tests.add(file);
      continue;
    }
    if (!/^src\/.+\.tsx?$/.test(file) || file.endsWith('.d.ts')) return null;
    const matches = related(file);
    if (!matches.length) return null;
    for (const match of matches) tests.add(match);
  }
  const paths = [...tests].sort();
  return paths.join(' ').length > 20000 ? null : paths;
}

export function hasOpenHandles(output) {
  return /Jest has detected the following \d+ open handles?\b/.test(output);
}
