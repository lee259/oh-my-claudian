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

const wideHostMembers = new Set([
  'ClaudianSettings', 'ProviderHost', 'ProviderSettingsCoordinator',
  'mutateSettings', 'mutateSettingsConditionally', 'getRuntimeConfigWriter', 'saveSettings',
]);
const forbiddenWorkerMembers = new Set([
  'ProviderHost', 'ClaudianSettings', 'mutateSettings', 'mutateSettingsConditionally',
  'saveSettings', 'saveData', 'loadData', 'applyEnvironmentVariables', 'applyEnvironmentVariablesBatch',
  'applyProviderRuntimeSettings', 'getRuntimeConfigWriter',
]);
const parsedSources = new Map();

function filesWith(flag) {
  return listTypeScriptFiles(sourceRoot)
    .filter(file => inspectSource(file).flags.has(flag))
    .map(file => normalizeRepositoryPath(path.relative(process.cwd(), file)));
}

function memberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return literalText(node.argumentExpression);
  return ts.isIdentifier(node) ? node.text : null;
}

function literalText(node) {
  if (!node) return null;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return literalText(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literalText(node.left);
    const right = literalText(node.right);
    if (left !== null && right !== null) return left + right;
  }
  return null;
}

function listSourceImports(file, sourceText) {
  return inspectSource(file, sourceText).imports;
}

function inspectSource(file, sourceText) {
  const fromDisk = sourceText === undefined;
  if (fromDisk && parsedSources.has(file)) return parsedSources.get(file);
  sourceText ??= fs.readFileSync(file, 'utf8');
  const sourceFile = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const imports = [];
  const flags = new Set();

  function addImport(moduleSpecifier, dynamic = false) {
    const specifier = literalText(moduleSpecifier);
    if (specifier === null) return;
    const { line } = sourceFile.getLineAndCharacterOfPosition(moduleSpecifier.getStart(sourceFile));
    imports.push({
      line: line + 1,
      specifier, dynamic,
    });
  }

  function visit(node) {
    if ((ts.isIdentifier(node) || ts.isElementAccessExpression(node))
      && forbiddenWorkerMembers.has(memberName(node))) flags.add('workerWrite');
    if (ts.isNewExpression(node) && memberName(node.expression) === 'ConversationRuntime') flags.add('construct');
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && memberName(node.left) === 'releaseRegistration') flags.add('release');
    if ((ts.isIdentifier(node) || ts.isElementAccessExpression(node))
      && wideHostMembers.has(memberName(node))) flags.add('wideHost');
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      addImport(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node)
      && ts.isExternalModuleReference(node.moduleReference)
    ) {
      addImport(node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      addImport(node.argument.literal);
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const callee = node.expression;
      if (memberName(callee) === 'getChatUIConfig') flags.add('chatConfig');
      if (memberName(callee) === 'saveSettings') flags.add('save');
      const isRequire = (ts.isIdentifier(callee) && callee.text === 'require')
        || (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
          && ((callee.expression.text === 'module' && callee.name.text === 'require')
            || (callee.expression.text === 'require' && callee.name.text === 'resolve')));
      if (isDynamicImport || isRequire) addImport(node.arguments[0], isDynamicImport);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  const result = { imports, flags };
  if (fromDisk) parsedSources.set(file, result);
  return result;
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

function forbiddenEdges(file, imports, forbidden, allowed = new Set()) {
  return imports.filter(({ specifier }) => {
    const target = resolveSourceImport(file, specifier);
    return target && forbidden(normalizeModuleTarget(target)) && !allowed.has(resolvedImportKey(file, target));
  });
}

function findResolvedImportViolations(roots, forbidden, allowed) {
  return roots.flatMap(root => listTypeScriptFiles(root).flatMap(file =>
    forbiddenEdges(file, listSourceImports(file), forbidden, allowed)
      .map(edge => `${normalizeRepositoryPath(path.relative(process.cwd(), file))}:${edge.line} imports ${edge.specifier}`)));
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

const concreteProviderNames = listConcreteProviderNames();
const isMain = target => target === path.join(sourceRoot, 'main');
const featureForbidden = target => isMain(target) || isPathWithin(target, appRoot) || isPathWithin(target, providersRoot);
const coreForbidden = target => featureForbidden(target) || isPathWithin(target, featuresRoot);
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

test('core is independent from main, app, features and providers', () => {
  assert.deepEqual(findResolvedImportViolations([path.join(sourceRoot, 'core')], coreForbidden), []);
});

test('providers are independent from main and features', () => {
  assert.deepEqual(findResolvedImportViolations([providersRoot],
    target => isMain(target) || isPathWithin(target, featuresRoot)), []);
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
    target => isMain(target) || isPathWithin(target, featuresRoot) || isPathWithin(target, providersRoot),
    allowedAppProviderImports,
  ), []);
});

test('features and shared UI are independent from main, app and provider implementations', () => {
  assert.deepEqual(findResolvedImportViolations([featuresRoot, path.join(sourceRoot, 'shared')], featureForbidden), []);
});

test('persisted settings changes use the coordinator boundary', () => {
  const matches = filesWith('save').filter(file => ![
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
  assert.deepEqual(findResolvedImportViolations(roots, target =>
    isPathWithin(target, path.join(sourceRoot, 'core/skills'))
    || target === path.join(sourceRoot, 'shared/settings/AgentSkillSettings')), []);
});

test('renderer source does not import Node async hooks', () => {
  // Native-process plugin programs are string literals; inspect actual renderer imports instead.
  const matches = listTypeScriptFiles(sourceRoot)
    .filter(file => listSourceImports(file).some(sourceImport => /^(?:node:)?async_hooks$/.test(sourceImport.specifier)))
    .map(file => normalizeRepositoryPath(path.relative(process.cwd(), file)));
  assert.deepEqual(matches, []);
});

test('utils cannot re-export orchestration or provider implementations', () => {
  assert.deepEqual(findResolvedImportViolations([path.join(sourceRoot, 'utils')], coreForbidden), []);
});

test('ownership checks inspect expressions and ignore comments and strings', () => {
  const sample = inspectSource('sample.ts', `
    // new ConversationRuntime()
    const example = "host.saveSettings()";
    const handle = new runtime.ConversationRuntime();
    handle['releaseRegistration'] = callback;
    host['saveSettings']?.();
  `);
  assert.deepEqual([...sample.flags].sort(), ['construct', 'release', 'save', 'wideHost', 'workerWrite']);
  assert.equal(inspectSource('sample.ts', "const sample = 'new ConversationRuntime()';").flags.size, 0);
});

test('shared UI does not import application or feature orchestration', () => {
  assert.deepEqual(findResolvedImportViolations([path.join(sourceRoot, 'shared')],
    target => isPathWithin(target, featuresRoot) || isPathWithin(target, appRoot)), []);
});

test('only the runtime factory constructs sessions and only the registry assigns their release', () => {
  assert.deepEqual(filesWith('construct'),
    ['src/features/chat/tabs/TabRuntimeFactory.ts']);
  assert.deepEqual(filesWith('release'),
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
      const resolved = resolveSourceImport(file, specifier);
      const base = resolved && normalizeModuleTarget(resolved);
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

test('runtime boundaries catch renamed imports, qualified types and settings writes', () => {
  for (const snippet of [
    "import type { ProviderHost as Plugin } from './host';",
    "type State = import('./settings').ClaudianSettings;",
    "type Host = services.ProviderHost;",
    "plugin['mutateSettings'](change);",
    "ProviderSettingsCoordinator.getProviderSettingsSnapshot(doc, id);",
  ]) {
    assert.ok(inspectSource('fixture.ts', snippet).flags.has('wideHost'), snippet);
  }
  assert.ok(!inspectSource('fixture.ts', 'const label = "ProviderHost";').flags.has('wideHost'));
});

test('provider runtime modules cannot request the application host or settings document', () => {
  assert.deepEqual(filesWith('wideHost').filter(file => /^src\/providers\/[^/]+\/runtime\//.test(file)), []);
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

test('layer checks cover imports, exports, require, aliases, paths and type queries in TSX', () => {
  const file = path.join(featuresRoot, 'chat', 'BoundaryProbe.tsx');
  const code = `
    import '@/providers';
    import type { X } from '../../providers/codex';
    export * from '@/providers/index.ts';
    export { Y } from '../../app/adapters';
    const later = () => import('@/providers/codex/registration');
    const legacy = require('../../providers/claude');
    import service = require('@/providers/pi');
    type Config = import('@/providers/omp/settings').Config;
    const nested = module.require('@/providers/' + 'cursor/registration');
    const fake = "import '@/providers/grok'";
    // import '@/providers/antigravity';
    import { ProviderHost } from '@/core/providers/ProviderHost';
    const view = <div/>;
  `;
  const edges = forbiddenEdges(file, listSourceImports(file, code), featureForbidden);
  assert.deepEqual(edges.map(edge => edge.line), [2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(edges.filter(edge => edge.dynamic).length, 1);
});

test('the shared runtime does not reach feature wiring via barrels or side effects', () => {
  const file = path.join(sourceRoot, 'core', 'Probe.ts');
  const code = "import '../features'; export * from '@/main.js'; void import('../providers');";
  assert.equal(forbiddenEdges(file, listSourceImports(file, code), coreForbidden).length, 3);
});

test('app and core use provider model policy instead of the chat UI', () => {
  for (const code of ["registry.getChatUIConfig(id)", "registry['getChatUIConfig'](id)"]) {
    assert.ok(inspectSource('probe.ts', code).flags.has('chatConfig'));
  }
  assert.deepEqual(filesWith('chatConfig').filter(file => /^src\/(app|core)\//.test(file)), []);
});

test('runtime document readers are restricted to the existing environment adapters', () => {
  const probe = path.join(providersRoot, 'codex/runtime/Probe.ts');
  for (const code of [
    "import { getProviderConfig as read } from '@/core/providers/providerConfig';",
    "export * from '../../../core/providers/providerEnvironment';",
    "const doc = require('@/core/providers/ProviderSettingsCoordinator');",
    "type Host = import('@/core/providers/ProviderHost').ProviderHost;",
  ]) {
    assert.equal(documentEdges(probe, listSourceImports(probe, code)).length, 1);
  }
  const exceptions = listTypeScriptFiles(providersRoot)
    .filter(file => relative(file).includes('/runtime/'))
    .flatMap(file => documentEdges(file, listSourceImports(file)).map(edge =>
      relative(file) + ' -> ' + relative(resolveSourceImport(file, edge.specifier)))).sort();
  assert.deepEqual(exceptions, [
    'providers/grok/runtime/GrokRuntimeEnvironment.ts -> core/providers/providerEnvironment',
    'providers/opencode/runtime/OpencodeRuntimeEnvironment.ts -> core/providers/providerEnvironment',
  ]);
});

function documentEdges(file, imports) {
  const modules = new Set(['ProviderHost', 'ProviderSettingsCoordinator', 'providerConfig', 'providerEnvironment']);
  return forbiddenEdges(file, imports, target =>
    path.dirname(target) === path.join(sourceRoot, 'core/providers') && modules.has(path.basename(target)));
}

test('execution and metadata workers cannot import an application host or write settings', () => {
  const fixture = path.join(providersRoot, 'codex/execution/Probe.ts');
  for (const code of [
    "import type { ProviderHost as Source } from '@/core/providers/ProviderHost';",
    "import * as hosts from '../../../core/providers/ProviderHost';",
    "const write = host['mutateSettingsConditionally'];",
    "host.saveData({});",
    "host.applyProviderRuntimeSettings(ids, update);",
    "type Source = import('@/core/types').ClaudianSettings;",
  ]) {
    assert.ok(workerViolation(fixture, code), code);
  }
  const workers = listTypeScriptFiles(providersRoot)
    .filter(file => /^providers\/[^/]+\/(execution|metadata)\//.test(relative(file)));
  assert.deepEqual(workers.filter(file => workerViolation(file)).map(relative), []);
});

function workerViolation(file, source) {
  const { imports, flags } = inspectSource(file, source);
  return flags.has('workerWrite') || forbiddenEdges(file, imports, target =>
    target === path.join(sourceRoot, 'core/providers/ProviderHost')).length > 0;
}
