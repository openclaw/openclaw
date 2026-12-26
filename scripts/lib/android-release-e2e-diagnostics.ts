import path from "node:path";
import { isRecord } from "./record-shared.mjs";

const distributionUrl = /^https:\/\/(?:services|downloads)\.gradle\.org\/distributions\//iu;

function gradleResolutionStage(output: string, statusIndex: number | undefined) {
  let failure = output;
  if (statusIndex !== undefined) {
    const start = output.lastIndexOf("\n", statusIndex) + 1;
    const end = output.indexOf("\n", statusIndex);
    const line = output.slice(start, end < 0 ? undefined : end);
    const nested =
      /^\s*(?:>\s*|Caused by:\s*)?(?:Received status code|Server returned HTTP response code)/iu.test(
        line,
      ) && !/for URL:/iu.test(line);
    failure = nested ? output.slice(output.lastIndexOf("\n", start - 2) + 1, start) : line;
  }
  const requests = failure.matchAll(
    /(?:could not (?:download|get(?: resource)?|head)|server returned HTTP response code: \d{3} for URL:)[ \t]+['"]?([^\s'"]+)|downloading from (https?:\/\/\S+) failed: timeout\b/giu,
  );
  let target: string | undefined;
  let previousEnd = 0;
  for (const match of requests) {
    const request = match[1] ?? match[2];
    if (target && request !== target) {
      const nestedDownload =
        !target.includes("/") &&
        /^https?:\/\//iu.test(request ?? "") &&
        /^[^\r\n]*\r?\n[ \t]*(?:>|Caused by:)[^\r\n]*$/iu.test(
          failure.slice(previousEnd, match.index),
        );
      if (!nestedDownload) {
        return undefined;
      }
    }
    target = request;
    previousEnd = match.index + match[0].length;
  }
  if (!target) {
    return undefined;
  }
  const resource = target.split(/[?#]/u, 1)[0] ?? "";
  return (
    [
      ["distribution", distributionUrl],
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
  const gradle = args.includes("scripts/run-android-gradle.mts");
  let output = `${stdout}\n\n${stderr}`;
  if (gradle) {
    const failedDownload = /\bat org\.gradle\.wrapper\.Download\.downloadInternal\(/u.test(output);
    const wrapper = args.includes("--version") || failedDownload;
    const download = wrapper && /Downloading (?:from )?(https?:\/\/\S+)/iu.exec(output)?.[1];
    const networkFailure = /\b(?:java\.net|javax\.net\.ssl)\.\w+Exception:/u.test(output);
    if (failedDownload && networkFailure && download && distributionUrl.test(download)) {
      output += `\nCould not download ${download}`;
    }
    output = output.replace(
      /(FileNotFoundException: |Server returned HTTP response code: \d{3} for URL: )(https?:\/\/\S+)/gu,
      (failure, reason: string, url: string) => {
        const target = download && distributionUrl.test(download) ? download : url;
        if (!distributionUrl.test(target)) {
          return failure;
        }
        return reason.startsWith("FileNotFound")
          ? `Could not download ${target}`
          : `${reason}${target}`;
      },
    );
  }
  const httpStatus =
    /(?:status code|HTTP response code)[^\d\r\n]{0,8}(401|403|404|408|429|500|502|503|504)\b/iu.exec(
      output,
    );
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
    buildResolutionStage: gradle ? gradleResolutionStage(output, httpStatus?.index) : undefined,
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

// Private reader captures include UI and transport data. Only project fixed sentinel facts.
export function androidReleasePhoneReaderFacts(capture: unknown) {
  if (!isRecord(capture)) {
    return undefined;
  }
  const { sentinels, assistantSentinels } = capture;
  if (!isRecord(sentinels)) {
    return undefined;
  }
  const edge = (key: string) => {
    const count = isRecord(assistantSentinels) ? assistantSentinels[key] : undefined;
    const nodes = sentinels[key];
    return {
      inHistory: typeof count === "number" ? count > 0 : undefined,
      matched: Array.isArray(nodes) ? nodes.length > 0 : undefined,
      visible: Array.isArray(nodes)
        ? nodes.some((node) => isRecord(node) && node.visible === true)
        : undefined,
    };
  };
  return { head: edge("HEAD SENTINEL"), tail: edge("TRAILING SENTINEL") };
}

// Only the failure handler calls this. Never copy the private capture or its marker maps.
export function androidReleaseWearRelaunchFacts({
  stage,
  role,
  captureName,
  applicationId,
  capture,
}: {
  stage: string;
  role: string;
  captureName: string;
  applicationId: string;
  capture: unknown;
}) {
  if (
    stage !== "wear-relaunch" ||
    role !== "wear" ||
    captureName !== "wear-relaunch" ||
    !isRecord(capture) ||
    capture.phase !== "wear-relaunch"
  ) {
    return undefined;
  }
  const facts: Record<string, boolean | number> = {};
  if (
    typeof capture.activePackage === "string" &&
    /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/u.test(capture.activePackage)
  ) {
    facts.foregroundMatch = capture.activePackage === applicationId;
  }
  if (typeof capture.stateObserved === "boolean") {
    facts.stateObserved = capture.stateObserved;
  }
  // The stable test only collects state and both exact counts when it observes a ViewModel.
  if (capture.stateObserved === true) {
    for (const key of ["connected", "loading", "selectedSession"]) {
      if (typeof capture[key] === "boolean") {
        facts[key] = capture[key];
      }
    }
    for (const [key, markers] of [
      ["wearSecondModelCount", capture.exactAssistantMarkers],
      ["wearSecondVisibleCount", capture.visibleExactMarkers],
    ] as const) {
      const count = isRecord(markers) ? markers.WEAR_SECOND : undefined;
      if (typeof count === "number" && Number.isInteger(count) && count >= 0 && count <= 100) {
        facts[key] = count;
      }
    }
  }
  return Object.keys(facts).length ? facts : undefined;
}

export function androidReleaseNativeFacts(text: string) {
  const classes = [
    "AssertionError",
    "IllegalStateException",
    "NullPointerException",
    "StaleObjectException",
  ];
  return {
    unreachablePhoneEdge:
      /The rendered (head|tail) of the long phone reply was not reachable/u.exec(text)?.[1],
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
