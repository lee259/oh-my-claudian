import { getFileParentLabels } from '@/features/chat/utils/activityFilePath';

it('distinguishes equal parent names and keeps unique files compact', () => {
  const paths = ['a/notes/file.md', 'b/notes/file.md', 'file.md', 'docs\\file.md', 'unique.md'];
  const labels = getFileParentLabels(paths);
  expect(labels.get(paths[0])).toBe('a/notes');
  expect(labels.get(paths[1])).toBe('b/notes');
  expect(labels.get(paths[2])).toBe('.');
  expect(labels.get(paths[3])).toBe('docs');
  expect(labels.has(paths[4])).toBe(false);
});
