export const objectBatchCount: number;
export const objectBatchBytes: number;
export type GitObjectInfo = { oid: string; type: string; size: number };
type GitInput = (args: string[], input: string, options: { maxBuffer: number }) => Promise<Buffer>;
export function inspectGitObjects(
  run: GitInput,
  oids: string[],
): Promise<Map<string, GitObjectInfo | null>>;
export function readGitBlobs(run: GitInput, objects: GitObjectInfo[]): Promise<Buffer[]>;
