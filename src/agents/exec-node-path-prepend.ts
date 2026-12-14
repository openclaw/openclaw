export const EXEC_NODE_PATH_PREPEND_WARNING =
  "Warning: tools.exec.pathPrepend is ignored for host=node. Configure PATH on the node host/service instead.";

export function withNodePathPrependWarning(resultText: string, warn: boolean): string {
  return warn ? `${resultText}\n\n${EXEC_NODE_PATH_PREPEND_WARNING}` : resultText;
}
