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

function verifyRelayConnection({
  timeoutMessage,
  closeMessage,
  onAuthenticated,
  onApplicationMessage,
  ...params
}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let socket;
    const finish = (error, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      socket?.close();
      if (error !== undefined) {
        reject(error instanceof Error ? error : new Error(String(error)));
      } else {
        resolve(value);
      }
    };
    const timeout = setTimeout(() => finish(new Error(timeoutMessage)), 10_000);
    try {
      socket = openAuthenticatedRelaySocket({
        ...params,
        authVersion: 2,
        isCurrent: () => !settled,
        onAuthenticated: (ws, _audience, instanceId) => onAuthenticated(ws, finish, instanceId),
        onApplicationMessage: (ws, message) => onApplicationMessage?.(ws, message, finish),
        onAuthenticationFailure: (_ws, error) => finish(error),
        onClose: () => finish(new Error(closeMessage)),
      });
    } catch (error) {
      finish(error);
    }
  });
}

export async function verifyLegacyRelayOwner({ token, port, profile }) {
  let authenticatedInstanceId;
  return await verifyRelayConnection({
    relayUrl: `ws://127.0.0.1:${port}/_openclaw/relay/owner?port=${port}&profile=${encodeURIComponent(profile)}`,
    token,
    ownerInspection: { port, profile },
    timeoutMessage: "Older relay owner inspection timed out.",
    closeMessage: "Older relay owner inspection was not completed.",
    onAuthenticated: (ws, _finish, instanceId) => {
      authenticatedInstanceId = instanceId;
      ws.send(JSON.stringify({ id: 1, op: "ready", timeoutMs: 0 }));
    },
    onApplicationMessage: (ws, message, finish) => {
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
      finish(undefined, authenticatedInstanceId);
    },
  });
}

export async function verifyRelayAuthV2(pairing) {
  return await verifyRelayConnection({
    relayUrl: pairing.relayUrl,
    token: pairing.token,
    expectedInstanceId: pairing.expectedInstanceId,
    timeoutMessage: "Older-host authentication timed out.",
    closeMessage: "Older-host authentication was not completed.",
    onAuthenticated: (_ws, finish, instanceId) => finish(undefined, instanceId),
  });
}

/** Open one explicitly selected authenticated relay socket and expose application frames only after auth.ok. */
export function openAuthenticatedRelaySocket({
  relayUrl,
  token,
  listener,
  authVersion,
  ownerInspection,
  expectedInstanceId,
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
        if (expectedInstanceId && authClient.instanceId !== expectedInstanceId) {
          throw new Error("The browser relay serving owner changed.");
        }
        authenticated = true;
        await onAuthenticated(ws, audience, authClient.instanceId);
      } catch (error) {
        onAuthenticationFailure(ws, error);
      }
    });
  });

  ws.addEventListener("close", () => onClose(ws, authenticated));
  return ws;
}
