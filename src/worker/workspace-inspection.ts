import { resolveLocalPathToCwd } from "../agents/sessions/tools/path-utils.js";
import { readSessionFileDownloadWindow } from "../gateway/server-methods/session-file-download.js";
import {
  getSessionWorkspaceFile,
  listSessionWorkspaceFiles,
  setSessionWorkspaceFile,
} from "../gateway/server-methods/workspace-files.js";
import { loadCheckoutDiff } from "../sessions/session-diff.js";
import {
  parseWorkspaceInspectionInput,
  WORKSPACE_INSPECTION_MAX_BYTES,
  type WorkspaceInspectionResult,
} from "./workspace-inspection-protocol.js";

export async function inspectSessionWorkspace(
  root: string,
  input: string | undefined,
  assertCurrent: () => void,
): Promise<string> {
  const request = parseWorkspaceInspectionInput(input);
  const workspace = { root, fileRoot: root, diffCwd: root };
  assertCurrent();
  let result: WorkspaceInspectionResult<"list" | "get" | "set" | "diff" | "download">;
  switch (request.operation) {
    case "download":
      result = await readSessionFileDownloadWindow({ ...workspace, ...request, assertCurrent });
      break;
    case "list": {
      const listed = await listSessionWorkspaceFiles({
        ...workspace,
        ...request,
        resolveActivity: resolveLocalPathToCwd,
      });
      // Session activity is best effort: rows past the inspection byte limit are omitted
      // without an indicator, while the requested folder page (browser) stays exact.
      let bytes = Buffer.byteLength(JSON.stringify(listed));
      while (bytes > WORKSPACE_INSPECTION_MAX_BYTES && listed.files.length > 0) {
        const dropped = listed.files.pop();
        bytes -= Buffer.byteLength(JSON.stringify(dropped)) + 1;
      }
      result = listed;
      break;
    }
    case "get":
      result = await getSessionWorkspaceFile({ ...workspace, ...request });
      break;
    case "set":
      result = await setSessionWorkspaceFile({ ...workspace, ...request, assertCurrent });
      break;
    case "diff": {
      const checkout = {
        cwd: root,
        sessionKey: request.sessionKey,
        baseCommit: request.baseCommit,
        summaryOnly: request.summaryOnly,
      };
      let diff: Awaited<ReturnType<typeof loadCheckoutDiff>>;
      if (request.scope === "commit") {
        if (request.commit === undefined) {
          throw new Error("INVALID_REQUEST: commit inspection requires a commit");
        }
        diff = await loadCheckoutDiff({ ...checkout, scope: "commit", commit: request.commit });
      } else {
        diff = await loadCheckoutDiff({ ...checkout, scope: request.scope });
      }
      let bytes = Buffer.byteLength(JSON.stringify(diff));
      for (const file of diff.files.toReversed()) {
        if (bytes <= WORKSPACE_INSPECTION_MAX_BYTES) {
          break;
        }
        if (file.patch !== undefined) {
          const before = Buffer.byteLength(JSON.stringify(file));
          delete file.patch;
          file.truncated = true;
          bytes += Buffer.byteLength(JSON.stringify(file)) - before;
          if (!diff.truncated) {
            diff.truncated = true;
            bytes += Buffer.byteLength(',"truncated":true');
          }
        }
      }
      result = diff;
      break;
    }
  }
  assertCurrent();
  const serialized = JSON.stringify(result);
  if (Buffer.byteLength(serialized) > WORKSPACE_INSPECTION_MAX_BYTES) {
    throw new Error("INVALID_REQUEST: workspace inspection result exceeds its bound");
  }
  return serialized;
}
