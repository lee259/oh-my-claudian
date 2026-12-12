/** @jest-environment jsdom */
import type { App } from 'obsidian';

import { ConversationBranchesModal } from '@/features/chat/ui/ConversationBranchesModal';

jest.mock('obsidian', () => ({
  ...jest.requireActual('obsidian'),
  Modal: class {
    contentEl = document.body.createDiv();
    setTitle = jest.fn();
    close = jest.fn();
  },
}));

it('focuses the anchor, preserves inner folds and opens a sibling by identity', () => {
  const select = jest.fn();
  const modal = new ConversationBranchesModal({} as App, [
    { id: 'root', title: 'Root', createdAt: 1, depth: 0, childCount: 2 },
    { id: 'a', title: 'Draft', createdAt: 2, depth: 1, childCount: 1 },
    { id: 'leaf', title: 'Final', createdAt: 3, depth: 2, childCount: 0 },
    { id: 'b', title: 'Draft', createdAt: 4, depth: 1, childCount: 0 },
  ], 'leaf', select);
  modal.onOpen();
  const rows = modal.contentEl.querySelectorAll<HTMLElement>('[role=listitem]');
  expect(document.activeElement).toBe(rows[2].querySelector('[aria-current]'));
  const [root, branch] = modal.contentEl.querySelectorAll<HTMLButtonElement>('[aria-expanded]');
  branch.click();
  expect(rows[2].hidden).toBe(true);
  expect(rows[3].hidden).toBe(false);
  root.click();
  expect(rows[3].hidden).toBe(true);
  root.click();
  expect(rows[2].hidden).toBe(true);
  expect(branch.getAttribute('aria-expanded')).toBe('false');
  rows[3].querySelector<HTMLButtonElement>('.claudian-branch-open')!.click();
  expect(modal.close).toHaveBeenCalled();
  expect(select).toHaveBeenCalledWith('b');
});
