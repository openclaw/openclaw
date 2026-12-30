import { createRequire } from "node:module";
import path from "node:path";
import solid from "@solidjs/vite-plugin";
import type { FilterPattern, Plugin } from "vite";
import type { ViteUserConfig } from "vitest/config";

const require = createRequire(import.meta.url);

export function controlUiSolidPlugin(include: FilterPattern = /\.[jt]sx$/u): Plugin[] {
  let testMode = false;
  return [
    ...solid({
      include,
      performanceTracks: false,
    }),
    {
      name: "openclaw:omit-client-hydration-urls",
      apply: "build",
      enforce: "post",
      transform(code, id, options) {
        if (
          options?.ssr ||
          this.environment.config.consumer !== "client" ||
          !id.includes("/ui/src/") ||
          !code.includes("src/") ||
          !code.includes("lazy")
        ) {
          return undefined;
        }
        const { body } = this.parse(code);
        const urls = new Map<string, number>();
        for (const node of body) {
          if (node.type !== "ImportDeclaration" || node.source.value !== "solid-js") {
            continue;
          }
          for (const spec of node.specifiers) {
            if (spec.type === "ImportSpecifier" && spec.imported.type === "Identifier") {
              const name = spec.imported.name;
              if (name === "lazy" || name === "lazyModule") {
                urls.set(spec.local.name, name === "lazy" ? 2 : 1);
              }
            }
          }
        }
        let result = code;
        for (const node of body) {
          const decl = node.type === "ExportNamedDeclaration" ? node.declaration : node;
          if (decl?.type !== "VariableDeclaration") {
            continue;
          }
          for (const { init } of decl.declarations) {
            if (init?.type !== "CallExpression" || init.callee.type !== "Identifier") {
              continue;
            }
            const args = init.arguments;
            const url = args.at(-1);
            const start = args.at(-2)?.end;
            if (
              start !== undefined &&
              urls.get(init.callee.name) === args.length - 1 &&
              url?.type === "Literal" &&
              typeof url.value === "string" &&
              url.value.startsWith("src/")
            ) {
              const gap = code.slice(start, url.end).replace(/[^\r\n\u2028\u2029]/gu, " ");
              result = result.slice(0, start) + gap + result.slice(url.end);
            }
          }
        }
        return result === code ? undefined : { code: result, map: null };
      },
    },
    {
      name: "openclaw:solid-test-runtime",
      enforce: "post",
      apply(config, env) {
        return env.command === "serve" && env.mode === "test" && config.test !== undefined;
      },
      config(_config, env): ViteUserConfig | undefined {
        testMode = env.mode === "test";
        if (!testMode) {
          return undefined;
        }
        return {
          resolve: {
            alias: [
              {
                find: /^solid-js$/u,
                replacement: path.join(path.dirname(require.resolve("solid-js")), "solid.dev.js"),
              },
              {
                find: /^@solidjs\/web$/u,
                replacement: path.join(path.dirname(require.resolve("@solidjs/web")), "web.dev.js"),
              },
            ],
          },
          test: {
            server: {
              deps: {
                inline: [
                  "solid-js",
                  "@solidjs/signals",
                  "@solidjs/web",
                  "@solidjs/testing-library",
                ],
              },
            },
          },
        };
      },
      configEnvironment(name, config) {
        if (testMode && (name === "ssr" || config.consumer === "server") && config.resolve) {
          config.resolve.conditions = config.resolve.conditions?.filter(
            (condition) => condition !== "browser",
          );
          config.resolve.externalConditions = config.resolve.externalConditions?.filter(
            (condition) => condition !== "browser",
          );
        }
      },
    },
  ];
}
