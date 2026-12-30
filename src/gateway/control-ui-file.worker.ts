import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { compressControlUiAssetOnRequest } from "../../ui/config/control-ui-gzip.js";
import { serveWorkerTasks } from "../infra/worker-task-server.js";
import { readControlUiFile, type ControlUiFileSnapshot } from "./control-ui-file.js";

serveWorkerTasks<ControlUiFileSnapshot | null>(
  {
    synchronousStateless: (input): ControlUiFileSnapshot | null => {
      if (
        !isRecord(input) ||
        typeof input.rootPath !== "string" ||
        (input.rootRealPath !== undefined && typeof input.rootRealPath !== "string") ||
        typeof input.filePath !== "string" ||
        typeof input.rejectHardlinks !== "boolean" ||
        typeof input.readBody !== "boolean" ||
        (input.compress !== undefined && input.compress !== "br" && input.compress !== "gzip")
      ) {
        throw new Error("Invalid Control UI file read request");
      }
      const file = readControlUiFile({
        rootPath: input.rootPath,
        rootRealPath: input.rootRealPath,
        filePath: input.filePath,
        rejectHardlinks: input.rejectHardlinks,
        readBody: input.readBody,
      });
      if (input.compress && file?.body) {
        file.sourceSize = file.size;
        file.body = compressControlUiAssetOnRequest(file.body, input.compress);
        file.size = file.body.byteLength;
      }
      return file;
    },
  },
  {
    transferList: (snapshot) =>
      snapshot?.body?.buffer instanceof ArrayBuffer ? [snapshot.body.buffer] : [],
  },
);
