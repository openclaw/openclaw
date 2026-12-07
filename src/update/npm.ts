import path from "node:path";
import { isExecutableFile, resolveExecutableFromPathEnv } from "../infra/executable-path.js";
import { npmBesideNode } from "../infra/npm-command.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";

export function resolveUpdateNodeNpm(node: string, env: NodeJS.ProcessEnv): string {
  const sibling = npmBesideNode(node);
  if (isExecutableFile(sibling, { env })) {
    return sibling;
  }
  // Pin the executable before staging changes cwd. Never consult a login shell.
  return (
    resolveExecutableFromPathEnv("npm", resolveEnvironmentValue(env, "PATH") ?? "", env, {
      cwd: process.cwd(),
      useCache: false,
    }) ?? sibling
  );
}

export function withUpdateNodePath(node: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env,
    PATH: `${path.dirname(node)}${path.delimiter}${resolveEnvironmentValue(env, "PATH") ?? ""}`,
  };
}
