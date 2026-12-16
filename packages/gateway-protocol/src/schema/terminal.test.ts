import { describe, it } from "vitest";
import {
  validateTerminalCloseParams,
  validateTerminalOpenParams,
  validateTerminalUploadParams,
} from "../index.js";
import { acceptsParams, rejectsParams } from "./schema.test-support.js";
import { MAX_TERMINAL_UPLOAD_BASE64_LENGTH } from "./terminal-constants.js";

describe("terminal protocol", () => {
  it("accepts a typed catalog reference and rejects client command fields", () => {
    const size = { cols: 80, rows: 24 };
    const catalog = { catalogId: "codex", hostId: "gateway:local", threadId: "thread" };
    acceptsParams(validateTerminalOpenParams, {
      sessionKey: "agent:main:thread",
      ...size,
      catalog,
    });
    rejectsParams(validateTerminalOpenParams, { ...size, catalog: { ...catalog, argv: ["sh"] } });
    rejectsParams(validateTerminalOpenParams, { ...size, cwd: "/tmp" });
  });

  it("bounds terminal uploads inside one gateway frame", () => {
    const upload = { sessionId: "terminal-1", name: "scan.pdf", contentBase64: "AA==" };
    acceptsParams(validateTerminalUploadParams, upload);
    rejectsParams(validateTerminalUploadParams, {
      ...upload,
      contentBase64: "A".repeat(MAX_TERMINAL_UPLOAD_BASE64_LENGTH + 1),
    });
    rejectsParams(validateTerminalUploadParams, { ...upload, destination: "/etc" });
  });

  it("rejects extra terminal close fields", () => {
    acceptsParams(validateTerminalCloseParams, { sessionId: "terminal-1" });
    rejectsParams(validateTerminalCloseParams, { sessionId: "terminal-1", terminate: true });
  });
});
