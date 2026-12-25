import * as path from "node:path";
import { extnameFromAnyPath } from "@openclaw/media-core/file-name";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import { resolveTempPathParts } from "./nodes-media-utils.js";

export {
  writeBase64ToFile as writeScreenRecordToFile,
  writeBase64ToFile as writeScreenSnapshotToFile,
} from "./nodes-camera.js";

export function parseScreenRecordPayload(value: unknown) {
  const obj = asRecord(value);
  const format = readStringValue(obj.format);
  const base64 = readStringValue(obj.base64);
  if (!format || !base64) {
    throw new Error("invalid screen.record payload");
  }
  return {
    format,
    base64,
    durationMs: typeof obj.durationMs === "number" ? obj.durationMs : undefined,
    fps: typeof obj.fps === "number" ? obj.fps : undefined,
    screenIndex: typeof obj.screenIndex === "number" ? obj.screenIndex : undefined,
    hasAudio: typeof obj.hasAudio === "boolean" ? obj.hasAudio : undefined,
  };
}

export function screenRecordTempPath(opts: { ext: string; tmpDir?: string; id?: string }) {
  const { tmpDir, id, ext } = resolveTempPathParts(opts);
  return path.join(tmpDir, `openclaw-screen-record-${id}${ext}`);
}

export function screenSnapshotFormatForPath(filePath: string): "png" | "jpeg" | undefined {
  const ext = extnameFromAnyPath(filePath).toLowerCase();
  if (ext === ".png") {
    return "png";
  }
  return ext === ".jpg" || ext === ".jpeg" ? "jpeg" : undefined;
}

export function screenSnapshotTempPath(opts: { ext: string; tmpDir?: string; id?: string }) {
  const { tmpDir, id, ext } = resolveTempPathParts(opts);
  return path.join(tmpDir, `openclaw-screen-snapshot-${id}${ext}`);
}
