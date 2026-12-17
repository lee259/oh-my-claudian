import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

function listTypeScriptFiles(root) {
  const files = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...listTypeScriptFiles(entryPath));
    else if (entry.isFile() && /\.tsx?$/.test(entry.name)) files.push(entryPath);
  }
  return files;
}

function normalizeRepositoryPath(filePath) {
  return filePath.replaceAll('\\', '/');
}

function findMatches(roots, pattern) {
  const matches = [];
  for (const root of roots) {
    for (const file of listTypeScriptFiles(root)) {
      if (pattern.test(fs.readFileSync(file, 'utf8'))) {
        matches.push(normalizeRepositoryPath(path.relative(process.cwd(), file)));
      }
    }
  }
  return matches;
}

function listSourceImports(file, sourceText = fs.readFileSync(file, 'utf8')) {
  const sourceFile = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const imports = [];

  function addImport(moduleSpecifier, dynamic = false) {
    if (!moduleSpecifier || !ts.isStringLiteralLike(moduleSpecifier)) return;
    const { line } = sourceFile.getLineAndCharacterOfPosition(moduleSpecifier.getStart(sourceFile));
    imports.push({
      line: line + 1,
      specifier: moduleSpecifier.text, dynamic,
    });
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      addImport(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node)
      && ts.isExternalModuleReference(node.moduleReference)
    ) {
      addImport(node.moduleReference.expression);
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (isDynamicImport || isRequire) addImport(node.arguments[0], isDynamicImport);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return imports;
}

function resolveSourceImport(importer, specifier) {
  if (specifier.startsWith('@/')) {
    return path.resolve(sourceRoot, specifier.slice(2));
  }
  if (specifier.startsWith('.')) {
    return path.resolve(path.dirname(importer), specifier);
  }
  return null;
}

function isPathWithin(target, root) {
  const relative = path.relative(root, target);
  return relative === ''
    || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function normalizeModuleTarget(target) {
  return target.replace(/\.(?:[cm]?[jt]sx?)$/, '');
}

function resolvedImportKey(importer, target) {
  return `${path.normalize(importer)}::${normalizeModuleTarget(path.normalize(target))}`;
}

function findResolvedImportViolations(roots, isForbidden, allowedImports = new Set()) {
  const violations = [];
  for (const root of roots) {
    for (const file of listTypeScriptFiles(root)) {
      for (const sourceImport of listSourceImports(file)) {
        const target = resolveSourceImport(file, sourceImport.specifier);
        if (
          !target
          || !isForbidden(target)
          || allowedImports.has(resolvedImportKey(file, target))
        ) {
          continue;
        }
        violations.push(
          `${normalizeRepositoryPath(path.relative(process.cwd(), file))}:${sourceImport.line}`
          + ` imports ${sourceImport.specifier} -> ${normalizeRepositoryPath(path.relative(process.cwd(), target))}`,
        );
      }
    }
  }
  return violations;
}

const sourceRoot = path.join(process.cwd(), 'src');
const appRoot = path.join(sourceRoot, 'app');
const featuresRoot = path.join(sourceRoot, 'features');
const providersRoot = path.join(sourceRoot, 'providers');

function listConcreteProviderNames() {
  return fs.readdirSync(providersRoot, { withFileTypes: true })
    .filter(entry => (
      entry.isDirectory()
      && fs.existsSync(path.join(providersRoot, entry.name, 'registration.ts'))
    ))
    .map(entry => entry.name)
    .sort();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const concreteProviderNames = listConcreteProviderNames();
const concreteProviderPathPattern = new RegExp(
  `providers/(?:${concreteProviderNames.map(escapeRegExp).join('|')})(?:/|['"])`,
);
const allowedAppProviderImports = new Set([
  resolvedImportKey(
    path.join(appRoot, 'settings', 'defaultSettings.ts'),
    path.join(providersRoot, 'defaultProviderConfigs'),
  ),
]);
const allowedProviderAppImports = new Set([
  resolvedImportKey(
    path.join(providersRoot, 'claude', 'types', 'settings.ts'),
    path.join(appRoot, 'settings', 'defaultSettings'),
  ),
  resolvedImportKey(
    path.join(providersRoot, 'claude', 'storage', 'StorageService.ts'),
    path.join(appRoot, 'settings', 'ClaudianSettingsStorage'),
  ),
  resolvedImportKey(
    path.join(providersRoot, 'claude', 'storage', 'ClaudianSettingsStorage.ts'),
    path.join(appRoot, 'settings', 'ClaudianSettingsStorage'),
  ),
]);

test('concrete provider pattern covers every registered provider directory', () => {
  assert.notEqual(concreteProviderNames.length, 0);
  for (const providerName of concreteProviderNames) {
    assert.match(`providers/${providerName}/registration`, concreteProviderPathPattern);
  }
});

test('source import resolution distinguishes provider-local app from root app', () => {
  const importer = path.join(providersRoot, 'example', 'ui', 'SettingsTab.ts');
  const providerLocalApp = resolveSourceImport(importer, '../app/WorkspaceServices');
  const rootApp = resolveSourceImport(importer, '../../../app/settings/defaultSettings');

  assert.equal(providerLocalApp, path.join(providersRoot, 'example', 'app', 'WorkspaceServices'));
  assert.equal(isPathWithin(providerLocalApp, appRoot), false);
  assert.equal(rootApp, path.join(appRoot, 'settings', 'defaultSettings'));
  assert.equal(isPathWithin(rootApp, appRoot), true);
  assert.equal(resolveSourceImport(importer, '@/app/settings/defaultSettings'), rootApp);
});

test('core is independent from main, features, and concrete providers', () => {
  const pattern = new RegExp(
    `from\\s+['"][^'"]*(?:main['"]|features/|${concreteProviderPathPattern.source})`,
  );
  assert.deepEqual(findMatches([path.join(sourceRoot, 'core')], pattern), []);
});

test('core is independent from root application adapters', () => {
  assert.deepEqual(findResolvedImportViolations(
    [path.join(sourceRoot, 'core')],
    target => isPathWithin(target, appRoot),
  ), []);
});

test('providers are independent from main and features', () => {
  const pattern = /from\s+['"][^'"]*(?:main['"]|features\/)/;
  assert.deepEqual(findMatches([path.join(sourceRoot, 'providers')], pattern), []);
});

test('providers avoid root app imports outside Claude compatibility seams', () => {
  assert.deepEqual(findResolvedImportViolations(
    [providersRoot],
    target => isPathWithin(target, appRoot),
    allowedProviderAppImports,
  ), []);
});

test('app avoids features and provider implementations outside default assembly', () => {
  assert.deepEqual(findResolvedImportViolations(
    [appRoot],
    target => isPathWithin(target, featuresRoot) || isPathWithin(target, providersRoot),
    allowedAppProviderImports,
  ), []);
});

test('features are independent from the composition root and app adapters', () => {
  const pattern = /from\s+['"][^'"]*(?:main['"]|app\/)/;
  assert.deepEqual(findMatches([path.join(sourceRoot, 'features')], pattern), []);
});

test('features and shared UI are independent from concrete providers', () => {
  const pattern = new RegExp(
    `from\\s+['"][^'"]*${concreteProviderPathPattern.source}`,
  );
  assert.deepEqual(findMatches([
    path.join(sourceRoot, 'features'),
    path.join(sourceRoot, 'shared'),
  ], pattern), []);
});

test('persisted settings changes use the coordinator boundary', () => {
  const matches = findMatches([sourceRoot], /\.saveSettings\(\)/).filter(file => ![
    'src/main.ts',
    'src/app/providers/ClaudianProviderHost.ts',
  ].includes(file));
  assert.deepEqual(matches, []);
});

test('runtime command discovery cannot import shared skill management', () => {
  const roots = [
    path.join(sourceRoot, 'features', 'chat'),
    path.join(sourceRoot, 'shared', 'components'),
    ...concreteProviderNames.flatMap(provider => [
      path.join(sourceRoot, 'providers', provider, 'app'),
      path.join(sourceRoot, 'providers', provider, 'commands'),
    ]).filter(fs.existsSync),
  ];
  const pattern = /from\s+['"][^'"]*(?:core\/skills|AgentSkillSettings)/;
  assert.deepEqual(findMatches(roots, pattern), []);
});

test('renderer source does not import Node async hooks', () => {
  // Native-process plugin programs are string literals; inspect actual renderer imports instead.
  const matches = listTypeScriptFiles(sourceRoot)
    .filter(file => listSourceImports(file).some(sourceImport => /^(?:node:)?async_hooks$/.test(sourceImport.specifier)))
    .map(file => normalizeRepositoryPath(path.relative(process.cwd(), file)));
  assert.deepEqual(matches, []);
});

test('shared UI does not import application or feature orchestration', () => {
  assert.deepEqual(findResolvedImportViolations([path.join(sourceRoot, 'shared')],
    target => isPathWithin(target, featuresRoot) || isPathWithin(target, appRoot)), []);
});

test('only the runtime factory constructs sessions and only the registry assigns their release', () => {
  assert.deepEqual(findMatches([sourceRoot], /new\s+ConversationRuntime\s*\(/),
    ['src/features/chat/tabs/TabRuntimeFactory.ts']);
  assert.deepEqual(findMatches([sourceRoot], /\.releaseRegistration\s*=(?!=)/),
    ['src/features/chat/sessions/ConversationRuntimeRegistry.ts']);
});

function emittedGraph() {
  const files = listTypeScriptFiles(sourceRoot).filter(file => !file.endsWith('.d.ts'));
  const sources = new Set(files);
  const graph = new Map();
  for (const file of files) {
    const emitted = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      fileName: file,
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    const edges = [];
    for (const { specifier, dynamic } of listSourceImports(file, emitted)) {
      const base = resolveSourceImport(file, specifier);
      const target = base ? [base, base + '.ts', base + '.tsx', path.join(base, 'index.ts'),
        path.join(base, 'index.tsx')].find(candidate => sources.has(candidate)) : specifier;
      if (target) edges.push({ target, dynamic });
    }
    graph.set(file, edges);
  }
  return graph;
}

const graph = emittedGraph();
const relative = file => normalizeRepositoryPath(path.relative(sourceRoot, file));

test('static runtime imports are acyclic', () => {
  const stack = [];
  const visited = new Set();
  const cycles = [];
  function visit(file) {
    const start = stack.indexOf(file);
    if (start >= 0) cycles.push([...stack.slice(start), file].map(relative).join(' -> '));
    if (visited.has(file)) return;
    visited.add(file);
    stack.push(file);
    for (const { target, dynamic } of graph.get(file) ?? []) if (!dynamic) visit(target);
    stack.pop();
  }
  for (const file of graph.keys()) visit(file);
  assert.deepEqual(cycles, []);
});

test('provider runtime imports do not reach the Obsidian SDK', () => {
  const bound = new Set(['obsidian']);
  let previous;
  do {
    previous = bound.size;
    for (const [file, edges] of graph) {
      if (edges.some(edge => bound.has(edge.target))) bound.add(file);
    }
  } while (previous !== bound.size);
  assert.deepEqual([...graph.keys()].filter(file =>
    /^providers\/[^/]+\/runtime\//.test(relative(file)) && bound.has(file)).map(relative), []);
});

test('runtime modules do not introduce new full settings document dependencies', () => {
  // The Claude query builder still accepts the legacy document for prompt and model options.
  const runtimeFiles = [...graph.keys()].filter(file => /^providers\/[^/]+\/runtime\//.test(relative(file)));
  const consumers = runtimeFiles.filter(file => /\bClaudianSettings\b/.test(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(consumers.map(relative), ['providers/claude/runtime/ClaudeQueryOptionsBuilder.ts']);
});

test('architecture scans include JSX files and distinguish lazy from static edges', () => {
  const view = path.join(featuresRoot, 'chat/ui/WelcomeView.tsx');
  assert.ok(graph.has(view));
  const imports = listSourceImports(view, "import './side'; export const view = <div/>; void import('./lazy');");
  assert.deepEqual(imports.map(({ specifier, dynamic }) => [specifier, dynamic]),
    [['./side', false], ['./lazy', true]]);
});

test('the common feature host does not depend on chat internals', () => {
  const host = path.join(featuresRoot, 'FeatureHost.ts');
  const chat = path.join(featuresRoot, 'chat');
  assert.deepEqual(listSourceImports(host).filter(({ specifier }) => {
    const target = resolveSourceImport(host, specifier);
    return target && isPathWithin(target, chat);
  }), []);
});

test('evaluating the plugin entry does not initialize editors, SDKs or transports', () => {
  const eager = new Set([path.join(sourceRoot, 'main.ts')]);
  for (const file of eager) {
    for (const edge of graph.get(file) ?? []) if (!edge.dynamic) eager.add(edge.target);
  }
  assert.deepEqual([...eager].filter(name =>
    /^@(codemirror|anthropic-ai|modelcontextprotocol)\//.test(name) || name === 'zod/v4'), []);
  assert.ok(!eager.has(path.join(featuresRoot, 'chat/ClaudianView.ts')));
});
