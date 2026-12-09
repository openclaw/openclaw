import {
  closeOwnedStdioProcess,
  createBoundedLineFramer,
} from "openclaw/plugin-sdk/process-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { decodeAgyCatalog } from "./catalog.js";
import { prepareManagedAgyPlacement } from "./managed-placement.js";
import { checkStartupPolicy, hasManagedPolicy, managedNativeAgent } from "./native-policy.js";
import {
  acquireAgyProfile,
  AgyEnrollmentBusyError,
  prepareAgyLaunch,
  startAgyProcess,
} from "./native-process.js";
import {
  AgyVerificationRequired,
  googleAccountsUrl,
  readAgyVerificationFrame,
} from "./native-verification.js";
import { isAgyConversationId, runAgyTurn } from "./turn.js";

const limit = 1024 * 1024;
const setupResponse = "openclaw-ready";

export async function loadAgyCatalog(
  profile: string,
  signal: AbortSignal,
  assertCurrent: () => void,
  fileTokenStorage?: true,
) {
  const release = await acquireAgyProfile(profile, false, signal);
  try {
    // The profile can have a managed turn in another process.
    if (await hasManagedPolicy(profile)) {
      throw new AgyEnrollmentBusyError();
    }
    await using launch = await prepareAgyLaunch(profile, fileTokenStorage);
    await checkStartupPolicy(launch.home);
    const proc = await startAgyProcess(
      ["--output-format", "json", "models"],
      launch,
      signal,
      assertCurrent,
    );
    proc.onStderr(() => {});
    try {
      proc.stdin?.end();
      let stdout = "";
      let bytes = 0;
      await proc.consumeStdout((chunk) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > limit) {
          throw new Error("Antigravity model catalog exceeds the native size limit.");
        }
        stdout += chunk;
      });
      if ((await proc.wait()).code !== 0) {
        throw new Error("Antigravity could not list the models for this enrollment.");
      }
      assertCurrent();
      return decodeAgyCatalog(stdout);
    } finally {
      await closeOwnedStdioProcess(proc);
    }
  } finally {
    release();
  }
}

export async function loginAgyProfile(
  profile: string,
  signal: AbortSignal,
  assertCurrent: () => void,
  promptCode: (authorizationUrl: string) => Promise<string>,
  fileTokenStorage?: true,
) {
  const release = await acquireAgyProfile(profile, false, signal);
  try {
    await using launch = await prepareAgyLaunch(profile, fileTokenStorage);
    await checkStartupPolicy(launch.home);
    const proc = await startAgyProcess(
      ["acp", "--login", "--disable-telemetry"],
      launch,
      signal,
      assertCurrent,
      { requirePersonalSetupVersion: true },
    );
    proc.onStderr(() => {});
    const framer = createBoundedLineFramer(
      16_384,
      "Antigravity sign-in returned an oversized frame.",
    );
    let bytes = 0;
    let completed = false;
    try {
      const stdin = proc.stdin;
      if (!stdin) {
        throw new Error("Antigravity did not open its sign-in stream.");
      }
      await proc.consumeStdout(async (chunk) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > limit) {
          throw new Error("Antigravity sign-in exceeded the native output limit.");
        }
        for (const raw of framer.push(Buffer.from(chunk, "utf8"))) {
          if (completed) {
            continue;
          }
          const line = raw.toString("utf8").trim();
          if (!line.startsWith("https://")) {
            continue;
          }
          const url = googleAccountsUrl(line);
          if (
            !url ||
            url.pathname !== "/o/oauth2/auth" ||
            !url.searchParams.has("state") ||
            /\s/u.test(line)
          ) {
            throw new Error("Antigravity returned an unexpected sign-in destination.");
          }
          const code = (await promptCode(url.href)).trim();
          assertCurrent();
          if (!/^[\x21-\x7e]{1,2048}$/u.test(code)) {
            throw new Error("The Antigravity sign-in code was invalid.");
          }
          stdin.write(code + "\n");
          stdin.end();
          completed = true;
        }
      });
      const { code } = await proc.wait();
      assertCurrent();
      if (!completed || code !== 0) {
        throw new Error("Antigravity did not complete Google sign-in.");
      }
    } finally {
      await closeOwnedStdioProcess(proc, { force: !completed });
    }
  } finally {
    release();
  }
}

export async function checkAgySetup(
  params: {
    agentId: string;
    generation: string;
    model: string;
    fileTokenStorage?: true;
    signal: AbortSignal;
    assertCurrent: () => void;
  },
  mode: "startup" | "inference",
) {
  const signal = AbortSignal.any([params.signal, AbortSignal.timeout(45_000)]);
  const assertCurrent = () => {
    signal.throwIfAborted();
    params.assertCurrent();
  };
  await using placement = prepareManagedAgyPlacement({
    account: {
      agentId: params.agentId,
      profile: params.generation,
      fileTokenStorage: params.fileTokenStorage,
    },
    model: params.model,
    developerInstructions: "",
    toolNames: [],
    signal,
    assertCurrent,
  });
  if (mode === "inference") {
    try {
      const result = await runAgyTurn({
        open: (launchSignal, assertLaunchCurrent) =>
          placement.open(launchSignal, assertLaunchCurrent),
        expectedAgent: managedNativeAgent,
        requestedModel: params.model,
        prompt: "Reply with exactly " + setupResponse + ". Do not use tools.",
        signal,
        assertCurrent,
        bindConversation() {},
      });
      if (result.text.trim() !== setupResponse) {
        throw new Error("Antigravity did not return the expected setup test response.");
      }
      return { ready: true } as const;
    } catch (error) {
      if (error instanceof AgyVerificationRequired) {
        return { ready: false, action: error.action } as const;
      }
      throw error;
    }
  }
  const child = await placement.open(signal, assertCurrent);
  const framer = createBoundedLineFramer(limit, "Antigravity setup returned an oversized frame.");
  let outcome: { ready: true } | { ready: false; action?: string } | undefined;
  try {
    await child.consumeStdout(async (chunk) => {
      for (const raw of framer.push(Buffer.from(chunk))) {
        assertCurrent();
        if (outcome) {
          return;
        }
        const frame: unknown = JSON.parse(raw.toString("utf8"));
        if (
          isRecord(frame) &&
          frame.event === "init" &&
          typeof frame.conversation_id === "string" &&
          isAgyConversationId(frame.conversation_id) &&
          isRecord(frame.init) &&
          frame.init.model === params.model &&
          frame.init.agent === managedNativeAgent
        ) {
          outcome = { ready: true };
        } else {
          const verification = readAgyVerificationFrame(frame);
          if (!verification) {
            throw new Error("Antigravity did not acknowledge the selected account and model.");
          }
          outcome = { ready: false, action: verification.action };
        }
        // This phase uses the init acknowledgment as its result. Keep stdin
        // sealed and join the owned process before making the profile available.
        child.cancel();
      }
    });
  } finally {
    await child.close(true);
  }
  if (!outcome) {
    throw new Error("Antigravity stopped before verifying the selected model.");
  }
  return outcome;
}
