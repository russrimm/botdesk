import type { SkillOrigin } from './domain';

/** The page of an imported skill's folder on GitHub, at the commit the skill was read at. */
export function skillOriginUrl(origin: Pick<SkillOrigin, 'repository' | 'folder' | 'commit'>): string {
  const folder = origin.folder
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
  return `https://github.com/${origin.repository}/tree/${origin.commit}${folder ? `/${folder}` : ''}`;
}
