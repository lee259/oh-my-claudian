import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const suites = [
  'tests/unit/core/process/ManagedStdioProcess.test.ts',
  'tests/unit/core/process/ManagedCommandRunner.test.ts',
  'tests/unit/core/process/LoginShellPath.test.ts',
  'tests/unit/core/providers/cli/HostCliLifecycleAdapter.test.ts',
  'tests/unit/app/providers/ProviderCliLifecycleService.test.ts',
  'tests/unit/providers/ProviderCliLifecycle.test.ts',
  'tests/unit/providers/codex/runtime/CodexLaunchSpecBuilder.test.ts',
  'tests/unit/providers/acp/AcpSubprocess.test.ts',
  'tests/unit/providers/codex/runtime/CodexAppServerProcess.test.ts',
  'tests/unit/providers/pi/runtime/PiSubprocess.test.ts',
  'tests/unit/providers/pi/runtime/PiSubprocess.windows-launchers.test.ts',
  'tests/integration/providers/pi/PiSubprocess.windows.test.ts',
  'tests/unit/providers/cursor/CursorLaunchSpec.test.ts',
  'tests/unit/providers/cursor/CursorCliResolver.test.ts',
  'tests/unit/providers/cursor/CursorAcpSessionKernel.test.ts',
  'tests/unit/providers/cursor/runtime/CursorCliLifecycle.test.ts',
  'tests/unit/providers/codex/runtime/CodexBinaryLocator.test.ts',
  'tests/unit/providers/codex/runtime/CodexCliResolver.test.ts',
  'tests/unit/providers/omp/OmpLaunchSpec.test.ts',
  'tests/unit/providers/opencode/execution/OpencodeAcpSessionKernel.test.ts',
  'tests/unit/providers/opencode/OpencodePaths.test.ts',
  'tests/unit/utils/path.test.ts',
  'tests/unit/utils/utils.test.ts',
  'tests/integration/core/bootstrap/JsonWriteRecovery.test.ts',
  'tests/integration/providers/deepseek/runtime/DeepSeekHostProcess.test.ts',
];

for (const suite of suites) {
  if (!existsSync(path.join(root, suite))) throw new Error('Missing native suite: ' + suite);
}
const result = spawnSync(process.execPath, [
  'scripts/run-jest.js', '--runInBand', '--runTestsByPath', ...suites,
], { cwd: root, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
