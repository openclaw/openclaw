import "../../test-utils/prepare-compiled-subprocesses.js";
import { createServer } from "node:http";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import {
  readRequestText,
  respondJson,
} from "../../../test/helpers/gateway-integration-fixtures.js";
import { completionConfig } from "../../agents/simple-completion.test-support.js";
import { defaultRuntime } from "../../runtime.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../../test-utils/port-claims.js";
import { registerCapabilityCli } from "../capability-cli.js";

it("uses the agent's configured and explicitly requested ClawRouter embeddings without chat catalog rows", async () => {
  const embeddingModel = "openai/text-embedding-3-large";
  const configuredModel = "openai/text-embedding-3-small";
  const inputs = ["hello", "world"];
  const data = [
    { index: 1, embedding: [0, 1, 0] },
    { index: 0, embedding: [1, 0, 0] },
  ];
  const failures = [
    ["openai/forbidden", 403, "model_not_allowed"],
    ["openai/unknown", 404, "model_not_found"],
  ] as const;
  const requests: Array<{ url?: string; authorization?: string; body: unknown }> = [];
  const fixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        void readRequestText(request)
          .then((text) => {
            const body: { model: string; input: string[] } = JSON.parse(text);
            requests.push({ url: request.url, authorization: request.headers.authorization, body });
            if (request.url !== "/v1/embeddings") {
              response.writeHead(404).end();
              return;
            }
            const failure = failures.find(([model]) => model === body.model);
            const status = failure?.[1] ?? 200;
            respondJson(response, failure ? { error: { message: failure[2] } } : { data }, status);
          })
          .catch((error: unknown) =>
            response.destroy(error instanceof Error ? error : new Error(String(error))),
          );
      }),
  });
  try {
    await withOpenClawTestState({ label: "clawrouter-embedding-cli" }, async (state) => {
      await state.writeConfig(
        completionConfig(
          "clawrouter",
          {
            api: "openai-completions",
            baseUrl: `http://127.0.0.1:${fixture.claim.port}/v1`,
            apiKey: { source: "env", provider: "default", id: "CLAWROUTER_API_KEY" },
            models: [],
          },
          {
            agents: {
              entries: {
                main: { memory: { search: { provider: "clawrouter", model: configuredModel } } },
              },
            },
            plugins: { enabled: false },
          },
        ),
      );
      vi.stubEnv("CLAWROUTER_API_KEY", "synthetic-router-key");
      const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      const errors = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
        throw new Error(`exit ${code}`);
      });
      const run = async (options: { model?: string; provider?: string } = {}) => {
        const argv = "infer embedding create --agent main --json".split(" ");
        if (options.model) {
          argv.push("--model", `clawrouter/${options.model}`);
        }
        if (options.provider) {
          argv.push("--provider", options.provider);
        }
        argv.push(...inputs.flatMap((text) => ["--text", text]));
        const program = new Command();
        await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
        await program.parseAsync(argv, { from: "user" });
      };
      await run();
      expect(output).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ok: true,
          provider: "openai-compatible",
          model: configuredModel,
          outputs: [
            { text: "hello", embedding: [1, 0, 0], dimensions: 3 },
            { text: "world", embedding: [0, 1, 0], dimensions: 3 },
          ],
        }),
        2,
      );
      await run({ provider: "clawrouter" });
      expect(output).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ok: true,
          provider: "openai-compatible",
          model: configuredModel,
        }),
        2,
      );
      for (const [model, status, message] of failures) {
        await expect(run({ model })).rejects.toThrow("exit 1");
        expect(errors.mock.calls.at(-1)?.[0]).toContain(`HTTP ${status}`);
        expect(errors.mock.calls.at(-1)?.[0]).toContain(message);
      }
      await run({ model: embeddingModel });
      expect(output).toHaveBeenCalledTimes(3);
      expect(requests).toEqual(
        [configuredModel, configuredModel, ...failures.map(([model]) => model), embeddingModel].map(
          (model) => ({
            url: "/v1/embeddings",
            authorization: "Bearer synthetic-router-key",
            body: { model, input: inputs },
          }),
        ),
      );
    });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fixture.listener.closeAllConnections();
    try {
      await fixture.releaseListener();
    } finally {
      await fixture.claim.release();
    }
  }
});

it("keeps provider-only embeddings on the agent endpoint without inherited default memory credentials", async () => {
  type RecordedRequest = {
    url?: string;
    authorization?: string;
    globalHeader?: string | string[];
    providerHeader?: string | string[];
    model?: string;
    dimensions?: number;
  };
  const globalRequests: RecordedRequest[] = [];
  const agentRequests: RecordedRequest[] = [];
  const createRecorder = (target: RecordedRequest[]) =>
    createServer((request, response) => {
      void readRequestText(request)
        .then((text) => {
          const body = JSON.parse(text) as { model?: string; dimensions?: number };
          target.push({
            url: request.url,
            authorization: request.headers.authorization,
            globalHeader: request.headers["x-global-route"],
            providerHeader: request.headers["x-provider-route"],
            model: body.model,
            dimensions: body.dimensions,
          });
          if (request.url !== "/v1/embeddings") {
            response.writeHead(404).end();
            return;
          }
          respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
        })
        .catch((error: unknown) =>
          response.destroy(error instanceof Error ? error : new Error(String(error))),
        );
    });
  const defaultFixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () => createRecorder(globalRequests),
  });
  try {
    const agentFixture = await reserveTestPortListener({
      offsets: [0],
      createListener: () => createRecorder(agentRequests),
    });
    try {
      const defaultBaseUrl = `http://127.0.0.1:${defaultFixture.claim.port}/v1`;
      const agentBaseUrl = `http://127.0.0.1:${agentFixture.claim.port}/v1`;
      await withOpenClawTestState({ label: "embedding-endpoint-boundary" }, async (state) => {
        await state.writeConfig(
          completionConfig(
            "embedding",
            {
              api: "openai-completions",
              baseUrl: agentBaseUrl,
              apiKey: "synthetic-provider-key",
              headers: { "x-provider-route": "provider" },
              models: [],
            },
            {
              memory: {
                search: {
                  enabled: true,
                  provider: "embedding",
                  model: "bge-m3",
                  outputDimensionality: 4,
                  remote: {
                    baseUrl: defaultBaseUrl,
                    apiKey: "synthetic-default-key",
                    headers: { "x-global-route": "default" },
                  },
                },
              },
              agents: {
                entries: {
                  main: {
                    memory: {
                      search: {
                        provider: "embedding",
                        remote: {
                          baseUrl: agentBaseUrl,
                        },
                      },
                    },
                  },
                },
              },
              plugins: { enabled: false },
            },
          ),
        );
        const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
          throw new Error(`exit ${code}`);
        });
        const argv =
          "infer embedding create --agent main --provider embedding --text hello --json".split(" ");
        const program = new Command();
        await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
        await program.parseAsync(argv, { from: "user" });
        expect(output).toHaveBeenLastCalledWith(
          expect.objectContaining({
            ok: true,
            provider: "openai-compatible",
            model: "bge-m3",
            outputs: [{ text: "hello", embedding: [1, 0, 0, 0], dimensions: 4 }],
          }),
          2,
        );
        expect(globalRequests).toEqual([]);
        expect(agentRequests).toEqual([
          {
            url: "/v1/embeddings",
            authorization: "Bearer synthetic-provider-key",
            globalHeader: undefined,
            providerHeader: "provider",
            model: "bge-m3",
            dimensions: 4,
          },
        ]);
      });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      agentFixture.listener.closeAllConnections();
      try {
        await agentFixture.releaseListener();
      } finally {
        await agentFixture.claim.release();
      }
    }
  } finally {
    defaultFixture.listener.closeAllConnections();
    try {
      await defaultFixture.releaseListener();
    } finally {
      await defaultFixture.claim.release();
    }
  }
});

it("does not borrow memory credentials when case-distinct provider entries disagree", async () => {
  const exactRequests: unknown[] = [];
  const otherRequests: unknown[] = [];
  const createRecorder = (target: unknown[]) =>
    createServer((request, response) => {
      void readRequestText(request)
        .then((text) => {
          target.push({ url: request.url, body: JSON.parse(text) });
          respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
        })
        .catch((error: unknown) =>
          response.destroy(error instanceof Error ? error : new Error(String(error))),
        );
    });
  const exactFixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () => createRecorder(exactRequests),
  });
  try {
    const otherFixture = await reserveTestPortListener({
      offsets: [0],
      createListener: () => createRecorder(otherRequests),
    });
    try {
      const exactBaseUrl = `http://127.0.0.1:${exactFixture.claim.port}/v1`;
      const otherBaseUrl = `http://127.0.0.1:${otherFixture.claim.port}/v1`;
      await withOpenClawTestState({ label: "embedding-case-distinct-provider" }, async (state) => {
        await state.writeConfig({
          agents: { ownership: "explicit", entries: { main: {} } },
          memory: {
            search: {
              enabled: true,
              provider: "Embedding",
              model: "bge-m3",
              remote: {
                baseUrl: otherBaseUrl,
                apiKey: "synthetic-other-memory-key",
              },
            },
          },
          models: {
            providers: {
              embedding: {
                api: "openai-completions",
                baseUrl: exactBaseUrl,
                apiKey: "synthetic-exact-key",
                models: [],
              },
              Embedding: {
                api: "openai-completions",
                baseUrl: otherBaseUrl,
                apiKey: "synthetic-other-key",
                models: [],
              },
            },
          },
          plugins: { enabled: false },
        });
        const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
        const errors = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
          throw new Error(`exit ${code}`);
        });
        const argv =
          "infer embedding create --agent main --provider embedding --text hello --json".split(" ");
        const program = new Command();
        await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
        await expect(program.parseAsync(argv, { from: "user" })).rejects.toThrow("exit 1");
        expect(errors.mock.calls.at(-1)?.[0]).toContain(
          "openai-compatible embeddings: missing model",
        );
        expect(output).not.toHaveBeenCalled();
        expect(exactRequests).toEqual([]);
        expect(otherRequests).toEqual([]);
      });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      otherFixture.listener.closeAllConnections();
      try {
        await otherFixture.releaseListener();
      } finally {
        await otherFixture.claim.release();
      }
    }
  } finally {
    exactFixture.listener.closeAllConnections();
    try {
      await exactFixture.releaseListener();
    } finally {
      await exactFixture.claim.release();
    }
  }
});

it.each([
  { savedModel: "Embedding/bge-m3", expectedModel: "bge-m3" },
  { savedModel: "Embedding/embedding/bge-m3", expectedModel: "embedding/bge-m3" },
])(
  "uses the saved route spelling for a qualified saved model ($savedModel)",
  async ({ savedModel, expectedModel }) => {
    const requests: Array<{ url?: string; authorization?: string; body: unknown }> = [];
    const fixture = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, response) => {
          void readRequestText(request)
            .then((text) => {
              requests.push({
                url: request.url,
                authorization: request.headers.authorization,
                body: JSON.parse(text),
              });
              respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
            })
            .catch((error: unknown) =>
              response.destroy(error instanceof Error ? error : new Error(String(error))),
            );
        }),
    });
    try {
      const baseUrl = `http://127.0.0.1:${fixture.claim.port}/v1`;
      await withOpenClawTestState({ label: "embedding-qualified-saved-model" }, async (state) => {
        await state.writeConfig({
          agents: {
            ownership: "explicit",
            entries: {
              main: {
                memory: {
                  search: {
                    provider: "Embedding",
                    model: savedModel,
                    outputDimensionality: 4,
                  },
                },
              },
            },
          },
          models: {
            providers: {
              embedding: {
                api: "openai-completions",
                baseUrl,
                apiKey: "synthetic-provider-key",
                models: [],
              },
            },
          },
          plugins: { enabled: false },
        });
        const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
          throw new Error(`exit ${code}`);
        });
        const argv =
          "infer embedding create --agent main --provider embedding --text hello --json".split(" ");
        const program = new Command();
        await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
        await program.parseAsync(argv, { from: "user" });
        expect(output).toHaveBeenLastCalledWith(
          expect.objectContaining({
            ok: true,
            provider: "openai-compatible",
            model: expectedModel,
            outputs: [{ text: "hello", embedding: [1, 0, 0, 0], dimensions: 4 }],
          }),
          2,
        );
        expect(requests).toEqual([
          {
            url: "/v1/embeddings",
            authorization: "Bearer synthetic-provider-key",
            body: { model: expectedModel, input: ["hello"], dimensions: 4 },
          },
        ]);
      });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      fixture.listener.closeAllConnections();
      try {
        await fixture.releaseListener();
      } finally {
        await fixture.claim.release();
      }
    }
  },
);

it("retains the agent's inherited shared router for provider-only embeddings", async () => {
  type RecordedRequest = {
    url?: string;
    authorization?: string;
    routerHeader?: string | string[];
    providerHeader?: string | string[];
  };
  const routerRequests: RecordedRequest[] = [];
  const boxRequests: RecordedRequest[] = [];
  const createRecorder = (target: RecordedRequest[]) =>
    createServer((request, response) => {
      void readRequestText(request)
        .then(() => {
          target.push({
            url: request.url,
            authorization: request.headers.authorization,
            routerHeader: request.headers["x-router-route"],
            providerHeader: request.headers["x-provider-route"],
          });
          respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
        })
        .catch((error: unknown) =>
          response.destroy(error instanceof Error ? error : new Error(String(error))),
        );
    });
  const routerFixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () => createRecorder(routerRequests),
  });
  try {
    const boxFixture = await reserveTestPortListener({
      offsets: [0],
      createListener: () => createRecorder(boxRequests),
    });
    try {
      const routerBaseUrl = `http://127.0.0.1:${routerFixture.claim.port}/v1`;
      const boxBaseUrl = `http://127.0.0.1:${boxFixture.claim.port}/v1`;
      await withOpenClawTestState({ label: "embedding-shared-router" }, async (state) => {
        await state.writeConfig({
          agents: {
            ownership: "explicit",
            entries: {
              main: {
                memory: {
                  search: {
                    provider: "box",
                    model: "box-owned-model",
                  },
                },
              },
            },
          },
          memory: {
            search: {
              enabled: true,
              provider: "openai",
              model: "shared-model",
              remote: {
                baseUrl: routerBaseUrl,
                apiKey: "synthetic-router-key",
                headers: { "x-router-route": "router" },
              },
            },
          },
          models: {
            providers: {
              box: {
                api: "openai-completions",
                baseUrl: boxBaseUrl,
                apiKey: "synthetic-box-key",
                headers: { "x-provider-route": "box" },
                models: [],
              },
            },
          },
          plugins: { enabled: false },
        });
        const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
          throw new Error(`exit ${code}`);
        });
        const argv = "infer embedding create --agent main --provider box --text hello --json".split(
          " ",
        );
        const program = new Command();
        await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
        await program.parseAsync(argv, { from: "user" });
        expect(output).toHaveBeenLastCalledWith(
          expect.objectContaining({
            ok: true,
            provider: "openai-compatible",
            model: "box-owned-model",
            outputs: [{ text: "hello", embedding: [1, 0, 0, 0], dimensions: 4 }],
          }),
          2,
        );
        expect(routerRequests).toEqual([
          {
            url: "/v1/embeddings",
            authorization: "Bearer synthetic-router-key",
            routerHeader: "router",
            providerHeader: undefined,
          },
        ]);
        expect(boxRequests).toEqual([]);
      });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      boxFixture.listener.closeAllConnections();
      try {
        await boxFixture.releaseListener();
      } finally {
        await boxFixture.claim.release();
      }
    }
  } finally {
    routerFixture.listener.closeAllConnections();
    try {
      await routerFixture.releaseListener();
    } finally {
      await routerFixture.claim.release();
    }
  }
});

it("withholds router-bound agent credentials when provider-only embeddings target a separate provider", async () => {
  type RecordedRequest = {
    url?: string;
    authorization?: string;
    routerHeader?: string | string[];
    providerHeader?: string | string[];
  };
  const routerRequests: RecordedRequest[] = [];
  const boxRequests: RecordedRequest[] = [];
  const createRecorder = (target: RecordedRequest[]) =>
    createServer((request, response) => {
      void readRequestText(request)
        .then(() => {
          target.push({
            url: request.url,
            authorization: request.headers.authorization,
            routerHeader: request.headers["x-router-route"],
            providerHeader: request.headers["x-provider-route"],
          });
          respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
        })
        .catch((error: unknown) =>
          response.destroy(error instanceof Error ? error : new Error(String(error))),
        );
    });
  const routerFixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () => createRecorder(routerRequests),
  });
  try {
    const boxFixture = await reserveTestPortListener({
      offsets: [0],
      createListener: () => createRecorder(boxRequests),
    });
    try {
      const routerBaseUrl = `http://127.0.0.1:${routerFixture.claim.port}/v1`;
      const boxBaseUrl = `http://127.0.0.1:${boxFixture.claim.port}/v1`;
      await withOpenClawTestState({ label: "embedding-router-boundary" }, async (state) => {
        await state.writeConfig({
          agents: {
            ownership: "explicit",
            entries: {
              main: {
                memory: {
                  search: {
                    provider: "box",
                    model: "box-owned-model",
                    outputDimensionality: 4,
                    remote: {
                      apiKey: "synthetic-agent-router-key",
                      headers: { "x-router-route": "agent-router" },
                    },
                  },
                },
              },
            },
          },
          memory: {
            search: {
              enabled: true,
              provider: "router",
              model: "router-model",
              remote: {
                baseUrl: routerBaseUrl,
                apiKey: "synthetic-router-key",
                headers: { "x-router-route": "router" },
              },
            },
          },
          models: {
            providers: {
              router: {
                api: "openai-completions",
                baseUrl: routerBaseUrl,
                models: [],
              },
              box: {
                api: "openai-completions",
                baseUrl: boxBaseUrl,
                apiKey: "synthetic-box-key",
                headers: { "x-provider-route": "box" },
                models: [],
              },
            },
          },
          plugins: { enabled: false },
        });
        const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
          throw new Error(`exit ${code}`);
        });
        const argv = "infer embedding create --agent main --provider box --text hello --json".split(
          " ",
        );
        const program = new Command();
        await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
        await program.parseAsync(argv, { from: "user" });
        expect(output).toHaveBeenLastCalledWith(
          expect.objectContaining({
            ok: true,
            provider: "openai-compatible",
            model: "box-owned-model",
            outputs: [{ text: "hello", embedding: [1, 0, 0, 0], dimensions: 4 }],
          }),
          2,
        );
        expect(routerRequests).toEqual([]);
        expect(boxRequests).toEqual([
          {
            url: "/v1/embeddings",
            authorization: "Bearer synthetic-box-key",
            routerHeader: undefined,
            providerHeader: "box",
          },
        ]);
      });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      boxFixture.listener.closeAllConnections();
      try {
        await boxFixture.releaseListener();
      } finally {
        await boxFixture.claim.release();
      }
    }
  } finally {
    routerFixture.listener.closeAllConnections();
    try {
      await routerFixture.releaseListener();
    } finally {
      await routerFixture.claim.release();
    }
  }
});

it("uses the explicit core provider id with a case-variant saved memory provider", async () => {
  const requests: Array<{
    url?: string;
    authorization?: string;
    memoryOwner?: string | string[];
    body: unknown;
  }> = [];
  const fixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        void readRequestText(request)
          .then((text) => {
            requests.push({
              url: request.url,
              authorization: request.headers.authorization,
              memoryOwner: request.headers["x-memory-owner"],
              body: JSON.parse(text),
            });
            respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
          })
          .catch((error: unknown) =>
            response.destroy(error instanceof Error ? error : new Error(String(error))),
          );
      }),
  });
  try {
    const baseUrl = `http://127.0.0.1:${fixture.claim.port}/v1`;
    await withOpenClawTestState(
      { label: "embedding-core-case-variant-provider" },
      async (state) => {
        await state.writeConfig({
          memory: {
            search: {
              provider: "OpenAI-Compatible",
              model: "OpenAI-Compatible/bge-m3",
              outputDimensionality: 4,
              remote: {
                baseUrl,
                apiKey: "synthetic-memory-key",
                headers: { "x-memory-owner": "main" },
              },
            },
          },
          agents: { ownership: "explicit", entries: { main: {} } },
          models: {
            providers: {
              "OpenAI-Compatible": {
                api: "openai-completions",
                baseUrl,
                models: [],
              },
            },
          },
          plugins: { enabled: false },
        });
        const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
          throw new Error(`exit ${code}`);
        });
        const argv =
          "infer embedding create --agent main --provider openai-compatible --text hello --json".split(
            " ",
          );
        const program = new Command();
        await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
        await program.parseAsync(argv, { from: "user" });
        expect(output).toHaveBeenLastCalledWith(
          expect.objectContaining({
            ok: true,
            provider: "openai-compatible",
            model: "bge-m3",
            outputs: [{ text: "hello", embedding: [1, 0, 0, 0], dimensions: 4 }],
          }),
          2,
        );
        expect(requests).toEqual([
          {
            url: "/v1/embeddings",
            authorization: "Bearer synthetic-memory-key",
            memoryOwner: "main",
            body: { model: "bge-m3", input: ["hello"], dimensions: 4 },
          },
        ]);
      },
    );
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fixture.listener.closeAllConnections();
    try {
      await fixture.releaseListener();
    } finally {
      await fixture.claim.release();
    }
  }
});

it("keeps a mixed-case saved wire model when dispatching a case-variant explicit core provider id", async () => {
  const requests: Array<{
    url?: string;
    authorization?: string;
    memoryOwner?: string | string[];
    body: unknown;
  }> = [];
  const fixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        void readRequestText(request)
          .then((text) => {
            requests.push({
              url: request.url,
              authorization: request.headers.authorization,
              memoryOwner: request.headers["x-memory-owner"],
              body: JSON.parse(text),
            });
            respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
          })
          .catch((error: unknown) =>
            response.destroy(error instanceof Error ? error : new Error(String(error))),
          );
      }),
  });
  try {
    const baseUrl = `http://127.0.0.1:${fixture.claim.port}/v1`;
    await withOpenClawTestState(
      { label: "embedding-canonical-core-case-variant-flag" },
      async (state) => {
        await state.writeConfig({
          memory: {
            search: {
              provider: "openai-compatible",
              model: "OpenAI-Compatible/bge-m3",
              outputDimensionality: 4,
              remote: {
                baseUrl,
                apiKey: "synthetic-memory-key",
                headers: { "x-memory-owner": "main" },
              },
            },
          },
          agents: { ownership: "explicit", entries: { main: {} } },
          models: {
            providers: {
              "openai-compatible": {
                api: "openai-completions",
                baseUrl,
                models: [],
              },
            },
          },
          plugins: { enabled: false },
        });
        const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
          throw new Error(`exit ${code}`);
        });
        const argv =
          "infer embedding create --agent main --provider OpenAI-Compatible --text hello --json".split(
            " ",
          );
        const program = new Command();
        await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
        await program.parseAsync(argv, { from: "user" });
        expect(output).toHaveBeenLastCalledWith(
          expect.objectContaining({
            ok: true,
            provider: "openai-compatible",
            model: "OpenAI-Compatible/bge-m3",
            outputs: [{ text: "hello", embedding: [1, 0, 0, 0], dimensions: 4 }],
          }),
          2,
        );
        expect(requests).toEqual([
          {
            url: "/v1/embeddings",
            authorization: "Bearer synthetic-memory-key",
            memoryOwner: "main",
            body: { model: "OpenAI-Compatible/bge-m3", input: ["hello"], dimensions: 4 },
          },
        ]);
      },
    );
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fixture.listener.closeAllConnections();
    try {
      await fixture.releaseListener();
    } finally {
      await fixture.claim.release();
    }
  }
});

it("routes an explicit case-variant provider to its exact configured entry", async () => {
  type RecordedRequest = {
    url?: string;
    authorization?: string;
    body?: { model?: string; dimensions?: number };
  };
  const upperRequests: RecordedRequest[] = [];
  const lowerRequests: RecordedRequest[] = [];
  const createRecorder = (target: RecordedRequest[]) =>
    createServer((request, response) => {
      void readRequestText(request)
        .then((text) => {
          target.push({
            url: request.url,
            authorization: request.headers.authorization,
            body: JSON.parse(text) as { model?: string; dimensions?: number },
          });
          if (request.url !== "/v1/embeddings") {
            response.writeHead(404).end();
            return;
          }
          respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
        })
        .catch((error: unknown) =>
          response.destroy(error instanceof Error ? error : new Error(String(error))),
        );
    });
  const upperFixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () => createRecorder(upperRequests),
  });
  try {
    const lowerFixture = await reserveTestPortListener({
      offsets: [0],
      createListener: () => createRecorder(lowerRequests),
    });
    try {
      const upperBaseUrl = `http://127.0.0.1:${upperFixture.claim.port}/v1`;
      const lowerBaseUrl = `http://127.0.0.1:${lowerFixture.claim.port}/v1`;
      await withOpenClawTestState(
        { label: "embedding-exact-case-variant-provider" },
        async (state) => {
          await state.writeConfig({
            memory: {
              search: {
                provider: "OpenAI-Compatible",
                model: "OpenAI-Compatible/bge-m3",
                outputDimensionality: 4,
              },
            },
            agents: { ownership: "explicit", entries: { main: {} } },
            models: {
              providers: {
                "OpenAI-Compatible": {
                  api: "openai-completions",
                  baseUrl: upperBaseUrl,
                  apiKey: "synthetic-upper-key",
                  models: [],
                },
                "openai-compatible": {
                  api: "openai-completions",
                  baseUrl: lowerBaseUrl,
                  apiKey: "synthetic-lower-key",
                  models: [],
                },
              },
            },
            plugins: { enabled: false },
          });
          const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
          vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
          vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
            throw new Error(`exit ${code}`);
          });
          for (const argv of [
            "infer embedding create --agent main --provider OpenAI-Compatible --text hello --json",
            "infer embedding create --agent main --provider OpenAI-Compatible --model OpenAI-Compatible/bge-m3 --text hello --json",
          ]) {
            const args = argv.split(" ");
            const program = new Command();
            await registerCapabilityCli(program, ["node", "openclaw", ...args]);
            await program.parseAsync(args, { from: "user" });
            expect(output).toHaveBeenLastCalledWith(
              expect.objectContaining({
                ok: true,
                provider: "openai-compatible",
                model: "bge-m3",
                outputs: [{ text: "hello", embedding: [1, 0, 0, 0], dimensions: 4 }],
              }),
              2,
            );
          }
          expect(lowerRequests).toEqual([]);
          expect(upperRequests).toEqual([
            {
              url: "/v1/embeddings",
              authorization: "Bearer synthetic-upper-key",
              body: { model: "bge-m3", input: ["hello"], dimensions: 4 },
            },
            {
              url: "/v1/embeddings",
              authorization: "Bearer synthetic-upper-key",
              body: { model: "bge-m3", input: ["hello"] },
            },
          ]);
        },
      );
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      lowerFixture.listener.closeAllConnections();
      try {
        await lowerFixture.releaseListener();
      } finally {
        await lowerFixture.claim.release();
      }
    }
  } finally {
    upperFixture.listener.closeAllConnections();
    try {
      await upperFixture.releaseListener();
    } finally {
      await upperFixture.claim.release();
    }
  }
});

it("rejects conflicting exact embedding selectors before any receiver receives input", async () => {
  type RecordedRequest = {
    url?: string;
    authorization?: string;
    body?: { model?: string; input?: string[]; dimensions?: number };
  };
  const upperRequests: RecordedRequest[] = [];
  const lowerRequests: RecordedRequest[] = [];
  const createRecorder = (target: RecordedRequest[]) =>
    createServer((request, response) => {
      void readRequestText(request)
        .then((text) => {
          target.push({
            url: request.url,
            authorization: request.headers.authorization,
            body: JSON.parse(text) as RecordedRequest["body"],
          });
          if (request.url !== "/v1/embeddings") {
            response.writeHead(404).end();
            return;
          }
          respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
        })
        .catch((error: unknown) =>
          response.destroy(error instanceof Error ? error : new Error(String(error))),
        );
    });
  const upperFixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () => createRecorder(upperRequests),
  });
  try {
    const lowerFixture = await reserveTestPortListener({
      offsets: [0],
      createListener: () => createRecorder(lowerRequests),
    });
    try {
      const upperBaseUrl = `http://127.0.0.1:${upperFixture.claim.port}/v1`;
      const lowerBaseUrl = `http://127.0.0.1:${lowerFixture.claim.port}/v1`;
      await withOpenClawTestState(
        { label: "embedding-conflicting-exact-routes" },
        async (state) => {
          await state.writeConfig({
            agents: { ownership: "explicit", entries: { main: {} } },
            models: {
              providers: {
                "OpenAI-Compatible": {
                  api: "openai-completions",
                  baseUrl: upperBaseUrl,
                  apiKey: "synthetic-upper-key",
                  models: [],
                },
                "openai-compatible": {
                  api: "openai-completions",
                  baseUrl: lowerBaseUrl,
                  apiKey: "synthetic-lower-key",
                  models: [],
                },
              },
            },
            plugins: { enabled: false },
          });
          const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
          const errors = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
          vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
            throw new Error(`exit ${code}`);
          });
          const run = async (argv: string) => {
            const args = argv.split(" ");
            const program = new Command();
            await registerCapabilityCli(program, ["node", "openclaw", ...args]);
            await program.parseAsync(args, { from: "user" });
          };
          await expect(
            run(
              "infer embedding create --agent main --provider OpenAI-Compatible --model openai-compatible/bge-m3 --text hello --json",
            ),
          ).rejects.toThrow(
            'Embedding --provider "OpenAI-Compatible" must match the provider "openai-compatible" in --model.',
          );
          expect(errors).not.toHaveBeenCalled();
          expect(upperRequests).toEqual([]);
          expect(lowerRequests).toEqual([]);

          await run(
            "infer embedding create --agent main --provider OpenAI-Compatible --model OpenAI-Compatible/bge-m3 --text hello --json",
          );
          expect(output).toHaveBeenLastCalledWith(
            expect.objectContaining({
              ok: true,
              provider: "openai-compatible",
              model: "bge-m3",
            }),
            2,
          );
          expect(lowerRequests).toEqual([]);
          expect(upperRequests).toEqual([
            {
              url: "/v1/embeddings",
              authorization: "Bearer synthetic-upper-key",
              body: { model: "bge-m3", input: ["hello"] },
            },
          ]);
        },
      );
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      lowerFixture.listener.closeAllConnections();
      try {
        await lowerFixture.releaseListener();
      } finally {
        await lowerFixture.claim.release();
      }
    }
  } finally {
    upperFixture.listener.closeAllConnections();
    try {
      await upperFixture.releaseListener();
    } finally {
      await upperFixture.claim.release();
    }
  }
});

it("accepts different selector spellings that resolve to the same configured entry", async () => {
  const requests: Array<{ url?: string; authorization?: string; body?: unknown }> = [];
  const fixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        void readRequestText(request)
          .then((text) => {
            requests.push({
              url: request.url,
              authorization: request.headers.authorization,
              body: JSON.parse(text),
            });
            respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
          })
          .catch((error: unknown) =>
            response.destroy(error instanceof Error ? error : new Error(String(error))),
          );
      }),
  });
  try {
    await withOpenClawTestState(
      { label: "embedding-same-entry-spelling-variants" },
      async (state) => {
        await state.writeConfig({
          agents: { ownership: "explicit", entries: { main: {} } },
          models: {
            providers: {
              "OpenAI-Compatible": {
                api: "openai-completions",
                baseUrl: `http://127.0.0.1:${fixture.claim.port}/v1`,
                apiKey: "synthetic-upper-key",
                models: [],
              },
            },
          },
          plugins: { enabled: false },
        });
        const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
          throw new Error(`exit ${code}`);
        });
        const argv =
          "infer embedding create --agent main --provider OpenAI-Compatible --model openai-compatible/bge-m3 --text hello --json".split(
            " ",
          );
        const program = new Command();
        await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
        await program.parseAsync(argv, { from: "user" });
        expect(output).toHaveBeenLastCalledWith(
          expect.objectContaining({
            ok: true,
            provider: "openai-compatible",
            model: "bge-m3",
          }),
          2,
        );
        expect(requests).toEqual([
          {
            url: "/v1/embeddings",
            authorization: "Bearer synthetic-upper-key",
            body: { model: "bge-m3", input: ["hello"] },
          },
        ]);
      },
    );
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fixture.listener.closeAllConnections();
    try {
      await fixture.releaseListener();
    } finally {
      await fixture.claim.release();
    }
  }
});

it("routes a mixed-case selector to the configured entry that validation accepted", async () => {
  const requests: Array<{ url?: string; authorization?: string; body?: unknown }> = [];
  const fixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        void readRequestText(request)
          .then((text) => {
            requests.push({
              url: request.url,
              authorization: request.headers.authorization,
              body: JSON.parse(text),
            });
            respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
          })
          .catch((error: unknown) =>
            response.destroy(error instanceof Error ? error : new Error(String(error))),
          );
      }),
  });
  try {
    const baseUrl = `http://127.0.0.1:${fixture.claim.port}`;
    await withOpenClawTestState({ label: "embedding-mixed-selector-entry" }, async (state) => {
      await state.writeConfig({
        agents: { ownership: "explicit", entries: { main: {} } },
        models: {
          providers: {
            "OpenAI-Compatible": {
              api: "openai-completions",
              baseUrl: `${baseUrl}/upper/v1`,
              apiKey: "synthetic-upper-key",
              models: [],
            },
            "openai-compatible": {
              api: "openai-completions",
              baseUrl: `${baseUrl}/lower/v1`,
              apiKey: "synthetic-lower-key",
              models: [],
            },
          },
        },
        plugins: { enabled: false },
      });
      const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      const errors = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
        throw new Error(`exit ${code}`);
      });
      const argv =
        "infer embedding create --agent main --provider OpenAI-compatible --model OpenAI-Compatible/bge-m3 --text hello --json".split(
          " ",
        );
      const program = new Command();
      await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
      await program.parseAsync(argv, { from: "user" });
      expect(errors).not.toHaveBeenCalled();
      expect(output).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ok: true,
          provider: "openai-compatible",
          model: "bge-m3",
        }),
        2,
      );
      expect(requests).toEqual([
        {
          url: "/upper/v1/embeddings",
          authorization: "Bearer synthetic-upper-key",
          body: { model: "bge-m3", input: ["hello"] },
        },
      ]);
    });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fixture.listener.closeAllConnections();
    try {
      await fixture.releaseListener();
    } finally {
      await fixture.claim.release();
    }
  }
});

it("keeps an unavailable exact embedding route off a case-variant configured receiver", async () => {
  const requests: Array<{ url?: string; authorization?: string }> = [];
  const fixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        requests.push({ url: request.url, authorization: request.headers.authorization });
        respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
      }),
  });
  try {
    await withOpenClawTestState({ label: "embedding-unavailable-exact-route" }, async (state) => {
      await state.writeConfig({
        agents: { ownership: "explicit", entries: { main: {} } },
        models: {
          providers: {
            "OpenAI-Compatible": {
              api: "anthropic-messages",
              baseUrl: "http://127.0.0.1:1/v1",
              apiKey: "synthetic-upper-key",
              models: [],
            },
            "openai-compatible": {
              api: "openai-completions",
              baseUrl: `http://127.0.0.1:${fixture.claim.port}/v1`,
              apiKey: "synthetic-lower-key",
              models: [],
            },
          },
        },
        plugins: { enabled: false },
      });
      const errors = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
        throw new Error(`exit ${code}`);
      });
      const argv =
        "infer embedding create --agent main --provider OpenAI-Compatible --model OpenAI-Compatible/bge-m3 --text hello --json".split(
          " ",
        );
      const program = new Command();
      await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
      await expect(program.parseAsync(argv, { from: "user" })).rejects.toThrow("exit 1");
      expect(errors.mock.calls.at(-1)?.[0]).toContain(
        "Unknown memory embedding provider: OpenAI-Compatible",
      );
      expect(requests).toEqual([]);
    });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fixture.listener.closeAllConnections();
    try {
      await fixture.releaseListener();
    } finally {
      await fixture.claim.release();
    }
  }
});

it("keeps a keyword-only saved Memory endpoint off provider-only requests", async () => {
  type RecordedRequest = {
    url?: string;
    authorization?: string;
    sharedHeader?: string | string[];
    providerHeader?: string | string[];
    body?: { model?: string; dimensions?: number };
  };
  const sharedRequests: RecordedRequest[] = [];
  const boxRequests: RecordedRequest[] = [];
  const createRecorder = (target: RecordedRequest[]) =>
    createServer((request, response) => {
      void readRequestText(request)
        .then((text) => {
          target.push({
            url: request.url,
            authorization: request.headers.authorization,
            sharedHeader: request.headers["x-memory-owner"],
            providerHeader: request.headers["x-provider-route"],
            body: JSON.parse(text) as { model?: string; dimensions?: number },
          });
          if (request.url !== "/v1/embeddings") {
            response.writeHead(404).end();
            return;
          }
          respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
        })
        .catch((error: unknown) =>
          response.destroy(error instanceof Error ? error : new Error(String(error))),
        );
    });
  const sharedFixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () => createRecorder(sharedRequests),
  });
  try {
    const boxFixture = await reserveTestPortListener({
      offsets: [0],
      createListener: () => createRecorder(boxRequests),
    });
    try {
      const sharedBaseUrl = `http://127.0.0.1:${sharedFixture.claim.port}/v1`;
      const boxBaseUrl = `http://127.0.0.1:${boxFixture.claim.port}/v1`;
      await withOpenClawTestState(
        { label: "embedding-keyword-only-saved-endpoint" },
        async (state) => {
          await state.writeConfig({
            agents: {
              ownership: "explicit",
              entries: {
                main: {
                  memory: {
                    search: {
                      provider: "box",
                      model: "box-owned-model",
                      outputDimensionality: 4,
                    },
                  },
                },
              },
            },
            memory: {
              search: {
                enabled: true,
                provider: "none",
                model: "former-shared-model",
                remote: {
                  baseUrl: sharedBaseUrl,
                  apiKey: "synthetic-shared-memory-key",
                  headers: { "x-memory-owner": "main" },
                },
              },
            },
            models: {
              providers: {
                box: {
                  api: "openai-completions",
                  baseUrl: boxBaseUrl,
                  apiKey: "synthetic-box-key",
                  headers: { "x-provider-route": "box" },
                  models: [],
                },
              },
            },
            plugins: { enabled: false },
          });
          const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
          vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
          vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
            throw new Error(`exit ${code}`);
          });
          const argv =
            "infer embedding create --agent main --provider box --text hello --json".split(" ");
          const program = new Command();
          await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
          await program.parseAsync(argv, { from: "user" });
          expect(output).toHaveBeenLastCalledWith(
            expect.objectContaining({
              ok: true,
              provider: "openai-compatible",
              model: "box-owned-model",
              outputs: [{ text: "hello", embedding: [1, 0, 0, 0], dimensions: 4 }],
            }),
            2,
          );
          expect(sharedRequests).toEqual([]);
          expect(boxRequests).toEqual([
            {
              url: "/v1/embeddings",
              authorization: "Bearer synthetic-box-key",
              sharedHeader: undefined,
              providerHeader: "box",
              body: { model: "box-owned-model", input: ["hello"], dimensions: 4 },
            },
          ]);
        },
      );
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      boxFixture.listener.closeAllConnections();
      try {
        await boxFixture.releaseListener();
      } finally {
        await boxFixture.claim.release();
      }
    }
  } finally {
    sharedFixture.listener.closeAllConnections();
    try {
      await sharedFixture.releaseListener();
    } finally {
      await sharedFixture.claim.release();
    }
  }
});

it("withholds provider credentials when the saved Memory tenant differs from a trailing-slash provider URL", async () => {
  const requests: Array<{
    url?: string;
    authorization?: string;
    providerHeader?: string | string[];
    body: { model?: string; dimensions?: number };
  }> = [];
  const fixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        void readRequestText(request)
          .then((text) => {
            const body = JSON.parse(text) as { model?: string; dimensions?: number };
            requests.push({
              url: request.url,
              authorization: request.headers.authorization,
              providerHeader: request.headers["x-provider-route"],
              body,
            });
            respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
          })
          .catch((error: unknown) =>
            response.destroy(error instanceof Error ? error : new Error(String(error))),
          );
      }),
  });
  const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
  const runOnce = async (label: string, remoteBaseUrl?: string) => {
    const baseUrl = `http://127.0.0.1:${fixture.claim.port}/v1`;
    const writesBefore = output.mock.calls.length;
    await withOpenClawTestState({ label }, async (state) => {
      await state.writeConfig({
        agents: {
          ownership: "explicit",
          entries: {
            main: {
              memory: {
                search: {
                  provider: "embedding",
                  model: "bge-m3",
                  outputDimensionality: 4,
                },
              },
            },
          },
        },
        memory: {
          search: {
            enabled: true,
            provider: "embedding",
            model: "bge-m3",
            outputDimensionality: 4,
            ...(remoteBaseUrl ? { remote: { baseUrl: remoteBaseUrl } } : {}),
          },
        },
        models: {
          providers: {
            embedding: {
              api: "openai-completions",
              baseUrl: `${baseUrl}?tenant=a/`,
              apiKey: "synthetic-provider-key",
              headers: { "x-provider-route": "provider" },
              models: [],
            },
          },
        },
        plugins: { enabled: false },
      });
      const argv =
        "infer embedding create --agent main --provider embedding --text hello --json".split(" ");
      const program = new Command();
      await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
      await program.parseAsync(argv, { from: "user" });
      expect(output.mock.calls.length).toBe(writesBefore + 1);
      expect(output).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ok: true,
          provider: "openai-compatible",
          model: "bge-m3",
          outputs: [{ text: "hello", embedding: [1, 0, 0, 0], dimensions: 4 }],
        }),
        2,
      );
    });
  };
  try {
    await runOnce(
      "embedding-query-slash-provider-only",
      `http://127.0.0.1:${fixture.claim.port}/v1?tenant=a`,
    );
    await runOnce(
      "embedding-query-slash-distinct-tenant",
      `http://127.0.0.1:${fixture.claim.port}/v1?tenant=b`,
    );
    expect(output).toHaveBeenCalledTimes(2);
    expect(requests).toEqual([
      {
        url: "/v1/embeddings?tenant=a",
        authorization: undefined,
        providerHeader: undefined,
        body: { model: "bge-m3", input: ["hello"], dimensions: 4 },
      },
      {
        url: "/v1/embeddings?tenant=b",
        authorization: undefined,
        providerHeader: undefined,
        body: { model: "bge-m3", input: ["hello"], dimensions: 4 },
      },
    ]);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fixture.listener.closeAllConnections();
    try {
      await fixture.releaseListener();
    } finally {
      await fixture.claim.release();
    }
  }
});

it("keeps a mixed-case shared core route off a separate provider request", async () => {
  type RecordedRequest = {
    url?: string;
    authorization?: string;
    sharedHeader?: string | string[];
    providerHeader?: string | string[];
    body?: { model?: string; dimensions?: number };
  };
  const sharedRequests: RecordedRequest[] = [];
  const boxRequests: RecordedRequest[] = [];
  const createRecorder = (target: RecordedRequest[], shared: boolean) =>
    createServer((request, response) => {
      void readRequestText(request)
        .then((text) => {
          target.push({
            url: request.url,
            authorization: request.headers.authorization,
            sharedHeader: request.headers["x-memory-owner"],
            providerHeader: request.headers["x-provider-route"],
            body: JSON.parse(text) as { model?: string; dimensions?: number },
          });
          if (request.url !== "/v1/embeddings") {
            response.writeHead(404).end();
            return;
          }
          respondJson(response, {
            data: [{ index: 0, embedding: shared ? [0, 0, 0, 1] : [1, 0, 0, 0] }],
          });
        })
        .catch((error: unknown) =>
          response.destroy(error instanceof Error ? error : new Error(String(error))),
        );
    });
  const sharedFixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () => createRecorder(sharedRequests, true),
  });
  try {
    const boxFixture = await reserveTestPortListener({
      offsets: [0],
      createListener: () => createRecorder(boxRequests, false),
    });
    try {
      const sharedBaseUrl = `http://127.0.0.1:${sharedFixture.claim.port}/v1`;
      const boxBaseUrl = `http://127.0.0.1:${boxFixture.claim.port}/v1`;
      await withOpenClawTestState(
        { label: "embedding-mixed-case-shared-core-route" },
        async (state) => {
          await state.writeConfig({
            agents: {
              ownership: "explicit",
              entries: {
                main: {
                  memory: {
                    search: {
                      provider: "box",
                      model: "box-owned-model",
                      outputDimensionality: 4,
                    },
                  },
                },
              },
            },
            memory: {
              search: {
                enabled: true,
                provider: "OpenAI-Compatible",
                model: "OpenAI-Compatible/bge-m3",
                outputDimensionality: 4,
                remote: {
                  baseUrl: sharedBaseUrl,
                  apiKey: "synthetic-shared-memory-key",
                  headers: { "x-memory-owner": "main" },
                },
              },
            },
            models: {
              providers: {
                "OpenAI-Compatible": {
                  api: "openai-completions",
                  baseUrl: sharedBaseUrl,
                  models: [],
                },
                box: {
                  api: "openai-completions",
                  baseUrl: boxBaseUrl,
                  apiKey: "synthetic-box-key",
                  headers: { "x-provider-route": "box" },
                  models: [],
                },
              },
            },
            plugins: { enabled: false },
          });
          const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
          vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
          vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
            throw new Error(`exit ${code}`);
          });
          const argv =
            "infer embedding create --agent main --provider box --text hello --json".split(" ");
          const program = new Command();
          await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
          await program.parseAsync(argv, { from: "user" });
          expect(output).toHaveBeenLastCalledWith(
            expect.objectContaining({
              ok: true,
              provider: "openai-compatible",
              model: "box-owned-model",
              outputs: [{ text: "hello", embedding: [1, 0, 0, 0], dimensions: 4 }],
            }),
            2,
          );
          expect(sharedRequests).toEqual([]);
          expect(boxRequests).toEqual([
            {
              url: "/v1/embeddings",
              authorization: "Bearer synthetic-box-key",
              sharedHeader: undefined,
              providerHeader: "box",
              body: { model: "box-owned-model", input: ["hello"], dimensions: 4 },
            },
          ]);
        },
      );
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      boxFixture.listener.closeAllConnections();
      try {
        await boxFixture.releaseListener();
      } finally {
        await boxFixture.claim.release();
      }
    }
  } finally {
    sharedFixture.listener.closeAllConnections();
    try {
      await sharedFixture.releaseListener();
    } finally {
      await sharedFixture.claim.release();
    }
  }
});

it("fails before dispatch when the saved Memory endpoint is malformed", async () => {
  const requests: unknown[] = [];
  const fixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        void readRequestText(request)
          .then(() => {
            requests.push({ url: request.url });
            respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
          })
          .catch((error: unknown) =>
            response.destroy(error instanceof Error ? error : new Error(String(error))),
          );
      }),
  });
  const errors = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
  try {
    await withOpenClawTestState({ label: "embedding-malformed-memory-url" }, async (state) => {
      await state.writeConfig({
        agents: {
          ownership: "explicit",
          entries: {
            main: {
              memory: {
                search: {
                  provider: "embedding",
                  model: "bge-m3",
                  outputDimensionality: 4,
                },
              },
            },
          },
        },
        memory: {
          search: {
            enabled: true,
            provider: "embedding",
            model: "bge-m3",
            outputDimensionality: 4,
            remote: { baseUrl: "not a valid url", apiKey: "synthetic-memory-key" },
          },
        },
        models: {
          providers: {
            embedding: {
              api: "openai-completions",
              baseUrl: `http://127.0.0.1:${fixture.claim.port}/v1`,
              apiKey: "synthetic-provider-key",
              models: [],
            },
          },
        },
        plugins: { enabled: false },
      });
      const argv =
        "infer embedding create --agent main --provider embedding --text hello --json".split(" ");
      const program = new Command();
      await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
      await expect(program.parseAsync(argv, { from: "user" })).rejects.toThrow("exit 1");
      expect(errors.mock.calls.at(-1)?.[0]).toContain("Invalid memory.search.remote.baseUrl");
      expect(requests).toEqual([]);
    });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fixture.listener.closeAllConnections();
    try {
      await fixture.releaseListener();
    } finally {
      await fixture.claim.release();
    }
  }
});

it("keeps the ordinary Memory lookup on no-flag embedding commands", async () => {
  const requests: unknown[] = [];
  const fixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        void readRequestText(request)
          .then((text) => {
            requests.push({ url: request.url, body: JSON.parse(text) });
            respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
          })
          .catch((error: unknown) =>
            response.destroy(error instanceof Error ? error : new Error(String(error))),
          );
      }),
  });
  try {
    const baseUrl = `http://127.0.0.1:${fixture.claim.port}/v1`;
    await withOpenClawTestState({ label: "embedding-no-flag-memory-lookup" }, async (state) => {
      await state.writeConfig({
        agents: { ownership: "explicit", entries: { main: {} } },
        memory: {
          search: {
            enabled: true,
            provider: "OpenAI-Compatible",
            model: "bge-m3",
            remote: {
              baseUrl: `${baseUrl}?tenant=lower`,
              apiKey: "synthetic-shared-memory-key",
            },
          },
        },
        models: {
          providers: {
            "OpenAI-Compatible": {
              api: "openai-completions",
              baseUrl: `${baseUrl}?tenant=upper`,
              models: [],
            },
            "openai-compatible": {
              api: "openai-completions",
              baseUrl: `${baseUrl}?tenant=lower`,
              apiKey: "synthetic-lower-key",
              models: [],
            },
          },
        },
        plugins: { enabled: false },
      });
      const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
      const errors = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
        throw new Error(`exit ${code}`);
      });
      const argv = "infer embedding create --agent main --text hello --json".split(" ");
      const program = new Command();
      await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
      await expect(program.parseAsync(argv, { from: "user" })).rejects.toThrow("exit 1");
      expect(errors.mock.calls.at(-1)?.[0]).toContain(
        "Unknown memory embedding provider: OpenAI-Compatible",
      );
      expect(output).not.toHaveBeenCalled();
      expect(requests).toEqual([]);
    });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fixture.listener.closeAllConnections();
    try {
      await fixture.releaseListener();
    } finally {
      await fixture.claim.release();
    }
  }
});

it.each([
  { label: "explicit", providerArgs: ["--provider", "auto"] },
  { label: "implicit", providerArgs: [] },
  {
    label: "case-distinct",
    providerArgs: ["--provider", "auto", "--model", "Auto/text-embedding-3-small"],
    includeCaseDistinctAuto: true,
  },
])(
  "keeps automatic embedding selection on native OpenAI with an auto provider entry ($label)",
  async ({ label, providerArgs, includeCaseDistinctAuto = false }) => {
    const requests: Array<{ url?: string; authorization?: string; body?: unknown }> = [];
    const fixture = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, response) => {
          void readRequestText(request)
            .then((text) => {
              requests.push({
                url: request.url,
                authorization: request.headers.authorization,
                body: JSON.parse(text),
              });
              respondJson(response, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
            })
            .catch((error: unknown) =>
              response.destroy(error instanceof Error ? error : new Error(String(error))),
            );
        }),
    });
    try {
      const baseUrl = `http://127.0.0.1:${fixture.claim.port}`;
      await withOpenClawTestState({ label: `embedding-auto-sentinel-${label}` }, async (state) => {
        await state.writeConfig({
          agents: { ownership: "explicit", entries: { main: {} } },
          memory: { search: { enabled: false } },
          models: {
            providers: {
              openai: {
                baseUrl: `${baseUrl}/openai/v1`,
                apiKey: "synthetic-native-openai-key",
                models: [],
              },
              auto: {
                api: "openai-completions",
                baseUrl: `${baseUrl}/auto/v1`,
                apiKey: "synthetic-auto-key",
                models: [],
              },
              ...(includeCaseDistinctAuto
                ? {
                    Auto: {
                      api: "openai-completions",
                      baseUrl: `${baseUrl}/auto-upper/v1`,
                      apiKey: "synthetic-auto-key",
                      models: [],
                    },
                  }
                : {}),
            },
          },
        });
        const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
        vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
          throw new Error(`exit ${code}`);
        });
        const argv = [
          "infer",
          "embedding",
          "create",
          "--agent",
          "main",
          ...providerArgs,
          "--text",
          "hello",
          "--json",
        ];
        const program = new Command();
        await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
        await program.parseAsync(argv, { from: "user" });
        expect(output).toHaveBeenLastCalledWith(
          expect.objectContaining({
            ok: true,
            provider: "openai",
            model: "text-embedding-3-small",
            outputs: [{ text: "hello", embedding: [1, 0, 0, 0], dimensions: 4 }],
          }),
          2,
        );
        expect(requests).toEqual([
          {
            url: "/openai/v1/embeddings",
            authorization: "Bearer synthetic-native-openai-key",
            body: { model: "text-embedding-3-small", input: ["hello"] },
          },
        ]);
      });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      fixture.listener.closeAllConnections();
      try {
        await fixture.releaseListener();
      } finally {
        await fixture.claim.release();
      }
    }
  },
);
