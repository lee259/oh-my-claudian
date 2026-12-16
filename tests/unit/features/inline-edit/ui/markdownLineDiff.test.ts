import { alignLines, buildMarkdownDiffDocuments, computeMarkdownDiff } from '@/features/inline-edit/ui/markdownLineDiff';

describe('large Markdown previews', () => {
  it('keeps distant edits separate without allocating a quadratic traceback', () => {
    const middle = Array.from({ length: 5000 }, (_, i) => `unchanged ${i}`);
    const sizes: number[] = [];
    const original = Uint8Array;
    const spy = jest.spyOn(globalThis, 'Uint8Array').mockImplementation((size = 0) => {
      sizes.push(size);
      return new original(size);
    });
    try {
      expect(alignLines(['before', ...middle, 'end'], ['after', ...middle, 'last'])).toEqual([
        { type: 'delete', count: 1 }, { type: 'insert', count: 1 },
        { type: 'equal', count: middle.length },
        { type: 'delete', count: 1 }, { type: 'insert', count: 1 },
      ]);
      expect(Math.max(0, ...sizes)).toBeLessThan(100_000);
    } finally {
      spy.mockRestore();
    }
  });

  it('retains shared paragraphs through a large rewrite and a moved line', () => {
    const common = Array.from({ length: 1200 }, (_, i) => `Paragraph ${i}\n`);
    const before = 'Old title\n' + common.join('') + 'Old end';
    const after = 'New title\n' + common.slice(1).join('') + common[0] + 'New end';
    const ops = computeMarkdownDiff(before, after);
    expect(ops.filter(op => op.type === 'equal')).toEqual([
      { type: 'equal', text: common.slice(1).join('') },
    ]);
    expect(buildMarkdownDiffDocuments(ops).map(doc => doc.markdown)).toEqual([before, after]);
  });

  it('preserves the full documents when the middle exceeds the alignment budget', () => {
    const lines = Array.from({ length: 2200 }, (_, i) => `段落 ${i}\r\n`);
    const before = '# Title\n' + lines.join('') + 'Final';
    const after = '# Title\n' + lines.reverse().join('') + 'Final';
    const ops = computeMarkdownDiff(before, after);
    expect(ops.map(op => op.type)).toEqual(['equal', 'delete', 'insert', 'equal']);
    expect(buildMarkdownDiffDocuments(ops).map(doc => doc.markdown)).toEqual([before, after]);
  });
});
