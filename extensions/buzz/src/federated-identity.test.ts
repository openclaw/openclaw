import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { generateSecretKey, getPublicKey, verifyEvent, type Event } from "nostr-tools";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { WebSocketServer } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../../test/helpers/tls-fixture.js";
import {
  BuzzFederatedIdentityDeniedError,
  requestBuzzFederatedAssertion,
} from "./federated-identity.js";
import { connectAuthenticatedBuzzRelay } from "./relay-auth.js";

vi.mock("openclaw/plugin-sdk/ssrf-runtime", { spy: true });
vi.mock("openclaw/plugin-sdk/websocket-runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("openclaw/plugin-sdk/websocket-runtime")>();
  return {
    ...original,
    WebSocket: class extends original.WebSocket {
      constructor(address: string | URL, options: import("ws").ClientOptions) {
        if (new URL(address).hostname !== "127.0.0.1") {
          throw new Error("Expected the loopback test relay");
        }
        super(address, { ...options, rejectUnauthorized: false });
      }
    },
  };
});

const adapterBaseUrl = "https://issuer.example.test/adapter";
const issuer = "https://issuer.example.test/fi";
const accessToken = "agent-grant-test-fixture";

function testGrant(secretKey: Uint8Array, ownerPublicKey: string): string {
  return JSON.stringify({
    adapterBaseUrl,
    issuer,
    agentPublicKey: getPublicKey(secretKey),
    ownerPublicKey,
    accessToken,
  });
}

function testAssertion(relayUrl: string, agentPublicKey: string, ownerPublicKey: string) {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + 300;
  const encode = (part: unknown) => Buffer.from(JSON.stringify(part)).toString("base64url");
  const header = encode({ typ: "nip-fi-agent+jwt", alg: "EdDSA" });
  const claims = encode({
    iss: issuer,
    aud: new URL(relayUrl).origin.replace(/^wss:/u, "https:"),
    sub: "fixture",
    iat: now,
    exp,
    jti: randomUUID(),
    nostr_pubkey: agentPublicKey,
    nostr_owner_pubkey: ownerPublicKey,
  });
  return {
    assertion: `${header}.${claims}.fixture-signature`,
    nostr_pubkey: agentPublicKey,
    expires_at: exp,
  };
}

afterEach(() => {
  vi.mocked(fetchWithSsrFGuard).mockReset();
});

describe("Buzz federated relay authentication", () => {
  it("mints a fresh assertion for each upgrade and then authenticates the same key via NIP-42", async () => {
    const secretKey = generateSecretKey();
    const agentPublicKey = getPublicKey(secretKey);
    const ownerPublicKey = getPublicKey(generateSecretKey());
    const proofs: Event[] = [];
    const authEvents: Event[] = [];
    let issuedAssertion: string | undefined;
    const server = createServer({ cert: TEST_TLS_CERT_PEM, key: TEST_TLS_KEY_PEM });
    const relay = new WebSocketServer({
      server,
      verifyClient: ({ req }: { req: IncomingMessage }) =>
        issuedAssertion !== undefined &&
        req.headers["nostr-federated-identity"] === `Bearer ${issuedAssertion}` &&
        req.headers.authorization === undefined,
    });
    relay.on("connection", (socket) => {
      socket.on("message", (raw) => {
        const [kind, event] = JSON.parse(rawDataToString(raw)) as [string, Event];
        if (kind === "AUTH") {
          authEvents.push(event);
          socket.send(JSON.stringify(["OK", event.id, verifyEvent(event), ""]));
        }
      });
      socket.send(JSON.stringify(["AUTH", "fixture-challenge"]));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const relayUrl = `wss://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.mocked(fetchWithSsrFGuard).mockImplementation(
      async ({ url, init, maxRedirects, capture }) => {
        expect(url).toBe(`${adapterBaseUrl}/v1/nip-fi/agent-assertion`);
        expect(maxRedirects).toBe(0);
        expect(capture).toBe(false);
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe(`Bearer ${accessToken}`);
        expect(init?.method).toBe("POST");
        const body = init?.body;
        if (typeof body !== "string") {
          throw new Error("Expected a signed JSON request body");
        }
        expect(JSON.parse(body)).toEqual({ relay_url: relayUrl, nostr_pubkey: agentPublicKey });
        const signed = headers.get("nostr-authorization") ?? "";
        expect(signed.startsWith("Nostr ")).toBe(true);
        const proof = JSON.parse(Buffer.from(signed.slice(6), "base64").toString("utf8")) as Event;
        expect(verifyEvent(proof)).toBe(true);
        expect(proof).toMatchObject({ kind: 27235, pubkey: agentPublicKey });
        expect(proof.tags).toEqual(
          expect.arrayContaining([
            ["u", url],
            ["method", "POST"],
            ["payload", createHash("sha256").update(body).digest("hex")],
          ]),
        );
        proofs.push(proof);
        const response = testAssertion(relayUrl, agentPublicKey, ownerPublicKey);
        issuedAssertion = response.assertion;
        return { response: Response.json(response), finalUrl: url, release: async () => {} };
      },
    );
    try {
      const options = { relayUrl, secretKey, agentGrant: testGrant(secretKey, ownerPublicKey) };
      for (let attempt = 0; attempt < 2; attempt++) {
        const connection = await connectAuthenticatedBuzzRelay(options);
        connection.close();
      }
      expect(proofs).toHaveLength(2);
      expect(proofs[0]?.id).not.toBe(proofs[1]?.id);
      expect(authEvents).toHaveLength(2);
      for (const event of authEvents) {
        expect(event).toMatchObject({ kind: 22242, pubkey: agentPublicKey });
        expect(event.tags).toContainEqual(["challenge", "fixture-challenge"]);
      }
    } finally {
      for (const socket of relay.clients) {
        socket.terminate();
      }
      relay.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it.each([
    { fields: { expiresAt: 1 }, message: "Buzz agent grant expired." },
    { fields: { agentPublicKey: "1".repeat(64) }, message: "grant for this bot." },
    { fields: { adapterBaseUrl: "http://issuer.example.test" }, message: "HTTPS adapter URL" },
  ])(
    "refuses invalid grant configuration before contacting the adapter",
    async ({ fields, message }) => {
      const secretKey = generateSecretKey();
      const grant = JSON.parse(testGrant(secretKey, getPublicKey(generateSecretKey())));
      await expect(
        requestBuzzFederatedAssertion({
          relayUrl: "wss://relay.example.test",
          secretKey,
          agentGrant: JSON.stringify({ ...grant, ...fields }),
        }),
      ).rejects.toThrow(message);
      expect(fetchWithSsrFGuard).not.toHaveBeenCalled();
    },
  );

  it("rejects an assertion scoped to a different relay", async () => {
    const secretKey = generateSecretKey();
    const ownerPublicKey = getPublicKey(generateSecretKey());
    const response = testAssertion(
      "wss://other.example.test",
      getPublicKey(secretKey),
      ownerPublicKey,
    );
    const release = vi.fn(async () => {});
    vi.mocked(fetchWithSsrFGuard).mockResolvedValueOnce({
      response: Response.json(response),
      finalUrl: adapterBaseUrl,
      release,
    });
    await expect(
      requestBuzzFederatedAssertion({
        relayUrl: "wss://relay.example.test",
        secretKey,
        agentGrant: testGrant(secretKey, ownerPublicKey),
      }),
    ).rejects.toBeInstanceOf(BuzzFederatedIdentityDeniedError);
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([
    {
      status: 401,
      message: "Buzz identity adapter rejected the agent grant. Renew the bot's grant.",
    },
    {
      status: 403,
      message:
        "Buzz identity adapter refused the assertion request (HTTP 403). Check that the adapter supports NIP-FA agent assertions and authorizes this bot, then reconnect the Buzz account.",
    },
  ])(
    "reports HTTP $status with recovery guidance and without exposing the adapter response",
    async ({ status, message }) => {
      const secretKey = generateSecretKey();
      vi.mocked(fetchWithSsrFGuard).mockResolvedValueOnce({
        response: Response.json({ detail: accessToken }, { status }),
        finalUrl: adapterBaseUrl,
        release: async () => {},
      });
      await expect(
        requestBuzzFederatedAssertion({
          relayUrl: "wss://relay.example.test",
          secretKey,
          agentGrant: testGrant(secretKey, getPublicKey(generateSecretKey())),
        }),
      ).rejects.toEqual(new BuzzFederatedIdentityDeniedError(message));
    },
  );
});
