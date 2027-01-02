export const NODE_SKILL_MAX_COUNT = 64;
export const NODE_SKILL_MAX_CONTENT_BYTES = 64 * 1024;
export const NODE_SKILL_MAX_TOTAL_BYTES = 512 * 1024;
export const NODE_SKILL_MAX_DESCRIPTION_LENGTH = 1024;
export const NODE_SKILL_NAME_RE = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export function nodeSkillDirectoryName(locator: string, nodeId: string): string | null {
  const prefix = `node://${encodeURIComponent(nodeId)}/skills/`;
  const name = locator.startsWith(prefix) ? locator.slice(prefix.length) : "";
  return NODE_SKILL_NAME_RE.test(name) ? name : null;
}
