// Minimal W3C WebDriver adapter for the released-browser HTTP-auth benchmark.
// Keep real network requests and browser authentication; do not synthesize auth.
import { writeFile } from "node:fs/promises";

type HttpCredentials = { username: string; password: string; origin?: string };
export interface HttpAuthBenchPage {
  goto(url: string, options?: { waitUntil?: "domcontentloaded" }): Promise<unknown>;
  addScriptTag(options: { content: string }): Promise<unknown>;
  evaluate<Result, Arg>(
    fn: string | ((arg: Arg) => Result | Promise<Result>),
    arg: Arg,
  ): Promise<Result>;
  click(selector: string): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  reload(): Promise<unknown>;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>;
}
export interface HttpAuthBenchBrowser {
  newContext(options: {
    bypassCSP?: boolean;
    httpCredentials: HttpCredentials;
    viewport?: { width: number; height: number };
  }): Promise<{
    newPage(): Promise<HttpAuthBenchPage>;
    setHTTPCredentials(credentials: HttpCredentials | null): Promise<void>;
    tracing: {
      start(options?: { screenshots?: boolean; snapshots?: boolean }): Promise<unknown>;
      stop(options?: { path: string }): Promise<unknown>;
    };
    close(): Promise<void>;
  }>;
  close(): Promise<void>;
}
export async function createHttpAuthWebDriverBrowser(
  endpoint: string,
  browserName: "firefox" | "safari",
  firefoxBinary?: string,
): Promise<HttpAuthBenchBrowser> {
  const request = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${endpoint}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(120_000),
    });
    const data = (await response.json()) as { value: unknown };
    const value = data.value as { error?: string; message?: string } | undefined;
    if (!response.ok || value?.error) {
      throw new Error(`WebDriver ${method} ${path}: ${value?.message ?? response.status}`);
    }
    return data.value;
  };
  const sessions = new Set<string>();
  return {
    async newContext(options: {
      bypassCSP?: boolean;
      httpCredentials: HttpCredentials;
      viewport?: { width: number; height: number };
    }) {
      let credentials: HttpCredentials | null = options.httpCredentials;
      const attemptedChallenges = new Set<string>();
      const created = (await request("POST", "/session", {
        capabilities: {
          alwaysMatch: {
            browserName,
            webSocketUrl: true,
            ...(browserName === "firefox"
              ? { "moz:firefoxOptions": { binary: firefoxBinary, args: ["-headless"] } }
              : {}),
          },
        },
      })) as {
        sessionId: string;
        capabilities: { webSocketUrl?: string; platformName?: string };
      };
      const id = created.sessionId;
      sessions.add(id);
      const call = (method: string, path: string, body?: unknown) =>
        request(method, `/session/${id}${path}`, body);
      let socket: WebSocket | undefined;
      if (created.capabilities.webSocketUrl) {
        socket = new WebSocket(created.capabilities.webSocketUrl);
        await new Promise<void>((resolve, reject) => {
          socket!.addEventListener("open", () => resolve(), { once: true });
          socket!.addEventListener("error", () => reject(new Error("BiDi connect failed")), {
            once: true,
          });
        });
        let nextId = 0;
        const pending = new Map<
          number,
          { resolve: (value: unknown) => void; reject: (e: Error) => void }
        >();
        const command = (method: string, params: unknown) =>
          new Promise<unknown>((resolve, reject) => {
            const messageId = ++nextId;
            pending.set(messageId, { resolve, reject });
            socket!.send(JSON.stringify({ id: messageId, method, params }));
          });
        socket.addEventListener("message", (event) => {
          const message = JSON.parse(String(event.data)) as {
            id?: number;
            type?: string;
            message?: string;
            result?: unknown;
            method?: string;
            params?: { request: { request: string; url: string } };
          };
          if (typeof message.id === "number") {
            const waiter = pending.get(message.id);
            pending.delete(message.id);
            if (message.type === "error") {
              waiter?.reject(new Error(message.message ?? "BiDi command failed"));
            } else {
              waiter?.resolve(message.result);
            }
          } else if (message.method === "network.authRequired" && message.params) {
            const requestId = message.params.request.request;
            const supplied =
              credentials &&
              (!credentials.origin ||
                new URL(message.params.request.url).origin === credentials.origin) &&
              !attemptedChallenges.has(requestId)
                ? {
                    type: "password",
                    username: credentials.username,
                    password: credentials.password,
                  }
                : undefined;
            attemptedChallenges.add(requestId);
            void command("network.continueWithAuth", {
              request: requestId,
              action: supplied ? "provideCredentials" : "cancel",
              ...(supplied ? { credentials: supplied } : {}),
            });
          }
        });
        await command("session.subscribe", { events: ["network.authRequired"] });
        await command("network.addIntercept", { phases: ["authRequired"] });
      }
      await call("POST", "/timeouts", { script: 60_000, pageLoad: 60_000 });
      if (options.viewport) {
        await call("POST", "/window/rect", options.viewport);
      }
      const element = async (selector: string) => {
        const result = (await call("POST", "/element", {
          using: "css selector",
          value: selector,
        })) as Record<string, string>;
        const elementId = result["element-6066-11e4-a52e-4f735466cecf"];
        if (!elementId) {
          throw new Error(`WebDriver did not return an element for ${selector}`);
        }
        return elementId;
      };
      const evaluate = async <Result, Arg = undefined>(
        fn: string | ((arg: Arg) => Result | Promise<Result>),
        arg?: Arg,
      ): Promise<Result> => {
        if (typeof fn === "string") {
          return (await call("POST", "/execute/sync", { script: fn, args: [] })) as Result;
        }
        return call("POST", "/execute/async", {
          script: `const done=arguments[arguments.length-1]; Promise.resolve((${fn.toString()})(arguments[0])).then(v=>done({value:v}),e=>done({error:String(e?.stack??e)}));`,
          args: [arg ?? null],
        }).then((result) => {
          const wrapped = result as { value?: unknown; error?: string };
          if (wrapped.error) {
            throw new Error(wrapped.error);
          }
          return wrapped.value as Result;
        });
      };
      return {
        capabilities: created.capabilities,
        setHTTPCredentials: async (next: HttpCredentials | null) => {
          credentials = next;
          attemptedChallenges.clear();
        },
        tracing: {
          start: async (_options?: { screenshots?: boolean; snapshots?: boolean }) => {
            throw new Error("Playwright tracing requires Chromium");
          },
          stop: async (_options?: { path: string }) => {},
        },
        newPage: async () => ({
          goto: async (url: string, _options?: { waitUntil?: string }) =>
            call("POST", "/url", { url }),
          addScriptTag: async ({ content }: { content: string }) => evaluate(content),
          evaluate,
          click: async (selector: string) => {
            await call("POST", `/element/${await element(selector)}/click`, {});
          },
          fill: async (selector: string, value: string) => {
            const elementId = await element(selector);
            // Element Clear can leave a controlled input's state unchanged in
            // Firefox. Select and replace through real keyboard input instead.
            const modifier = /mac|darwin/i.test(
              created.capabilities.platformName ?? process.platform,
            )
              ? "\uE03D"
              : "\uE009";
            await call("POST", `/element/${elementId}/click`, {});
            await call("POST", "/actions", {
              actions: [
                {
                  type: "key",
                  id: "http-auth-input",
                  actions: [
                    { type: "keyDown", value: modifier },
                    { type: "keyDown", value: "a" },
                    { type: "keyUp", value: "a" },
                    { type: "keyUp", value: modifier },
                    { type: "keyDown", value: "\uE003" },
                    { type: "keyUp", value: "\uE003" },
                  ],
                },
              ],
            });
            await call("POST", `/element/${elementId}/value`, {
              text: value,
              value: Array.from(value),
            });
          },
          reload: async () => call("POST", "/refresh", {}),
          screenshot: async ({ path }: { path: string; fullPage?: boolean }) => {
            const bytes = Buffer.from((await call("GET", "/screenshot")) as string, "base64");
            await writeFile(path, bytes);
            return bytes;
          },
        }),
        close: async () => {
          socket?.close();
          await request("DELETE", `/session/${id}`);
          sessions.delete(id);
        },
      };
    },
    close: async () => {
      for (const id of sessions) {
        await request("DELETE", `/session/${id}`);
      }
      sessions.clear();
    },
  };
}
