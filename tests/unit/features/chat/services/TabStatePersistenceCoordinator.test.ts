import { TabStatePersistenceCoordinator } from '@/features/chat/services/TabStatePersistenceCoordinator';

describe('TabStatePersistenceCoordinator', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const tab = (id: string) => ({ activeTabId: id, openTabs: [{ tabId: id, conversationId: null }] });

  it('waits for B and the corrective A write when closing on the previously saved tab', async () => {
    let finish!: () => void;
    const persist = jest.fn().mockResolvedValue(undefined);
    const coordinator = new TabStatePersistenceCoordinator(persist);
    coordinator.update(tab('A'));
    await coordinator.flush();
    persist.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    coordinator.update(tab('B'));
    await jest.advanceTimersByTimeAsync(300);
    coordinator.update(tab('A'));
    const closed = jest.fn();
    const closing = coordinator.flush().then(closed);
    await jest.advanceTimersByTimeAsync(0);
    expect(closed).not.toHaveBeenCalled();
    finish();
    await closing;
    expect(persist.mock.calls).toEqual([[tab('A')], [tab('B')], [tab('A')]]);
  });

  it('drains a newer snapshot even if its debounce elapsed before the previous save failed', async () => {
    let fail!: (error: Error) => void;
    const persist = jest.fn().mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }))
      .mockResolvedValue(undefined);
    const coordinator = new TabStatePersistenceCoordinator(persist);
    coordinator.update(tab('B'));
    await jest.advanceTimersByTimeAsync(300);
    coordinator.update(tab('C'));
    await jest.advanceTimersByTimeAsync(300);
    const closing = coordinator.flush();
    fail(new Error('B failed'));
    await closing;
    expect(persist.mock.calls).toEqual([[tab('B')], [tab('C')]]);
  });

  it('surfaces a current write failure and leaves it for explicit retry without looping', async () => {
    const persist = jest.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const coordinator = new TabStatePersistenceCoordinator(persist);
    coordinator.update(tab('A'));
    await expect(coordinator.flush()).rejects.toThrow('offline');
    await jest.advanceTimersByTimeAsync(1_000);
    expect(persist).toHaveBeenCalledTimes(1);
    coordinator.dispose();
    coordinator.update(tab('ignored'));
    await coordinator.flush();
    expect(persist.mock.calls).toEqual([[tab('A')], [tab('A')]]);
  });

  it('coalesces rapid updates into one write of the latest serialized state', async () => {
    const persist = jest.fn().mockResolvedValue(undefined);
    const coordinator = new TabStatePersistenceCoordinator(persist, window, 300);

    coordinator.update({ openTabs: [], activeTabId: null });
    coordinator.update({
      openTabs: [{ tabId: 'tab-1', conversationId: 'conv-1' }],
      activeTabId: 'tab-1',
    });
    jest.advanceTimersByTime(300);
    await Promise.resolve();
    await Promise.resolve();

    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith({
      openTabs: [{ tabId: 'tab-1', conversationId: 'conv-1' }],
      activeTabId: 'tab-1',
    });
  });

  it('serializes writes and persists an update received during an in-flight write', async () => {
    let finishFirstWrite!: () => void;
    const firstWrite = new Promise<void>(resolve => {
      finishFirstWrite = resolve;
    });
    const persist = jest.fn()
      .mockReturnValueOnce(firstWrite)
      .mockResolvedValueOnce(undefined);
    const coordinator = new TabStatePersistenceCoordinator(persist, window, 300);

    coordinator.update({ openTabs: [], activeTabId: null });
    jest.advanceTimersByTime(300);
    await Promise.resolve();
    coordinator.update({
      openTabs: [{ tabId: 'tab-2', conversationId: null }],
      activeTabId: 'tab-2',
    });

    expect(persist).toHaveBeenCalledTimes(1);
    finishFirstWrite();
    await coordinator.flush();

    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith({
      openTabs: [{ tabId: 'tab-2', conversationId: null }],
      activeTabId: 'tab-2',
    });
  });

  it('flushes the latest state once and does not rewrite an acknowledged snapshot', async () => {
    const persist = jest.fn().mockResolvedValue(undefined);
    const coordinator = new TabStatePersistenceCoordinator(persist, window, 300);
    const state = {
      openTabs: [{ tabId: 'tab-1', conversationId: null }],
      activeTabId: 'tab-1',
    };

    coordinator.update(state);
    await coordinator.flush();
    await coordinator.flush();
    coordinator.update(state);
    jest.advanceTimersByTime(300);
    await Promise.resolve();

    expect(persist).toHaveBeenCalledTimes(1);
  });
});
