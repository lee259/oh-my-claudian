/** @jest-environment jsdom */
import { ZenHistoryResize } from '@/features/chat/zen/ZenHistoryResize';

it('commits a drag only on release and restores the preferred height on cancellation', () => {
  const host = document.createElement('div');
  const root = host.appendChild(document.createElement('div'));
  const grip = root.appendChild(document.createElement('button'));
  const history = root.appendChild(document.createElement('div'));
  const save = jest.fn();
  grip.setPointerCapture = jest.fn();
  const resize = new ZenHistoryResize(host, root, grip, history, 240, save, jest.fn());
  const pointer = (type: string, y: number) => grip.dispatchEvent(
    Object.assign(new MouseEvent(type, { clientY: y, button: 0 }), { pointerId: 3 }),
  );
  pointer('pointerdown', 200);
  pointer('pointermove', 150);
  expect(root.style.getPropertyValue('--claudian-zen-history-height')).toBe('290px');
  grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  pointer('pointerup', 150);
  expect(save).not.toHaveBeenCalled();
  expect(root.style.getPropertyValue('--claudian-zen-history-height')).toBe('240px');
  pointer('pointerdown', 200);
  pointer('pointermove', 900);
  pointer('pointerup', 900);
  expect(save).toHaveBeenCalledWith(80);
  resize.destroy();
  grip.dispatchEvent(new MouseEvent('dblclick'));
  expect(save).toHaveBeenCalledTimes(1);
});
