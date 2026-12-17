/** @jest-environment jsdom */
import '@test/helpers/ObsidianSettingsDOM';

import { fireEvent, within } from '@testing-library/dom';
import type { App } from 'obsidian';

import { AgentHandoffModal } from '@/features/chat/ui/AgentHandoffModal';

jest.mock('obsidian', () => ({
  ...jest.requireActual('obsidian'),
  Modal: class {
    modalEl = document.body.createDiv();
    contentEl = this.modalEl.createDiv();
    setTitle = jest.fn();
    close = jest.fn();
  },
}));

it('updates the target catalog, keeps edits and opens exactly one draft on confirmation', async () => {
  const open = jest.fn().mockResolvedValue(undefined);
  const modal = new AgentHandoffModal({} as App, 'Claude Code', [
    { providerId: 'codex', group: 'Codex', value: 'first', label: 'First' },
    { providerId: 'pi', group: 'Pi', value: 'second', label: 'Second' },
    { providerId: 'pi', group: 'Pi', value: 'third', label: 'Third' },
  ], 'Preview', open);
  modal.onOpen();
  const view = within(modal.contentEl);
  const [agent, model] = view.getAllByRole('combobox') as HTMLSelectElement[];
  const text = view.getByRole('textbox') as HTMLTextAreaElement;
  expect(text.value).toBe('Preview');
  const button = view.getByRole('button', { name: 'Open new chat draft' }) as HTMLButtonElement;
  fireEvent.input(text, { target: { value: '  ' } });
  expect(button.disabled).toBe(true);
  fireEvent.input(text, { target: { value: 'Edited text' } });
  fireEvent.change(agent, { target: { value: 'pi' } });
  expect(Array.from(model.options, option => option.text)).toEqual(['Second', 'Third']);
  fireEvent.change(model, { target: { value: 'third' } });
  expect(open).not.toHaveBeenCalled();
  button.click();
  button.click();
  await Promise.resolve();
  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith('pi', 'third', 'Edited text');
  expect(modal.close).toHaveBeenCalled();
});
