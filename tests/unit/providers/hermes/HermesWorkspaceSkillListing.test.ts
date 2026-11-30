import { listHermesWorkspaceSkills } from '@/providers/hermes/commands/HermesWorkspaceSkillListing';

it('lists valid direct workspace skills through managed file access', async () => {
  const files = {
    verifyManagedPath: jest.fn().mockResolvedValue(true),
    listManagedFolder: jest.fn().mockResolvedValue({ folders: ['.agents/skills/review', '.agents/skills/unsafe', '.agents/skills/nested/child'], files: [] }),
    readManagedFile: jest.fn().mockImplementation(async (file: string) => {
      if (file.includes('/unsafe/')) throw new Error('Symlink rejected');
      return '---\nname: review\ndescription: Review changes\n---\nInstructions';
    }),
  };
  await expect(listHermesWorkspaceSkills(files as never)).resolves.toEqual([{ name: 'review', description: 'Review changes' }]);
  expect(files.readManagedFile).toHaveBeenCalledWith('.agents/skills/review/SKILL.md');
});
