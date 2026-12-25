import nodeModule from "node:module";

export function installReportFixtureTransport(fixture: string, failureMessage: string) {
  globalThis.fetch = async () => {
    throw new Error(failureMessage);
  };
  const httpReader = new URL("./sources/http.ts", import.meta.url).href;
  return nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      return specifier === "openclaw/plugin-sdk/ssrf-runtime" && context.parentURL === httpReader
        ? {
            url: new URL(fixture, import.meta.url).href,
            shortCircuit: true,
          }
        : nextResolve(specifier, context);
    },
  });
}
