import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import {
  buildControlUiPublicSessionCardPath,
  buildControlUiPublicSessionSharePath,
} from "@openclaw/session-url-contract/public-share";
import { expect, it, vi, type MockInstance } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { loadPublicSessionShareTokenCodec } from "./control-ui-public-session-token.js";
import { AUTH_TOKEN, createTestGatewayServer } from "./server-http.test-harness.js";
import { createGatewayRequestContext } from "./server-request-context.js";
import { makeContextParams } from "./server-request-context.test-support.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import { createSessionRowProjection } from "./session-row-projection.js";

const renderer = vi.hoisted(() => ({
  calls: 0,
  beforeReturn: undefined as (() => Promise<void>) | undefined,
}));

vi.mock(import("./control-ui-public-session-card.js"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    createPublicSessionCardRenderer: () => {
      const worker = original.createPublicSessionCardRenderer();
      const render = worker.render.bind(worker);
      worker.render = async (card) => {
        const png = await render(card);
        renderer.calls++;
        await renderer.beforeReturn?.();
        return png;
      };
      return worker;
    },
  };
});

const FALLBACK = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=",
  "base64",
);

const slug = "x-2119233044204929269-boat-support";
const cases = [
  { branded: false, label: slug, expectedTitle: slug },
  { branded: true, label: "Release notes", expectedTitle: "Release notes", manual: true },
  { branded: true, label: slug, expectedTitle: "Boat support" },
  { branded: true, label: "Work session", expectedTitle: "Please add support for Boat" },
  { branded: true, label: undefined, expectedTitle: "Please add support for Boat" },
];
it.for(cases)("serves and revokes $expectedTitle ($label)", async (scenario, ctx) => {
  const { branded, label, expectedTitle } = scenario;
  const { signal } = ctx;
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const xRequest =
      branded && !scenario.manual
        ? {
            postId: "2119233044204929269",
            authorHandle: "requester",
            requestTitle: "Please add support for Boat",
          }
        : undefined;
    const publicCard = branded
      ? {
          backgroundColor: "#134256",
          artwork: `data:image/png;base64,${FALLBACK.toString("base64")}`,
        }
      : undefined;
    const cfg: OpenClawConfig = {
      agents: {
        entries: { main: { identity: { name: "Scout", avatar: "private.png" }, publicCard } },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const targets = ["published", "private", "unpublished", "replaced", "pending"] as const;
    const codec = await loadPublicSessionShareTokenCodec();
    const publications = await Promise.all(
      targets.map(async (name, index) => {
        const shareId = String.fromCharCode(97 + index).repeat(48);
        const locator = {
          agentId: "main",
          sessionKey: `agent:main:public-card-${name}`,
          sessionId: `public-card-${name}-generation`,
          shareId,
        };
        await upsertSessionEntryCore(locator, {
          sessionId: locator.sessionId,
          updatedAt: 1,
          label,
          ...(name === "private" ? { incognito: true } : {}),
          ...(name === "unpublished"
            ? {}
            : {
                publicShare: {
                  id: shareId,
                  sessionId: locator.sessionId,
                  createdAt: 1,
                  xRequest,
                },
              }),
        });
        await replaceTranscriptEvents(locator, [
          { type: "session", version: 3, id: locator.sessionId },
          ...[
            { role: "user", content: "Show the synthetic public card." },
            { role: "assistant", content: "The published response is visible." },
          ].map((message, messageIndex) => ({
            type: "message",
            id: messageIndex === 0 ? "question" : "answer",
            parentId: messageIndex === 0 ? null : "question",
            message,
          })),
        ]);
        const token = codec.mint(locator);
        return {
          name,
          locator,
          documentPath: buildControlUiPublicSessionSharePath({ token, basePath: "/control" }),
          cardPath: buildControlUiPublicSessionCardPath({ token, basePath: "/control" }),
        };
      }),
    );
    const publication = (name: (typeof targets)[number]) => {
      const found = publications.find((entry) => entry.name === name);
      if (!found) {
        throw new Error(`Missing synthetic publication: ${name}`);
      }
      return found;
    };
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    const context = createGatewayRequestContext(makeContextParams());
    context.resolveGatewayContext = () => context;
    bindSessionRowProjection(context, () => projection);
    const root = path.join(state.root, "control-ui");
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, "social-card.png"), FALLBACK);
    const server = createTestGatewayServer({
      resolvedAuth: AUTH_TOKEN,
      overrides: {
        controlUiEnabled: true,
        controlUiBasePath: "/control",
        controlUiRoot: { kind: "resolved", path: root },
        getRuntimeConfig: () => cfg,
        getGatewayRequestContext: () => context,
        httpRequestLifetime: context,
      },
    });
    const responseEnds: Array<MockInstance<ServerResponse["end"]>> = [];
    server.on("request", (_request, response) => {
      responseEnds.push(vi.spyOn(response, "end"));
    });
    const listener = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () => server,
    });
    const origin = `http://127.0.0.1:${listener.claim.port}`;
    const request = (route: string, headers?: Record<string, string>) =>
      fetch(`${origin}${route}`, { headers, signal });
    const expectFallback = async (response: Response) => {
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(Buffer.from(await response.arrayBuffer())).toEqual(FALLBACK);
    };
    renderer.calls = 0;
    try {
      await projection.ensureMaterialized();
      const published = publication("published");
      const document = await request(published.documentPath);
      expect(document.status).toBe(200);
      const html = await document.text();
      expect(html).toContain("The published response is visible.");
      expect(html).toContain(`<meta property="og:title" content="${expectedTitle}">`);
      expect(html).toContain("/control/share/session/card.png?token=");
      const etag = document.headers.get("etag");
      if (!etag) {
        throw new Error("Published document did not supply its validator");
      }
      const unchanged = await request(published.documentPath, { "If-None-Match": etag });
      expect(unchanged.status).toBe(304);
      expect(await unchanged.text()).toBe("");
      const card = await request(published.cardPath);
      expect(card.status).toBe(200);
      expect(card.headers.get("content-type")).toBe("image/png");
      expect(card.headers.get("cache-control")).toBe("public, max-age=300");
      const png = Buffer.from(await card.arrayBuffer());
      expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
      expect(png).not.toEqual(FALLBACK);
      if (publicCard) {
        const { renderPublicSessionCardPng } =
          await import("./control-ui-public-session-card-render.js");
        expect(
          png.equals(
            renderPublicSessionCardPng({
              title: expectedTitle,
              agentName: "Scout",
              publicCard,
              xRequest,
              messageCount: 2,
              host: "example.test",
            }),
          ),
        ).toBe(true);
      }
      const cached = await request(published.cardPath);
      expect(Buffer.from(await cached.arrayBuffer())).toEqual(png);
      expect(renderer.calls).toBe(1);

      for (const name of ["private", "unpublished"] as const) {
        await expectFallback(await request(publication(name).cardPath));
      }
      await patchSessionEntryCore(publication("replaced").locator, () => ({
        sessionId: "replacement-generation",
      }));
      await expectFallback(await request(publication("replaced").cardPath));
      await patchSessionEntryCore(published.locator, () => ({ publicShare: undefined }));
      await expectFallback(await request(published.cardPath));
      const revoked = await request(published.documentPath, { "If-None-Match": etag });
      expect(revoked.status).toBe(404);
      expect(await revoked.text()).toBe("This public session is unavailable.");
      expect(renderer.calls).toBe(1);

      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      renderer.beforeReturn = async () => {
        entered.resolve();
        await withinTest(release.promise, signal);
      };
      const pending = publication("pending");
      const rendering = request(pending.cardPath);
      try {
        await withinTest(
          awaitGateBeforeSettlement(
            entered.promise,
            rendering,
            "Public card returned before reaching the renderer",
          ),
          signal,
        );
        await patchSessionEntryCore(pending.locator, () => ({ publicShare: undefined }));
      } finally {
        release.resolve();
      }
      await expectFallback(await rendering);
      expect(renderer.calls).toBe(2);
      expect(responseEnds).toHaveLength(10);
      for (const end of responseEnds) {
        expect(end).toHaveBeenCalledTimes(1);
      }
    } finally {
      renderer.beforeReturn = undefined;
      server.closeAllConnections();
      await listener.releaseListener();
      await listener.claim.release();
      projection.dispose();
      vi.restoreAllMocks();
    }
  });
});
