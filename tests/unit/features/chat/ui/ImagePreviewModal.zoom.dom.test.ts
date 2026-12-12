/** @jest-environment jsdom */
import { fireEvent } from '@testing-library/dom';

import { ImagePreviewModal } from '@/features/chat/ui/ImagePreviewModal';

HTMLElement.prototype.setText = function (value: string) { this.textContent = value; };
function preview() {
  const modal = new ImagePreviewModal();
  modal.openSource(document, 'data:image/png;base64,abc', 'diagram.png');
  const image = document.querySelector('img')!;
  const overlay = document.querySelector('.claudian-image-modal-overlay')!;
  jest.spyOn(overlay, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
  Object.defineProperties(image, { offsetWidth: { value: 720 }, offsetHeight: { value: 540 } });
  return { modal, image };
}

it('zooms around the pointer, pans within bounds and resets on resize', () => {
  const { modal, image } = preview();
  try {
    fireEvent.doubleClick(image, { clientX: 500, clientY: 250 });
    expect(image.style.transform).toBe('translate(-100px, 50px) scale(2)');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(image.style.transform).toBe('translate(-148px, 50px) scale(2)');
    fireEvent.resize(window);
    expect(image.style.transform).toBe('');
    expect(fireEvent.wheel(image, { deltaY: -100, clientX: 400, clientY: 300 })).toBe(false);
    expect(image.style.transform).toContain('scale(1.');
    fireEvent.keyDown(window, { key: '0' });
    expect(image.style.transform).toBe('');
  } finally {
    modal.close();
  }
});

it('bounds dragging and releases the preview keyboard handler on close', () => {
  const { modal, image } = preview();
  try {
    fireEvent.keyDown(window, { key: '+' });
    expect(image.style.transform).toContain('scale(1.25)');
    const pointer = (type: string, x: number) =>
      image.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: 300, button: 0 }));
    pointer('pointerdown', 400);
    pointer('pointermove', 1200);
    pointer('pointerup', 1200);
    pointer('pointermove', 1000);
    expect(image.style.transform).toBe('translate(50px, 0px) scale(1.25)');
  } finally {
    modal.close();
  }
  expect(fireEvent.keyDown(window, { key: '+' })).toBe(true);
  expect(document.querySelector('.claudian-image-modal-overlay')).toBeNull();
});
