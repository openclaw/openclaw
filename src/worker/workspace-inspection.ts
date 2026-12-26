import { access } from "node:fs/promises";
import { resolveLocalPathToCwd, selectReadPath } from "../agents/sessions/tools/path-utils.js";
import { readSessionFileDownloadWindow } from "../gateway/server-methods/session-file-download.js";
import {
  getSessionWorkspaceFile,
  listSessionWorkspaceFiles,
  setSessionWorkspaceFile,
} from "../gateway/server-methods/workspace-files.js";
import { isPathInside } from "../infra/path-guards.js";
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
  options: { deviceFolder?: boolean } = {},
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
      // Device folder activity resolves against the device's current files like the read tool
      // would now; the transcript keeps only the requested spelling, so a row names and opens its
      // current match. Other workspaces keep the path their get and download resolve.
      const readPaths = new Map<string, string>();
      for (const file of options.deviceFolder ? request.files : []) {
        if (file.kind !== "read" || readPaths.has(file.path)) {
          continue;
        }
        const candidate = resolveLocalPathToCwd(file.path, root);
        if (!isPathInside(root, candidate)) {
          continue;
        }
        const selected = await selectReadPath(candidate, (path) => access(path)).catch(
          (error: unknown) => {
            if (!(error instanceof Error && "code" in error)) {
              throw error;
            }
            return undefined;
          },
        );
        assertCurrent();
        if (selected?.kind === "exact" || selected?.kind === "variant") {
          readPaths.set(file.path, selected.absolutePath);
        }
      }
      assertCurrent();
      const listed = await listSessionWorkspaceFiles({
        ...workspace,
        ...request,
        ...(options.deviceFolder
          ? {
              resolveActivity: (filePath: string, cwd: string) =>
                readPaths.get(filePath) ?? resolveLocalPathToCwd(filePath, cwd),
            }
          : {}),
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
        workspaceRoot: root,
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
