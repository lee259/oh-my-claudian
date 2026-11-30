import { isHermesContainer, matchesHermesPlatform } from '@/providers/hermes/commands/HermesEnvironment';

it('recognizes Kubernetes container markers in cgroup and mountinfo', async () => {
  const io = { exists: () => false, read: async (file: string) => file.includes('cgroup') ? '0::/' : 'containerd/overlayfs' };
  await expect(isHermesContainer({}, io)).resolves.toBe(true);
  await expect(isHermesContainer({}, { ...io, read: async () => '0::/kubepods/test' })).resolves.toBe(true);
  await expect(isHermesContainer({}, { ...io, read: async () => '0::/' })).resolves.toBe(false);
});

it('uses Hermes platform prefix and Termux compatibility rules', () => {
  expect(matchesHermesPlatform([' macos '], 'darwin', {})).toBe(true);
  expect(matchesHermesPlatform(['win'], 'win32', {})).toBe(true);
  expect(matchesHermesPlatform(['linux'], 'android', { TERMUX_VERSION: '1' })).toBe(true);
  expect(matchesHermesPlatform(['windows'], 'darwin', {})).toBe(false);
});
