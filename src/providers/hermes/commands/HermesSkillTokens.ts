export function isHermesNativePathSegment(value: string): boolean {
  return value !== '.' && value !== '..' && /^[\p{L}\p{N}_.-]+$/u.test(value);
}

export function isHermesNativeSkillName(value: string): boolean {
  const pieces = value.split(':');
  return pieces.length <= 2 && (pieces.length === 1 || /^[A-Za-z0-9_-]+$/u.test(pieces[0]))
    && isHermesNativePathSegment(pieces[pieces.length - 1]);
}

export function parseHermesSkillTokens(text: string): { native: string[]; workspace: string[] } {
  const native = new Set<string>();
  const workspace = new Set<string>();
  for (const match of text.matchAll(/(?:^|\s)\$skill:([\p{L}\p{N}_.:-]+(?:\/[\p{L}\p{N}_.-]+)*)(?=\s|$)/gu)) {
    const value = match[1];
    if (value.startsWith('workspace/')) {
      const name = value.slice('workspace/'.length);
      if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name)) workspace.add(name);
    } else if (value.startsWith('native/')) {
      const parts = value.slice('native/'.length).split('/');
      if (parts.length >= 2 && parts.every(isHermesNativePathSegment)) native.add(parts.join('/'));
    } else if (isHermesNativeSkillName(value)) native.add(value);
  }
  return { native: [...native], workspace: [...workspace] };
}
