import {
  GatewayRequestError,
  resolveGatewayErrorDetailCode,
} from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { resolveControlUiPaths } from "../../app/browser.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { openClawIdAccount, readOpenClawIdSignOutGeneration } from "./account.ts";
import type { OpenClawIdLinkOutcome } from "./device-sign-in.ts";

export async function linkOpenClawIdToProfile(
  client: GatewayBrowserClient,
  signal?: AbortSignal,
): Promise<OpenClawIdLinkOutcome | null> {
  const signedIn = openClawIdAccount();
  if (signedIn) {
    const signOutGeneration = readOpenClawIdSignOutGeneration();
    try {
      const result = await client.request<{ link: OpenClawIdLinkOutcome }>("openclawId.account", {
        action: "link_held",
        idToken: signedIn.idToken,
      });
      return result.link;
    } catch (error) {
      if (
        !(error instanceof GatewayRequestError) ||
        resolveGatewayErrorDetailCode(error) !== "sign_in_not_held"
      ) {
        throw error;
      }
      if (readOpenClawIdSignOutGeneration() !== signOutGeneration) {
        throw new Error("You signed out while linking was in progress. Sign in again.", {
          cause: error,
        });
      }
    }
  }
  const { showDeviceSignInDialog } = await retryControlUiImport(
    () => import("../../components/openclaw-id/device-sign-in-dialog.tsx"),
  );
  const done = await showDeviceSignInDialog({
    client,
    basePath: resolveControlUiPaths(window.location.pathname)[0],
    link: true,
    signal,
  });
  return done ? (done.link ?? null) : null;
}
