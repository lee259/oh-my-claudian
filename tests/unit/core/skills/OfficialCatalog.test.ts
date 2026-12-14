import { requestUrl } from 'obsidian';

import { bundledCatalog, checkOfficialCatalog, getOfficialPackage, officialNames,readOfficialCatalog } from '@/core/skills/OfficialSkills';

jest.mock('obsidian', () => ({ ...jest.requireActual('obsidian'), requestUrl: jest.fn() }));

const request = requestUrl as jest.Mock;
beforeEach(() => { request.mockReset(); });

it('uses the public commit feed when the anonymous API rate limit is reached', async () => {
  request.mockResolvedValueOnce({ status: 403 })
    .mockResolvedValueOnce({ status: 200, text: `<id>tag:github.com,2008:Grit::Commit/${bundledCatalog.revision}</id>` });
  await expect(checkOfficialCatalog()).resolves.toBe(bundledCatalog);
  expect(request).toHaveBeenCalledTimes(2);
});

it('checks every downloaded file against the selected revision before writing', async () => {
  const revision = 'b'.repeat(40);
  const tree = officialNames.flatMap(name => Object.entries(bundledCatalog.hashes.get(name)!)
    .filter(([file]) => file !== 'LICENSE').map(([file, sha]) => ({
      path: 'plugins/obsidian/skills/' + name + '/' + file, type: 'blob', mode: '100644', size: 42,
      sha: name === 'knap' ? 'a'.repeat(40) : sha,
    })));
  tree.push({ path: 'plugins/obsidian/LICENSE', type: 'blob', mode: '100644', size: 42,
    sha: bundledCatalog.hashes.get('knap')!.LICENSE });
  const catalog = readOfficialCatalog(revision, { tree });
  request.mockResolvedValueOnce({ text: 'Different response' });
  await expect(getOfficialPackage(catalog, 'knap')).rejects.toThrow('checksum');
  expect(request).toHaveBeenCalledWith(expect.stringContaining('/' + revision + '/'));
  for (const path of ['../file.md', 'run.sh', 'references/a.sh']) {
    expect(() => readOfficialCatalog(revision, { tree: [...tree, { ...tree[0], path: 'plugins/obsidian/skills/knap/' + path }] })).toThrow();
  }
});
