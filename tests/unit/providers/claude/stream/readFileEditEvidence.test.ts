import { readFileEditEvidence } from '@/providers/claude/stream/readFileEditEvidence';

it('only accepts a matching unchanged SDK edit with its complete original', () => {
  const input = { old_string: 'old', new_string: 'new', replace_all: true };
  const output = { originalFile: 'old new', filePath: 'a.md', oldString: 'old', newString: 'new', replaceAll: true, userModified: false };
  expect(readFileEditEvidence(input, output)).toEqual({ path: 'a.md', original: 'old new' });
  expect(readFileEditEvidence(input, {})).toBeUndefined();
  for (const override of [{ userModified: true }, { originalFile: null }, { oldString: '' }, { newString: 'other' }, { replaceAll: false }]) {
    expect(readFileEditEvidence(input, { ...output, ...override })).toBeNull();
  }
});

it('disables undo for malformed native results without aborting the stream', () => {
  expect(readFileEditEvidence({}, 'invalid' as never)).toBeNull();
});
