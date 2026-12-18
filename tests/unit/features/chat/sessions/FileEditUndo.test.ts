import type { FileEditVault } from '@/core/obsidian/FileEditVault';
import type { ToolCallInfo } from '@/core/types';
import { FileEditUndo } from '@/features/chat/sessions/FileEditUndo';

function edit(id: string, oldText: string, newText: string, all = false): ToolCallInfo {
  return { id, name: 'Edit', status: 'running', input: {
    file_path: 'notes/a.md', old_string: oldText, new_string: newText, replace_all: all,
  } };
}

function fixture(initial = 'foo and bar') {
  const undo = new FileEditUndo();
  let text = initial;
  const vault: FileEditVault = {
    resolve: raw => raw.replace(/^\/vault\//, ''),
    read: async () => ({ text, version: text }),
    restore: jest.fn(async (_path, expected, original, valid) => {
      if (!valid() || text !== expected.text) throw new Error('conflict');
      text = original;
    }),
  };
  async function run(tool: ToolCallInfo, after: string) {
    undo.begin(vault, tool);
    text = after;
    tool.status = 'completed';
    await undo.finish(vault, tool);
  }
  return { undo, vault, run, text: () => text, change: (value: string) => { text = value; } };
}

it('restores exact original bytes across sequential edits and does not reverse unrelated matches', async () => {
  const f = fixture('foo and bar\r\nfoo');
  const first = edit('one', 'foo', 'bar', true);
  await f.run(first, 'bar and bar\r\nbar');
  const second = edit('two', 'bar and', 'baz and');
  second.input.file_path = '/vault/notes/a.md';
  await f.run(second, 'baz and bar\r\nbar');
  const receipt = f.undo.lookup('notes/a.md', second);
  expect(receipt?.count).toBe(2);
  expect(JSON.stringify([first, second])).not.toContain('foo and bar');
  await f.undo.restore(f.vault, receipt!, () => true);
  expect(f.text()).toBe('foo and bar\r\nfoo');
  expect(f.undo.lookup('notes/a.md', second)).toBeNull();
  await expect(f.undo.restore(f.vault, receipt!, () => true)).rejects.toThrow();
  expect(f.vault.restore).toHaveBeenCalledTimes(1);
});

it('rejects a later manual change even outside the replaced range', async () => {
  const f = fixture();
  const tool = edit('one', 'foo', 'baz');
  await f.run(tool, 'baz and bar');
  const receipt = f.undo.lookup('notes/a.md', tool)!;
  f.change('baz and bar!');
  await expect(f.undo.restore(f.vault, receipt, () => true)).rejects.toThrow();
  expect(f.text()).toBe('baz and bar!');
});

it('rejects overlap, malformed edits, unknown results and unexpected post-images', async () => {
  for (const [before, old, next, after] of [
    ['aaa', 'aa', 'b', 'ba'], ['one', '', 'b', 'bone'], ['one', 'one', 'two', 'two!'],
  ]) {
    const f = fixture(before);
    const tool = edit('one', old, next);
    await f.run(tool, after);
    expect(f.undo.lookup('notes/a.md', tool)).toBeNull();
  }
});

it('does not trust replayed tool IDs or restore across an intervening Write with an absolute path', async () => {
  const f = fixture();
  const tool = edit('one', 'foo', 'baz');
  await f.run(tool, 'baz and bar');
  const receipt = f.undo.lookup('notes/a.md', tool)!;
  expect(f.undo.lookup('notes/a.md', { ...tool })).toBeNull();
  await f.run({ name: 'Write', status: 'running', id: 'w', input: { file_path: '/vault/notes/a.md' } }, 'baz and bar');
  await expect(f.undo.restore(f.vault, receipt, () => true)).rejects.toThrow();
  expect(f.vault.restore).not.toHaveBeenCalled();
});

it('uses a verified full original when the live tool arrived after the filesystem change', async () => {
  const f = fixture('bar and bar');
  const tool = edit('one', 'foo', 'bar', true);
  f.undo.begin(f.vault, tool);
  tool.status = 'completed';
  await f.undo.finish(f.vault, tool, { path: '/vault/notes/a.md', original: 'foo and bar' });
  await f.undo.restore(f.vault, f.undo.lookup('notes/a.md', tool)!, () => true);
  expect(f.text()).toBe('foo and bar');
});

it('invalidates stale confirmations on rebinding or competing tool calls', async () => {
  const f = fixture();
  const tool = edit('one', 'foo', 'baz');
  await f.run(tool, 'baz and bar');
  const receipt = f.undo.lookup('notes/a.md', tool)!;
  f.undo.clear();
  await expect(f.undo.restore(f.vault, receipt, () => true)).rejects.toThrow();
  const a = edit('a', 'baz', 'x');
  const b = edit('b', 'baz', 'y');
  f.undo.begin(f.vault, a);
  await f.run(b, 'y and bar');
  await f.undo.finish(f.vault, a);
  expect(f.undo.lookup('notes/a.md', b)).toBeNull();
  expect(f.vault.restore).not.toHaveBeenCalled();
});

it.each(['unknown', 'mismatched'])('rejects %s outcomes or evidence', async outcome => {
  const f = fixture();
  const tool = edit('one', 'foo', 'baz');
  f.undo.begin(f.vault, tool);
  f.change('baz and bar');
  tool.status = outcome === 'unknown' ? 'unknown' : 'completed';
  await f.undo.finish(f.vault, tool, outcome === 'mismatched' ? null : undefined);
  expect(f.undo.lookup('notes/a.md', tool)).toBeNull();
});

it('rejects duplicate restores and records the restored boundary', async () => {
  const f = fixture();
  const tool = edit('one', 'foo', 'baz');
  await f.run(tool, 'baz and bar');
  const receipt = f.undo.lookup('notes/a.md', tool)!;
  const first = f.undo.restore(f.vault, receipt, () => true);
  await expect(f.undo.restore(f.vault, receipt, () => true)).rejects.toThrow();
  await first;
  expect(f.undo.reverted(tool)).toBe(true);
  expect(f.vault.restore).toHaveBeenCalledTimes(1);
});
