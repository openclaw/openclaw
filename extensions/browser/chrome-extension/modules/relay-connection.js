import {
  createExtensionRelayAuthClient as createV2Client,
  createRelayOwnerAuthClient,
  EXTENSION_RELAY_V2_PROTOCOL,
} from "./relay-auth-v2.js";
import {
  createExtensionRelayAuthClient,
  EXTENSION_RELAY_V3_PROTOCOL,
  parseRelayAuthJson,
} from "./relay-auth-v3.js";
import { hasExactKeys } from "./strict-json.js";

export async function verifyLegacyRelayOwner({ token, port, profile }) {
  await new Promise((resolve, reject) => {
    let settled = false;
    let socket;
    const finish = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      socket?.close();
      if (error !== undefined) {
        reject(error instanceof Error ? error : new Error(String(error)));
      } else {
        resolve();
      }
    };
    const timeout = setTimeout(
      () => finish(new Error("Older relay owner inspection timed out.")),
      10000,
    );
    try {
      socket = openAuthenticatedRelaySocket({
        relayUrl: `ws://127.0.0.1:${port}/_openclaw/relay/owner?port=${port}&profile=${encodeURIComponent(profile)}`,
        token,
        authVersion: 2,
        ownerInspection: { port, profile },
        isCurrent: () => !settled,
        onAuthenticated: async (ws) =>
          ws.send(JSON.stringify({ id: 1, op: "ready", timeoutMs: 0 })),
        onApplicationMessage: (ws, message) => {
          const status = message?.result;
          const identity = status?.identity;
          if (
            !hasExactKeys(message, ["id", "result"]) ||
            message.id !== 1 ||
            !hasExactKeys(status, ["ready", "allowLegacyAuth", "identity", "generation"]) ||
            typeof status.ready !== "boolean" ||
            typeof status.allowLegacyAuth !== "boolean" ||
            !Number.isSafeInteger(status.generation) ||
            status.generation < 0 ||
            !(
              identity === null ||
              (hasExactKeys(identity, ["browserVersion", "userAgent", "extensionVersion"]) &&
                [identity.browserVersion, identity.userAgent, identity.extensionVersion].every(
                  (value) => typeof value === "string",
                ))
            )
          ) {
            finish(new Error("The serving relay is not a verified older owner."));
            return;
          }
          ws.send(JSON.stringify({ id: 2, op: "close" }));
          finish();
        },
        onAuthenticationFailure: (_ws, error) => finish(error),
        onClose: () => finish(new Error("Older relay owner inspection was not completed.")),
      });
    } catch (error) {
      finish(error);
    }
  });
}

export async function verifyRelayAuthV2(pairing) {
  await new Promise((resolve, reject) => {
    let settled = false;
    let socket;
    const finish = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      socket?.close();
      if (error !== undefined) {
        reject(error instanceof Error ? error : new Error(String(error)));
      } else {
        resolve();
      }
    };
    const timeout = setTimeout(
      () => finish(new Error("Older-host authentication timed out.")),
      10_000,
    );
    try {
      socket = openAuthenticatedRelaySocket({
        relayUrl: pairing.relayUrl,
        token: pairing.token,
        authVersion: 2,
        isCurrent: () => !settled,
        onAuthenticated: async () => finish(),
        onApplicationMessage: () => {},
        onAuthenticationFailure: (_socket, error) => finish(error),
        onClose: () => finish(new Error("Older-host authentication was not completed.")),
      });
    } catch (error) {
      finish(error);
    }
  });
}

/** Open one explicitly selected authenticated relay socket and expose application frames only after auth.ok. */
export function openAuthenticatedRelaySocket({
  relayUrl,
  token,
  listener,
  authVersion,
  ownerInspection,
  isCurrent,
  onAuthenticated,
  onApplicationMessage,
  onAuthenticationFailure,
  onClose,
}) {
  if (authVersion !== 2 && authVersion !== 3) {
    throw new Error("Missing trusted browser relay protocol.");
  }
  const protocol = authVersion === 3 ? EXTENSION_RELAY_V3_PROTOCOL : EXTENSION_RELAY_V2_PROTOCOL;
  const authClientPromise =
    authVersion === 3
      ? createExtensionRelayAuthClient({ token, relayUrl, listener })
      : ownerInspection
        ? createRelayOwnerAuthClient({ token, ...ownerInspection })
        : createV2Client({ token, relayUrl });
  const ws = new WebSocket(relayUrl, [protocol]);
  let authenticated = false;

  ws.addEventListener("open", () => {
    void (async () => {
      try {
        if (!isCurrent(ws)) {
          ws.close();
          return;
        }
        if (ws.protocol !== protocol) {
          throw new Error(`relay did not negotiate Browser Relay Authentication v${authVersion}`);
        }
        const authClient = await authClientPromise;
        if (!isCurrent(ws) || ws.readyState !== WebSocket.OPEN) {
          return;
        }
        ws.send(JSON.stringify(authClient.start()));
      } catch (error) {
        onAuthenticationFailure(ws, error);
      }
    })();
  });

  let messageChain = Promise.resolve();
  ws.addEventListener("message", (event) => {
    messageChain = messageChain.then(async () => {
      try {
        if (!isCurrent(ws)) {
          return;
        }
        const raw = String(event.data);
        if (authenticated) {
          let message;
          try {
            message = JSON.parse(raw);
          } catch {
            return;
          }
          if (typeof message?.type === "string" && message.type.startsWith("auth.")) {
            throw new Error("relay sent an authentication frame after completion");
          }
          onApplicationMessage(ws, message);
          return;
        }

        const message = parseRelayAuthJson(raw);
        if (!message) {
          throw new Error("relay sent malformed authentication JSON");
        }
        const authClient = await authClientPromise;
        if (message.type === "auth.challenge") {
          const response = await authClient.acceptChallenge(message);
          if (isCurrent(ws) && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(response));
          }
          return;
        }
        if (message.type !== "auth.ok") {
          throw new Error("relay authentication frame is out of sequence");
        }
        const audience = await authClient.acceptOk(message);
        if (!isCurrent(ws) || ws.readyState !== WebSocket.OPEN) {
          return;
        }
        authenticated = true;
        await onAuthenticated(ws, audience);
      } catch (error) {
        onAuthenticationFailure(ws, error);
      }
    });
  });

  ws.addEventListener("close", () => onClose(ws, authenticated));
  return ws;
}
