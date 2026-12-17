const { Plugin } = require('obsidian');
const fs = require('node:fs');
const path = require('node:path');
const { getHeapStatistics } = require('node:v8');
const heap = () => getHeapStatistics().used_heap_size;
async function waitFor(read) {
  for (let i = 0; i < 250; i++) {
    if (read()) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error('Desktop lifecycle check timed out');
}

module.exports = class DesktopProbe extends Plugin {
  onload() {
    const root = this.app.vault.adapter.getBasePath();
    const output = path.join(root, 'smoke.json');
    fs.writeFileSync(path.join(root, 'started'), 'true');
    this.app.workspace.onLayoutReady(async () => {
      try {
        const result = await this.measure();
        fs.writeFileSync(output, JSON.stringify({ done: true, ...result }));
      } catch (error) {
        fs.writeFileSync(output, JSON.stringify({ done: false, error: String(error.stack || error) }));
      }
    });
  }

  async measure() {
    const plugins = this.app.plugins;
    const id = 'oh-my-claudian';
    const current = () => plugins.plugins[id];
    const before = heap();
    const start = performance.now();
    await plugins.enablePlugin(id);
    await waitFor(() => current()?.settingsCoordinator);
    const enabledMs = performance.now() - start;
    const plugin = current();
    await plugin.activateView();
    await waitFor(() => current().getView()?.getActiveTab()?.dom.inputEl);
    const readyMs = performance.now() - start;
    const opened = heap();
    const manager = plugin.getView().getTabManager();
    let peak = opened;
    for (let i = 0; i < 20; i++) {
      const conversation = await plugin.createConversation();
      const tab = await manager.createTab(conversation.id);
      if (!tab) throw new Error('Tab creation failed');
      await manager.closeTab(tab.id);
      await plugin.conversationRuntimes.trimDetached();
      peak = Math.max(peak, heap());
    }
    const retained = plugin.conversationRuntimes.getAll().length;
    if (retained > 4) throw new Error('Idle sessions exceeded retention limit: ' + retained);
    await plugin.getView().leaf.detach();
    await plugins.disablePlugin(id);
    await waitFor(() => !plugin.conversationRuntimes.getAll().length);
    if (current() || plugin.conversationRuntimes.getAll().length) throw new Error('Unload leaked sessions');
    const unloaded = heap();
    await plugins.enablePlugin(id);
    await waitFor(() => current()?.settingsCoordinator);
    if (current() === plugin) throw new Error('Reload reused disabled instance');
    await current().activateView();
    await waitFor(() => current().getView()?.getActiveTab()?.dom.inputEl);
    return { enabledMs, readyMs, retained, heapBytes: { before, opened, peak, unloaded } };
  }
};
