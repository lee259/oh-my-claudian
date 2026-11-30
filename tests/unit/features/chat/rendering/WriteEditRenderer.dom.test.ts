/** @jest-environment jsdom */

import { setIcon } from 'obsidian';

import type { ToolCallInfo } from '@/core/types';
import { createWriteEditBlock, finalizeWriteEditBlock, renderStoredWriteEdit } from '@/features/chat/rendering/WriteEditRenderer';

HTMLElement.prototype.empty = function (): void { this.replaceChildren(); };
HTMLElement.prototype.setText = function (text: string): void { this.textContent = text; };

it.each(['Write', 'Edit'])('refreshes a %s file link without changing pending output or disclosure state', (name) => {
  const open = jest.fn();
  const tool: ToolCallInfo = { id: 'file', name, input: { file_path: 'before.md' }, status: 'running' };
  const state = createWriteEditBlock(document.createElement('div'), tool, { onOpenFile: open });
  state.headerEl.click();
  const content = state.contentEl.innerHTML;

  tool.input = { file_path: 'after.md:12-14' };
  state.refreshHeader();
  state.refreshHeader();
  state.summaryEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith({ path: 'after.md', lineStart: 12, lineEnd: 14 });
  expect(state.summaryEl.textContent).toBe('after.md:12-14');
  expect(state.headerEl.getAttribute('aria-label')).toContain('after.md:12-14');
  expect(state.headerEl.getAttribute('aria-expanded')).toBe('true');
  expect(state.contentEl.innerHTML).toBe(content);
  expect(tool.status).toBe('running');
  state.headerEl.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  expect(state.headerEl.getAttribute('aria-label')).toContain('after.md:12-14');
  expect(state.headerEl.getAttribute('aria-expanded')).toBe('false');
});

it('shows an explicit running status before an edit produces a diff', () => {
  const state = createWriteEditBlock(document.createElement('div'), {
    id: 'edit', name: 'Edit', input: { file_path: 'note.md' }, status: 'running',
  });
  expect(state.statusEl.textContent).toBe('running');
});

it('shows an interrupted state for cancelled live and restored edits', () => {
  const tool: ToolCallInfo = { id: 'edit', name: 'Edit', input: { file_path: 'note.md' }, status: 'running' };
  const state = createWriteEditBlock(document.createElement('div'), tool);
  tool.status = 'cancelled';
  finalizeWriteEditBlock(state, true);
  expect(state.statusEl.getAttribute('aria-label')).toContain('Interrupted');
  expect(state.contentEl.textContent).toContain('Interrupted');
  const restored = renderStoredWriteEdit(document.createElement('div'), tool);
  expect(restored.querySelector('.claudian-write-edit-status')?.getAttribute('aria-label')).toContain('Interrupted');
});

it('offers the review note affordance on a restored diff', () => {
  const onAddDiffNote = jest.fn();
  const tool: ToolCallInfo = {
    id: 'history-edit',
    name: 'Edit',
    input: { file_path: 'note.md' },
    status: 'completed',
    diffData: {
      diffLines: [
        { type: 'equal', text: 'keep', oldLineNum: 1, newLineNum: 1 },
        { type: 'insert', text: 'added', newLineNum: 2 },
      ],
      filePath: 'note.md',
      stats: { added: 1, removed: 0 },
    },
  };

  const restored = renderStoredWriteEdit(document.createElement('div'), tool, {
    initiallyExpanded: true,
    onAddDiffNote,
  });

  expect(restored.querySelectorAll('.claudian-diff-note-add')).toHaveLength(2);
});

it.each(['Write', 'Edit'])('distinguishes a blocked %s history card from an execution error', (name) => {
  const tool: ToolCallInfo = { id: 'edit', name, input: { file_path: 'note.md' }, status: 'blocked', result: 'Approval denied' };
  const restored = renderStoredWriteEdit(document.createElement('div'), tool);
  const header = restored.querySelector<HTMLElement>('.claudian-write-edit-header');
  const status = restored.querySelector('.claudian-write-edit-status');

  expect(status?.classList.contains('status-blocked')).toBe(true);
  expect(status?.getAttribute('aria-label')).toBe('Status: blocked');
  expect(setIcon).toHaveBeenCalledWith(status, 'shield-off');
  expect(header?.getAttribute('aria-label')).toContain('Status: blocked');
  header?.click();
  expect(restored.querySelector('.claudian-write-edit-error')?.textContent).toBe('Approval denied');
  expect(restored.querySelector('.claudian-write-edit-diff')).toBeNull();

  const failed = renderStoredWriteEdit(document.createElement('div'), { ...tool, status: 'error', result: 'Write failed' });
  const failedStatus = failed.querySelector('.claudian-write-edit-status');
  expect(failedStatus?.classList.contains('status-error')).toBe(true);
  expect(failedStatus?.getAttribute('aria-label')).toBe('Status: error');
  expect(setIcon).toHaveBeenCalledWith(failedStatus, 'x');
});
