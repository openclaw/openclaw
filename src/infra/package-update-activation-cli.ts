const runtime = new URL("./managed-handoff-runtime.mjs", import.meta.url);
const { runPackageActivationCli }: typeof import("./update-managed-service-handoff-sealed.js") =
  await import(runtime.href);
await runPackageActivationCli(import.meta.url);
