import { registerHooks } from "node:module";
import { isMainThread } from "node:worker_threads";
import { findBundledModuleRegion } from "../lib/bundled-module-regions.mjs";

if (isMainThread) {
  const key = Symbol.for("openclaw.benchmark.accessAuthorityCensus");
  const installed = {};
  let callers = {};
  let active = false;
  let counts = {};
  const observers = [
    {
      owner: "src/config/sessions/session-source-authority.ts",
      name: "assertSources",
      declaration: /const assertSources\s*=\s*\(\)\s*=>\s*\{/g,
    },
    {
      owner: "src/gateway/operator-access-policy.ts",
      name: "accessAssertCurrent",
      declaration: /const assertCurrent\s*=\s*\(\)\s*=>\s*\{/g,
    },
    {
      owner: "src/plugins/runtime/gateway-request-scope.ts",
      name: "pluginGatewayScopeCalls",
      declaration: /function runWithPluginGatewayScope\([^)]*\)\s*\{/g,
    },
  ];
  const census = {
    count(name) {
      if (active) {
        counts[name] = (counts[name] ?? 0) + 1;
        if (name === "accessAssertCurrent") {
          const previousLimit = Error.stackTraceLimit;
          let stack;
          try {
            Error.stackTraceLimit = 42;
            stack = new Error().stack?.split("\n").slice(2, 42).join("\n") ?? "<missing stack>";
          } finally {
            Error.stackTraceLimit = previousLimit;
          }
          callers[stack] = (callers[stack] ?? 0) + 1;
        }
      }
    },
    snapshot() {
      return {
        counts: { ...counts },
        installed: { ...installed },
        callers: { ...callers },
      };
    },
  };
  globalThis[key] = census;
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (!url.endsWith(".mjs") || result.source == null) {
        return result;
      }
      let source =
        typeof result.source === "string" ? result.source : new TextDecoder().decode(result.source);
      for (const { owner, name, declaration } of observers) {
        const bounds = findBundledModuleRegion(source, owner);
        if (!bounds) {
          continue;
        }
        const { start, end } = bounds;
        if (bounds.label.startsWith("//#region ") && !source.startsWith("//#endregion", end)) {
          throw new Error(`Authority census owner region is incomplete: ${owner}`);
        }
        const region = source.slice(start, end);
        let matches = 0;
        const measured = region.replace(declaration, (match) => {
          matches++;
          return `${match}\nglobalThis[Symbol.for("openclaw.benchmark.accessAuthorityCensus")].count(${JSON.stringify(name)});`;
        });
        if (matches !== 1) {
          throw new Error(`Authority census expected one ${name}, found ${matches}: ${url}`);
        }
        installed[name] = (installed[name] ?? 0) + matches;
        source = source.slice(0, start) + measured + source.slice(end);
      }
      return { ...result, source };
    },
  });
  process.on("message", (message) => {
    if (message?.channel !== "openclaw-operator-authority-bench") {
      return;
    }
    if (message.action === "start") {
      const missing = observers.filter(({ name }) => !installed[name]).map(({ name }) => name);
      if (missing.length) {
        throw new Error(`Authority census missing: ${missing.join(", ")}`);
      }
      counts = {};
      callers = {};
      active = true;
    } else if (message.action === "stop") {
      active = false;
    }
  });
  process.channel?.unref();
}
