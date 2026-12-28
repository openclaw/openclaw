const ENTRY_WRITE_FUNNEL =
  /^(?:(?:patch|apply|upsert|replace|update)SessionEntry\w*|captureSessionWriteCaller)$/;
const STACK_FRAME = /^\s*at (?:async )?(?:(?:new )?([^\s(]+)(?: \[as [^\]]+\])? \((.*)\)|(.*))$/;
const CALLER_FRAMES = 4;

export function captureSessionWriteCaller(): Error {
  return new Error("session write caller");
}

function describeLocation(location: string): string | undefined {
  if (
    location.startsWith("node:") ||
    location === "native" ||
    location === "<anonymous>" ||
    /^index \d+$/.test(location)
  ) {
    return undefined;
  }
  const file = location.replace(/:\d+$/, "").split(/[\\/]/).at(-1);
  return file || undefined;
}

export function describeSessionWriteCaller(captured: Error): string | undefined {
  const names: string[] = [];
  for (const line of (captured.stack ?? "").split("\n").slice(1)) {
    const frame = STACK_FRAME.exec(line);
    if (!frame) {
      continue;
    }
    const [, name, namedLocation, anonymousLocation] = frame;
    const location = describeLocation(namedLocation ?? anonymousLocation ?? "");
    if (!location || (name && ENTRY_WRITE_FUNNEL.test(name))) {
      continue;
    }
    const label = name ?? location;
    if (!names.includes(label)) {
      names.push(label);
    }
    if (names.length === CALLER_FRAMES) {
      break;
    }
  }
  return names.length > 0 ? names.join(" < ") : undefined;
}
