import { createTransformStreamState } from '@/providers/claude/stream/toolInputStreamState';

describe('Claude numeric tool previews', () => {
  it.each([
    ['1e', '3', 1000],
    ['1e-', '3', 0.001],
    ['-2.5E+', '2', -250],
  ] as const)('waits for the exponent in %s before publishing the value', (prefix, suffix, value) => {
    const state = createTransformStreamState();
    state.registerToolUse(null, 0, { id: 'scale', name: 'calculator', input: {} });
    const append = (chunk: string) => state.applyInputJsonDelta(null, 0, chunk)?.input;
    expect(append(`{"unit":"m","value":${prefix}`)).toEqual({ unit: 'm' });
    expect(append(`${suffix},"precision":`)).toEqual({ unit: 'm', value });
    expect(append('2}')).toEqual({ unit: 'm', value, precision: 2 });
  });
});
