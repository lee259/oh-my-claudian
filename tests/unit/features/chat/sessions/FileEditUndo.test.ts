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

it('undoes multi-file apply_patch updates independently and chains sequential patches', async () => {
  const undo = new FileEditUndo();
  const files = new Map<string, string>([
    ['notes/a.md', 'a0'],
    ['notes/b.md', 'b0'],
  ]);
  const vault: FileEditVault = {
    resolve: raw => raw.replace(/^\/vault\//, ''),
    read: async path => {
      const text = files.get(path);
      if (text === undefined) throw new Error('missing');
      return { text, version: text };
    },
    restore: jest.fn(async (path, expected, original, valid) => {
      if (!valid() || files.get(path) !== expected.text) throw new Error('conflict');
      files.set(path, original);
    }),
  };

  const firstPatch: ToolCallInfo = {
    id: 'p1',
    name: 'apply_patch',
    status: 'running',
    input: {
      changes: [
        { path: '/vault/notes/a.md', kind: 'update', diff: '@@ -1 +1 @@\n-a0\n+a1' },
        { path: '/vault/notes/b.md', kind: 'update', diff: '@@ -1 +1 @@\n-b0\n+b1' },
      ],
    },
  };
  undo.begin(vault, firstPatch);
  files.set('notes/a.md', 'a1');
  files.set('notes/b.md', 'b1');
  firstPatch.status = 'completed';
  await undo.finish(vault, firstPatch);

  const secondPatch: ToolCallInfo = {
    id: 'p2',
    name: 'apply_patch',
    status: 'running',
    input: {
      changes: [{ path: 'notes/a.md', kind: 'update', diff: '@@ -1 +1 @@\n-a1\n+a2' }],
    },
  };
  undo.begin(vault, secondPatch);
  files.set('notes/a.md', 'a2');
  secondPatch.status = 'completed';
  await undo.finish(vault, secondPatch);

  const receiptA = undo.lookup('notes/a.md', secondPatch)!;
  const receiptB = undo.lookup('notes/b.md', firstPatch)!;
  expect(receiptA).toEqual({ path: 'notes/a.md', count: 2 });
  expect(receiptB).toEqual({ path: 'notes/b.md', count: 1 });

  await undo.restore(vault, receiptA, () => true);
  expect(files.get('notes/a.md')).toBe('a0');
  expect(files.get('notes/b.md')).toBe('b1');
  expect(undo.reverted(secondPatch, 'notes/a.md')).toBe(true);
  expect(undo.reverted(firstPatch, 'notes/b.md')).toBe(false);

  await undo.restore(vault, receiptB, () => true);
  expect(files.get('notes/b.md')).toBe('b0');
  expect(undo.reverted(firstPatch, 'notes/b.md')).toBe(true);
});

it('invalidates non-update apply_patch targets without clearing unrelated undo receipts', async () => {
  const undo = new FileEditUndo();
  const files = new Map<string, string>([
    ['notes/a.md', 'a0'],
    ['notes/b.md', 'b0'],
  ]);
  const vault: FileEditVault = {
    resolve: raw => raw.replace(/^\/vault\//, ''),
    read: async path => {
      const text = files.get(path);
      if (text === undefined) throw new Error('missing');
      return { text, version: text };
    },
    restore: jest.fn(async (path, expected, original, valid) => {
      if (!valid() || files.get(path) !== expected.text) throw new Error('conflict');
      files.set(path, original);
    }),
  };

  const editA = edit('e1', 'a0', 'a1');
  undo.begin(vault, editA);
  files.set('notes/a.md', 'a1');
  editA.status = 'completed';
  await undo.finish(vault, editA);

  const createB: ToolCallInfo = {
    id: 'p-create',
    name: 'apply_patch',
    status: 'running',
    input: {
      changes: [{ path: 'notes/new.md', kind: 'add', diff: '@@ -0,0 +1 @@\n+hello' }],
    },
  };
  undo.begin(vault, createB);
  files.set('notes/new.md', 'hello');
  createB.status = 'completed';
  await undo.finish(vault, createB);

  expect(undo.lookup('notes/new.md', createB)).toBeNull();
  expect(undo.lookup('notes/a.md', editA)).toEqual({ path: 'notes/a.md', count: 1 });
});

it('recovers exact pre-image from verified diff hunks when apply_patch reaches disk before begin', async () => {
  const undo = new FileEditUndo();
  // Disk already contains the post-patch bytes when the live notification arrives.
  const files = new Map<string, string>([
    ['notes/a.md', 'Line A1\nLine A2 updated\nLine A3\n'],
    ['notes/b.md', 'Line B1\nLine B2\nAdded B3\n'],
  ]);
  const vault: FileEditVault = {
    resolve: raw => raw.replace(/^\/vault\//, ''),
    read: async path => {
      const text = files.get(path);
      if (text === undefined) throw new Error('missing');
      return { text, version: text };
    },
    restore: jest.fn(async (path, expected, original, valid) => {
      if (!valid() || files.get(path) !== expected.text) throw new Error('conflict');
      files.set(path, original);
    }),
  };

  // Even if item/started arrived with empty changes and changes only appeared at completion:
  const patchTool: ToolCallInfo = {
    id: 'p-post-write',
    name: 'apply_patch',
    status: 'running',
    input: { changes: [] },
  };
  undo.begin(vault, patchTool);
  patchTool.input = {
    changes: [
      {
        path: '/vault/notes/a.md',
        kind: 'update',
        diff: '@@ -1,3 +1,3 @@\n Line A1\n-Line A2\n+Line A2 updated\n Line A3',
      },
      {
        path: '/vault/notes/b.md',
        kind: 'update',
        diff: '@@ -1,2 +1,3 @@\n Line B1\n Line B2\n+Added B3',
      },
    ],
  };
  patchTool.status = 'completed';
  await undo.finish(vault, patchTool);

  const receiptA = undo.lookup('notes/a.md', patchTool)!;
  const receiptB = undo.lookup('notes/b.md', patchTool)!;
  expect(receiptA).toEqual({ path: 'notes/a.md', count: 1 });
  expect(receiptB).toEqual({ path: 'notes/b.md', count: 1 });

  await undo.restore(vault, receiptA, () => true);
  expect(files.get('notes/a.md')).toBe('Line A1\nLine A2\nLine A3\n');
  await undo.restore(vault, receiptB, () => true);
  expect(files.get('notes/b.md')).toBe('Line B1\nLine B2\n');
});

it('refuses reverse-diff recovery when apply_patch context does not match disk', async () => {
  const undo = new FileEditUndo();
  const files = new Map<string, string>([['notes/a.md', 'completely different content\n']]);
  const vault: FileEditVault = {
    resolve: raw => raw,
    read: async path => ({ text: files.get(path)!, version: files.get(path)! }),
    restore: jest.fn(),
  };

  const patchTool: ToolCallInfo = {
    id: 'p-mismatch',
    name: 'apply_patch',
    status: 'completed',
    input: {
      changes: [{
        path: 'notes/a.md',
        kind: 'update',
        diff: '@@ -1,2 +1,2 @@\n Line 1\n-Old\n+New',
      }],
    },
  };
  await undo.finish(vault, patchTool);
  expect(undo.lookup('notes/a.md', patchTool)).toBeNull();
});

it('recovers raw apply_patch without real line numbers when the edit is not on line 1', async () => {
  const undo = new FileEditUndo();
  const files = new Map<string, string>([
    ['Claudian-Demo-bUidM2/Morning.md', '# Morning\nLatte\nToast\n'],
    ['Claudian-Demo-bUidM2/Evening.md', '# Evening\nCocoa\n'],
  ]);
  const vault: FileEditVault = {
    resolve: raw => raw,
    read: async path => ({ text: files.get(path)!, version: files.get(path)! }),
    restore: jest.fn(async (path, expected, original, valid) => {
      if (!valid() || files.get(path) !== expected.text) throw new Error('conflict');
      files.set(path, original);
    }),
  };

  const patchTool: ToolCallInfo = {
    id: 'p-raw-offset',
    name: 'apply_patch',
    status: 'completed',
    input: {
      patch: [
        '*** Begin Patch',
        '*** Update File: Claudian-Demo-bUidM2/Morning.md',
        '@@',
        '-Coffee',
        '+Latte',
        '+Toast',
        '*** Update File: Claudian-Demo-bUidM2/Evening.md',
        '@@',
        '-Tea',
        '+Cocoa',
        '*** End Patch',
      ].join('\n'),
    },
  };

  await undo.finish(vault, patchTool);

  const morningReceipt = undo.lookup('Claudian-Demo-bUidM2/Morning.md', patchTool)!;
  const eveningReceipt = undo.lookup('Claudian-Demo-bUidM2/Evening.md', patchTool)!;
  expect(morningReceipt).toEqual({ path: 'Claudian-Demo-bUidM2/Morning.md', count: 1 });
  expect(eveningReceipt).toEqual({ path: 'Claudian-Demo-bUidM2/Evening.md', count: 1 });

  await undo.restore(vault, morningReceipt, () => true);
  expect(files.get('Claudian-Demo-bUidM2/Morning.md')).toBe('# Morning\nCoffee\n');
  await undo.restore(vault, eveningReceipt, () => true);
  expect(files.get('Claudian-Demo-bUidM2/Evening.md')).toBe('# Evening\nTea\n');
});

it('supports Write overwriting an existing file and chaining with prior Edit', async () => {
  const f = fixture('v1');
  const e1 = edit('e1', 'v1', 'v2');
  await f.run(e1, 'v2');

  const w1: ToolCallInfo = {
    id: 'w1', name: 'Write', status: 'running',
    input: { file_path: 'notes/a.md', content: 'v3 full rewrite' },
  };
  await f.run(w1, 'v3 full rewrite');

  const receipt = f.undo.lookup('notes/a.md', w1);
  expect(receipt).toEqual({ path: 'notes/a.md', count: 2 });
  await f.undo.restore(f.vault, receipt!, () => true);
  expect(f.text()).toBe('v1');
});

it('does not record undo when Write creates a new file or post-image mismatches content', async () => {
  const undo = new FileEditUndo();
  const files = new Map<string, string>([['notes/existing.md', 'before']]);
  const vault: FileEditVault = {
    resolve: raw => raw.replace(/^\/vault\//, ''),
    read: async path => {
      const value = files.get(path);
      if (value === undefined) throw new Error('ENOENT');
      return { text: value, version: value };
    },
    restore: jest.fn(),
  };

  const createTool: ToolCallInfo = {
    id: 'w-new', name: 'Write', status: 'running',
    input: { file_path: 'notes/new.md', content: 'brand new' },
  };
  undo.begin(vault, createTool);
  files.set('notes/new.md', 'brand new');
  createTool.status = 'completed';
  await undo.finish(vault, createTool);
  expect(undo.lookup('notes/new.md', createTool)).toBeNull();

  const mismatchTool: ToolCallInfo = {
    id: 'w-bad', name: 'Write', status: 'running',
    input: { file_path: 'notes/existing.md', content: 'expected' },
  };
  undo.begin(vault, mismatchTool);
  files.set('notes/existing.md', 'different');
  mismatchTool.status = 'completed';
  await undo.finish(vault, mismatchTool);
  expect(undo.lookup('notes/existing.md', mismatchTool)).toBeNull();
});
