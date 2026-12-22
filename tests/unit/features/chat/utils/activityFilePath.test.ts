import { extractActivityFilePaths, getFileParentLabels } from '@/features/chat/utils/activityFilePath';

it('distinguishes equal parent names and keeps unique files compact', () => {
  const paths = ['a/notes/file.md', 'b/notes/file.md', 'file.md', 'docs\\file.md', 'unique.md'];
  const labels = getFileParentLabels(paths);
  expect(labels.get(paths[0])).toBe('a/notes');
  expect(labels.get(paths[1])).toBe('b/notes');
  expect(labels.get(paths[2])).toBe('.');
  expect(labels.get(paths[3])).toBe('docs');
  expect(labels.has(paths[4])).toBe(false);
});

it('extracts every changed file path from multi-file apply_patch calls', () => {
  expect(extractActivityFilePaths({
    id: 'p1',
    name: 'apply_patch',
    presentation: { name: 'Edit', summary: 'notes/a.md +1' },
    input: {
      changes: [
        { path: 'notes/a.md', kind: 'update', diff: '@@ -1 +1 @@\n-old\n+new' },
        { path: 'notes/b.md', kind: 'update', diff: '@@ -1 +1 @@\n-old\n+new' },
      ],
    },
    status: 'completed',
  })).toEqual(['notes/a.md', 'notes/b.md']);
});
