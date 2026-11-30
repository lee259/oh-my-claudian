import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { resolvePiSessionFileHint } from '@/providers/pi/history/PiHistoryPathResolver';

it('finds local history under the package-selected config directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-history-config-'));
  try {
    const home = path.join(root, 'home');
    const packageDir = path.join(root, 'package');
    const sessionDir = path.join(home, '.pi-custom', 'agent', 'sessions');
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ piConfig: { configDir: '.pi-custom' } }));
    const sessionFile = path.join(sessionDir, 'session-1.jsonl');
    fs.writeFileSync(sessionFile, '{}\n');

    const resolved = resolvePiSessionFileHint(null, 'session-1', null, {
      environment: { HOME: home, PI_PACKAGE_DIR: packageDir },
      vaultPath: root,
    });

    expect(resolved).toBe(sessionFile);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('trusts sessionDir from project and user settings, project first', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-history-session-dir-'));
  try {
    const home = path.join(root, 'home');
    const vault = path.join(root, 'vault');
    const projectSessions = path.join(root, 'project-sessions');
    const userSessions = path.join(root, 'user-sessions');
    for (const dir of [path.join(vault, '.pi'), path.join(home, '.pi', 'agent'), projectSessions, userSessions]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(vault, '.pi', 'settings.json'), JSON.stringify({ sessionDir: projectSessions }));
    fs.writeFileSync(path.join(home, '.pi', 'agent', 'settings.json'), JSON.stringify({ sessionDir: userSessions }));
    const projectFile = path.join(projectSessions, 'shared.jsonl');
    const userFile = path.join(userSessions, 'shared.jsonl');
    fs.writeFileSync(projectFile, '{}\n');
    fs.writeFileSync(userFile, '{}\n');
    fs.writeFileSync(path.join(userSessions, 'user-only.jsonl'), '{}\n');
    const context = { environment: { HOME: home }, vaultPath: vault };

    expect(resolvePiSessionFileHint(null, 'user-only', vault, context))
      .toBe(path.join(userSessions, 'user-only.jsonl'));
    expect(resolvePiSessionFileHint(null, 'shared', vault, context)).toBe(projectFile);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
