import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export const BOUNDED_UNARY_FILE_BYTES = 2 * 1024 * 1024;
export const BOUNDED_LINUX_PATH_BYTES = 4095;

export const BOUNDED_DIRECTORY_PAGE_SIZE = 120;

export function usesBoundedReplies(config: unknown, nodeId: string): boolean {
  const nodes = asOptionalRecord(asOptionalRecord(config)?.nodes);
  return (
    nodes !== undefined &&
    Object.hasOwn(nodes, nodeId) &&
    asOptionalRecord(nodes[nodeId])?.boundedReplies === true
  );
}
