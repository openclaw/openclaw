/** Browser tool screenshot capture, private vision output, and explicit sharing hints. */
import type { AgentToolResult } from "openclaw/plugin-sdk/agent-core";
import {
  imageResultFromFile,
  jsonResult,
  readStringParam,
} from "openclaw/plugin-sdk/channel-actions";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getImageMetadata } from "openclaw/plugin-sdk/media-runtime";
import { readRuntimeConfig as getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { readStringValue } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import { resolveRuntimeImageSanitization } from "./browser-tool.runtime.js";
import { wrapBrowserExternalContent } from "./browser-tool.snapshot.js";
import { browserScreenshotAction } from "./browser/client-actions.js";
import type { BrowserClientTarget } from "./browser/client-request.js";
import { DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS } from "./browser/constants.js";
import { stageBrowserScreenshotForSharing } from "./browser/screenshot-sharing.js";
import { describeBrowserScreenshot } from "./browser/vision.js";

export type BrowserScreenshotOptions = Pick<
  Parameters<typeof describeBrowserScreenshot>[0],
  "agentId" | "agentDir" | "workspaceDir" | "activeModel" | "mediaScope"
> & {
  screenshotResultMode?: "image" | "path";
  persistScreenshot?: (params: {
    sourcePath: string;
    type: "png" | "jpeg";
    targetId?: string;
  }) => Promise<string>;
};

const SCREENSHOT_SHARE_UNAVAILABLE =
  "[Screenshot sharing is unavailable because an outbound copy could not be prepared.]";

export async function executeScreenshotAction({
  input: params,
  target,
  profile,
  requestedTimeoutMs,
  signal,
  onTabActivity,
  opts,
  getConfig = getRuntimeConfig,
}: {
  getConfig?: () => OpenClawConfig;
  input: Record<string, unknown>;
  target: BrowserClientTarget;
  profile?: string;
  requestedTimeoutMs?: number;
  signal?: AbortSignal;
  onTabActivity: (targetId: string | undefined) => void | Promise<void>;
  opts?: BrowserScreenshotOptions;
}): Promise<AgentToolResult<unknown>> {
  const targetId = readStringParam(params, "targetId");
  const type = params.type === "jpeg" ? "jpeg" : "png";
  const result = await browserScreenshotAction(target, {
    targetId,
    fullPage: Boolean(params.fullPage),
    ref: readStringParam(params, "ref"),
    element: readStringParam(params, "element"),
    type,
    labels: typeof params.labels === "boolean" ? params.labels : undefined,
    timeoutMs: requestedTimeoutMs ?? DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS,
    profile,
    signal,
  });
  await onTabActivity(readStringValue(result.targetId) ?? targetId);
  if (opts?.screenshotResultMode === "path") {
    const artifactPath = opts.persistScreenshot
      ? await opts.persistScreenshot({
          sourcePath: result.path,
          type,
          targetId: readStringValue(result.targetId) ?? targetId,
        })
      : result.path;
    if (artifactPath.length > 4_096) {
      throw new Error("Browser screenshot artifact path exceeds 4096 characters");
    }
    const resultTargetId = readStringValue(result.targetId) ?? targetId;
    const resultUrl = readStringValue(result.url);
    return jsonResult({
      ok: result.ok,
      path: artifactPath,
      ...(resultTargetId ? { targetId: truncateUtf16Safe(resultTargetId, 256) } : {}),
      ...(resultUrl ? { url: truncateUtf16Safe(resultUrl, 2_048) } : {}),
      ...(Array.isArray(result.annotations) ? { annotationCount: result.annotations.length } : {}),
      media: { outbound: false },
    });
  }
  const screenshotPath = result.path;
  const screenshotCfg = getConfig();
  const imageSanitization = resolveRuntimeImageSanitization(getConfig);
  let shareHint = SCREENSHOT_SHARE_UNAVAILABLE;
  try {
    // The original result remains private. Only this bounded outbound
    // copy may cross the sandbox boundary after an explicit message call.
    const sharePath = await stageBrowserScreenshotForSharing(
      screenshotPath,
      imageSanitization?.maxDimensionPx,
    );
    shareHint = `[Screenshot saved to ${JSON.stringify(sharePath)}. A sanitized outbound copy is ready at this path for explicit sharing.]`;
  } catch {
    // Screenshot viewing remains useful when optional outbound staging fails.
  }
  // Screenshots stay in the tool result for agent vision, but channel
  // delivery must remain an explicit outbound-delivery action.
  const screenshotDetails = {
    ...result,
    media: { outbound: false },
  };
  let extraText = shareHint;
  try {
    const described = await describeBrowserScreenshot({
      cfg: screenshotCfg,
      filePath: screenshotPath,
      agentDir: opts?.agentDir,
      agentId: opts?.agentId,
      workspaceDir: opts?.workspaceDir,
      activeModel: opts?.activeModel,
      mediaScope: opts?.mediaScope,
      imageSanitization,
    });
    if (described) {
      const analyzedBy =
        described.provider && described.model
          ? `${described.provider}/${described.model}`
          : "media image understanding";
      // Vision model descriptions contain web page content which is
      // untrusted external input — wrap it the same way snapshot and
      // tabs results are wrapped to mitigate prompt injection.
      const wrappedDescription = wrapBrowserExternalContent(described.text.trim(), true);
      const text = `[analyzed by ${analyzedBy}]\n${wrappedDescription}\n${shareHint}`;
      return textResult(text, {
        ...result,
        // Do NOT include details.media here — the vision path returns
        // a text description as the deliverable output. Exposing the raw
        // screenshot as media would cause channel delivery to auto-send
        // potentially sensitive page content. The text block carries the
        // staged outbound-copy path for an explicit outbound-delivery send.
        vision: {
          provider: described.provider,
          model: described.model,
          decision: described.decision,
        },
      });
    }
  } catch (err) {
    // Fall back to returning the raw image block so the agent loop can
    // still recover. Provider/runtime errors are untrusted page input;
    // preserve their trust boundary and defang reply-media directives.
    const rawReason = err instanceof Error ? err.message : String(err);
    const reason = wrapBrowserExternalContent(rawReason, false);
    extraText = `[browser screenshot vision failed: ${reason}]\n${shareHint}`;
  }
  const imageResult = await imageResultFromFile({
    label: "browser:screenshot",
    path: screenshotPath,
    // Keep the denominator relative to the delivered image, not the saved file:
    // imageResultFromFile and provider preparation may downsize the pixels again.
    extraText: `${extraText}\n${
      result.viewport
        ? `[Viewport: ${result.viewport.width}x${result.viewport.height} CSS pixels. For clickCoords, convert from the displayed image: x * ${result.viewport.width} / imageWidth, y * ${result.viewport.height} / imageHeight. Use the displayed image dimensions, not the saved file dimensions.]`
        : "[No viewport coordinate mapping is available for this capture. Do not use image pixels directly with clickCoords; use snapshot refs.]"
    }`,
    details: screenshotDetails,
    imageSanitization,
  });
  const image = imageResult.content.find((block) => block.type === "image");
  if (result.viewport && image?.type === "image") {
    const dimensions = await getImageMetadata(Buffer.from(image.data, "base64"));
    if (dimensions) {
      imageResult.content.unshift({
        type: "text",
        text: `[Image returned: ${dimensions.width}x${dimensions.height} pixels.]`,
      });
    }
  }
  return imageResult;
}
