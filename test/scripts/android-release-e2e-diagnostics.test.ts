import { expect, it } from "vitest";
import {
  androidReleaseCommandFacts as commandFacts,
  androidReleaseErrorFacts as errorFacts,
  androidReleaseNativeFacts as nativeFacts,
} from "../../scripts/lib/android-release-e2e-diagnostics.js";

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

it.each([
  ["Could not HEAD 'https://private-host/private.module'", "metadata"],
  ["Could not GET 'https://private-host/private.aar?secret=private'", "artifact"],
  ["Could not download private.jar (private:private:1)", "artifact"],
  ["Could not resolve private:private:1", undefined],
])("classifies only observed Gradle resolution stages: %s", (message, stage) => {
  const facts = commandFacts("node", ["scripts/run-android-gradle.mts"], "", message);
  expect(facts.buildFailure).toBe("dependency-resolution");
  expect(facts.buildResolutionStage).toBe(stage);
  expect(JSON.stringify(facts)).not.toMatch(/private|secret|https/u);
});

it("recognizes a wrapper download timeout without classifying progress as failure", () => {
  const url = "https://services.gradle.org/distributions/gradle-9.8.2-bin.zip";
  const args = ["scripts/run-android-gradle.mts", "--version"];
  const progress = `Downloading from ${url}`;
  expect(commandFacts("node", args, progress, "").buildResolutionStage).toBeUndefined();
  const facts = commandFacts("node", args, progress, `${progress} failed: timeout (10000ms)`);
  expect(facts).toMatchObject({
    buildFailure: "dependency-resolution",
    buildResolutionStage: "distribution",
    buildResolutionCause: "timeout",
  });
  expect(facts.buildHttpStatus).toBeUndefined();
  expect(JSON.stringify(facts)).not.toMatch(/gradle-9|https/u);
});

it.each([
  ["private.jar", "artifact"],
  ["other.pom", undefined],
])("distinguishes repeated Gradle targets from competing downloads: %s", (target, stage) => {
  const facts = commandFacts(
    "node",
    ["scripts/run-android-gradle.mts"],
    "",
    `Could not get resource 'https://private-host/private.jar'.\n> Could not GET 'https://private-host/${target}'.\n> Read timed out`,
  );
  expect(facts.buildResolutionStage).toBe(stage);
  expect(facts.buildResolutionCause).toBe("timeout");
  expect(JSON.stringify(facts)).not.toMatch(/private|https/u);
});

it.each(["private-1.2.jar", "private.jar"])(
  "uses the nested request URL rather than display name %s",
  (name) => {
    const facts = commandFacts(
      "node",
      ["scripts/run-android-gradle.mts"],
      "",
      `Could not download ${name} (group:private:1.2)\n> Could not GET 'https://private-host/group/private/1.2/private-1.2.jar'.\n> Read timed out`,
    );
    expect(facts.buildResolutionStage).toBe("artifact");
    expect(facts.buildResolutionCause).toBe("timeout");
    expect(JSON.stringify(facts)).not.toMatch(/private|https/u);
  },
);

it.each([
  [
    "   > Could not GET 'https://private-host/private.pom'.\n      > Received status code 408 from server: Request Timeout",
    "metadata",
  ],
  [
    "Could not GET 'https://private-host/private.pom'.\nUnknownHostException: private-host\nReceived status code 408",
    undefined,
  ],
  [
    "Could not HEAD 'https://private-host/private.pom'.\n> UnknownHostException\nCould not GET 'https://private-host/other.jar'.\n> Received status code 408",
    "artifact",
  ],
])("uses only the HTTP status's enclosing request: %s", (message, stage) => {
  const facts = commandFacts("node", ["scripts/run-android-gradle.mts"], "", message);
  expect(facts.buildHttpStatus).toBe("408");
  expect(facts.buildResolutionStage).toBe(stage);
  expect(JSON.stringify(facts)).not.toMatch(/private|https/u);
});

it.each([
  ["Could not GET 'https://private/one.pom'.", "Received status code 408"],
  ["", "Could not GET 'https://private/one.pom'.\n\nReceived status code 408"],
  [
    "",
    "Could not download private.jar (group:private:1)\nCould not GET 'https://private/other.pom'.",
  ],
])("does not join independent Gradle failures: %s %s", (stdout, stderr) => {
  const facts = commandFacts("node", ["scripts/run-android-gradle.mts"], stdout, stderr);
  expect(facts.buildResolutionStage).toBeUndefined();
});

it("recognizes the wrapper's distribution HTTP failure, not a download progress line", () => {
  const url = "https://services.gradle.org/distributions/gradle-9.8.2-bin.zip";
  const args = ["scripts/run-android-gradle.mts", "--version"];
  const progress = `Downloading ${url}`;
  expect(commandFacts("node", args, progress, "").buildResolutionStage).toBeUndefined();
  const facts = commandFacts(
    "node",
    args,
    progress,
    `java.io.IOException: Server returned HTTP response code: 408 for URL: ${url}?token=private`,
  );
  expect(facts).toMatchObject({
    buildFailure: "dependency-resolution",
    buildResolutionStage: "distribution",
    buildHttpStatus: "408",
  });
  expect(JSON.stringify(facts)).not.toMatch(/gradle-9|private|token|https/u);
});

it.each([
  ["Could not GET 'https://private-host/private.jar'. Received status code 408", "artifact"],
  ["Received status code 408", undefined],
  [
    "Could not HEAD 'https://private/a.pom'; Could not GET 'https://private/b.jar'. Received status code 408",
    undefined,
  ],
])("does not assign another request's HTTP status to a metadata failure: %s", (failure, stage) => {
  const facts = commandFacts(
    "node",
    ["scripts/run-android-gradle.mts"],
    "Could not HEAD 'https://private-host/private.pom'\nUnknownHostException: private-host",
    failure,
  );
  expect(facts.buildHttpStatus).toBe("408");
  expect(facts.buildResolutionStage).toBe(stage);
  expect(JSON.stringify(facts)).not.toMatch(/private|https/u);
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
