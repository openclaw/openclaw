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
    const s = m === "edit" ? "edits" : "generations";
    return {
      endpoint: `images_${s}`,
      path: `/v1/images/${s}`,
      methods: ["POST"],
      requestFormat: `minimax.h3_images_${s}`,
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
          } else {
            respond(res);
          }
        })
        .catch((e: unknown) => res.destroy(e instanceof Error ? e : new Error(String(e))));
    },
    async (baseUrl) => {
      const unused = { baseUrl: "https://api.minimax.io/v1", apiKey: "unused", models: [] };
      const cr = {
        baseUrl,
        apiKey: "synthetic-router",
        models: [],
        request: { allowPrivateNetwork: true },
      };
      const cfg: OpenClawConfig = {
        models: { providers: { clawrouter: cr, minimax: unused, "minimax-portal": unused } },
      };
      const auth = () => ({
        apiKey: "synthetic-router",
        discoveryApiKey: "synthetic-router",
        mode: "api_key" as const,
        source: "env" as const,
      });
      const baseReq = { cfg, prompt: "Synthetic blue square", timeoutMs: 10_000 };
      const providers = captured.imageGenerationProviders;
      const deps = {
        getProvider: (id?: string) => providers.find((e) => e.id === id),
        listProviders: () => providers,
        log: { warn() {} },
      };
      await run({
        cfg,
        catalog,
        calls,
        generate: (o = {}) =>
          generateImage(
            {
              ...baseReq,
              modelOverride: `clawrouter/${STD_MODEL}`,
              autoProviderFallback: false,
              ...o,
            },
            deps,
          ),
        direct: (o = {}) =>
          provider.generateImage({ provider: "clawrouter", model: STD_MODEL, ...baseReq, ...o }),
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
      const row = (modes: string[], edit: unknown) => [
        expect.objectContaining({
          model: STD_MODEL,
          modes,
          capabilities: expect.objectContaining({ edit }),
        }),
      ];
      Object.assign(catalog, minimaxCatalog([STD], ["generate"], "manifest"));
      expect(await listCatalog()).toEqual(row(["generate"], { enabled: false }));
      const full = minimaxCatalog([STD], ["generate", "edit"], "native");
      full.providers[0]!.offers.unshift(
        minimaxCatalog([STD], ["generate"], "manifest").providers[0]!.offers[0]!,
      );
      Object.assign(catalog, full);
      expect(await listCatalog()).toEqual(
        row(["generate", "edit"], expect.objectContaining({ enabled: true, maxInputImages: 16 })),
      );
      calls.length = 0;
      await generate();
      expect(calls[1]!.url).toBe("/v1/native/minimax/v1/images/generations");
      catalog.providers[0]!.offers.forEach((o) => (o.eligible = false));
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

  it.each<readonly [string, Partial<ImageGenerationRequest> | ((c: OpenClawConfig) => void)]>([
    ["missingKey", (c) => delete c.models!.providers!.clawrouter!.apiKey],
    [
      "authMode",
      (c) =>
        void (c.models!.providers!.clawrouter!.request = {
          allowPrivateNetwork: true,
          auth: { mode: "authorization-bearer", token: "x" },
        }),
    ],
    [
      "headerOverride",
      (c) => void (c.models!.providers!.clawrouter!.headers = { "x-api-key": "x" }),
    ],
    ["sizeWithResolution", { size: "1024x1024", resolution: "2K" }],
    ["sizeTooSmall", { size: "512x512" }],
    ["sizeRatio", { size: "3001x1000" }],
    ["badAspectRatio", { aspectRatio: "4:1" }],
    ["over16Refs", { inputImages: Array.from({ length: 17 }, () => ref()) }],
    ["over4MiBRef", { inputImages: [ref(4 * 1024 * 1024)] }],
    ["badMimeRef", { inputImages: [ref(0, "image/jpeg")] }],
    ["over8MiBEdit", { inputImages: Array.from({ length: 3 }, () => ref(2_500_000)) }],
    ["quality", { quality: "high" }],
    ["background", { background: "transparent" }],
    ["providerOptions", { providerOptions: { openai: { user: "u" } } }],
    ["badCount", { count: 11 }],
    ["longPrompt", { prompt: "a".repeat(32_001) }],
  ])("rejects invalid %s before any network egress", async (_name, caseInput) => {
    await fixture(async ({ cfg, calls, direct }) => {
      if (typeof caseInput === "function") {
        caseInput(cfg);
      }
      await expect(
        direct(typeof caseInput === "function" ? undefined : caseInput),
      ).rejects.toThrow();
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
      async (otherOrigin) =>
        fixture(
          async ({ calls, generate }) => {
            const err = String(await generate().catch((c: unknown) => c));
            expect(err).not.toContain("synthetic-router");
            expect(err).toMatch(/redirect|fetch/i);
            expect([calls.length, redirected]).toEqual([2, 0]);
          },
          (res) => res.writeHead(307, { location: `${otherOrigin}/target` }).end(),
        ),
    );
    const [started, closed] = [createDeferred(), createDeferred()];
    await fixture(
      async ({ calls, generate }) => {
        const controller = new AbortController();
        const pending = generate({ signal: controller.signal });
        const rejected = expect(pending).rejects.toThrow(/abort|cancel/i);
        await Promise.race([started.promise, pending]);
        controller.abort();
        await Promise.all([rejected, closed.promise]);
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
