import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { DEEPSEEK_COMPATIBILITY_SOURCE } from '@/providers/deepseek/runtime/DeepSeekCompatibility';

const toolModes = {
  '0.2.1': ['native', 'both'],
  '0.2.2': ['native-tool-executor', 'ptc-tool-executor'],
  '0.2.3-alpha.3': ['native-tool-registry', 'ptc-tool-registry'],
} as const;

it.each(['0.2.1', '0.2.2', '0.2.3-alpha.3'] as const)(
  'starts the native compatibility plugin and presents tools with DSH %s', async (version) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-compat-'));
    try {
      const plugin = join(root, 'compat.mjs');
      await writeFile(plugin, DEEPSEEK_COMPATIBILITY_SOURCE);
      const host = pathToFileURL(join(__dirname, '../../../../helpers/deepseek/NativePluginHost.mjs')).href;
      const script = `
        const plugin = await import(process.argv[1]);
        const { createNativePluginHost } = await import(process.argv[2]);
        const { writeFileSync } = await import('node:fs');
        const version = process.argv[4];
        const config = { promptDirectory: process.argv[3], codeModeFile: process.argv[3] + '/mode', listAgents: true };
        const native = createNativePluginHost(version);
        await native.apply(plugin, config);
        const agent = native.agent('root');
        const inspect = async (host, agent) => {
          const registry = agent.ctx.tools.root;
          return {
            names: registry.getAll(agent).map(tool => tool.name),
            direct: !!registry.get('computer_use', agent),
            sections: (await host.assemble()).sections.map(section => section.name),
          };
        };
        native.setTurn('root', 1);
        native.sections[0].text({ agent });
        native.emit('agent/created', { agent });
        const chatTools = agent.ctx.tools.root && await inspect(native, agent);
        writeFileSync(config.codeModeFile, 'both');
        native.emit('agent/status', { agent, status: 'running' });

        const auxiliary = createNativePluginHost(version);
        await auxiliary.apply(plugin, {
          promptDirectory: config.promptDirectory,
          allow: ['read', 'read_image', 'glob', 'grep'],
        });
        const aux = auxiliary.agent('aux');
        auxiliary.emit('agent/created', { agent: aux });
        const passive = createNativePluginHost(version);
        await passive.apply(plugin, { promptDirectory: config.promptDirectory, allow: [] });
        const idle = passive.agent('passive');
        passive.emit('agent/created', { agent: idle });

        process.stdout.write(JSON.stringify({
          tools: chatTools && [chatTools, await inspect(auxiliary, aux), await inspect(passive, idle)],
          chat: native.log,
          auxiliary: auxiliary.log,
          mounted: native.mounted,
        }));
      `;
      const { stdout, stderr } = await promisify(execFile)(
        process.execPath, ['--input-type=module', '-e', script, pathToFileURL(plugin).href, host, root, version],
      );
      expect(stderr).toBe('');
      const [direct, code] = toolModes[version];
      expect(JSON.parse(stdout)).toEqual({
        tools: version === '0.2.3-alpha.3' ? [
          { names: ['read', 'computer_use'], direct: true, sections: ['keep', 'computer-use:dsh-cua'] },
          { names: ['read'], direct: false, sections: ['keep'] },
          { names: [], direct: false, sections: ['keep'] },
        ] : undefined,
        chat: [`root present ${direct}`, `root dispose ${direct}`, `root present ${code}`],
        auxiliary: [`aux present ${direct}`, 'aux allow read,read_image,glob,grep'],
        mounted: version === '0.2.1' ? ['list-agents'] : [],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
