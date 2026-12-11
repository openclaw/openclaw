import { readStringValue } from "openclaw/plugin-sdk/string-coerce-runtime";
import { evaluateChromeMcpScript, uploadChromeMcpFile } from "../chrome-mcp.js";
import { resolveExistingUploadPaths } from "../paths.js";
import { getBrowserProfileCapabilities } from "../profile-capabilities.js";
import type { BrowserRouteContext } from "../server-context.js";
import { createTabRouteRegistrar } from "./agent.prepared.js";
import { browserNavigationPolicyForProfile, requirePwAi } from "./agent.shared.js";
import { EXISTING_SESSION_LIMITS } from "./existing-session-limits.js";
import { readRouteTimerTimeoutMs } from "./route-numeric.js";
import type { BrowserRouteRegistrar } from "./types.js";
import { jsonError, toBoolean, toStringArray, toStringOrEmpty } from "./utils.js";

export function registerBrowserAgentActHookRoutes(
  app: BrowserRouteRegistrar,
  ctx: BrowserRouteContext,
) {
  const register = createTabRouteRegistrar(app, ctx);
  register("/hooks/file-chooser", (body, res) => {
    const ref = toStringOrEmpty(body.ref) || undefined;
    const inputRef = toStringOrEmpty(body.inputRef) || undefined;
    const element = toStringOrEmpty(body.element) || undefined;
    const paths = toStringArray(body.paths) ?? [];
    const timeoutMs = readRouteTimerTimeoutMs(body.timeoutMs);
    if (!paths.length) {
      return jsonError(res, 400, "paths are required");
    }

    return async ({
      profileCtx,
      cdpUrl,
      cdpPolicy,
      tab,
      signal,
      assertCurrent,
      assertCurrentUrlAllowed,
    }) => {
      const resolvedResult = await resolveExistingUploadPaths({ requestedPaths: paths });
      if (!resolvedResult.ok) {
        res.status(400).json({ error: resolvedResult.error });
        return;
      }
      const resolvedPaths = resolvedResult.paths;
      const capabilities = getBrowserProfileCapabilities(profileCtx.profile);

      if (capabilities.usesChromeMcp) {
        if (element) {
          return jsonError(res, 501, EXISTING_SESSION_LIMITS.hooks.uploadElement);
        }
        const uid = inputRef || ref;
        if (!uid) {
          return jsonError(res, 501, EXISTING_SESSION_LIMITS.hooks.uploadRefRequired);
        }
        if (assertCurrent) {
          await assertCurrent();
        }
        await uploadChromeMcpFile({
          profileName: profileCtx.profile.name,
          profile: profileCtx.profile,
          targetId: tab.targetId,
          uid,
          filePaths: resolvedPaths,
          timeoutMs: timeoutMs ?? ctx.state().resolved.actionTimeoutMs,
          signal,
          assertCurrentUrlAllowed,
        });
        return res.json({ ok: true });
      }

      const pw = await requirePwAi(res, "file chooser hook");
      if (!pw) {
        return;
      }

      if ((inputRef || element) && ref) {
        return jsonError(res, 400, "ref cannot be combined with inputRef/element");
      }
      const target = {
        cdpUrl,
        cdpPolicy,
        browserFilesystemLocal: capabilities.browserFilesystemLocal,
        // Extension uploads take the byte-payload branch (Store installs cannot read
        // gateway-local paths), but extension browsers run on this machine, so uploads
        // that reach the payload size cap keep the local path handoff that file-access
        // extensions still accept instead of losing large uploads that worked before.
        uploadPathsFallbackOnPayloadLimit: profileCtx.profile.driver === "extension",
        targetId: tab.targetId,
        paths: resolvedPaths,
        timeoutMs,
        ...browserNavigationPolicyForProfile(ctx, profileCtx),
        ...(assertCurrent ? { assertCurrent } : {}),
      };
      if (inputRef || element) {
        await pw.setInputFilesViaPlaywright({ ...target, inputRef, element, signal });
      } else if (ref) {
        await pw.uploadViaPlaywright({ ...target, ref, signal });
      } else {
        await pw.armFileUploadViaPlaywright(target);
      }
      res.json({ ok: true });
    };
  });

  register("/hooks/dialog", (body, res) => {
    const accept = toBoolean(body.accept);
    const promptText = readStringValue(body.promptText);
    const timeoutMs = readRouteTimerTimeoutMs(body.timeoutMs);
    const dialogId = toStringOrEmpty(body.dialogId) || undefined;
    if (accept === undefined) {
      return jsonError(res, 400, "accept is required");
    }

    return async ({
      profileCtx,
      cdpUrl,
      cdpPolicy,
      tab,
      signal,
      assertCurrent,
      assertCurrentUrlAllowed,
    }) => {
      if (getBrowserProfileCapabilities(profileCtx.profile).usesChromeMcp) {
        if (dialogId) {
          return jsonError(res, 501, EXISTING_SESSION_LIMITS.hooks.dialogId);
        }
        if (timeoutMs) {
          return jsonError(res, 501, EXISTING_SESSION_LIMITS.hooks.dialogTimeout);
        }
        if (assertCurrent) {
          await assertCurrent();
        }
        await evaluateChromeMcpScript({
          profileName: profileCtx.profile.name,
          profile: profileCtx.profile,
          targetId: tab.targetId,
          timeoutMs: ctx.state().resolved.actionTimeoutMs,
          signal,
          assertCurrentUrlAllowed,
          // Existing-session Chrome MCP has no dialog hook primitive. Patch
          // one-shot window dialog functions across the top window and loaded
          // same-origin iframes, then restore all patched windows on trigger.
          fn: `() => {
              const collectWindows = (root) => {
                const visited = [];
                const stack = [root];
                while (stack.length) {
                  const current = stack.pop();
                  if (!current || visited.includes(current)) {
                    continue;
                  }
                  visited.push(current);
                  let length = 0;
                  try {
                    length = current.frames ? current.frames.length : 0;
                  } catch {
                    continue;
                  }
                  for (let i = 0; i < length; i += 1) {
                    try {
                      const child = current.frames[i];
                      if (!child) {
                        continue;
                      }
                      void child.document;
                      if (
                        typeof child.alert === "function" &&
                        typeof child.confirm === "function" &&
                        typeof child.prompt === "function"
                      ) {
                        stack.push(child);
                      }
                    } catch {
                      // Skip cross-origin or inaccessible frames.
                    }
                  }
                }
                return visited;
              };
              if (typeof window.__openclawDialogHook?.restore === "function") {
                window.__openclawDialogHook.restore();
              }
              const rootState = (window.__openclawDialogHook ??= {});
              const patched = [];
              for (const target of collectWindows(window)) {
                try {
                  const targetState = (target.__openclawDialogHook ??= {});
                  if (!targetState.originals) {
                    targetState.originals = {
                      alert: target.alert.bind(target),
                      confirm: target.confirm.bind(target),
                      prompt: target.prompt.bind(target),
                    };
                  }
                  patched.push({ target, originals: targetState.originals });
                } catch {
                  // Skip frames that reject property writes.
                }
              }
              const restore = () => {
                for (const { target, originals } of patched) {
                  try {
                    target.alert = originals.alert;
                    target.confirm = originals.confirm;
                    target.prompt = originals.prompt;
                    delete target.__openclawDialogHook;
                  } catch {
                    // Ignore detached or navigated frames.
                  }
                }
                try {
                  delete window.__openclawDialogHook;
                } catch {
                  // Ignore non-configurable cleanup errors.
                }
              };
              rootState.restore = restore;
              for (const { target } of patched) {
                try {
                  target.alert = () => {
                    restore();
                    return undefined;
                  };
                  target.confirm = () => {
                    restore();
                    return ${accept ? "true" : "false"};
                  };
                  target.prompt = () => {
                    restore();
                    return ${accept ? JSON.stringify(promptText ?? "") : "null"};
                  };
                } catch {
                  // Skip frames that reject property writes.
                }
              }
              return true;
            }`,
        });
        return res.json({ ok: true });
      }
      const pw = await requirePwAi(res, "dialog hook");
      if (!pw) {
        return;
      }
      await pw.armDialogViaPlaywright({
        cdpUrl,
        cdpPolicy,
        targetId: tab.targetId,
        dialogId,
        accept,
        promptText,
        timeoutMs,
        ...(assertCurrent ? { assertCurrent } : {}),
      });
      res.json({ ok: true });
    };
  });
}
