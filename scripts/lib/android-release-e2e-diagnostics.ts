import path from "node:path";

function gradleResolutionTarget(output: string, statusIndex: number | undefined) {
  let target: string | undefined;
  let enclosingRequest: string | undefined;
  let previousEnd = 0;
  for (const line of output.matchAll(/[^\r\n]+/gu)) {
    const text = line[0];
    const requests = text.matchAll(
      /(?:could not (?:download|get(?: resource)?|head)|server returned HTTP response code: \d{3} for URL:)[ \t]+['"]?([^\s'"]+)|downloading from (https?:\/\/\S+) failed: timeout\b/giu,
    );
    let request: string | undefined;
    let ambiguous = false;
    for (const match of requests) {
      const current = match[1] ?? match[2];
      ambiguous ||= Boolean(request && current !== request);
      request = current;
    }
    if (statusIndex !== undefined) {
      if (line.index + text.length > statusIndex) {
        if (ambiguous || request) {
          return ambiguous ? undefined : request;
        }
        const nested =
          /^\s*(?:>\s*|Caused by:\s*)?(?:Received status code|Server returned HTTP response code)/iu.test(
            text,
          );
        return nested && /^\r?\n$/u.test(output.slice(previousEnd, line.index))
          ? enclosingRequest
          : undefined;
      }
      enclosingRequest = ambiguous ? undefined : request;
      previousEnd = line.index + text.length;
      continue;
    }
    if (ambiguous) {
      return undefined;
    }
    if (!request || request === target) {
      continue;
    }
    if (target) {
      const label = target.includes("://") ? request : target;
      const url = label === request ? target : request;
      if (label.includes("/") || !url.split(/[?#]/u, 1)[0]?.endsWith(`/${label}`)) {
        return undefined;
      }
      target = url;
    } else {
      target = request;
    }
  }
  return target;
}

function gradleResolutionStage(target: string | undefined) {
  if (!target) {
    return undefined;
  }
  const resource = target.split(/[?#]/u, 1)[0] ?? "";
  return (
    [
      ["distribution", /^https:\/\/(?:services|downloads)\.gradle\.org\/distributions\//iu],
      ["metadata", /\.(?:pom|module|xml)$/iu],
      ["artifact", /\.(?:aar|jar)$/iu],
    ] as const
  ).find(([, pattern]) => pattern.test(resource))?.[0];
}

export function androidReleaseCommandFacts(
  bin: string,
  args: string[],
  stdout: string,
  stderr: string,
) {
  const output = `${stdout}\n${stderr}`;
  const httpStatus =
    /(?:status code|HTTP response code)[^\d\r\n]{0,8}(401|403|404|408|429|500|502|503|504)\b/iu.exec(
      output,
    );
  const statusInStderr = httpStatus && httpStatus.index > stdout.length;
  const basename = path.basename(bin);
  const tool = ["adb", "avdmanager", "emulator", "aapt2", "apksigner", "node", "git"].includes(
    basename,
  )
    ? basename
    : "other";
  const command = args[0] === "-s" ? args.slice(2) : args;
  const operation =
    tool === "adb" &&
    ["shell", "exec-out", "pull", "install", "forward", "reverse", "emu", "logcat"].includes(
      command[0] ?? "",
    )
      ? command[0]
      : "other";
  return {
    tool,
    operation,
    buildResolutionStage: args.includes("scripts/run-android-gradle.mts")
      ? gradleResolutionStage(
          gradleResolutionTarget(
            httpStatus ? (statusInStderr ? stderr : stdout) : output,
            statusInStderr ? httpStatus.index - stdout.length - 1 : httpStatus?.index,
          ),
        )
      : undefined,
    buildFailure:
      (
        [
          [
            "dependency-resolution",
            /could not resolve|could not download|could not get resource|could not (?:get|head) ['"]https?:|server returned HTTP response code: \d{3} for URL:|downloading from https?:\/\/\S+ failed: timeout\b/iu,
          ],
          ["daemon", /daemon disappeared|unable to start the daemon|daemon.*unexpectedly/iu],
          ["compilation", /compilation error|compilation failed|compile.*failed/iu],
          ["sdk", /SDK location not found|failed to find.*SDK|license.*not accepted/iu],
          ["java-version", /unsupported class file|requires Java|invalid source release/iu],
          ["module-resolution", /cannot find (?:module|package)|ERR_MODULE_NOT_FOUND/iu],
          ["tls", /PKIX path building failed|SSLHandshakeException/iu],
          ["lock", /timeout waiting to lock|could not acquire.*lock/iu],
        ] as const
      ).find(([, pattern]) => pattern.test(output))?.[0] ?? "unknown",
    buildHttpStatus: httpStatus?.[1],
    buildResolutionCause:
      (
        [
          [
            "dns",
            /UnknownHostException|unknown host|name or service not known|temporary failure in name resolution/iu,
          ],
          ["tls", /PKIX path building failed|SSLHandshakeException|peer not authenticated/iu],
          [
            "timeout",
            /SocketTimeoutException|connect(?:ion)? timed out|read timed out|downloading from https?:\/\/\S+ failed: timeout\b/iu,
          ],
          ["connection-refused", /connection refused/iu],
          ["variant", /no matching variant|no matching toolchains/iu],
          ["missing-artifact", /could not find [^\r\n]+:[^\r\n]+/iu],
        ] as const
      ).find(([, pattern]) => pattern.test(output))?.[0] ?? undefined,
    buildRepositories: (
      [
        ["google", /https:\/\/(?:dl\.google\.com|maven\.google\.com)\//iu],
        ["maven-central", /https:\/\/(?:repo\.maven\.apache\.org|repo1\.maven\.org)\//iu],
        ["gradle-plugins", /https:\/\/(?:plugins\.gradle\.org|plugins-artifacts\.gradle\.org)\//iu],
        ["gradle-distribution", /https:\/\/(?:services\.gradle\.org|downloads\.gradle\.org)\//iu],
        ["nuget", /https:\/\/api\.nuget\.org\//iu],
      ] as const
    )
      .filter(([, pattern]) => pattern.test(output))
      .map(([name]) => name),
    permissionDenied: /permission denied/iu.test(output),
    missingFile: /no such file or directory/iu.test(output),
    deviceOffline: /device offline/iu.test(output),
    connectionReset: /connection reset/iu.test(output),
    failedToCopy: /failed to copy/iu.test(output),
    timeout: /timed out|timeout/iu.test(output),
    transportClosed:
      tool === "adb" && /\b(?:error:[^\r\n]*\bclosed|connection closed)\b/iu.test(output),
    deviceMissing:
      tool === "adb" &&
      /\bdevice\b[^\r\n]*\bnot found\b|no devices\/emulators found/iu.test(output),
    remoteStatFailure:
      tool === "adb" &&
      /failed to stat remote object|remote object[^\r\n]*does not exist/iu.test(output),
    protocolFault: tool === "adb" && /protocol fault/iu.test(output),
    noSpace: tool === "adb" && /no space left on device/iu.test(output),
  };
}

export function androidReleaseErrorFacts(error: unknown) {
  const names = [
    "Error",
    "TypeError",
    "RangeError",
    "SyntaxError",
    "AggregateError",
    "AbortError",
    "GatewayTransportError",
    "GatewayClientRequestError",
    "GatewayProtocolRequestError",
    "GatewayClientRequestTimeoutError",
  ];
  const code: unknown =
    error instanceof Error ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
  return {
    class: error instanceof Error && names.includes(error.name) ? error.name : "unknown",
    code:
      typeof code === "string" &&
      [
        "ETIMEDOUT",
        "ABORT_ERR",
        "EPROCESSGROUP_CLEANUP_FAILED",
        "CLIENT_TIMEOUT",
        "UNAVAILABLE",
        "INVALID_REQUEST",
        "NOT_PAIRED",
        "UNAUTHORIZED",
        "FORBIDDEN",
      ].includes(code)
        ? code
        : typeof code === "number" &&
            [1000, 1001, 1002, 1003, 1006, 1007, 1008, 1009, 1011, 1012, 1013, 1014, 1015].includes(
              code,
            )
          ? code
          : undefined,
  };
}

export function androidReleaseNativeFacts(text: string) {
  const classes = [
    "AssertionError",
    "IllegalStateException",
    "NullPointerException",
    "StaleObjectException",
  ];
  return {
    processCrashed: /INSTRUMENTATION_RESULT: shortMsg=Process crashed(?:\.|\r?\n|$)/u.test(text),
    instrumentationFailed: /INSTRUMENTATION_FAILED/u.test(text),
    OKsingle: /OK \(1 test\)/u.test(text),
    phaseReady: {
      initial: /OPENCLAW_ANDROID_PHASE_READY initial(?:\r?\n|$)/u.test(text),
      relaunch: /OPENCLAW_ANDROID_PHASE_READY relaunch(?:\r?\n|$)/u.test(text),
      "phone-restart": /OPENCLAW_ANDROID_PHASE_READY phone-restart(?:\r?\n|$)/u.test(text),
      "long-reply": /OPENCLAW_ANDROID_PHASE_READY long-reply(?:\r?\n|$)/u.test(text),
      reader: /OPENCLAW_ANDROID_PHASE_READY reader(?:\r?\n|$)/u.test(text),
    },
    class:
      classes.find((name) => new RegExp(`\\.${name}(?=[:\\s]|$)`, "u").test(text)) ?? "unknown",
    frames: [
      ...text.matchAll(
        /(AndroidReleaseWearTest|AndroidReleasePhoneTest|ReleaseValidationUi)\.kt:(\d+)/gu,
      ),
    ]
      .slice(0, 8)
      .map((match) => ({ file: `${match[1]}.kt`, line: Number(match[2]) })),
  };
}
