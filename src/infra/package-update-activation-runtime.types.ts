export type PackageActivationRuntime = {
  kind: "node" | "bun";
  path: string;
  identity: string;
  env?: NodeJS.ProcessEnv;
};
