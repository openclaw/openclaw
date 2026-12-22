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
    const sharePath = await stageBrowserScreenshotForSharing(
      screenshotPath,
      imageSanitization?.maxDimensionPx,
    );
    shareHint = `[Screenshot saved to ${JSON.stringify(sharePath)}. A sanitized outbound copy is ready at this path for explicit sharing.]`;
  } catch {}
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
      const wrappedDescription = wrapBrowserExternalContent(described.text.trim(), true);
      const text = `[analyzed by ${analyzedBy}]\n${wrappedDescription}\n${shareHint}`;
      return textResult(text, {
        ...result,
        vision: {
          provider: described.provider,
          model: described.model,
          decision: described.decision,
        },
      });
    }
  } catch (err) {
    const rawReason = err instanceof Error ? err.message : String(err);
    const reason = wrapBrowserExternalContent(rawReason, false);
    extraText = `[browser screenshot vision failed: ${reason}]\n${shareHint}`;
  }
  const imageResult = await imageResultFromFile({
    label: "browser:screenshot",
    path: screenshotPath,
    extraText,
    details: screenshotDetails,
    imageSanitization,
  });
  const image = imageResult.content.find((block) => block.type === "image");
  const captured = result.viewport ? undefined : result.capturedSize;
  const shown =
    (result.viewport || captured) && image?.type === "image"
      ? await getImageMetadata(Buffer.from(image.data, "base64"))
      : null;
  if (
    result.viewport &&
    shown &&
    (shown.width !== result.viewport.width || shown.height !== result.viewport.height)
  ) {
    const { width, height } = result.viewport;
    const factor = (css: number, px: number) => Number((css / px).toFixed(4));
    imageResult.content.push({
      type: "text",
      text: `[This image shows the ${width}x${height} viewport at ${shown.width}x${shown.height}. clickCoords takes viewport coordinates: multiply image x by ${factor(width, shown.width)} and image y by ${factor(height, shown.height)}.]`,
    });
  } else if (
    captured &&
    shown &&
    (shown.width < captured.width || shown.height < captured.height)
  ) {
    // Full-page and element captures have no viewport note. Compare what the
    // model gets with what the browser captured, before both reductions (the
    // 2000px screenshot cap and the agent's image limit), so a tall page is not
    // read as if its text were legible.
    imageResult.content.push({
      type: "text",
      text: `[This image was downscaled from the ${captured.width}x${captured.height} capture to ${shown.width}x${shown.height} to fit image limits; small text may be unreadable.]`,
    });
  }
  return imageResult;
}
