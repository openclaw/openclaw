import { expect, it } from "vitest";
import {
  androidReleaseCommandFacts as commandFacts,
  androidReleaseErrorFacts as errorFacts,
  androidReleaseNativeFacts as nativeFacts,
  androidReleaseWearRelaunchFacts as wearFacts,
} from "../../scripts/lib/android-release-e2e-diagnostics.js";

const relaunch = {
  stage: "wear-relaunch",
  role: "wear",
  captureName: "wear-relaunch",
  applicationId: "private.app",
  capture: { phase: "wear-relaunch", stateObserved: true },
};

it.each([
  { stage: "wear-relaunch-launch" },
  { role: "phone" },
  { captureName: "wear-initial" },
  { capture: { ...relaunch.capture, phase: "wear-initial" } },
  { capture: { stateObserved: true } },
  { capture: null },
  { capture: [] },
])("rejects unrelated Wear captures: %j", (override) => {
  expect(wearFacts({ ...relaunch, ...override })).toBeUndefined();
});

it("does not infer visibility from reader data or expose invalid state", () => {
  const capture = {
    ...relaunch.capture,
    activePackage: "private.app",
    connected: "true",
    loading: 0,
    selectedSession: "private-session",
    reader: { visible: true },
    assistantMarkers: { WEAR_SECOND: 3 },
    exactAssistantMarkers: { WEAR_SECOND: 100 },
  };
  expect(wearFacts({ ...relaunch, capture })).toStrictEqual({
    stateObserved: true,
    foregroundMatch: true,
    wearSecondModelCount: 100,
  });
  for (const stateObserved of [false, "true"]) {
    expect(
      wearFacts({ ...relaunch, capture: { ...capture, stateObserved, activePackage: " " } }),
    ).toStrictEqual(stateObserved === false ? { stateObserved: false } : undefined);
  }
});

it("omits malformed and out-of-range exact marker counts", () => {
  for (const value of [
    -1,
    0.5,
    101,
    Infinity,
    Number.NaN,
    "1",
    true,
    null,
    [],
    { text: "private" },
  ]) {
    const markers = { WEAR_SECOND: value };
    expect(
      wearFacts({
        ...relaunch,
        capture: {
          ...relaunch.capture,
          exactAssistantMarkers: markers,
          visibleExactMarkers: markers,
        },
      }),
    ).toStrictEqual({ stateObserved: true });
  }
});

const phases = ["initial", "relaunch", "phone-restart", "long-reply", "reader"];
const phaseReady = (ready: boolean) => Object.fromEntries(phases.map((phase) => [phase, ready]));
const nativeDefaults = {
  class: "unknown",
  frames: [],
  processCrashed: false,
  instrumentationFailed: false,
  OKsingle: false,
  phaseReady: phaseReady(false),
};
function expectNative(text: string, expected: Record<string, unknown>) {
  const facts = nativeFacts(text);
  expect(facts).toEqual({ ...nativeDefaults, ...expected });
  expect(JSON.stringify(facts)).not.toMatch(
    /private|secret|token|UnknownException|INSTRUMENTATION_|Process crashed|OK \(1 test\)/iu,
  );
}

it.each([
  [
    "failed to copy /private/setup-secret: Permission denied",
    { permissionDenied: true, failedToCopy: true },
  ],
  ["No such file or directory: /private/setup-secret", { missingFile: true }],
  ["device offline: private-device", { deviceOffline: true }],
  ["Connection reset by peer: private-device", { connectionReset: true }],
  ["private-device timed out", { timeout: true }],
  ["adb: error: failed to get feature set: closed", { transportClosed: true }],
  ["adb: device 'private-device' not found", { deviceMissing: true }],
  ["adb: no devices/emulators found", { deviceMissing: true }],
  ["failed to stat remote object '/private/setup-secret'", { remoteStatFailure: true }],
  ["remote object '/private/setup-secret' does not exist", { remoteStatFailure: true }],
  ["protocol fault: private-device returned an unexpected response", { protocolFault: true }],
  [
    "failed to copy /private/setup-secret: No space left on device",
    { failedToCopy: true, noSpace: true },
  ],
])("redacts SDK facts from either stream: %s", (output, expected) => {
  for (const isStdout of [true, false]) {
    const stdout = isStdout ? output : "private-token";
    const stderr = isStdout ? "private-token" : output;
    const facts = commandFacts(
      "/private/sdk/adb",
      ["-s", "private-device", "pull", "/private/setup-secret", "/private/output"],
      stdout,
      stderr,
    );
    expect(facts).toMatchObject({ tool: "adb", operation: "pull", ...expected });
    expect(JSON.stringify(facts)).not.toMatch(/private|secret|token/u);
  }
});

it.each([
  ["Could not resolve private-artifact: status code 503", "dependency-resolution", "503"],
  ["Gradle build daemon disappeared unexpectedly: private-detail", "daemon", undefined],
  ["Compilation error: private-source", "compilation", undefined],
  ["SDK location not found: private-path", "sdk", undefined],
  ["Unsupported class file: private-class", "java-version", undefined],
  ["Cannot find package private-package", "module-resolution", undefined],
  ["SSLHandshakeException: private-host", "tls", undefined],
  ["Timeout waiting to lock private-cache", "lock", undefined],
  ["private-failure status code 999", "unknown", undefined],
])("retains only classified build facts: %s", (output, buildFailure, buildHttpStatus) => {
  const facts = commandFacts("node", [], output, "private-token");
  expect(facts).toMatchObject({ buildFailure, buildHttpStatus });
  expect(JSON.stringify(facts)).not.toMatch(/private|artifact|detail|source|package|host|999/u);
});

it.each([
  ["java.net.UnknownHostException: private-host", "dns"],
  ["javax.net.ssl.SSLHandshakeException: private-certificate", "tls"],
  ["java.net.ConnectException: Connection refused to private-host", "connection-refused"],
  ["java.net.SocketTimeoutException: Read timed out from private-host", "timeout"],
  ["java.net.ConnectException: Connection timed out to private-host", "timeout"],
  ["No matching variant of private-group:private-artifact:1.0 was found", "variant"],
  ["Could not find private-group:private-artifact:1.0", "missing-artifact"],
])("retains the nested dependency-resolution cause without its contents: %s", (cause, expected) => {
  const facts = commandFacts(
    "node",
    ["private-argument"],
    `Could not resolve private-group:private-artifact:1.0.\n${cause}`,
    "private-token",
  );
  expect(facts).toMatchObject({
    buildFailure: "dependency-resolution",
    buildResolutionCause: expected,
  });
  expect(JSON.stringify(facts)).not.toMatch(/private|certificate|argument/u);
});

const launcher = "scripts/run-android-gradle.mts";
const metadata = "Could not HEAD 'https://private/example.pom'.";
const artifact = "Could not GET 'https://private/example-1.jar'.";
const download = "Could not download example.jar (group:example:1)";
const resource = "Could not get resource 'https://private/example-1.jar'.";
const status = "Received status code 408 from server: Request Timeout";
const distribution = "https://services.gradle.org/distributions/gradle-9.8.2-bin.zip";
const progress = `Downloading ${distribution}`;
const frame = "\n at org.gradle.wrapper.Download.downloadInternal(Download.java:1)";
const refused = "java.net.ConnectException: Connection refused";
const missing = "java.io.FileNotFoundException: https://private/asset?token=private";
const httpError = "Server returned HTTP response code: 408 for URL:";

it.each([
  ["Could not HEAD 'https://private/example.module'", "metadata", undefined],
  ["Could not GET 'https://private/example.aar?secret=private'", "artifact", undefined],
  [download, "artifact", undefined],
  ["Could not resolve private:private:1", undefined, undefined],
  [`${download}\n${metadata}`, undefined, undefined],
  [`${resource}\n> ${artifact}\n> Read timed out`, "artifact", "timeout"],
  [`${resource}\n> ${metadata}\n> Read timed out`, undefined, "timeout"],
  [`${download}\n> ${artifact}\n> Read timed out`, "artifact", "timeout"],
  [`${download}\n> Read timed out\n> ${metadata}`, undefined, "timeout"],
  [`Could not download example-1.jar\n> ${artifact}\n> Read timed out`, "artifact", "timeout"],
  [`Downloading from ${distribution} failed: timeout (10000ms)`, "distribution", "timeout"],
] as const)("classifies Gradle failures without guessing a target: %s", (message, stage, cause) => {
  const facts = commandFacts("node", [launcher], "", message);
  expect(facts.buildFailure).toBe("dependency-resolution");
  expect(facts.buildResolutionStage).toBe(stage);
  expect(facts.buildResolutionCause).toBe(cause);
  expect(facts.buildHttpStatus).toBeUndefined();
  expect(JSON.stringify(facts)).not.toMatch(/private|secret|example|gradle-9|https/u);
});

it.each([
  [`${metadata}\n  > ${status}`, "metadata"],
  [`${metadata}\r\nCaused by: Server returned HTTP response code: 408`, "metadata"],
  [`${metadata}\nUnknownHostException\n${status}`, undefined],
  [`${metadata}\nUnknownHostException\n${artifact}\n> ${status}`, "artifact"],
  [`${metadata}\n\n${status}`, undefined],
  [`${metadata}; ${artifact} ${status}`, undefined],
  [`${artifact} ${status}`, "artifact"],
  [status, undefined],
  [`${httpError} ${distribution}?token=private`, "distribution"],
])("binds Gradle HTTP status to the failed request: %s", (message, stage) => {
  const facts = commandFacts("node", [launcher], metadata, message);
  expect(facts.buildHttpStatus).toBe("408");
  expect(facts.buildResolutionStage).toBe(stage);
  expect(JSON.stringify(facts)).not.toMatch(/private|example|gradle-9|token|https/u);
});

it.each([
  ["", `java.io.FileNotFoundException: ${distribution}`, "distribution", undefined],
  [progress, missing, "distribution", undefined],
  [progress, refused + frame, "distribution", undefined],
  [
    progress,
    "java.io.FileNotFoundException: private.part (Permission denied)" + frame,
    undefined,
    undefined,
  ],
  [progress, `${refused}\n at other.Client.connect(Client.java:1)`, undefined, undefined],
  [progress, `${httpError} https://private/asset`, "distribution", "408"],
  ["", missing, undefined, undefined],
  [progress, "", undefined, undefined],
  [`Downloading from ${distribution}`, "", undefined, undefined],
])("classifies only failed wrapper downloads: %s %s", (stdout, stderr, stage, code) => {
  const facts = commandFacts("node", [launcher, "--version"], stdout, stderr);
  expect(facts.buildResolutionStage).toBe(stage);
  expect(facts.buildFailure).toBe(stage ? "dependency-resolution" : "unknown");
  expect(facts.buildHttpStatus).toBe(code);
  if (stderr.startsWith(refused)) {
    expect(facts.buildResolutionCause).toBe("connection-refused");
  }
  expect(JSON.stringify(facts)).not.toMatch(/private|https|token/u);
});

it("identifies only known public build repositories and drops URL paths, queries and unknown hosts", () => {
  const facts = commandFacts(
    "node",
    [],
    "Could not get resource 'https://dl.google.com/private-artifact?token=private-token'\n" +
      "https://repo.maven.apache.org/maven2/private-group\n" +
      "https://plugins.gradle.org/m2/private-group\n" +
      "https://services.gradle.org/distributions/private-version\n" +
      "https://api.nuget.org/v3-flatcontainer/private-group\n" +
      "https://dl.google.com.private-host/private-artifact",
    "",
  );
  expect(facts.buildRepositories).toEqual([
    "google",
    "maven-central",
    "gradle-plugins",
    "gradle-distribution",
    "nuget",
  ]);
  expect(JSON.stringify(facts)).not.toMatch(/private|https|token/u);
  expect(
    commandFacts("node", [], "https://dl.google.com.private-host/secret", "").buildRepositories,
  ).toEqual([]);
});

it("drops unknown tool, operation, output and phase names", () => {
  expect(
    commandFacts("/private/unknown-secret", ["secret"], "private-token", "private-secret"),
  ).toMatchObject({ tool: "other", operation: "other" });
  expectNative(
    "private.UnknownException: private-token\n at private.Secret(secret.kt:5)\n" +
      "OPENCLAW_ANDROID_PHASE_READY private-secret\nOPENCLAW_ANDROID_PHASE_READY initial-private-token\n",
    {},
  );
});

it("publishes known managed failures without messages, causes or arbitrary codes", () => {
  const error = Object.assign(new Error("private-token"), {
    code: "ETIMEDOUT",
    cause: new Error("private-secret"),
  });
  expect(errorFacts(error)).toEqual({ class: "Error", code: "ETIMEDOUT" });
  error.name = "private-name";
  error.code = "private-code";
  expect(errorFacts(error)).toEqual({ class: "unknown", code: undefined });
  expect(errorFacts({ message: "private", code: "ETIMEDOUT" })).toEqual({
    class: "unknown",
    code: undefined,
  });
});

it("redacts native source locations", () => {
  expectNative(
    "java.lang.AssertionError: private-token\n at ai.openclaw.wear.AndroidReleaseWearTest.releasePhase(AndroidReleaseWearTest.kt:121)\n at private.Secret(secret.kt:5)\n at ai.openclaw.release.ReleaseValidationUi.read(ReleaseValidationUi.kt:88)",
    {
      class: "AssertionError",
      frames: [
        { file: "AndroidReleaseWearTest.kt", line: 121 },
        { file: "ReleaseValidationUi.kt", line: 88 },
      ],
    },
  );
});

it.each([
  ["INSTRUMENTATION_RESULT: shortMsg=Process crashed.\nprivate-token", "processCrashed"],
  ["INSTRUMENTATION_FAILED: private-token", "instrumentationFailed"],
  ["OK (1 test)\nprivate-token", "OKsingle"],
])("retains native terminal facts for %s without raw results", (text, expected) => {
  expectNative(phases.map((phase) => `OPENCLAW_ANDROID_PHASE_READY ${phase}\n`).join("") + text, {
    [expected]: true,
    phaseReady: phaseReady(true),
  });
});
