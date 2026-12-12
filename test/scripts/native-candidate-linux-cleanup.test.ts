import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

const helper = fileURLToPath(
  new URL("../../scripts/lib/native-candidate-linux.py", import.meta.url),
);
const fixture = String.raw`
import importlib.util
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("candidate", sys.argv[1])
candidate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(candidate)
scenario = sys.argv[2]
owner = "a" * 24
remaining = {"container", "network", "volume"}
calls = []

def fake_docker(*args, **kwargs):
    kind, action, *rest = args
    if kind == "ps":
        return SimpleNamespace(stdout=b"private-container")
    if kind == "info":
        return SimpleNamespace()
    calls.append((kind, action))
    if action == "inspect":
        if kind not in remaining:
            return SimpleNamespace(returncode=1, stderr=b"no such private-resource")
        label = "private-unowned" if kind == "network" and scenario == "unowned" else owner
        info = {"Labels": {candidate.LABEL: label}}
        return SimpleNamespace(returncode=0, stdout=json.dumps([dict(info, Config=info)]).encode())
    assert action == "rm", args
    if kind == "volume" and scenario == "killed":
        os.kill(os.getpid(), signal.SIGKILL)
    if not (kind == "volume" and scenario == "survived"):
        remaining.remove(kind)

candidate.docker = fake_docker
candidate.iptables = lambda *args, **kwargs: SimpleNamespace(returncode=int(not kwargs.get("check", True)))
with tempfile.TemporaryDirectory(prefix="candidate-cleanup-", dir=sys.argv[3]) as scratch:
    root = Path(scratch) / "private-root"
    root.mkdir(mode=0o700)
    metadata = root / "boundary.json"
    metadata.write_text(json.dumps({"version": 1, "owner": owner}))
    metadata.chmod(0o600)
    try:
        candidate.cleanup(SimpleNamespace(root=root))
    except RuntimeError as error:
        if scenario == "unowned":
            assert "unrelated network" in str(error) and ("network", "rm") not in calls
        elif scenario == "survived":
            assert "volume survived removal" in str(error)
        else:
            raise
        assert metadata.exists()
    else:
        assert scenario == "ok" and not remaining and not root.exists()
`;

it.skipIf(process.platform !== "linux").each(["ok", "survived", "unowned", "killed"])(
  "records safe owned Docker cleanup facts for %s",
  (scenario) => {
    const result = spawnSync(
      "python3",
      ["-B", "-c", fixture, helper, scenario, dirs.make("candidate-cleanup-")],
      {
        encoding: "utf8",
        timeout: 5000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.stderr).not.toContain("private-");
    if (scenario === "unowned") {
      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain("network-remove start");
      expect(result.stderr).not.toContain("volume-inspect start");
      return;
    }
    for (const kind of ["container", "network", "volume"]) {
      const operation = "candidate-docker-cleanup " + kind + "-remove";
      expect(result.stderr).toContain(operation + " start\n");
      if (scenario === "killed" && kind === "volume") {
        expect(result.signal).toBe("SIGKILL");
        expect(result.stderr.endsWith(operation + " start\n")).toBe(true);
        return;
      }
      expect(result.stderr).toMatch(new RegExp(operation + " finish outcome=ok elapsed_ms=\\d+"));
      const outcome = scenario === "survived" && kind === "volume" ? "failed" : "ok";
      expect(result.stderr).toMatch(
        new RegExp(
          "candidate-docker-cleanup " +
            kind +
            "-confirm-absence finish outcome=" +
            outcome +
            " elapsed_ms=\\d+",
        ),
      );
    }
    expect(result.status).toBe(0);
  },
);
