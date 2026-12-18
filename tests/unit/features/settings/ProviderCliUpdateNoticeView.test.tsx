/** @jest-environment jsdom */
import { render } from 'preact';

import { ProviderCliUpdateNoticeView } from '@/features/settings/ProviderCliUpdateNoticeView';

it('reviews pending CLI updates without activating the surrounding notice', () => {
  const root = document.createElement('div');
  const onReview = jest.fn();
  const onNotice = jest.fn();
  root.addEventListener('click', onNotice);
  try {
    render(<ProviderCliUpdateNoticeView count={3} onReview={onReview} />, root);
    expect(root.textContent).toContain('3');
    const action = root.querySelector('button')!;
    expect(action.type).toBe('button');
    action.click();
    expect(onReview).toHaveBeenCalledTimes(1);
    expect(onNotice).not.toHaveBeenCalled();
  } finally {
    render(null, root);
  }
});
