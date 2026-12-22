import {
  classifyApprovalOptionTone,
  classifyApprovalRisk,
  resolveApprovalSelection,
} from '@/features/chat/controllers/approvalSelection';

describe('resolveApprovalSelection', () => {
  it('returns the exact selected option value when the provider requires native options', () => {
    const decisions = new Map([['allow-once', 'allow' as const]]);

    expect(resolveApprovalSelection('allow-once', decisions, true)).toEqual({
      type: 'select-option',
      value: 'allow-once',
    });
  });

  it('keeps semantic approval decisions for providers that do not require native options', () => {
    const decisions = new Map([['allow-once', 'allow' as const]]);

    expect(resolveApprovalSelection('allow-once', decisions, false)).toBe('allow');
  });
});

describe('classifyApprovalRisk', () => {
  it('marks shell tools, suspicious commands, and blocked paths as high risk', () => {
    expect(classifyApprovalRisk('Bash', 'ls -la')).toBe('high');
    expect(classifyApprovalRisk('Edit', 'rm -rf /tmp/foo', { suspicious: true })).toBe('high');
    expect(classifyApprovalRisk('Read', 'notes/a.md', { blockedPath: '/etc/passwd' })).toBe('high');
  });

  it('marks file mutation tools and extra permissions as medium risk', () => {
    expect(classifyApprovalRisk('Edit', 'notes/a.md')).toBe('medium');
    expect(classifyApprovalRisk('Write', 'notes/a.md')).toBe('medium');
    expect(classifyApprovalRisk('apply_patch', 'patch')).toBe('medium');
    expect(classifyApprovalRisk('Read', 'notes/a.md', { hasAdditionalPermissions: true })).toBe('medium');
  });

  it('marks read-only tools without warnings as low risk', () => {
    expect(classifyApprovalRisk('Read', 'notes/a.md')).toBe('low');
    expect(classifyApprovalRisk('Glob', '*.md')).toBe('low');
  });
});

describe('classifyApprovalOptionTone', () => {
  it('assigns primary, danger, and neutral tones from semantic decisions or values', () => {
    expect(classifyApprovalOptionTone('allow', 'Allow once')).toBe('primary');
    expect(classifyApprovalOptionTone('deny', 'Deny')).toBe('danger');
    expect(classifyApprovalOptionTone('cancel', 'Cancel')).toBe('danger');
    expect(classifyApprovalOptionTone('allow-always', 'Always allow')).toBe('neutral');
    expect(classifyApprovalOptionTone(undefined, 'reject_once')).toBe('danger');
    expect(classifyApprovalOptionTone(undefined, 'allow_once')).toBe('primary');
  });
});
