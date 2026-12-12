import type { AgentSkillDocument } from '@/core/skills/AgentSkill';
import {
  AgentSkillCollisionError,
  AgentSkillRevisionConflictError,
} from '@/core/skills/AgentSkillRepository';
import {
  AgentSkillDeleteModal,
  AgentSkillModal,
} from '@/shared/settings/AgentSkillSettings';

const mockNotices: string[] = [];

interface MockElement {
  attr?: Record<string, string>;
  children: MockElement[];
  cls?: string;
  textContent: string;
  value: string;
  addClass(cls: string): void;
  addEventListener(event: string, listener: () => void): void;
  createDiv(options?: { cls?: string; text?: string }): MockElement;
  createEl(tag: string, options?: { attr?: Record<string, string>; cls?: string; text?: string }): MockElement;
  createSpan(options?: { cls?: string; text?: string }): MockElement;
  empty(): void;
  setText(value: string): void;
}

function createElement(options?: { attr?: Record<string, string>; cls?: string; text?: string }): MockElement {
  const element: MockElement = {
    attr: options?.attr,
    children: [],
    cls: options?.cls,
    textContent: options?.text ?? '',
    value: '',
    addClass: jest.fn(),
    addEventListener: jest.fn(),
    createDiv(childOptions) {
      const child = createElement(childOptions);
      element.children.push(child);
      return child;
    },
    createEl(_tag, childOptions) {
      const child = createElement(childOptions);
      element.children.push(child);
      return child;
    },
    createSpan(childOptions) {
      const child = createElement(childOptions);
      element.children.push(child);
      return child;
    },
    empty() {
      element.children.length = 0;
    },
    setText(value) {
      element.textContent = value;
    },
  };
  return element;
}

interface MockTextComponent {
  inputEl: { value: string };
  setPlaceholder(value: string): MockTextComponent;
  setValue(value: string): MockTextComponent;
}

jest.mock('obsidian', () => ({
  Modal: class MockModal {
    contentEl = createElement();
    modalEl = createElement();
    close = jest.fn();
    open = jest.fn();
    setTitle = jest.fn();
  },
  Notice: class MockNotice {
    constructor(message: string) {
      mockNotices.push(message);
    }
  },
  Setting: class MockSetting {
    setName(_value: string): this { return this; }
    setDesc(_value: string): this { return this; }
    setHeading(): this { return this; }
    addText(callback: (component: MockTextComponent) => void): this {
      const component: MockTextComponent = {
        inputEl: { value: '' },
        setPlaceholder: jest.fn(() => component),
        setValue: jest.fn((value: string) => {
          component.inputEl.value = value;
          return component;
        }),
      };
      callback(component);
      return this;
    }
    addDropdown(): never {
      throw new Error('Shared skill modal must not render a root selector');
    }
  },
  setIcon: jest.fn(),
}));

function makeSkill(overrides: Partial<AgentSkillDocument> = {}): AgentSkillDocument {
  return {
    name: 'shared-skill',
    description: 'Shared description',
    instructions: 'Shared instructions',
    frontmatter: { name: 'shared-skill', description: 'Shared description' },
    directoryPath: '.agents/skills/shared-skill',
    filePath: '.agents/skills/shared-skill/SKILL.md',
    revision: 'revision-1',
    ...overrides,
  };
}

function flattenText(element: MockElement): string {
  return [element.textContent, ...element.children.map(flattenText)].join(' ');
}

describe('AgentSkillModal', () => {
  beforeEach(() => {
    mockNotices.length = 0;
  });

  it('has no storage-root selector and requires portable fields', async () => {
    const onSave = jest.fn().mockResolvedValue({ value: makeSkill(), refreshFailed: false });
    const modal = new AgentSkillModal({} as never, null, onSave);
    modal.onOpen();

    const inputs = modal.getTestInputs();
    inputs.nameInput.value = 'Shared_Skill';
    inputs.descriptionInput.value = '';
    inputs.instructionsArea.value = '';
    await inputs.triggerSave();

    expect(onSave).not.toHaveBeenCalled();
    expect(mockNotices.at(-1)).toContain('lowercase');
    expect(modal.close).not.toHaveBeenCalled();
  });

  it('keeps the edited input open when the loaded revision is stale', async () => {
    const onSave = jest.fn().mockRejectedValue(new AgentSkillRevisionConflictError('shared-skill'));
    const modal = new AgentSkillModal({} as never, makeSkill(), onSave);
    modal.onOpen();
    modal.getTestInputs().instructionsArea.value = 'Unsaved local edit';

    await modal.getTestInputs().triggerSave();

    expect(modal.getTestInputs().instructionsArea.value).toBe('Unsaved local edit');
    expect(modal.close).not.toHaveBeenCalled();
    expect(mockNotices.at(-1)).toBe('This skill changed elsewhere; refresh before saving.');
  });

  it('reports persistence success separately from provider refresh failure', async () => {
    const onSave = jest.fn().mockResolvedValue({ value: makeSkill(), refreshFailed: true });
    const modal = new AgentSkillModal({} as never, null, onSave);
    modal.onOpen();
    const inputs = modal.getTestInputs();
    inputs.nameInput.value = 'shared-skill';
    inputs.descriptionInput.value = 'Shared description';
    inputs.instructionsArea.value = 'Shared instructions';

    await inputs.triggerSave();

    expect(mockNotices.at(-1)).toBe('Saved, but provider refresh failed.');
    expect(modal.close).toHaveBeenCalledTimes(1);
  });

  it('admits one save while pending and allows a corrected retry after rejection', async () => {
    const onSave = jest.fn()
      .mockRejectedValueOnce(new AgentSkillCollisionError('shared-skill'))
      .mockResolvedValueOnce({ value: makeSkill(), refreshFailed: false });
    const modal = new AgentSkillModal({} as never, null, onSave);
    modal.onOpen();
    const inputs = modal.getTestInputs();
    inputs.nameInput.value = 'shared-skill';
    inputs.descriptionInput.value = 'Description';
    inputs.instructionsArea.value = 'Instructions';
    const fields = [inputs.nameInput, inputs.descriptionInput, inputs.instructionsArea];

    const first = inputs.triggerSave();
    const second = inputs.triggerSave();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(fields.every(field => field.disabled)).toBe(true);
    await Promise.all([first, second]);
    expect(modal.close).not.toHaveBeenCalled();
    expect(fields.some(field => field.disabled)).toBe(false);

    inputs.nameInput.value = 'unique-skill';
    await inputs.triggerSave();
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'unique-skill' }));
    expect(modal.close).toHaveBeenCalledTimes(1);
  });

  it('reports collisions without closing or retrying the modal', async () => {
    const onSave = jest.fn().mockRejectedValue(new AgentSkillCollisionError('shared-skill'));
    const modal = new AgentSkillModal({} as never, null, onSave);
    modal.onOpen();
    const inputs = modal.getTestInputs();
    inputs.nameInput.value = 'shared-skill';
    inputs.descriptionInput.value = 'Shared description';
    inputs.instructionsArea.value = 'Shared instructions';

    await inputs.triggerSave();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(modal.close).not.toHaveBeenCalled();
    expect(mockNotices.at(-1)).toBe('A skill named "shared-skill" already exists.');
  });

  it('does not expose raw storage paths in failure notices', async () => {
    const onSave = jest.fn().mockRejectedValue(
      new Error('EACCES: /private/vault/.agents/skills/shared-skill/SKILL.md'),
    );
    const modal = new AgentSkillModal({} as never, null, onSave);
    modal.onOpen();
    const inputs = modal.getTestInputs();
    inputs.nameInput.value = 'shared-skill';
    inputs.descriptionInput.value = 'Shared description';
    inputs.instructionsArea.value = 'Shared instructions';

    await inputs.triggerSave();

    expect(mockNotices.at(-1)).toBe(
      'Failed to save shared skill: Unexpected storage error',
    );
    expect(mockNotices.at(-1)).not.toContain('/private/vault');
  });
});

describe('AgentSkillDeleteModal', () => {
  it('confirms that the whole package and ancillary files move to trash', () => {
    const modal = new AgentSkillDeleteModal({} as never, makeSkill(), jest.fn());
    modal.onOpen();

    expect(flattenText(modal.contentEl as unknown as MockElement)).toContain(
      'The entire skill folder, including scripts, references, and assets, will be moved to trash.',
    );
  });

  it('admits one deletion while the trash operation is pending', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const onDelete = jest.fn(async () => {
      await pending;
      return {};
    });
    const modal = new AgentSkillDeleteModal({} as never, makeSkill(), onDelete as never);
    modal.onOpen();

    const trigger = modal.getTestTrigger();
    const first = trigger();
    const second = trigger();

    expect(onDelete).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(onDelete).toHaveBeenCalledTimes(1);
  });
});
