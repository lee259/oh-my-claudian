import { OpencodeHttpError } from '@/providers/opencode/http/OpencodeHttpClient';
import { type OpencodeV2MetadataClient, OpencodeV2MetadataProbe } from '@/providers/opencode/metadata/OpencodeV2MetadataProbe';

function createClient(): OpencodeV2MetadataClient {
  const client = {
    dispose: jest.fn(async () => undefined),
    request: jest.fn(async (route: string) => {
      if (route === '/api/model') {
        return { data: [
          { enabled: true, id: 'claude-3-7-sonnet', name: 'Claude 3.7 Sonnet', providerID: 'anthropic', variants: [{ id: 'high' }] },
          { enabled: false, id: 'disabled', name: 'Disabled', providerID: 'anthropic' },
          { enabled: true, id: 'broken', providerID: 'anthropic' },
        ] };
      }
      if (route === '/api/command') return { data: [{ name: 'review', description: 'Review changes' }] };
      if (route === '/api/skill') return { data: [
        { id: 'review', description: 'Shadowed by a command' },
        { id: 'project.review', description: 'Review the current project' },
      ] };
      if (route === '/api/agent') return { data: [
        { description: 'Plan changes', mode: 'primary', name: 'Plan' },
        { description: 'Reviews code', mode: 'subagent', name: 'review' },
        { description: 'Writes docs', mode: 'all', name: 'writer' },
        { hidden: true, mode: 'primary', name: 'hidden' },
      ] };
      if (route === '/api/integration') return { data: [] };
      throw new Error(`Unexpected route: ${route}`);
    }),
    signal: (signal?: AbortSignal) => signal ?? new AbortController().signal,
    waitForActivation: jest.fn(async () => undefined),
  };
  return client as unknown as OpencodeV2MetadataClient;
}

describe('OpencodeV2MetadataProbe', () => {
  it('withholds incomplete modes without blocking model or command discovery', async () => {
    const client = createClient();
    const request = jest.mocked(client.request);
    const read = request.getMockImplementation()!;
    let loaded = false;
    request.mockImplementation(async (route, options) => route === '/api/agent'
      ? { data: loaded ? [{ name: 'Build' }, { name: 'reviewer' }] : [{ name: 'Build' }] }
      : read(route, options));
    const probe = new OpencodeV2MetadataProbe(client, () => 'reviewer');
    const result = await probe.loadCatalog();
    expect(result.modes).toBeUndefined();
    expect(result.commands.length).toBeGreaterThan(0);
    expect(result.models?.availableModels.length).toBeGreaterThan(0);
    loaded = true;
    const refreshed = await probe.loadCatalog();
    expect(refreshed.modes?.availableModes.map(mode => mode.id)).toEqual(['build', 'reviewer']);
  });

  it('returns an empty catalog immediately and allows later discovery', async () => {
    const client = createClient();
    const original = jest.mocked(client.request).getMockImplementation()!;
    jest.mocked(client.request).mockImplementation(async (route: string) => {
      if (['/api/model', '/api/command', '/api/skill'].includes(route)) return { data: [] };
      return original(route);
    });
    const result = await new OpencodeV2MetadataProbe(client).loadCatalog();
    expect(result).toMatchObject({ commands: [], models: { availableModels: [] } });
    expect(jest.mocked(client.request).mock.calls.filter(([route]) => route === '/api/model')).toHaveLength(1);
  });
  it.each(['model.updated', 'agent.updated'])('notifies catalog observers on %s and releases the observer on abort', async type => {
    const client = createClient();
    let onEvent!: (event: { type: string; data: Record<string, unknown> }) => void;
    client.subscribe = jest.fn(async listener => { onEvent = listener; });
    const controller = new AbortController();
    const probe = new OpencodeV2MetadataProbe(client);
    const onChange = jest.fn(async () => undefined);
    const observation = probe.watchCatalog(onChange, controller.signal);
    await Promise.resolve();
    onEvent({ type, data: {} });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(onChange).toHaveBeenCalled();
    controller.abort();
    await expect(observation).rejects.toThrow();
    await probe.dispose();
    expect(client.dispose).toHaveBeenCalled();
  });

  it('polls during startup when an older server has no catalog events', async () => {
    jest.useFakeTimers();
    const client = createClient();
    client.subscribe = jest.fn(async () => { throw new Error('unsupported'); });
    const controller = new AbortController();
    const probe = new OpencodeV2MetadataProbe(client);
    const onChange = jest.fn(async () => undefined);
    const watching = probe.watchCatalog(onChange, controller.signal);
    await jest.advanceTimersByTimeAsync(500);
    expect(onChange.mock.calls.length).toBeGreaterThanOrEqual(1);
    controller.abort();
    await expect(watching).rejects.toThrow();
    await probe.dispose();
    jest.useRealTimers();
  });
  it('starts model and command discovery concurrently', async () => {
    const client = createClient();
    const original = jest.mocked(client.request).getMockImplementation()!;
    let releaseModel!: () => void;
    const gate = new Promise<void>(resolve => { releaseModel = resolve; });
    jest.mocked(client.request).mockImplementation(async (route: string) => {
      if (route === '/api/model') await gate;
      return original(route);
    });
    const probe = new OpencodeV2MetadataProbe(client);
    const loading = probe.loadCatalog();
    await new Promise(resolve => setTimeout(resolve, 0));
    const commandsStarted = jest.mocked(client.request).mock.calls.some(([route]) => route === '/api/command');
    releaseModel();
    await loading;
    expect(commandsStarted).toBe(true);
  });

  it('reads enabled models and commands from the native catalog without opening a chat session', async () => {
    const client = createClient();
    const probe = new OpencodeV2MetadataProbe(client);

    await expect(probe.loadCatalog()).resolves.toEqual({
      commands: [
        { id: 'acp:review', name: 'review', content: '', description: 'Review changes', source: 'sdk', kind: 'command' },
        {
          id: 'opencode-skill:project.review',
          name: 'project.review',
          content: '',
          description: 'Review the current project',
          source: 'sdk',
          kind: 'skill',
        },
      ],
      models: {
        availableModels: [{ modelId: 'anthropic/claude-3-7-sonnet', name: 'anthropic/Claude 3.7 Sonnet' }],
        currentModelId: '',
      },
      modes: {
        availableModes: [
          { description: 'Plan changes', id: 'plan', name: 'Plan' },
          { description: 'Writes docs', id: 'writer', name: 'writer' },
        ],
        currentModeId: 'plan',
      },
    });
    expect(client.request).toHaveBeenCalledWith('/api/model', expect.anything());
    expect(client.request).toHaveBeenCalledWith('/api/command', expect.anything());
    expect(client.request).toHaveBeenCalledWith('/api/skill', expect.anything());
    expect(client.request).toHaveBeenCalledWith('/api/agent', expect.anything());
    expect(client.request).not.toHaveBeenCalledWith(expect.stringContaining('/session'), expect.anything());
  });

  it('returns the first v2 command catalog and tolerates older servers without skills', async () => {
    const client = createClient();
    let commandReads = 0;
    const defaultRequest = jest.mocked(client.request).getMockImplementation()!;
    jest.mocked(client.request).mockImplementation(async (route: string) => {
      if (route === '/api/command' && commandReads++ === 0) return { data: [] };
      if (route === '/api/skill') throw new OpencodeHttpError(404, 'not found');
      return defaultRequest(route);
    });
    const probe = new OpencodeV2MetadataProbe(client);

    await expect(probe.loadCatalog()).resolves.toMatchObject({
      commands: [],
    });
    expect(commandReads).toBe(1);
  });

  it('excludes subagents and hidden agents from selectable modes', async () => {
    const probe = new OpencodeV2MetadataProbe(createClient());

    await expect(probe.loadCatalog()).resolves.toMatchObject({
      modes: {
        availableModes: [
          { id: 'plan', name: 'Plan' },
          { id: 'writer', name: 'writer' },
        ],
        currentModeId: 'plan',
      },
    });
  });

  it('exposes native model variants as the reasoning selector options', async () => {
    const client = createClient();
    const probe = new OpencodeV2MetadataProbe(client);
    await probe.loadCatalog();

    await expect(probe.warmModel('anthropic/claude-3-7-sonnet')).resolves.toMatchObject({
      rawModelId: 'anthropic/claude-3-7-sonnet',
      configOptions: [{
        category: 'thought_level',
        id: 'effort',
        options: [
          { name: 'High', value: 'high' },
          { name: 'Default', value: 'default' },
        ],
      }],
    });
  });
});

describe('cold start skill discovery', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  it('waits past empty and partial skill lists for an explicit command lookup', async () => {
    const client = createClient();
    const request = jest.mocked(client.request);
    const original = request.getMockImplementation()!;
    let reads = 0;
    request.mockImplementation(async route => {
      if (route !== '/api/skill') return original(route);
      reads++;
      const ids = reads === 1 ? [] : reads === 2 ? ['report'] : ['report', 'knap'];
      return { data: ids.map(id => ({ id })) };
    });
    const result = new OpencodeV2MetadataProbe(client).loadCatalog(undefined, undefined, 'commands');
    await jest.advanceTimersByTimeAsync(3000);
    expect((await result).commands.map(item => item.name)).toEqual(['review', 'report', 'knap']);
    expect(request.mock.calls.filter(([route]) => route === '/api/model')).toHaveLength(1);
    expect(reads).toBeLessThanOrEqual(6);
  });

  it('keeps a legacy 404 response immediate even for command discovery', async () => {
    const client = createClient();
    const request = jest.mocked(client.request);
    const original = request.getMockImplementation()!;
    request.mockImplementation(async route => {
      if (route === '/api/skill') throw new OpencodeHttpError(404, 'not found');
      return original(route);
    });
    const result = await new OpencodeV2MetadataProbe(client).loadCatalog(undefined, undefined, 'commands');
    expect(result.commands.map(item => item.name)).toEqual(['review']);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('bounds genuine empty catalogs and stops immediately on cancellation', async () => {
    const client = createClient();
    const request = jest.mocked(client.request);
    request.mockResolvedValue({ data: [] });
    const probe = new OpencodeV2MetadataProbe(client);
    const result = probe.loadCatalog(undefined, undefined, 'commands');
    await jest.advanceTimersByTimeAsync(3000);
    expect((await result).commands).toEqual([]);
    const reads = request.mock.calls.filter(([route]) => route === '/api/skill').length;
    expect(reads).toBeGreaterThan(1);
    expect(reads).toBeLessThanOrEqual(6);

    const controller = new AbortController();
    const pending = probe.loadCatalog(controller.signal, undefined, 'commands');
    await jest.advanceTimersByTimeAsync(1);
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(jest.getTimerCount()).toBe(0);
  });
});
