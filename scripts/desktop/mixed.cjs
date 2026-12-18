const { Plugin } = require('obsidian');
const fs = require('node:fs');
const path = require('node:path');
const { getHeapStatistics } = require('node:v8');

const heap = () => getHeapStatistics().used_heap_size;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const id = 'oh-my-claudian';
const turns = 100;
const histories = 12;

async function until(read, stage) {
  for (let i = 0; i < 250; i++) {
    if (read()) return;
    await pause(40);
  }
  throw new Error('Timed out: ' + stage);
}

function transcript(sessionId) {
  const time = Date.now() - turns;
  return Array.from({ length: turns }, (_, index) => {
    const role = index % 2 ? 'assistant' : 'user';
    return JSON.stringify({
      type: role, sessionId, uuid: sessionId + '-' + index,
      parentUuid: index ? sessionId + '-' + (index - 1) : null,
      timestamp: new Date(time + index).toISOString(),
      message: { role, content: [{ type: 'text', text: sessionId + ' message ' + index }] },
    });
  }).join('\n') + '\n';
}

async function exercise(plugin, project, round) {
  const registry = plugin.conversationRuntimes;
  const manager = plugin.getView().getTabManager();
  const detached = async () => {
    const conversation = await plugin.createConversation();
    const tab = await manager.createTab(conversation.id);
    await manager.closeTab(tab.id);
    return registry.get(conversation.id);
  };
  const draft = await detached();
  const text = 'Unsent draft ' + round;
  draft.composer.value = text;
  await draft.flushComposerDraft();
  const approval = await detached();
  const controller = new AbortController();
  const pending = approval.state.interactions.requestLocalPlanApproval({
    kind: 'local-plan', interactionId: 'approval-' + round,
  }, controller.signal);

  let peak = heap();
  const records = [];
  try {
    for (let i = 0; i < histories; i++) {
      const sessionId = 'mixed-' + round + '-' + i;
      const file = path.join(project, sessionId + '.jsonl');
      const data = transcript(sessionId);
      fs.writeFileSync(file, data, { flag: 'wx' });
      const conversation = await plugin.createConversation({ providerId: 'claude', sessionId });
      records.push({ id: conversation.id, file, data });
      const tab = await manager.createTab(conversation.id);
      if (tab.state.messages.length !== turns) throw new Error('Incomplete history');
      peak = Math.max(peak, heap());
      await manager.closeTab(tab.id);
    }
    // Exercise normal scheduled eviction, without calling trimDetached.
    const evicted = records.slice(0, -3);
    await until(() => evicted.every(record => !registry.get(record.id)), 'automatic history eviction');
    if (evicted.some(record => plugin.getCachedConversation(record.id).messages.length)) {
      throw new Error('Evicted messages still referenced by repository');
    }
    const restored = await manager.createTab(records[0].id);
    if (restored.state.messages.length !== turns ||
        restored.state.messages.at(-1).content !== 'mixed-' + round + '-0 message ' + (turns - 1)) {
      throw new Error('History changed on reopen');
    }
    await manager.closeTab(restored.id);
    await until(() => registry.getAll().length <= 6, 'three idle conversations');
    if (registry.get(draft.conversationId) !== draft || draft.composer.value !== text ||
        registry.get(approval.conversationId) !== approval || !approval.state.interactions.pending.length) {
      throw new Error('Draft or approval lost');
    }
    if (records.some(record => fs.readFileSync(record.file, 'utf8') !== record.data)) {
      throw new Error('Native transcript modified');
    }
    return { peak, retained: registry.getAll().length, evicted: evicted.length };
  } finally {
    controller.abort();
    await pending;
    draft.composer.value = '';
    await draft.flushComposerDraft();
  }
}

module.exports = class MixedProbe extends Plugin {
  onload() {
    const root = this.app.vault.adapter.getBasePath();
    fs.writeFileSync(path.join(root, 'started'), 'true');
    this.app.workspace.onLayoutReady(async () => {
      const output = path.join(root, 'smoke.json');
      try {
        const result = await this.measure(root);
        fs.writeFileSync(output, JSON.stringify({ done: true, ...result }));
      } catch (error) {
        fs.writeFileSync(output, JSON.stringify({ done: false, error: String(error.stack || error) }));
      }
    });
  }

  async cycle(project, round) {
    const plugins = this.app.plugins;
    await plugins.enablePlugin(id);
    await until(() => plugins.plugins[id]?.settingsCoordinator, 'enable');
    const plugin = plugins.plugins[id];
    await plugin.activateView();
    await until(() => plugin.getView()?.getActiveTab()?.dom.inputEl, 'chat input');
    const result = await exercise(plugin, project, round);
    await plugin.getView().leaf.detach();
    await plugins.disablePlugin(id);
    await until(() => !plugins.plugins[id] && !plugin.conversationRuntimes.getAll().length, 'shutdown');
    return result;
  }

  async measure(root) {
    const home = path.join(path.dirname(root), 'claude-fixtures');
    if (process.env.CLAUDE_CONFIG_DIR !== home) throw new Error('Expected an isolated Claude home');
    const project = path.join(home, 'projects', path.resolve(root).replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(project, { recursive: true });
    if (typeof globalThis.gc !== 'function') throw new Error('Mixed benchmark requires exposed GC');
    globalThis.gc();
    const before = heap();
    const rounds = [];
    for (let round = 0; round < 3; round++) {
      const result = await this.cycle(project, round);
      await pause(250);
      const unloaded = heap();
      globalThis.gc();
      await pause(50);
      globalThis.gc();
      rounds.push({ ...result, unloaded, collected: heap() });
    }
    return { histories, turns, before, rounds };
  }
};
