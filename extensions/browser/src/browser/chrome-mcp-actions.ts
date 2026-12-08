import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/client";
import { detectMime } from "openclaw/plugin-sdk/media-mime";
import { addTimerTimeoutGraceMs } from "openclaw/plugin-sdk/number-runtime";
import { withTempDownloadPath, withTempWorkspace } from "openclaw/plugin-sdk/temp-path";
import { resolveBrowserNavigationTimeoutMs } from "./act-policy.js";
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
  callTargetTool,
  getChromeMcpRoutingState,
  resolveChromeMcpSnapshotRef,
  registerChromeMcpSnapshot,
  withChromeMcpTarget,
  type ChromeMcpPinnedTarget,
} from "./chrome-mcp-routing.js";
import type { ChromeMcpSnapshotNode } from "./chrome-mcp.snapshot.js";
import { resolveStrictExistingUploadPaths } from "./paths.js";
import {
  findValuedSnapshotFields,
  isSensitiveFieldDescriptor,
  parseFieldDescriptor,
  redactSnapshotFieldValue,
} from "./sensitive-field-values.js";

async function redactChromeMcpSensitiveFieldValues(
  target: ChromeMcpPinnedTarget,
  targetId: string,
  root: ChromeMcpSnapshotNode,
): Promise<void> {
  const groups = new Map<string, Array<{ node: ChromeMcpSnapshotNode; uid: string }>>();
  for (const node of findValuedSnapshotFields(root)) {
    const ref = node.id;
    if (!ref) {
      redactSnapshotFieldValue(node);
      continue;
    }
    const binding = resolveChromeMcpSnapshotRef(target.session, targetId, ref);
    const documentUid = binding.documentUid;
    if (!documentUid) {
      redactSnapshotFieldValue(node);
      continue;
    }
    const group = groups.get(documentUid) ?? [];
    group.push({ node, uid: binding.uid });
    groups.set(documentUid, group);
  }

  for (const [documentUid, group] of groups) {
    let rawDescriptors: unknown;
    try {
      rawDescriptors = extractJsonMessage(
        await target.callTool("evaluate_script", {
          pageId: target.pageId,
          function: `(documentRoot, ...elements) => elements.map((element) => {
            if (!element || element.nodeType !== 1) return null;
            return {
              tagName: element.tagName,
              type: element.getAttribute("type"),
              autocomplete: element.getAttribute("autocomplete"),
            };
          })`,
          args: [documentUid, ...group.map(({ uid }) => uid)],
          waitForStableDom: false,
        }),
      );
    } catch (error) {
      if (target.session.transport.pid === null) {
        throw error;
      }
      rawDescriptors = null;
    }
    const descriptors = Array.isArray(rawDescriptors) ? rawDescriptors : [];
    for (const [index, { node }] of group.entries()) {
      const descriptor = parseFieldDescriptor(descriptors[index]);
      if (!descriptor || isSensitiveFieldDescriptor(descriptor)) {
        redactSnapshotFieldValue(node);
      }
    }
  }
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
      // Retire inside the same operation lock so queued work cannot dispatch
      // against a closed page id. A later list gets a new opaque handle even if
      // Chrome reuses that numeric id.
      const routing = getChromeMcpRoutingState(target.session);
      routing.targetIdByPageId.delete(target.pageId);
      routing.snapshotsByTarget.delete(targetId);
    },
  );
}

export async function navigateChromeMcpPage(
  params: ChromeMcpTargetOperation & { url: string },
): Promise<{ url: string }> {
  const resolvedTimeoutMs = resolveBrowserNavigationTimeoutMs(params.timeoutMs);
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
    { pageId: target.pageId, type: "url", url: params.url, timeout: params.timeoutMs },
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
  return addTimerTimeoutGraceMs(timeoutMs) ?? 1;
}

export async function takeChromeMcpSnapshot(
  params: ChromeMcpTargetOperation,
): Promise<ChromeMcpSnapshotNode> {
  return await withChromeMcpTarget(params, async (target) => {
    const routing = getChromeMcpRoutingState(target.session);
    routing.snapshotsByTarget.delete(params.targetId);
    const result = await target.callTool("take_snapshot", { pageId: target.pageId });
    const { root, documentUid } = registerChromeMcpSnapshot(
      target.session,
      params.targetId,
      result,
    );
    try {
      await target.assertDocumentAllowed?.(documentUid);
      await redactChromeMcpSensitiveFieldValues(target, params.targetId, root);
      return root;
    } catch (error) {
      routing.snapshotsByTarget.delete(params.targetId);
      throw error;
    }
  });
}

/** Run document-bound evaluations without releasing the target/session lock. */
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

/** Capture within an existing target operation, including its snapshot ref lifetime. */
export async function takeChromeMcpScreenshotOnTarget(
  params: ChromeMcpTargetOperation & ChromeMcpScreenshotOptions,
  target: ChromeMcpPinnedTarget,
): Promise<Buffer> {
  return await withTempDownloadPath(
    { prefix: "openclaw-chrome-mcp", fileName: "screenshot" },
    async (filePath) => {
      const format = params.format ?? "png";
      // A fresh MCP snapshot replaces its UID table, invalidating live clip
      // refs and label cleanup. Keep the canonical snapshot's document binding.
      // Quarantine the screenshot until that same document is admitted.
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
      await target.assertDocumentAllowed?.(documentUid);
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
      await target.assertDocumentAllowed?.(documentUid);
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

/** Select an HTML option by value; MCP fill selects by visible label instead. */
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
        rootDir: path.join(os.tmpdir(), `openclaw-mcp-${process.getuid?.() ?? "user"}`),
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
              : DEFAULT_REQUEST_TIMEOUT_MSEC,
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
    // The renderer performs the final comparison in the same invocation as
    // caller code. A navigation during MCP dispatch must not run that code in
    // a replacement document. UID arguments retain their native frame binding.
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
