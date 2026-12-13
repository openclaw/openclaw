// Real Chromium -> policy proxy -> running Gateway. The source-ref option pins
// the transport owners without switching a checkout used by another process.
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import http from "node:http";
import { loadavg } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import { chromium } from "playwright";
import { WebSocket } from "ws";
import { rawDataToString } from "../packages/gateway-client/src/websocket-data.ts";
import { buildControlUiCspHeader } from "../src/gateway/control-ui-csp.ts";
import { resolvePlaywrightChromiumExecutablePath } from "../ui/src/test-helpers/playwright-chromium.ts";
import {
  createHttpAuthWebDriverBrowser,
  type HttpAuthBenchBrowser,
} from "./lib/http-auth-webdriver.mts";

type WriteOutcome = {
  elapsedMs: number;
  status?: number;
  accepted?: string | null;
  error?: string;
};
declare global {
  interface Window {
    httpAuthBench: {
      bindBrowserHttpAuthorization: (
        root: URL,
        credentialsOrCapability: () => string[] | boolean | null | undefined,
        connection?: () => string,
      ) => () => void;
      fetchWithControlUiAuth: (
        url: string,
        init: RequestInit,
        tokens: string[],
        current: () => boolean,
      ) => Promise<Response>;
      notifyBrowserAuthRestored: () => void;
    };
    runHttpAuthWrite: (change?: string) => Promise<WriteOutcome>;
  }
}

const { values } = parseArgs({
  options: {
    gateway: { type: "string", default: "http://127.0.0.1:19733" },
    "old-gateway": { type: "string", default: "http://127.0.0.1:19731" },
    baseline: { type: "string", default: "414345fd6caecd40894b271d82f46e8d50d7f525" },
    samples: { type: "string", default: "10" },
    out: { type: "string" },
    trace: { type: "string" },
    scenario: { type: "string", multiple: true },
    "latency-ms": { type: "string", default: "0" },
    browser: { type: "string", default: "chromium" },
    webdriver: { type: "string" },
    "firefox-binary": { type: "string" },
  },
});
if (!values.out) {
  throw new Error("--out is required");
}
const repo = process.cwd();
const token = "double-auth-synthetic-gateway-token";
const basic = `Basic ${Buffer.from("proof:double-auth-synthetic-proxy-password").toString("base64")}`;
async function readHttpCapability(gateway: string): Promise<boolean> {
  const url = new URL(gateway);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => finish(new Error("Gateway hello timed out")), 10_000);
    const finish = (error?: Error, available = false) => {
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.close();
      if (error) {
        reject(error);
      } else {
        resolve(available);
      }
    };
    socket.on("error", finish);
    socket.on("message", (data) => {
      const frame = JSON.parse(rawDataToString(data));
      if (frame.type === "event" && frame.event === "connect.challenge") {
        socket.send(
          JSON.stringify({
            type: "req",
            id: "http-auth-bench",
            method: "connect",
            params: {
              minProtocol: 3,
              maxProtocol: 4,
              client: {
                id: "openclaw-probe",
                version: "http-auth-bench",
                platform: "node",
                mode: "probe",
              },
              role: "operator",
              scopes: ["operator.read"],
              auth: { token },
            },
          }),
        );
      } else if (frame.type === "res" && frame.id === "http-auth-bench") {
        if (!frame.ok) {
          finish(new Error(`Gateway hello refused: ${frame.error?.message}`));
        } else {
          finish(
            undefined,
            frame.payload?.features?.capabilities?.includes("gateway-http-authorization-v1") ===
              true,
          );
        }
      }
    });
  });
}
const advertised = new Map<string, boolean>();
for (const gateway of [values.gateway, values["old-gateway"]]) {
  const response = await fetch(new URL("/tools/invoke", gateway), {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ tool: "http-auth-performance-not-a-tool", args: {} }),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status !== 404) {
    throw new Error(`Gateway preflight failed at ${gateway}: HTTP ${response.status}`);
  }
  await response.arrayBuffer();
  advertised.set(gateway, await readHttpCapability(gateway));
}
const sources = new Set(["ui/src/app/browser-http.ts", "ui/src/app/control-ui-auth.ts"]);
const bundles = new Map<string, string>();
for (const ref of [values.baseline, "working-tree"]) {
  const result = await build({
    stdin: {
      contents: `import {bindBrowserHttpAuthorization,fetchControlUiResource,notifyBrowserAuthRestored} from './ui/src/app/browser-http.ts'; import {fetchWithControlUiAuth} from './ui/src/app/control-ui-auth.ts'; window.httpAuthBench={bindBrowserHttpAuthorization,fetchControlUiResource,fetchWithControlUiAuth,notifyBrowserAuthRestored};`,
      resolveDir: repo,
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "esnext",
    external: ["virtual:*"],
    define: { "import.meta.env": '{"PROD":true,"DEV":false,"MODE":"production"}' },
    plugins:
      ref === "working-tree"
        ? []
        : [
            {
              name: "reviewed-owners",
              setup(builder) {
                builder.onLoad(
                  { filter: /\/ui\/src\/app\/(?:browser-http|control-ui-auth)\.ts$/ },
                  (args) => {
                    const relative = path.relative(repo, args.path);
                    if (!sources.has(relative)) {
                      throw new Error(`Unexpected owner ${relative}`);
                    }
                    return {
                      contents: execFileSync("git", ["show", `${ref}:${relative}`], {
                        encoding: "utf8",
                      }),
                      loader: "ts",
                      resolveDir: path.dirname(args.path),
                    };
                  },
                );
              },
            },
          ],
  });
  const output = result.outputFiles[0];
  if (!output) {
    throw new Error("Missing browser bundle");
  }
  bundles.set(ref, output.text);
}

type Mode =
  | "ordinary"
  | "old"
  | "method-basic"
  | "strip"
  | "reset-head"
  | "stall-head"
  | "redirect-read"
  | "redirect-write";
let mode: Mode = "ordinary";
const requests: Array<{ method: string; path: string; status?: number; forwarded?: boolean }> = [];
const redirectRequests: Array<{ method: string; gatewayCredential: boolean }> = [];
const redirectServer = http.createServer((req, res) => {
  if (req.method !== "OPTIONS") {
    redirectRequests.push({
      method: req.method ?? "GET",
      gatewayCredential: Boolean(req.headers["x-openclaw-gateway-authorization"]),
    });
  }
  res.writeHead(200, {
    "Access-Control-Allow-Origin": req.headers.origin ?? "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-openclaw-gateway-authorization",
  });
  res.end();
});
await new Promise<void>((resolve) => {
  redirectServer.listen(0, "127.0.0.1", resolve);
});
const redirectAddress = redirectServer.address();
if (!redirectAddress || typeof redirectAddress === "string") {
  throw new Error("Missing redirect destination address");
}
const redirectDestination = `http://127.0.0.1:${redirectAddress.port}/capture`;
// Separate benchmark invocations must not inherit each other's auth-rate limits.
let clientNumber = (process.pid % 200) * 256;
let clientIp = "198.18.0.1";
const server = http.createServer((req, res) => {
  if (req.url === "/") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": buildControlUiCspHeader({ portalHost: req.headers.host }),
    });
    res.end("<!doctype html><title>Control UI HTTP authentication benchmark</title>");
    return;
  }
  const entry = {
    method: req.method ?? "GET",
    path: (req.url ?? "/").split("?")[0] ?? "/",
    status: undefined as number | undefined,
    forwarded: false,
  };
  requests.push(entry);
  if (mode.startsWith("redirect-") && entry.path === "/tools/invoke") {
    if (!req.headers["x-openclaw-gateway-authorization"]) {
      entry.status = 401;
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="http-auth-bench"' });
    } else {
      entry.status = 307;
      res.writeHead(307, { Location: redirectDestination });
    }
    res.end();
    return;
  }
  if (entry.method === "HEAD" && mode === "reset-head") {
    req.socket.destroy();
    return;
  }
  if (entry.method === "HEAD" && mode === "stall-head") {
    return;
  }
  const mustAuthenticate =
    mode === "method-basic" &&
    (entry.method === "GET" || !["HEAD", "OPTIONS"].includes(entry.method));
  if (mustAuthenticate && req.headers.authorization !== basic) {
    entry.status = 401;
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="http-auth-bench"' });
    res.end();
    return;
  }
  const upstream = new URL(
    req.url === "/" ? "/claw/control-ui-config.json" : (req.url ?? "/"),
    mode === "old" ? values["old-gateway"] : values.gateway,
  );
  const headers: http.OutgoingHttpHeaders = {
    ...req.headers,
    host: upstream.host,
    "x-forwarded-for": clientIp,
  };
  if (mode === "strip" && entry.path === "/tools/invoke") {
    delete headers["x-openclaw-gateway-authorization"];
  }
  const forward = () => {
    entry.forwarded = true;
    const forwarded = http.request(upstream, { method: req.method, headers }, (response) => {
      entry.status = response.statusCode;
      res.writeHead(response.statusCode ?? 502, {
        ...response.headers,
        ...(mode.startsWith("redirect-") && req.url === "/"
          ? { "content-security-policy": buildControlUiCspHeader({ portalHost: req.headers.host }) }
          : {}),
      });
      response.pipe(res);
    });
    forwarded.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502);
      }
      res.end();
    });
    req.pipe(forwarded);
  };
  if (Number(values["latency-ms"]) > 0) {
    setTimeout(forward, Number(values["latency-ms"]));
  } else {
    forward();
  }
});
await new Promise<void>((resolve) => {
  server.listen(0, "127.0.0.1", resolve);
});
const address = server.address();
if (!address || typeof address === "string") {
  throw new Error("Missing proxy address");
}
const origin = `http://127.0.0.1:${address.port}`;
const browser: HttpAuthBenchBrowser =
  values.browser === "firefox" || values.browser === "safari"
    ? await createHttpAuthWebDriverBrowser(
        values.webdriver ?? `http://127.0.0.1:${values.browser === "firefox" ? 19783 : 19781}`,
        values.browser,
        values["firefox-binary"],
      )
    : await chromium.launch(
        values.browser === "chrome"
          ? { channel: "chrome" }
          : { executablePath: resolvePlaywrightChromiumExecutablePath(chromium.executablePath()) },
      );
const rows: unknown[] = [];
const failures: string[] = [];
let driverInputQualified = false;
try {
  for (let sample = 0; sample < Number(values.samples); sample++) {
    const order =
      sample % 2 ? ["working-tree", values.baseline] : [values.baseline, "working-tree"];
    for (const scenario of [
      "ordinary",
      "old",
      "method-basic",
      "strip",
      "reset-head",
      "stall-head",
      "stale-first",
      "concurrent",
      "reconnect",
      "credentials",
      "renewal",
      "rollback",
      "redirect-read",
      "redirect-write",
    ] as const) {
      if (values.scenario?.length && !values.scenario.includes(scenario)) {
        continue;
      }
      for (const ref of order) {
        clientNumber++;
        clientIp = `198.18.${Math.floor(clientNumber / 256) % 256}.${clientNumber % 256}`;
        mode =
          scenario === "old" ||
          scenario === "method-basic" ||
          scenario === "strip" ||
          scenario === "reset-head" ||
          scenario === "stall-head" ||
          scenario === "redirect-read" ||
          scenario === "redirect-write"
            ? scenario
            : "ordinary";
        const context = await browser.newContext({
          bypassCSP: !scenario.startsWith("redirect-"),
          httpCredentials: {
            username: "proof",
            password: "double-auth-synthetic-proxy-password",
            origin,
          },
        });
        if (values.trace && sample === 0 && scenario === "ordinary" && ref === "working-tree") {
          await context.tracing.start({ screenshots: false, snapshots: false });
        }
        const page = await context.newPage();
        await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
        if (values.browser === "firefox" && !driverInputQualified) {
          await page.evaluate(() => {
            const input = document.createElement("input");
            input.id = "http-auth-driver-input";
            input.value = "before";
            let value = input.value;
            input.addEventListener("input", () => {
              value = input.value;
            });
            input.addEventListener("change", () => {
              input.value = value;
            });
            document.body.append(input);
          }, undefined);
          for (const value of ["after", "final"]) {
            await page.fill("#http-auth-driver-input", value);
            const actual = await page.evaluate(
              () => document.querySelector<HTMLInputElement>("#http-auth-driver-input")?.value,
              undefined,
            );
            if (actual !== value) {
              throw new Error("Firefox WebDriver did not replace the controlled input");
            }
          }
          await page.evaluate(
            () => document.querySelector("#http-auth-driver-input")?.remove(),
            undefined,
          );
          driverInputQualified = true;
        }
        if (scenario.startsWith("redirect-")) {
          // DevTools installs the real owner; its fetches still obey the
          // Gateway's production connect-src policy served above.
          await page.evaluate(bundles.get(ref)!, undefined);
        } else {
          await page.addScriptTag({ content: bundles.get(ref)! });
        }
        await page.evaluate(
          ({
            token: authToken,
            stale,
            readOnly,
            capabilityFirst,
            initialCapability,
            oldCapability,
          }) => {
            const api = window.httpAuthBench;
            let tokens = stale ? ["expired-synthetic-credential", authToken] : [authToken];
            let connection = "connection-a";
            let capability = initialCapability;
            api.bindBrowserHttpAuthorization(
              new URL("/claw/", location.origin),
              capabilityFirst ? () => capability : () => tokens,
              () => connection,
            );
            Object.assign(window, {
              runHttpAuthWrite: async (change?: string) => {
                if (change === "reconnect" || change === "rollback") {
                  connection = "connection-b";
                  if (change === "rollback") {
                    capability = oldCapability;
                  }
                }
                if (change === "credentials") {
                  tokens = ["expired-synthetic-credential", authToken];
                }
                if (change === "renewal") {
                  api.notifyBrowserAuthRestored();
                }
                const start = performance.now();
                try {
                  const response = await api.fetchWithControlUiAuth(
                    "/tools/invoke",
                    {
                      method: readOnly ? "GET" : "POST",
                      headers: { "Content-Type": "application/json" },
                      ...(readOnly
                        ? {}
                        : {
                            body: JSON.stringify({
                              tool: "http-auth-performance-not-a-tool",
                              args: {},
                            }),
                          }),
                      signal: new AbortController().signal,
                    },
                    tokens,
                    () => true,
                  );
                  await response.text();
                  return {
                    elapsedMs: performance.now() - start,
                    status: response.status,
                    accepted: response.headers.get("X-OpenClaw-Gateway-Authorization-Accepted"),
                  };
                } catch (error) {
                  return {
                    elapsedMs: performance.now() - start,
                    error: error instanceof Error ? error.message : String(error),
                  };
                }
              },
            });
          },
          {
            token,
            stale: scenario === "stale-first" || scenario === "stall-head",
            readOnly: scenario === "redirect-read",
            capabilityFirst: ref === "working-tree",
            initialCapability:
              advertised.get(scenario === "old" ? values["old-gateway"] : values.gateway) ?? false,
            oldCapability: advertised.get(values["old-gateway"]) ?? false,
          },
        );
        for (const phase of ["cold", "warm"] as const) {
          if (phase === "warm" && scenario === "rollback") {
            mode = "old";
          }
          const begin = requests.length;
          const redirectBegin = redirectRequests.length;
          const outcome = await page.evaluate(
            async ({ scenario: selectedScenario, phase: selectedPhase }) => {
              const run = window.runHttpAuthWrite;
              const change = selectedPhase === "warm" ? selectedScenario : undefined;
              return selectedScenario === "concurrent"
                ? await Promise.all([run(change), run(change)])
                : await run(change);
            },
            { scenario, phase },
          );
          const wire = requests.slice(begin);
          const redirected = redirectRequests.slice(redirectBegin);
          const outcomes = Array.isArray(outcome) ? outcome : [outcome];
          if (
            outcomes.some((item) =>
              scenario.startsWith("redirect-")
                ? ref === "working-tree"
                  ? !item.error || redirected.length !== 0
                  : item.error
                    ? redirected.length !== 0
                    : item.status !== 200 ||
                      !redirected.some((request) => request.gatewayCredential)
                : scenario === "strip"
                  ? !item.error?.includes("on every Gateway route")
                  : item.status !== 404,
            )
          ) {
            failures.push(`${sample}/${ref}/${scenario}/${phase}: unexpected outcome`);
          }
          if (ref === "working-tree" && wire.some((request) => request.method === "HEAD")) {
            failures.push(`${sample}/${scenario}/${phase}: unexpected qualification request`);
          }
          rows.push({
            sample,
            ref,
            scenario,
            phase,
            outcome,
            heads: wire.filter((r) => r.method === "HEAD").length,
            writes: wire.filter((r) => r.method === "POST").length,
            gatewayWrites: wire.filter((r) => r.method === "POST" && r.forwarded).length,
            wire,
            ...(scenario.startsWith("redirect-") ? { redirected } : {}),
            load: loadavg(),
          });
        }
        if (values.trace && sample === 0 && scenario === "ordinary" && ref === "working-tree") {
          await context.tracing.stop({ path: values.trace });
        }
        await context.close();
      }
    }
    await writeFile(
      values.out,
      `${JSON.stringify({ browser: values.browser, baseline: values.baseline, head: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), forwardingLatencyMs: Number(values["latency-ms"]), rows, failures }, null, 2)}\n`,
    );
    console.log(`Completed interleaved sample ${sample + 1}`);
  }
  if (failures.length) {
    throw new Error(`${failures.length} benchmark checks failed; see ${values.out}`);
  }
} finally {
  await browser.close();
  server.closeAllConnections();
  redirectServer.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    redirectServer.close((error) => (error ? reject(error) : resolve()));
  });
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}
