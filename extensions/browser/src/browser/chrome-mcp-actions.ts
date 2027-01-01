import fs from "node:fs/promises";
import path from "node:path";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/client";
import { detectMime } from "openclaw/plugin-sdk/media-mime";
import { addTimerTimeoutGraceMs } from "openclaw/plugin-sdk/number-runtime";
import {
  resolvePreferredOpenClawTmpDir,
  withTempDownloadPath,
  withTempWorkspace,
} from "openclaw/plugin-sdk/temp-path";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { resolveBrowserNavigationTimeoutMs, type BrowserNavigationTiming } from "./act-policy.js";
import {
  rethrowChromeMcpDocumentError,
  ChromeMcpDocumentUnavailableError,
  type ChromeMcpOperationOptions,
  type ChromeMcpProfileOptions,
  type ChromeMcpStructuredPage,
  type ChromeMcpTargetOperation,
} from "./chrome-mcp-contracts.js";
import { extractJsonMessage, extractSnapshot } from "./chrome-mcp-result.js";
import {
  ChromeMcpInspectionTimeout,
  callTargetTool,
  getChromeMcpRoutingState,
  resolveChromeMcpSnapshotRef,
  registerChromeMcpSnapshot,
  withChromeMcpTarget,
  type ChromeMcpPinnedTarget,
} from "./chrome-mcp-routing.js";
import { buildChromeMcpRouteSnapshot } from "./chrome-mcp.snapshot-result.js";
import type { ChromeMcpSnapshotNode } from "./chrome-mcp.snapshot.js";
import { resolveStrictExistingUploadPaths } from "./paths.js";
import {
  SNAPSHOT_FIELD_EXPRESSION,
  SensitiveSnapshotValues,
  type FieldDescriptor,
  findSnapshotFields,
  isPasswordPlaceholder,
  isSensitiveFieldDescriptor,
  redactSnapshotLabels,
  parseFieldDescriptor,
  redactSnapshotFieldValue,
} from "./sensitive-field-values.js";

async function redactChromeMcpSensitiveFieldValues(
  target: ChromeMcpPinnedTarget,
  params: ChromeMcpTargetOperation,
  root: ChromeMcpSnapshotNode,
  sensitive: SensitiveSnapshotValues,
  maskedAnchorRefs?: Set<string>,
): Promise<void> {
  const { targetId, signal, timeoutMs } = params;
  const deadline =
    performance.now() +
    (timeoutMs && timeoutMs > 0
      ? timeoutMs
      : resolveTimeoutMs("plugin.browser.mcp.request", DEFAULT_REQUEST_TIMEOUT_MSEC));
  let retries = 32;
  const anchors = new Set<ChromeMcpSnapshotNode>();
  const fieldsToMask: ChromeMcpSnapshotNode[] = [];
  const collect = (node: ChromeMcpSnapshotNode, descriptor: FieldDescriptor | null = null) => {
    // Before first fill, an uninspected password looks like any other empty textbox.
    if (
      !descriptor &&
      (isPasswordPlaceholder(node.value) ||
        (node.role?.trim().toLowerCase() === "textbox" && !String(node.value ?? "")))
    ) {
      throw new Error(
        "Could not inspect a possible password field. Retry the snapshot before revealing any password.",
      );
    }
    if (sensitive.addField(node, descriptor)) {
      fieldsToMask.push(node);
    }
  };
  const groups = new Map<string, Array<{ node: ChromeMcpSnapshotNode; uid: string }>>();
  for (const node of findSnapshotFields(root)) {
    const ref = node.id;
    if (!ref) {
      collect(node);
      continue;
    }
    const binding = resolveChromeMcpSnapshotRef(target.session, targetId, ref);
    const documentUid = binding.documentUid;
    if (!documentUid) {
      collect(node);
      continue;
    }
    const group = groups.get(documentUid) ?? [];
    group.push({ node, uid: binding.uid });
    groups.set(documentUid, group);
  }

  for (const [documentUid, group] of groups) {
    if (documentUid !== target.capturedDocument?.uid) {
      await target.assertDocumentAllowed?.(documentUid, undefined, deadline);
    }
    const inspect = async (uids: string[]): Promise<unknown[]> => {
      signal?.throwIfAborted();
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) {
        return uids.map(() => null);
      }
      try {
        const result = extractJsonMessage(
          await target.callTool(
            "evaluate_script",
            {
              pageId: target.pageId,
              function: `(documentRoot, ...elements) => elements.map(${SNAPSHOT_FIELD_EXPRESSION})`,
              args: [documentUid, ...uids],
              waitForStableDom: false,
            },
            { signal, timeoutMs: remaining, preserveSessionOnTimeout: true },
          ),
        );
        if (Array.isArray(result)) {
          return result;
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (target.session.transport.pid === null) {
          throw error;
        }
        if (error instanceof ChromeMcpInspectionTimeout) {
          return uids.map(() => null);
        }
      }
      if (uids.length === 1 || retries < 2) {
        return uids.map(() => null);
      }
      retries -= 2;
      const mid = Math.floor(uids.length / 2);
      return [...(await inspect(uids.slice(0, mid))), ...(await inspect(uids.slice(mid)))];
    };
    const descriptors = await inspect(group.map(({ uid }) => uid));
    for (const [index, { node }] of group.entries()) {
      const descriptor = parseFieldDescriptor(descriptors[index]);
      if (
        maskedAnchorRefs &&
        documentUid === target.capturedDocument?.uid &&
        (!descriptor ||
          descriptor.tagName.toLowerCase() === "a" ||
          node.role?.toLowerCase() === "link")
      ) {
        anchors.add(node);
      }
      if (!descriptor || isSensitiveFieldDescriptor(descriptor)) {
        collect(node, descriptor);
      }
    }
  }
  for (const field of fieldsToMask) {
    redactSnapshotFieldValue(field, sensitive);
  }
  redactSnapshotLabels(
    [root],
    sensitive,
    (node) => {
      if (typeof node.value === "string") {
        node.value = sensitive.redactSelection(node.role, node.value);
      }
      if (node.description) {
        node.description = sensitive.redact(node.description);
      }
      return {
        role: node.role?.toLowerCase() ?? "",
        name: node.name ?? "",
        children: node.children ?? [],
      };
    },
    (node, name) => {
      if (node.id && anchors.has(node)) {
        maskedAnchorRefs?.add(node.id);
      }
      node.name = name;
    },
  );
}

export async function focusChromeMcpTab(
  profileName: string,
  targetId: string,
  profileOptions?: ChromeMcpProfileOptions,
  options: ChromeMcpOperationOptions = {},
): Promise<void> {
  await callTargetTool(
    {
      profileName,
      profile: profileOptions,
      targetId,
      ...options,
    },
    "select_page",
    { bringToFront: true },
  );
}

export async function closeChromeMcpTab(
  profileName: string,
  targetId: string,
  profileOptions?: ChromeMcpProfileOptions,
  options: ChromeMcpOperationOptions = {},
): Promise<void> {
  await withChromeMcpTarget(
    {
      profileName,
      profile: profileOptions,
      targetId,
      ...options,
    },
    async (target) => {
      await target.callTool("close_page", { pageId: target.pageId });
      const routing = getChromeMcpRoutingState(target.session);
      routing.targetIdByPageId.delete(target.pageId);
      routing.snapshotsByTarget.delete(targetId);
    },
  );
}

export async function navigateChromeMcpPage(
  params: ChromeMcpTargetOperation & BrowserNavigationTiming & { url: string },
): Promise<{ url: string }> {
  const resolvedTimeoutMs = resolveBrowserNavigationTimeoutMs(params);
  const callTimeoutMs = resolveChromeMcpNavigateCallTimeoutMs(resolvedTimeoutMs);
  return await withChromeMcpTarget({ ...params, timeoutMs: callTimeoutMs }, async (target) => {
    const page = await navigateChromeMcpPageOnTarget(
      { ...params, timeoutMs: resolvedTimeoutMs },
      target,
      "Chrome MCP tab identity changed while navigation was running; the navigation outcome is unknown.",
    );
    return { url: page.url ?? params.url };
  });
}

export async function navigateChromeMcpPageOnTarget(
  params: ChromeMcpOperationOptions & { targetId: string; url: string; timeoutMs: number },
  target: ChromeMcpPinnedTarget,
  identityChangedMessage: string,
): Promise<ChromeMcpStructuredPage> {
  const options = {
    timeoutMs: resolveChromeMcpNavigateCallTimeoutMs(params.timeoutMs),
    signal: params.signal,
  };
  await target.callTool(
    "navigate_page",
    {
      pageId: target.pageId,
      type: "url",
      url: params.url,
      timeout: Math.min(params.timeoutMs, target.requestCapMs ?? params.timeoutMs),
    },
    options,
  );
  const page = (await target.listTargets(options)).find(
    (entry) => entry.targetId === params.targetId,
  )?.page;
  if (!page) {
    throw new Error(identityChangedMessage);
  }
  return page;
}

export function resolveChromeMcpNavigateCallTimeoutMs(timeoutMs: number): number {
  return (
    addTimerTimeoutGraceMs(timeoutMs, resolveTimeoutMs("plugin.browser.transport-grace", 5_000)) ??
    1
  );
}

export async function takeChromeMcpSnapshot(
  params: ChromeMcpTargetOperation,
  sensitive = new SensitiveSnapshotValues(),
  maskedAnchorRefs?: Set<string>,
): Promise<ChromeMcpSnapshotNode> {
  return await withChromeMcpTarget(params, async (target) => {
    const root = await captureChromeMcpTree(params.targetId, target);
    await redactChromeMcpSensitiveFieldValues(target, params, root, sensitive, maskedAnchorRefs);
    return root;
  });
}

export async function captureChromeMcpLabelRefs(targetId: string, target: ChromeMcpPinnedTarget) {
  const root = await captureChromeMcpTree(targetId, target);
  const { refs, truncated } = buildChromeMcpRouteSnapshot({ root });
  return { refs: Object.keys(refs), truncated };
}

export async function probeChromeMcpSnapshot(params: ChromeMcpTargetOperation): Promise<void> {
  await withChromeMcpTarget(params, async (target) => {
    await captureChromeMcpTree(params.targetId, target);
  });
}

async function captureChromeMcpTree(targetId: string, target: ChromeMcpPinnedTarget) {
  const routing = getChromeMcpRoutingState(target.session);
  routing.snapshotsByTarget.delete(targetId);
  const result = await target.callTool("take_snapshot", { pageId: target.pageId });
  const { root, documentUid } = registerChromeMcpSnapshot(target.session, targetId, result);
  target.capturedDocument = { uid: documentUid };
  return root;
}

export async function withChromeMcpDocument<T>(
  params: ChromeMcpTargetOperation,
  task: (document: { evaluate: (fn: string) => Promise<unknown> }) => Promise<T>,
): Promise<T> {
  return await withChromeMcpTarget(params, async (target) => {
    const routing = getChromeMcpRoutingState(target.session);
    try {
      let uid = routing.snapshotsByTarget.get(params.targetId)?.documentUid;
      if (!uid) {
        const snapshot = await target
          .callTool("take_snapshot", { pageId: target.pageId, verbose: true })
          .catch(rethrowChromeMcpDocumentError);
        uid = registerChromeMcpSnapshot(target.session, params.targetId, snapshot).documentUid;
      }
      return await task({
        evaluate: async (fn) => {
          return extractJsonMessage(
            await target
              .callTool("evaluate_script", {
                pageId: target.pageId,
                function: fn,
                args: [uid],
                waitForStableDom: false,
              })
              .catch(rethrowChromeMcpDocumentError),
          );
        },
      });
    } catch (error) {
      if (error instanceof ChromeMcpDocumentUnavailableError) {
        routing.snapshotsByTarget.delete(params.targetId);
      }
      throw error;
    }
  });
}

export type ChromeMcpScreenshotOptions = {
  uid?: string;
  fullPage?: boolean;
  format?: "png" | "jpeg";
};

export async function takeChromeMcpScreenshotOnTarget(
  params: ChromeMcpTargetOperation & ChromeMcpScreenshotOptions,
  target: ChromeMcpPinnedTarget,
): Promise<Buffer> {
  return await withTempDownloadPath(
    { prefix: "openclaw-chrome-mcp", fileName: "screenshot" },
    async (filePath) => {
      const format = params.format ?? "png";
      const documentUid = target.assertDocumentAllowed
        ? (getChromeMcpRoutingState(target.session).snapshotsByTarget.get(params.targetId)
            ?.documentUid ??
          extractSnapshot(
            await target.callTool("take_snapshot", { pageId: target.pageId, verbose: true }),
          ).id)
        : undefined;
      if (target.assertDocumentAllowed && !documentUid) {
        throw new ChromeMcpDocumentUnavailableError(
          "Could not identify the screenshot page. Take a new snapshot and try again.",
        );
      }
      if (documentUid) {
        target.capturedDocument = { uid: documentUid };
      }
      await target.callTool(
        "take_screenshot",
        {
          pageId: target.pageId,
          filePath,
          format,
          ...(params.uid
            ? {
                uid: resolveChromeMcpSnapshotRef(target.session, params.targetId, params.uid).uid,
              }
            : {}),
          ...(params.fullPage ? { fullPage: true } : {}),
        },
        params,
      );
      return await fs.readFile(`${filePath}.${format}`);
    },
  );
}

export async function takeChromeMcpScreenshot(
  params: ChromeMcpTargetOperation & ChromeMcpScreenshotOptions,
): Promise<Buffer> {
  return await withChromeMcpTarget(params, (target) =>
    takeChromeMcpScreenshotOnTarget(params, target),
  );
}

export async function clickChromeMcpElement(
  params: ChromeMcpTargetOperation & {
    uid: string;
    doubleClick?: boolean;
  },
): Promise<void> {
  await callTargetTool(params, "click", (session) => ({
    uid: resolveChromeMcpSnapshotRef(session, params.targetId, params.uid).uid,
    ...(params.doubleClick ? { dblClick: true } : {}),
  }));
}

export async function clickChromeMcpCoords(
  params: ChromeMcpTargetOperation & {
    x: number;
    y: number;
    doubleClick?: boolean;
  },
): Promise<void> {
  await callTargetTool(params, "click_at", {
    x: params.x,
    y: params.y,
    ...(params.doubleClick ? { dblClick: true } : {}),
  });
}

export async function selectChromeMcpOption(
  params: ChromeMcpTargetOperation & { uid: string; value: string },
): Promise<void> {
  await evaluateChromeMcpScript({
    ...params,
    args: [params.uid],
    fn: `(el) => {
      if (!(el instanceof HTMLSelectElement)) throw new Error("Element is not a select");
      if (el.matches(":disabled")) throw new Error("Select element is disabled");
      const option = Array.from(el.options).find((entry) => entry.value === ${JSON.stringify(params.value)});
      if (!option) throw new Error("No option has the requested value");
      el.value = option.value;
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return el.value;
    }`,
  });
}

export async function fillChromeMcpElement(
  params: ChromeMcpTargetOperation & { uid: string; value: string },
): Promise<void> {
  await callTargetTool(params, "fill", (session) => ({
    uid: resolveChromeMcpSnapshotRef(session, params.targetId, params.uid).uid,
    value: params.value,
  }));
}

export async function fillChromeMcpForm(
  params: ChromeMcpTargetOperation & {
    elements: Array<{ uid: string; value: string }>;
  },
): Promise<void> {
  await callTargetTool(params, "fill_form", (session) => ({
    elements: params.elements.map((element) => ({
      ...element,
      uid: resolveChromeMcpSnapshotRef(session, params.targetId, element.uid).uid,
    })),
  }));
}

export async function hoverChromeMcpElement(
  params: ChromeMcpTargetOperation & { uid: string },
): Promise<void> {
  await callTargetTool(params, "hover", (session) => ({
    uid: resolveChromeMcpSnapshotRef(session, params.targetId, params.uid).uid,
  }));
}

export async function dragChromeMcpElement(
  params: ChromeMcpTargetOperation & { fromUid: string; toUid: string },
): Promise<void> {
  await callTargetTool(params, "drag", (session) => ({
    from_uid: resolveChromeMcpSnapshotRef(session, params.targetId, params.fromUid).uid,
    to_uid: resolveChromeMcpSnapshotRef(session, params.targetId, params.toUid).uid,
  }));
}

export async function uploadChromeMcpFile(
  params: ChromeMcpTargetOperation & { uid: string; filePaths: string[] },
): Promise<void> {
  await withChromeMcpTarget(params, async (target) => {
    const uid = resolveChromeMcpSnapshotRef(target.session, params.targetId, params.uid).uid;
    if (!target.profileOptions.browserUrl) {
      await target.callTool("upload_file", {
        pageId: target.pageId,
        uid,
        filePaths: params.filePaths,
      });
      return;
    }
    const resolved = await resolveStrictExistingUploadPaths({ requestedPaths: params.filePaths });
    if (!resolved.ok) {
      throw new Error(resolved.error);
    }
    await withTempWorkspace(
      {
        rootDir: resolvePreferredOpenClawTmpDir(),
        prefix: "upload-",
      },
      async (workspace) => {
        const staging = await workspace.store.root();
        const localFilePaths: string[] = [];
        const mimeTypes: string[] = [];
        const prefix = Buffer.allocUnsafe(1024 * 1024);
        for (const [index, filePath] of resolved.paths.entries()) {
          params.signal?.throwIfAborted();
          const relativePath = path.join(String(index), path.basename(filePath));
          await staging.copyIn(relativePath, filePath, {
            signal: params.signal,
            preserveMetadata: true,
            sourceHardlinks: "reject",
            mode: 0o600,
            durable: false,
          });
          await using source = await staging.open(relativePath);
          const { bytesRead } = await source.handle.read(prefix, 0, prefix.length, 0);
          mimeTypes.push(
            (await detectMime({ buffer: prefix.subarray(0, bytesRead), filePath })) ??
              "application/octet-stream",
          );
          localFilePaths.push(source.realPath);
        }
        await target.callTool("upload_file", {
          pageId: target.pageId,
          uid,
          localFilePaths,
          mimeTypes,
          transferTimeoutMs:
            params.timeoutMs && params.timeoutMs > 0
              ? params.timeoutMs
              : resolveTimeoutMs("plugin.browser.mcp.request", DEFAULT_REQUEST_TIMEOUT_MSEC),
        });
      },
    );
  });
}

export async function pressChromeMcpKey(
  params: ChromeMcpTargetOperation & { key: string },
): Promise<void> {
  await callTargetTool(params, "press_key", {
    key: params.key,
  });
}

export async function resizeChromeMcpPage(
  params: ChromeMcpTargetOperation & { width: number; height: number },
): Promise<void> {
  await callTargetTool(params, "resize_page", {
    width: params.width,
    height: params.height,
  });
}

export async function evaluateChromeMcpScript(
  params: ChromeMcpTargetOperation & { fn: string; args?: string[] },
): Promise<unknown> {
  return await withChromeMcpTarget(params, async (target) => {
    const args = params.args?.map(
      (ref) => resolveChromeMcpSnapshotRef(target.session, params.targetId, ref).uid,
    );
    const url = await target.assertDocumentAllowed?.(args?.[0]);
    const fn =
      url === undefined
        ? params.fn
        : `(...args) => {
            if (location.href !== ${JSON.stringify(url)}) {
              throw new Error("Document changed during URL policy check. Try again.");
            }
            return (${params.fn})(...args);
          }`;
    return extractJsonMessage(
      await target.callTool("evaluate_script", {
        pageId: target.pageId,
        function: fn,
        ...(args?.length ? { args } : {}),
      }),
    );
  });
}
