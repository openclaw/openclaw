import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  buildMinimalGatewayHelloOkPayload,
  closeMinimalGatewayServer,
  parseMinimalGatewayRequestFrame,
  sendMinimalGatewayConnectChallenge,
  sendMinimalGatewayResponse,
} from "../gateway/minimal-gateway.test-helpers.js";
import { createUpdateRunRecordFixture } from "../infra/update-run-record.test-support.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { startRuntimePty } from "../tui/tui-pty-test-support.js";
import { writeLauncher } from "../update/launcher.js";
import { createBuiltRuntime } from "./doctor-config-preflight.process.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const offer = "Update OpenClaw from git before running doctor?";
const handoff = "Continuing Doctor with the active OpenClaw release.";
const maintenance = "Pause the managed Gateway while you review repairs?";
const repair = "Apply recommended config repairs now?";

it.runIf(process.platform === "linux")(
  "resumes the selected Git release in the original PTY without authorizing a repair",
  async () => {
    const home = fs.realpathSync(dirs.make("doctor-update-handoff-"));
    const state = path.join(home, ".openclaw-doctor-repro");
    const prefix = path.join(state, "git-install");
    function release(name: string) {
      const root = createBuiltRuntime(path.join(prefix, "releases", name), undefined, {
        copyDirectories: true,
        emptyExtensions: true,
      });
      execFileSync("git", ["init", "--quiet", root]);
      const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
        version: string;
      };
      fs.writeFileSync(
        path.join(root, "dist", "build-info.json"),
        JSON.stringify({ version: version + "-" + name }),
      );
      return root;
    }
    const caller = release("caller");
    const selected = release("selected");
    const launcher = await writeLauncher(prefix);
    const slot = path.join(prefix, "openclaw");
    fs.symlinkSync(caller, slot, "junction");
    const { claim, listener, releaseListener } = await reserveTestPortListener({
      offsets: [0],
      createListener: createServer,
    });
    const wss = new WebSocketServer({ server: listener });
    try {
      const config = path.join(state, "openclaw.json");
      const configBytes = JSON.stringify({
        gateway: {
          mode: "local",
          port: claim.port,
          auth: { mode: "token", token: "doctor-pty-fixture" },
        },
      });
      fs.writeFileSync(config, configBytes, { mode: 0o600 });
      const result = createUpdateRunRecordFixture("doctor-pty", { status: "succeeded" });
      const requests: string[] = [];
      wss.on("connection", (ws) => {
        ws.on("message", (data) => {
          const { id, method, params } = parseMinimalGatewayRequestFrame(data);
          if (!id || !method) {
            return;
          }
          if (method === "connect") {
            sendMinimalGatewayResponse(ws, id, buildMinimalGatewayHelloOkPayload());
          } else if (method === "update.run") {
            requests.push(method);
            if (requests.length === 1) {
              fs.unlinkSync(slot);
              fs.symlinkSync(selected, slot, "junction");
            }
            sendMinimalGatewayResponse(ws, id, { ok: true, runId: result.runId });
          } else if (method === "update.runs.get" && params?.runId === result.runId) {
            requests.push(method);
            sendMinimalGatewayResponse(ws, id, { run: result });
          } else {
            ws.send(
              JSON.stringify({
                type: "res",
                id,
                ok: false,
                error: { code: "UNAVAILABLE", message: "Unsupported fixture request" },
              }),
            );
          }
        });
        sendMinimalGatewayConnectChallenge(ws);
      });

      const run = await startRuntimePty(
        resolveTestNodeExecPath(),
        [launcher, "--profile", "doctor-repro", "doctor"],
        {
          cwd: home,
          env: {
            ...Object.fromEntries(Object.keys(process.env).map((key) => [key, undefined])),
            PATH: process.env.PATH,
            HOME: home,
            USERPROFILE: home,
            NO_COLOR: "1",
          },
          exitTimeoutMs: 15_000,
          outputTimeoutMs: 30_000,
        },
      );
      try {
        await run.waitForOutput("-caller (");
        await run.waitForOutput(offer);
        await run.write("\r");
        await run.waitForOutput(handoff);
        await run.waitForOutput("-selected (");
        await run.waitForOutput(maintenance);
        await run.write("\r");
        await run.waitForOutput(repair);
        expect(run.visibleOutput().split(handoff).at(-1)).not.toContain(offer);
        expect(requests).toEqual(["update.run", "update.runs.get"]);
        expect(fs.realpathSync(slot)).toBe(selected);
        await run.write("n");
        // Wait until Doctor processes the answer, not merely until the PTY accepts the key.
        await run.waitForOutput("openclaw --profile doctor-repro doctor --fix");
        expect(fs.readFileSync(config, "utf8")).toBe(configBytes);
      } finally {
        await run.forceKill();
      }
    } finally {
      await closeMinimalGatewayServer(wss);
      await releaseListener();
    }
  },
  120_000,
);
