import {
  consumeRootOptionToken,
  FLAG_TERMINATOR,
  getRootOptionAwareCommandPath,
} from "../infra/cli-root-options.js";

export function scanCliRootOptions(
  argv: string[],
  visit: (params: {
    arg: string;
    args: string[];
    index: number;
    out: string[];
  }) =>
    | { kind: "pass" }
    | { kind: "handled"; consumedNext?: boolean }
    | { kind: "error"; error: string },
): { ok: true; argv: string[] } | { ok: false; error: string } {
  if (argv.length < 2) {
    return { ok: true, argv };
  }

  const out: string[] = argv.slice(0, 2);
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === FLAG_TERMINATOR) {
      out.push(arg, ...args.slice(i + 1));
      break;
    }

    const next = args[i + 1];
    if ((arg === "--surface" || arg === "--repo-root") && next?.startsWith("-")) {
      const [primary, secondary] = getRootOptionAwareCommandPath(out, 2);
      if (primary === "qa" && secondary === "discover") {
        out.push(`${arg}=${next}`);
        i += 1;
        continue;
      }
    }
    const visited = visit({ arg, args, index: i, out });
    if (visited.kind === "error") {
      return { ok: false, error: visited.error };
    }
    if (visited.kind === "handled") {
      if (visited.consumedNext) {
        i += 1;
      }
      continue;
    }

    const consumedRootOption = consumeRootOptionToken(args, i);
    if (consumedRootOption > 0) {
      out.push(...args.slice(i, i + consumedRootOption));
      i += consumedRootOption - 1;
      continue;
    }

    out.push(arg);
  }

  return { ok: true, argv: out };
}
