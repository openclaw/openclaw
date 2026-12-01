import "openclaw/plugin-sdk/compiled-subprocess-testing";
import type { ServerResponse } from "node:http";
import { buffer } from "node:stream/consumers";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type { ImageGenerationRequest } from "openclaw/plugin-sdk/image-generation";
import { generateImage } from "openclaw/plugin-sdk/image-generation-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import { createCapturedPluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { useIsolatedStateGuard, withServer } from "openclaw/plugin-sdk/test-env";
import { describe, expect, it } from "vitest";
import plugin from "./index.js";

const [STD, FAST] = ["MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"];
const STD_MODEL = `minimax/${STD}`;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVQI12NkYPj/n4GBgYGJAQoAHRkCAhxhMhsAAAAASUVORK5CYII=",
  "base64",
);
const PNG_B64 = PNG.toString("base64");
const h3Payload = (n = 1) => ({
  base_resp: { status_code: 0, status_msg: "success" },
  data: Array.from({ length: n }, () => ({ b64_json: PNG_B64 })),
});
const ref = (extra = 0, mimeType = "image/png") => ({
  buffer: extra ? Buffer.concat([PNG, Buffer.alloc(extra)]) : PNG,
  mimeType,
});

function minimaxCatalog(
  models = [STD, FAST],
  modes: Array<"generate" | "edit"> = ["generate", "edit"],
  routeKind: "native" | "manifest" = "native",
) {
  const routes = modes.map((m) => {
    const suffix = m === "edit" ? "edits" : "generations";
    return {
      endpoint: `images_${suffix}`,
      path: `/v1/images/${suffix}`,
      methods: ["POST"],
      requestFormat: `minimax.h3_images_${suffix}`,
      responseFormat: "minimax.h3_images",
    };
  });
  return {
    version: "clawrouter.client-catalog.v1",
    observedAt: new Date().toISOString(),
    scope: { authType: "proxy_key", credentialId: "synthetic-router-id" },
    providers: [
      {
        id: "minimax",
        allowed: true,
        executable: true,
        nativeBaseUrl: "/v1/native/minimax",
        routes,
        models: models.map((u) => ({
          id: `minimax/${u}`,
          upstream: u,
          capabilities: ["image.generate"],
        })),
        offers: models.flatMap((u) =>
          routes.map((r) => ({
            endpoint: r.endpoint,
            modelId: `minimax/${u}`,
            transport: "http",
            routeKind,
            route:
              routeKind === "native"
                ? `/v1/native/minimax${r.path}`
                : `/v1/proxy/minimax/${r.endpoint}`,
            eligible: true,
            affordability: "request-dependent",
          })),
        ),
      },
    ],
  };
}

type Catalog = ReturnType<typeof minimaxCatalog>;
type Call = { url: string; method?: string; auth?: string; body: unknown };
type Fixture = {
  cfg: OpenClawConfig;
  catalog: Catalog;
  calls: Call[];
  generate: (o?: Partial<Parameters<typeof generateImage>[0]>) => ReturnType<typeof generateImage>;
  direct: (o?: Partial<ImageGenerationRequest>) => Promise<unknown>;
  listCatalog: () => Promise<unknown>;
};

async function fixture(
  run: (f: Fixture) => Promise<void>,
  respond: (res: ServerResponse) => void = (res) => res.end(JSON.stringify(h3Payload())),
) {
  const captured = createCapturedPluginRegistration();
  plugin.register?.(captured.api);
  const provider = captured.imageGenerationProviders.find((e) => e.id === "clawrouter")!;
  const catalog = minimaxCatalog();
  const calls: Call[] = [];
  await withServer(
    (req, res) => {
      void buffer(req)
        .then((raw) => {
          calls.push({
            url: req.url!,
            method: req.method,
            auth: req.headers.authorization,
            body: raw.length ? JSON.parse(raw.toString()) : undefined,
          });
          res.setHeader("content-type", "application/json");
          if (req.url === "/v1/catalog") {
            res.end(JSON.stringify(catalog));
            return;
          }
          respond(res);
        })
        .catch((e: unknown) => res.destroy(e instanceof Error ? e : new Error(String(e))));
    },
    async (baseUrl) => {
      const unused = { baseUrl: "https://api.minimax.io/v1", apiKey: "unused", models: [] };
      const cfg: OpenClawConfig = {
        models: {
          providers: {
            clawrouter: {
              baseUrl,
              apiKey: "synthetic-router",
              models: [],
              request: { allowPrivateNetwork: true },
            },
            minimax: unused,
            "minimax-portal": unused,
          },
        },
      };
      const auth = () => ({
        apiKey: "synthetic-router",
        discoveryApiKey: "synthetic-router",
        mode: "api_key" as const,
        source: "env" as const,
      });
      await run({
        cfg,
        catalog,
        calls,
        generate: (o = {}) =>
          generateImage(
            {
              cfg,
              prompt: "Synthetic blue square",
              modelOverride: `clawrouter/${STD_MODEL}`,
              autoProviderFallback: false,
              timeoutMs: 10_000,
              ...o,
            },
            {
              getProvider: (id) => captured.imageGenerationProviders.find((e) => e.id === id),
              listProviders: () => captured.imageGenerationProviders,
              log: { warn() {} },
            },
          ),
        direct: (o = {}) =>
          provider.generateImage({
            provider: "clawrouter",
            model: STD_MODEL,
            cfg,
            prompt: "Synthetic blue square",
            timeoutMs: 10_000,
            ...o,
          }),
        listCatalog: async () =>
          captured.modelCatalogProviders.find((e) => e.kinds.includes("image_generation"))!
            .liveCatalog!({
            config: cfg,
            env: {},
            includeLive: true,
            resolveProviderApiKey: auth,
            resolveProviderAuth: auth,
          }),
      });
    },
  );
}

describe("ClawRouter MiniMax H3 image consumer", () => {
  useIsolatedStateGuard();

  it.each([
    ["native", "generate", STD],
    ["manifest", "generate", FAST],
    ["native", "edit", FAST],
    ["manifest", "edit", STD],
  ] as const)("dispatches %s %s for %s with expected wire body", async (rk, mode, upstream) => {
    await fixture(
      async ({ catalog, calls, generate }) => {
        Object.assign(catalog, minimaxCatalog([upstream], [mode], rk));
        const refs = mode === "edit" ? Array.from({ length: 16 }, () => ref()) : undefined;
        const result = await generate({
          modelOverride: `clawrouter/minimax/${upstream}`,
          count: 2,
          outputFormat: "webp",
          ...(mode === "generate"
            ? { aspectRatio: "16:9", resolution: "2K" }
            : { size: "1024x1024", inputImages: refs }),
        });
        expect(result).toMatchObject({
          provider: "clawrouter",
          model: `minimax/${upstream}`,
          images: [ref(), ref()],
        });
        expect(calls.map((c) => c.auth)).toEqual([
          "Bearer synthetic-router",
          "Bearer synthetic-router",
        ]);
        const expectedBody = {
          model: upstream,
          prompt: "Synthetic blue square",
          n: 2,
          response_format: "b64_json",
          output_format: "webp",
          ...(mode === "generate"
            ? { aspect_ratio: "16:9", area: "2K" }
            : {
                size: "1024x1024",
                images: refs!.map(() => ({ image_url: `data:image/png;base64,${PNG_B64}` })),
              }),
        };
        const suffix = mode === "edit" ? "edits" : "generations";
        expect(calls[1]).toMatchObject({
          url:
            rk === "native"
              ? `/v1/native/minimax/v1/images/${suffix}`
              : `/v1/proxy/minimax/images_${suffix}`,
          body: rk === "manifest" ? { body: expectedBody } : expectedBody,
        });
      },
      (res) => res.end(JSON.stringify(h3Payload(2))),
    );
  });

  it("discovers modes independently, prefers native, and withdraws revoked offers", async () => {
    await fixture(async ({ catalog, calls, listCatalog, generate }) => {
      Object.assign(catalog, minimaxCatalog([STD], ["generate"], "manifest"));
      expect(await listCatalog()).toEqual([
        expect.objectContaining({
          model: STD_MODEL,
          modes: ["generate"],
          capabilities: expect.objectContaining({ edit: { enabled: false } }),
        }),
      ]);
      const full = minimaxCatalog([STD], ["generate", "edit"], "native");
      const manifestGen = minimaxCatalog([STD], ["generate"], "manifest").providers[0]!.offers[0]!;
      full.providers[0]!.offers.unshift(manifestGen);
      Object.assign(catalog, full);
      expect(await listCatalog()).toEqual([
        expect.objectContaining({
          model: STD_MODEL,
          modes: ["generate", "edit"],
          capabilities: expect.objectContaining({
            edit: expect.objectContaining({ enabled: true, maxInputImages: 16 }),
          }),
        }),
      ]);
      calls.length = 0;
      await generate();
      expect(calls[1]!.url).toBe("/v1/native/minimax/v1/images/generations");
      for (const o of catalog.providers[0]!.offers) {
        o.eligible = false;
      }
      expect(await listCatalog()).toEqual([]);
    });
  });

  it.each<readonly [string, (c: Catalog) => void, boolean]>([
    ["stale", (c) => (c.observedAt = "2000-01-01T00:00:00Z"), false],
    ["scope", (c) => (c.scope.authType = "access"), false],
    ["revoked", (c) => c.providers[0]!.offers.forEach((o) => (o.eligible = false)), false],
    ["provider", (c) => (c.providers[0]!.id = "other-minimax"), false],
    ["model", (c) => (c.providers[0]!.models[0]!.upstream = "image-01"), false],
    ["capability", (c) => (c.providers[0]!.models[0]!.capabilities = ["llm.chat"]), false],
    ["reqFmt", (c) => (c.providers[0]!.routes[0]!.requestFormat = "bad.format"), false],
    ["resFmt", (c) => (c.providers[0]!.routes[0]!.responseFormat = "bad.format"), false],
    ["path", (c) => (c.providers[0]!.routes[0]!.path = "/v1/image_generation"), false],
    ["editWithoutOffer", (c) => Object.assign(c, minimaxCatalog([STD], ["generate"])), true],
  ])("denies unqualified %s catalog offer before dispatch", async (_k, mutate, isEdit) => {
    await fixture(async ({ catalog, calls, generate }) => {
      mutate(catalog);
      await expect(generate(isEdit ? { inputImages: [ref()] } : {})).rejects.toThrow(
        /catalog|offer/,
      );
      expect(calls).toHaveLength(1);
    });
  });

  type BadReq = {
    name: string;
    req?: Partial<ImageGenerationRequest>;
    cfg?: (c: OpenClawConfig) => void;
  };
  it.each<BadReq>([
    { name: "missingKey", cfg: (c) => delete c.models!.providers!.clawrouter!.apiKey },
    {
      name: "authMode",
      cfg: (c) =>
        (c.models!.providers!.clawrouter!.request = {
          allowPrivateNetwork: true,
          auth: { mode: "authorization-bearer", token: "x" },
        }),
    },
    {
      name: "headerOverride",
      cfg: (c) => (c.models!.providers!.clawrouter!.headers = { "x-api-key": "x" }),
    },
    { name: "sizeWithResolution", req: { size: "1024x1024", resolution: "2K" } },
    { name: "sizeTooSmall", req: { size: "512x512" } },
    { name: "sizeRatio", req: { size: "3001x1000" } },
    { name: "badAspectRatio", req: { aspectRatio: "4:1" } },
    { name: "over16Refs", req: { inputImages: Array.from({ length: 17 }, () => ref()) } },
    { name: "over4MiBRef", req: { inputImages: [ref(4 * 1024 * 1024)] } },
    { name: "badMimeRef", req: { inputImages: [ref(0, "image/jpeg")] } },
    { name: "over8MiBEdit", req: { inputImages: Array.from({ length: 3 }, () => ref(2_500_000)) } },
    { name: "quality", req: { quality: "high" } },
    { name: "background", req: { background: "transparent" } },
    { name: "providerOptions", req: { providerOptions: { openai: { user: "u" } } } },
    { name: "badCount", req: { count: 11 } },
    { name: "longPrompt", req: { prompt: "a".repeat(32_001) } },
  ])("rejects invalid $name before any network egress", async ({ req, cfg: mutateCfg }) => {
    await fixture(async ({ cfg, calls, direct }) => {
      mutateCfg?.(cfg);
      await expect(direct(req)).rejects.toThrow();
      expect(calls).toHaveLength(0);
    });
  });

  const leak = "secret-upstream-detail";
  it.each<readonly [string, number, unknown]>([
    ["http500", 500, { error: leak }],
    ["baseRespError", 200, { base_resp: { status_code: 1002, status_msg: leak }, data: [] }],
    ["remoteUrl", 200, { data: [{ url: "https://example.invalid/image.png" }] }],
    ["malformedBase64", 200, { data: [{ b64_json: "!!!not-base64!!!" }] }],
    ["nonImageBytes", 200, { data: [{ b64_json: Buffer.from("nope").toString("base64") }] }],
    ["allFailed", 200, { data: [{ error: { code: "content_filter", message: leak } }] }],
  ])("rejects unsafe %s response without leaking raw error bodies", async (_k, status, body) => {
    await fixture(
      async ({ calls, generate }) => {
        const err = await generate().catch((caught: unknown) => caught);
        expect(String(err)).not.toContain(leak);
        expect(String(err)).toMatch(/HTTP 500|API error|remote URL|base64|MIME|no images/i);
        expect(calls).toHaveLength(2);
      },
      (res) => res.writeHead(status).end(JSON.stringify(body)),
    );
  });

  it("rejects redirects without credential egress and aborts cleanly mid-response", async () => {
    let redirected = 0;
    await withServer(
      (_req, res) => {
        redirected += 1;
        res.end(JSON.stringify(h3Payload()));
      },
      async (otherOrigin) => {
        await fixture(
          async ({ calls, generate }) => {
            const err = await generate().catch((caught: unknown) => caught);
            expect(String(err)).not.toContain("synthetic-router");
            expect(String(err)).toMatch(/redirect|fetch/i);
            expect(calls).toHaveLength(2);
            expect(redirected).toBe(0);
          },
          (res) => res.writeHead(307, { location: `${otherOrigin}/target` }).end(),
        );
      },
    );
    const [started, closed] = [createDeferred(), createDeferred()];
    await fixture(
      async ({ calls, generate }) => {
        const controller = new AbortController();
        const pending = generate({ signal: controller.signal });
        const rejected = expect(pending).rejects.toThrow(/abort|cancel/i);
        await Promise.race([started.promise, pending]);
        controller.abort();
        await rejected;
        await closed.promise;
        expect(calls).toHaveLength(2);
      },
      (res) => {
        res.write('{"data":[');
        res.once("close", () => closed.resolve());
        started.resolve();
      },
    );
  });
});
