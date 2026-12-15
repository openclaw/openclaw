import { readCloneFileMetadata } from "@openclaw/fs-safe/copy";

export async function getApfsCloneId(filePath: string): Promise<bigint> {
  const [metadata] = await readCloneFileMetadata([filePath]);
  if (!metadata) {
    throw new Error(`Filesystem did not return an APFS clone ID: ${filePath}`);
  }
  return metadata.cloneId;
}
