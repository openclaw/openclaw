import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { ConnectErrorDetailCodes } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import { readResponseTextWithLimit } from "../lib/response-body.ts";
import { canRequestBrowserBootstrap } from "./gateway-store.credentials.ts";
import type { ApplicationGateway, ApplicationGatewaySnapshot } from "./gateway.ts";

const BROWSER_BOOTSTRAP_PATH = "/.well-known/openclaw/browser-bootstrap";
const BROWSER_BOOTSTRAP_TIMEOUT_MS = 45_000;

export function startBrowserBootstrapRecovery(
  gateway: ApplicationGateway,
  basePath: string,
  onSettled: (connecting: boolean) => void,
  abort = new AbortController(),
): () => void {
  const revision = gateway.connectionRevision;
  if (!canRequestBrowserBootstrap(gateway.connection, basePath)) {
    onSettled(false);
    return () => {};
  }

  let attempted = false;
  let initialClient = gateway.snapshot.client;
  const recover = async () => {
    let connecting = false;
    const timeout = globalThis.setTimeout(() => abort.abort(), BROWSER_BOOTSTRAP_TIMEOUT_MS);
    try {
      const response = await fetch(`${basePath}${BROWSER_BOOTSTRAP_PATH}`, {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal: abort.signal,
      });
      const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (!response.ok || contentType !== "application/json") {
        void response.body?.cancel().catch(() => undefined);
        return;
      }
      const body = await readResponseTextWithLimit(response, {
        maxBytes: 8192,
        tooLargeMessage: "Browser bootstrap response exceeded its limit",
      });
      const bootstrap = asOptionalRecord(JSON.parse(body));
      if (
        !bootstrap ||
        Object.keys(bootstrap).length !== 2 ||
        typeof bootstrap.bootstrapToken !== "string" ||
        !/^[\x21-\x7e]{1,4096}$/u.test(bootstrap.bootstrapToken) ||
        bootstrap.bootstrapProfile !== "owner"
      ) {
        return;
      }
      if (
        !abort.signal.aborted &&
        gateway.connectionRevision === revision &&
        gateway.snapshot.client === initialClient &&
        gateway.snapshot.phase === "stopped"
      ) {
        gateway.connect({
          bootstrapToken: bootstrap.bootstrapToken,
          bootstrapProfile: bootstrap.bootstrapProfile,
        });
        connecting = true;
      }
    } catch {
    } finally {
      globalThis.clearTimeout(timeout);
      onSettled(connecting);
    }
  };
  const onSnapshot = (snapshot: ApplicationGatewaySnapshot) => {
    initialClient ??= snapshot.client;
    if (
      gateway.connectionRevision !== revision ||
      snapshot.client !== initialClient ||
      snapshot.phase === "connected"
    ) {
      abort.abort();
    }
    if (
      attempted ||
      abort.signal.aborted ||
      !snapshot.client ||
      snapshot.phase !== "stopped" ||
      (snapshot.lastErrorCode !== ConnectErrorDetailCodes.AUTH_TOKEN_MISSING &&
        snapshot.lastErrorCode !== ConnectErrorDetailCodes.AUTH_PASSWORD_MISSING)
    ) {
      return;
    }
    attempted = true;
    void recover();
  };
  const unsubscribe = gateway.subscribe(onSnapshot);
  onSnapshot(gateway.snapshot);
  return () => {
    abort.abort();
    unsubscribe();
  };
}
