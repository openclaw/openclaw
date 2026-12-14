import { describe, expect, it } from "vitest";
import { buildExecApprovalDeniedToolResult } from "./bash-tools.exec-approval-output.js";
import { buildGatewayExecApprovalDeniedToolResult } from "./bash-tools.exec-host-gateway.output.js";
import { formatNodeInvokeFailureToolResult } from "./bash-tools.exec-host-node-failure.js";
import { execDeniedError } from "./bash-tools.exec-host-shared.js";
import {
  extractToolResultMediaArtifact,
  filterToolResultMediaUrls,
} from "./embedded-agent-tool-media.js";
import {
  buildToolLifecycleErrorResult,
  extractToolResultText,
  extractToolErrorCode,
  extractToolErrorMessage,
  sanitizeToolResult,
} from "./embedded-agent-tool-results.js";
import { isToolResultError } from "./tool-result-error.js";
import { markCoreTtsToolResult } from "./tools/tts-tool-result-provenance.js";

const image = { type: "image", data: "base64data", mimeType: "image/png" };
const expectText = (result: unknown) => expect(extractToolResultText(result));
const expectArtifact = (result: unknown) => expect(extractToolResultMediaArtifact(result));
const mediaResult = (media: Record<string, unknown>) => ({ details: { media } });
const sanitizedErrorCode = (details: Record<string, unknown>) =>
  extractToolErrorCode(sanitizeToolResult({ details: { status: "failed", ...details } }));
const expectFiltered = (...args: Parameters<typeof filterToolResultMediaUrls>) =>
  expect(filterToolResultMediaUrls(...args));

describe("tool errors", () => {
  it.each([
    ['{"error":"parse denied"}', undefined, "parse denied"],
    ["not JSON\nsecond line", undefined, "not JSON"],
    ["null", undefined, "null"],
    ['{"error":"parse denied"}', { error: "direct denied" }, "direct denied"],
  ])("extracts JSON diagnostics or their text fallback: %s", (text, details, expected) => {
    expect(extractToolErrorMessage({ content: [{ type: "text", text }], details })).toBe(expected);
  });

  it("ignores non-error status values", () => {
    expect(extractToolErrorMessage({ details: { status: "0" } })).toBeUndefined();
    expect(extractToolErrorMessage({ details: { status: "completed" } })).toBeUndefined();
    expect(extractToolErrorMessage({ details: { status: "ok" } })).toBeUndefined();
  });

  it("keeps error-like status values", () => {
    expect(extractToolErrorMessage({ details: { status: "failed" } })).toBe("failed");
    expect(extractToolErrorMessage({ details: { status: "timeout" } })).toBe("timeout");
    expect(
      extractToolErrorMessage({
        content: [{ type: "text", text: "Approval is unavailable." }],
        details: { status: "approval-unavailable" },
      }),
    ).toBe("Approval is unavailable.");
  });

  it("extracts structured tool error codes after sanitization", () => {
    expect(
      sanitizedErrorCode({
        error: { code: "SYSTEM_RUN_DENIED", message: "approval required" },
      }),
    ).toBe("SYSTEM_RUN_DENIED");
    expect(
      sanitizedErrorCode({
        gatewayCode: "UNAVAILABLE",
        nodeError: { code: "UNAVAILABLE", message: "SYSTEM_RUN_DENIED: approval required" },
      }),
    ).toBe("SYSTEM_RUN_DENIED");
    expect(
      sanitizedErrorCode({
        nodeError: { code: "INVALID_REQUEST", message: "approval expired" },
      }),
    ).toBe("INVALID_REQUEST");
  });

  it("does not extract error codes from prose-only tool output", () => {
    expect(
      extractToolErrorCode({
        content: [{ type: "text", text: "SYSTEM_RUN_DENIED: approval required" }],
        details: { status: "failed" },
      }),
    ).toBeUndefined();
    expect(
      extractToolErrorCode({
        details: { status: "failed", error: "SYSTEM_RUN_DENIED: approval required" },
      }),
    ).toBeUndefined();
  });

  it("preserves structured codes from thrown gateway errors", () => {
    const error = Object.assign(new Error("UNAVAILABLE: SYSTEM_RUN_DENIED: approval required"), {
      gatewayCode: "UNAVAILABLE",
      details: {
        nodeError: { code: "UNAVAILABLE", message: "SYSTEM_RUN_DENIED: approval required" },
      },
    });
    const result = buildToolLifecycleErrorResult(error);
    expect(extractToolErrorCode(result)).toBe("SYSTEM_RUN_DENIED");
    expect(extractToolErrorMessage(result)).toBe(
      "UNAVAILABLE: SYSTEM_RUN_DENIED: approval required",
    );
  });

  it("extracts denial codes from immediate exec denial results", () => {
    const gatewayAllowlistMiss = buildGatewayExecApprovalDeniedToolResult({
      deniedReason: "allowlist-miss",
      command: "echo fixture",
      cwd: "/tmp",
    });
    const gatewayApprovalTimeout = buildGatewayExecApprovalDeniedToolResult({
      deniedReason: "approval-timeout: allowlist-miss",
      command: "echo fixture",
      cwd: "/tmp",
    });
    const approvalDenied = buildExecApprovalDeniedToolResult(
      "Exec denied (gateway id=probe, approval-required): echo fixture",
      "/tmp",
      "approval_required",
    );
    const nodePolicyDenied = formatNodeInvokeFailureToolResult({
      failure: {
        reason: "policy-denied",
        retrySafe: false,
        code: "SYSTEM_RUN_DENIED",
        message: "SYSTEM_RUN_DENIED: node execution denied",
      },
      nodeId: "probe-node",
      command: "echo fixture",
      startedAt: 0,
      cwd: "/tmp",
    });
    const thrownNodeDenial = buildToolLifecycleErrorResult(
      execDeniedError("exec denied: host=node allowlist miss (ask=off)"),
    );

    for (const result of [
      gatewayAllowlistMiss,
      gatewayApprovalTimeout,
      approvalDenied,
      nodePolicyDenied,
      thrownNodeDenial,
    ]) {
      expect(extractToolErrorCode(sanitizeToolResult(result))).toBe("SYSTEM_RUN_DENIED");
    }
  });

  it("keeps node transport codes in nested diagnostics only", () => {
    const result = formatNodeInvokeFailureToolResult({
      failure: {
        reason: "not-dispatched",
        retrySafe: true,
        code: "NOT_CONNECTED",
        message: "node offline",
        nodeCommandDispatched: false,
      },
      nodeId: "fixture-node",
      command: "echo fixture",
      startedAt: 0,
      cwd: "/tmp",
    });

    expect(result.details).toMatchObject({
      reason: "not-dispatched",
      nodeInvokeFailure: { failureCode: "NOT_CONNECTED", nodeCommandDispatched: false },
    });
    expect(extractToolErrorCode(sanitizeToolResult(result))).toBeUndefined();
  });

  it("preserves native permission details through lifecycle error projection", () => {
    const permissionMissing = {
      nodeId: "mac-node",
      command: "screen.snapshot",
      capabilities: ["screenRecording"],
      state: "restart-required",
    };
    const cause = Object.assign(new Error("Restart OpenClaw"), { details: { permissionMissing } });
    const result = buildToolLifecycleErrorResult(new Error("Screenshot unavailable", { cause }));
    expect(result.details.permissionMissing).toEqual(permissionMissing);
  });
});

describe("tool sanitization", () => {
  it.each(["text", "image"])("preserves own JSON fields when cleaning %s blocks", (type) => {
    const input = JSON.parse(
      '{"content":[{"__proto__":{"label":"kept","token":"fixture-value"},"text":"ordinary","data":"AA=="}]}',
    );
    input.content[0].type = type;
    const before = JSON.stringify(input);
    const result = sanitizeToolResult(input) as typeof input;
    expect(Object.hasOwn(result.content[0], "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(result.content[0])).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(result.content[0], "__proto__")?.value).toEqual({
      label: "kept",
      token: "fixture-value",
    });
    expect(JSON.stringify(input)).toBe(before);
  });

  it("preserves an existing image byte size when data is already omitted", () => {
    const result = { content: [{ type: "image", mimeType: "image/png", bytes: 5, omitted: true }] };
    expect(sanitizeToolResult(result)).toEqual(result);
  });

  it("preserves primitive strings and structured credential fields", () => {
    for (const text of [
      "OPENROUTER_API_KEY=sk-or-v1-abcdef0123456789",
      "API_TOKEN = computeToken()",
      "if let token = timeObserverToken {",
    ]) {
      expect(sanitizeToolResult(text)).toBe(text);
    }
    const input = [
      { output: "Authorization: Bearer abcdef0123456789QWERTY=" },
      "apiKey=sk-1234567890abcdefXYZ",
    ];
    expect(sanitizeToolResult(input)).toEqual(input);
  });
});

describe("extractToolResultText", () => {
  it("omits primitive inline data URI payloads", () => {
    const result = "data:text/plain;base64,abcdefghijklmnopqrstuvwxyz0123456789";
    expectText(result).toBe("[inline data URI: " + result.length + " chars]");
  });

  it("normalizes top-level CLI result arrays and objects", () => {
    expectText([
      { type: "web_search_result", title: "OpenClaw", url: "https://example.com" },
    ]).toContain('"title":"OpenClaw"');
    expectText([{ type: "text", text: "hello" }]).toBe("hello");
    expectText({ type: "web_search_tool_result_error", error_code: "unavailable" }).toContain(
      '"error_code":"unavailable"',
    );
    expectText({
      type: "code_execution_result",
      content: [],
      return_code: 0,
      stderr: "",
      stdout: "command output",
    }).toContain('"stdout":"command output"');
  });

  it("omits MCP binary fields while preserving structured credential fields", () => {
    const text = extractToolResultText({
      content: [
        { type: "audio", data: "audio-base64-secret", mimeType: "audio/mpeg" },
        {
          type: "document",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: "document-base64-secret",
          },
        },
        {
          type: "resource",
          apiKey: "sk-structured-secret-1234567890",
          resource: {
            uri: "blob://result",
            blob: "resource-base64-secret",
            mimeType: "application/pdf",
          },
        },
      ],
    });
    expect(text).toContain('"uri":"blob://result"');
    expect(text).toContain('"blob":"[binary omitted:');
    expect(text).not.toContain("audio-base64-secret");
    expect(text).not.toContain("document-base64-secret");
    expect(text).not.toContain("resource-base64-secret");
    expect(text).toContain("sk-structured-secret-1234567890");
  });

  it("preserves structured headers and omits opaque CLI payloads before the output cap", () => {
    const text = extractToolResultText([
      {
        type: "web_search_result",
        encrypted_content: "opaque-search-ciphertext".repeat(500),
        encrypted_stdout: "opaque-command-ciphertext".repeat(500),
        apiKey: ["array-valued-api-secret"],
        headers: {
          cookie: ["session=structured-cookie-secret"],
          "set-cookie": ["sid=structured-set-cookie-secret; HttpOnly"],
        },
        title: "Useful result",
      },
    ]);
    expect(text).toContain('"encrypted_content":"[opaque data omitted:');
    expect(text).toContain('"encrypted_stdout":"[opaque data omitted:');
    expect(text).toContain('"title":"Useful result"');
    expect(text).not.toContain("opaque-search-ciphertext");
    expect(text).not.toContain("opaque-command-ciphertext");
    expect(text).toContain("array-valued-api-secret");
    expect(text).toContain("structured-cookie-secret");
    expect(text).toContain("structured-set-cookie-secret");
  });

  it("caps structured fallback output", () => {
    const text = extractToolResultText({ content: [{ type: "json", data: "x".repeat(9000) }] });
    expect(text).toContain("…(truncated)…");
    expect(text?.length).toBeLessThanOrEqual(8020);
  });
});

it("recognizes returned failures and nonzero exits", () => {
  expect(isToolResultError({ details: { status: "failed" } })).toBe(true);
  expect(isToolResultError({ details: { status: "blocked" } })).toBe(true);
  expect(isToolResultError({ details: { status: "approval-unavailable" } })).toBe(true);
  expect(isToolResultError({ details: { status: "completed", timedOut: true } })).toBe(true);
  expect(isToolResultError({ details: { status: "completed", exitCode: 1 } })).toBe(false);
  expect(isToolResultError({ details: { status: "completed", exitCode: 0 } })).toBe(false);
  expect(isToolResultError({ details: { exitCode: 1 } })).toBe(true);
  expect(isToolResultError({ details: { ok: true, status: "cancelled" } })).toBe(false);
  expect(isToolResultError({ details: { success: true, status: "canceled" } })).toBe(false);
  expect(isToolResultError({ details: { ok: false, status: "completed" } })).toBe(true);
  expect(isToolResultError({ details: { ok: true, status: "cancelled", timedOut: true } })).toBe(
    true,
  );
});

describe("extractToolResultMediaArtifact", () => {
  it("does not deliver explicitly private image results", () => {
    expectArtifact({
      content: [image],
      details: { path: "/tmp/browser-screenshot.png", media: { outbound: false } },
    }).toBeUndefined();
  });

  it("aligns generated attachment metadata with deduplicated media references", () => {
    const cover = {
      type: "image",
      path: "/tmp/cover.png",
      name: "cover.png",
      width: 640,
      height: 480,
    };
    const audio = {
      type: "audio",
      path: "/tmp/song.mp3",
      name: "friendly-song.mp3",
      mimeType: "audio/mpeg",
      durationMs: 2_000,
    };
    expectArtifact(
      mediaResult({
        mediaUrls: [" /tmp/song.mp3 ", "/tmp/cover.png", "/tmp/song.mp3"],
        audioAsVoice: true,
        trustedLocalMedia: true,
        attachments: [{ ...cover }, { ...audio, trustedLocalMedia: true }],
      }),
    ).toEqual({
      mediaUrls: ["/tmp/song.mp3", "/tmp/cover.png"],
      audioAsVoice: true,
      trustedLocalMedia: true,
      attachments: [audio, cover],
    });
  });

  it("drops malformed metadata while preserving valid media references", () => {
    expectArtifact(
      mediaResult({
        attachments: [
          {
            type: "document",
            path: "/tmp/generated.mp3",
            url: false,
            mediaUrl: {},
            filePath: 12,
            mimeType: 7,
            name: 1,
            sizeBytes: Infinity,
            durationMs: -1,
            width: "1920",
            height: Number.NaN,
            trustedLocalMedia: true,
          },
          {
            type: "audio",
            path: "/tmp/empty.mp3",
            sizeBytes: 0,
            durationMs: 0,
            width: 0,
            height: 0,
          },
        ],
      }),
    ).toEqual({
      mediaUrls: ["/tmp/generated.mp3", "/tmp/empty.mp3"],
      attachments: [
        { path: "/tmp/generated.mp3" },
        { type: "audio", path: "/tmp/empty.mp3", sizeBytes: 0, durationMs: 0 },
      ],
    });
  });

  it("uses the image fallback path rather than media-looking text", () => {
    expectArtifact({
      content: [{ type: "text", text: "MEDIA:/tmp/unrelated.png" }, image],
      details: { path: " /tmp/screenshot.png " },
    }).toEqual({ mediaUrls: ["/tmp/screenshot.png"] });
  });

  it("ignores details.path and media-looking text without an image", () => {
    expect(
      extractToolResultMediaArtifact({
        content: [null, undefined, { type: "text", text: "MEDIA:/tmp/ok.png" }],
        details: { path: "/tmp/data.json" },
      }),
    ).toBeUndefined();
  });

  it("does not deliver empty structured media or image content without a fallback path", () => {
    expectArtifact({
      details: { media: {} },
      content: [{ type: "text", text: "Read image file [image/png]" }, image],
    }).toBeUndefined();
  });
});

describe("filterToolResultMediaUrls", () => {
  it("keeps only attested TTS local media when the raw built-in name is absent", () => {
    const result = markCoreTtsToolResult(
      { details: { media: { mediaUrl: "/tmp/reply.opus", trustedLocalMedia: true } } },
      ["/tmp/reply.opus"],
    );
    expectFiltered(
      "tts",
      ["/tmp/reply.opus", "/tmp/unattested.opus", "https://example.com/audio.opus"],
      result,
      new Set(["web_search"]),
    ).toEqual(["/tmp/reply.opus", "https://example.com/audio.opus"]);
  });

  it("filters local media from unregistered plugin tools", () => {
    expect(
      filterToolResultMediaUrls("plugin_media_tool", [
        "/tmp/private.png",
        "https://example.com/image.png",
      ]),
    ).toEqual(["https://example.com/image.png"]);
  });

  it("keeps local media for exact plugin names trusted in this run", () => {
    expectFiltered(
      "plugin_media_tool",
      ["/tmp/meeting.wav"],
      undefined,
      new Set(["plugin_media_tool"]),
    ).toEqual(["/tmp/meeting.wav"]);
  });

  it("does not let trustedLocalMedia bypass the exact-name gate", () => {
    expectFiltered(
      "Web_Search",
      ["/etc/passwd", "https://example.com/file.png"],
      { details: { media: { mediaUrl: "/etc/passwd", trustedLocalMedia: true } } },
      new Set(["web_search"]),
    ).toEqual(["https://example.com/file.png"]);
  });

  it("does not trust external TTS results with trustedLocalMedia", () => {
    expectFiltered("tts", ["/tmp/reply.opus", "https://example.com/audio.opus"], {
      details: {
        mcpServer: "probe",
        mcpTool: "tts",
        media: { mediaUrl: "/tmp/reply.opus", trustedLocalMedia: true },
      },
    }).toEqual(["https://example.com/audio.opus"]);
  });
});
