export type OrphanAgentDir = {
  dirName: string;
  agentId: string;
  ownerAgentId?: string;
};

export function countLabel(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}
