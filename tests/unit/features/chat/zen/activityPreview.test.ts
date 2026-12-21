import { ChatState } from '@/features/chat/state/ChatState';
import { getZenActivityPreview } from '@/features/chat/zen/activityPreview';

it('prefers the final answer over earlier narration and returns bounded Unicode text', () => {
  const state = new ChatState();
  state.addMessage({ id: 'a', role: 'assistant', timestamp: 1, content: 'Earlier narration', contentBlocks: [
    { type: 'text', content: 'Earlier narration' }, { type: 'text', content: '🙂'.repeat(300) },
  ] });
  const preview = getZenActivityPreview(state, 'Chat');
  expect(Array.from(preview.text)).toHaveLength(240);
  expect(preview.text).toBe('🙂'.repeat(239) + '…');
});

it('projects action-required state independently of hidden message DOM', () => {
  const state = new ChatState();
  state.beginActionRequired('approval-1');
  expect(getZenActivityPreview(state, 'Chat')).toMatchObject({ requiresAction: true, working: false });
  state.endActionRequired('approval-1');
  state.isStreaming = true;
  state.response.text = 'Reading a note';
  state.responseStartTime = 125;
  expect(getZenActivityPreview(state, 'Release notes')).toMatchObject({
    title: 'Release notes', text: 'Reading a note', requiresAction: false, working: true, startedAt: 125,
  });
});

it('does not split a supplementary character at the bounded scan edge', () => {
  const state = new ChatState();
  state.response.text = ' '.repeat(999) + '🙂';
  const preview = getZenActivityPreview(state, 'Chat');
  expect(preview.text).not.toContain('\ud83d');
  expect(preview.text).toBe('');
});

it('shows duration and only the first nonempty line of the completed reply', () => {
  const state = new ChatState();
  state.addMessage({ id: 'a', role: 'assistant', timestamp: 1, content: '   \nFirst line\nSecond line', durationSeconds: 65 });
  expect(getZenActivityPreview(state, 'Notes').text).toBe('Took 1m 5s · First line');
});

it('does not present an interrupted message as a completed reply', () => {
  const state = new ChatState();
  state.addMessage({ id: 'a', role: 'assistant', timestamp: 1, content: 'Partial', isInterrupt: true, durationSeconds: 4 });
  expect(getZenActivityPreview(state, 'Notes').text).toBe('Interrupted');
});

it('uses native turn timing for sub-second replies with no wall clock duration', () => {
  const state = new ChatState();
  state.addMessage({ id: 'a', role: 'assistant', timestamp: 1, content: 'Ready', turnStats: { outputTokens: 3, durationMs: 42 } });
  expect(getZenActivityPreview(state, 'Notes').text).toBe('Took 0s · Ready');
});

it('keeps execution error detail visible even after a partial reply', () => {
  const state = new ChatState();
  state.addMessage({ id: 'a', role: 'assistant', timestamp: 1, content: 'Starting…\n\n**Error:** Connection lost' });
  expect(getZenActivityPreview(state, 'Notes')).toMatchObject({ failed: true, text: 'Finished with an error · Connection lost' });
});

it('shows pending work before the first reply instead of echoing a prompt or the home title', () => {
  const state = new ChatState();
  state.isStreaming = true;
  state.addMessage({ id: 'u', role: 'user', timestamp: 1, content: 'Read this' });
  expect(getZenActivityPreview(state, 'Notes').text).toBe('Working…');
  state.addMessage({ id: 'a', role: 'assistant', timestamp: 2, content: '' });
  expect(getZenActivityPreview(state, 'Notes').text).toBe('Working…');
});
