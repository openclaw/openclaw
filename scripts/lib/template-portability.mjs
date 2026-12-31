export const TEMPLATE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

const EXACT_VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function isExactSemVer(value) {
  return EXACT_VERSION_PATTERN.test(value);
}

function packageManagerArtifacts(command, args, purpose) {
  const executable = command
    .split(/[\\/]/)
    .at(-1)
    ?.replace(/\.(?:cmd|exe)$/i, "")
    .toLowerCase();
  let start = 0;
  if (purpose === "capture" && executable === "npm") {
    if (args[0] !== "exec" && args[0] !== "x") {
      return [""];
    }
    start = 1;
  } else if (executable === "pnpm" || executable === "yarn") {
    if (args[0] !== "dlx") {
      return purpose === "capture" && args.includes("dlx") ? [""] : undefined;
    }
    start = 1;
  } else if (executable !== "npx" && executable !== "pnpx" && executable !== "bunx") {
    return undefined;
  }
  const selected = [];
  let positional;
  for (let index = start; index < args.length; index += 1) {
    const value = args[index];
    if (!value) {
      continue;
    }
    if (value === "--") {
      positional ??= args[index + 1] ?? "";
      break;
    }
    if ((value === "-p" && executable !== "npm") || value === "--package") {
      selected.push(args[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (value.startsWith("--package=")) {
      selected.push(value.slice("--package=".length));
      continue;
    }
    if (value.startsWith("-")) {
      if (purpose === "capture" && value !== "-y" && value !== "--yes") {
        return [""];
      }
      continue;
    }
    if (positional === undefined) {
      positional = value;
      if (executable !== "npm") {
        break;
      }
    }
  }
  return selected.length > 0 ? selected : [positional ?? ""];
}

export function isTemplatePackageManagerArtifactPinned(command, args, purpose) {
  const artifacts = packageManagerArtifacts(command, args, purpose);
  if (artifacts === undefined) {
    return undefined;
  }
  return artifacts.every((artifact) => {
    const separator = artifact.lastIndexOf("@");
    const scopedSlash = artifact.startsWith("@") ? artifact.indexOf("/") : -1;
    return separator > 0 && separator > scopedSlash && isExactSemVer(artifact.slice(separator + 1));
  });
}

export function isTemplateMcpEndpoint(url) {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  );
}

export function hasFiveCronFields(expression) {
  return expression.trim().split(/\s+/).length === 5;
}
