import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { gzipControlUiAsset } from "../../ui/config/control-ui-gzip.js";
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
        (input.gzip !== undefined && typeof input.gzip !== "boolean")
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
      if (input.gzip && file?.body) {
        file.body = gzipControlUiAsset(file.body);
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
