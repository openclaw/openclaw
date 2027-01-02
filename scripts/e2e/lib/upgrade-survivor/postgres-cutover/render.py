"""Project the pinned installed-driver and package builder into a new directory."""

import hashlib
import json
import os
import re
import stat
import sys
from pathlib import Path


def stock(repo, name, digest):
    data = (repo / "scripts/e2e/lib/upgrade-survivor" / name).read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"stock fixture changed: {name}")
    return data.decode()


def split(source, anchor):
    if source.count(anchor) != 1:
        raise ValueError(f"expected exactly one fixture anchor: {anchor!r}")
    return source.split(anchor)


def replace(source, anchor, replacement):
    return replacement.join(split(source, anchor))


def section(source, start, end, replacement=""):
    before, tail = split(source, start)
    _, after = split(tail, end)
    return before + replacement + end + after


def package_fixture(repo):
    source = stock(repo, "release-fixture.mjs", "f3cd1aa4852b63294aa91b59711777ba8d4f624e399dd671226dd58d6bffdf85")
    source = replace(source, '"../../../lib/release-changelog.mjs"', '"./release-changelog.mjs"')
    header, main = split(source, "const [repo, sourceTarball, directory]")
    archive, tail = split(main, "const sourceManifest =")
    transform, build = split(tail, "const env = {")
    archive = replace(archive, "const previous = {", "const previous = {\n  announcedSchema: manifest.openclaw.schemaVersions.state,")
    archive = section(archive, "assert(previous.buildId && previous.commit,", "const tree =", r"""
const admission = JSON.parse(fs.readFileSync(path.join(path.dirname(sourceTarball), "admission.json"), "utf8"));
const sourceCommit = admission.source;
assert.match(sourceCommit, /^[a-f0-9]{40}$/u);
assert.equal(previous.buildId, admission.buildId);
assert.equal(previous.commit, admission.packageCommit);
assert(previous.commit === sourceCommit || (previous.commit === null && /^[a-f0-9]{64}$/u.test(admission.manifestSha256)));
assert.equal(execFileSync("git", ["rev-parse", "HEAD"], {cwd:repo, encoding:"utf8"}).trim(), sourceCommit);
""")
    build = replace(build, "GIT_COMMIT: previous.commit,", "GIT_COMMIT: sourceCommit,")
    build = replace(build, "assert.equal(nextBuild.commit, previous.commit);", "assert.equal(nextBuild.commit, sourceCommit);")
    build = replace(build, "      previous,\n      next: {", "      sourceCommit,\n      previous,\n      next: { commit: nextBuild.commit,")
    transform = replace(transform, "const agentSchema = previous.agentSchema + 1;", "const agentSchema = previous.agentSchema;")
    transform = section(transform, "const ddl =", 'patch(\n  "src/state/openclaw-schema-versions.ts",\n  `export const OPENCLAW_STATE_SCHEMA_VERSION =')
    transform = section(transform, "fs.appendFileSync", 'patch(\n  "scripts/lib/sqlite-schema-inputs.mts",\n  `for (const version')
    transform, _ = split(transform, 'patch(\n  "src/state/openclaw-schema-versions.ts",\n  `export const OPENCLAW_AGENT_SCHEMA_VERSION =')
    transform += r"""
patch("scripts/generate-postgres-schema.mts",
  `name === "state" && stateSchemaVersion === ${previous.schema}`,
  `name === "state" && (stateSchemaVersion === ${previous.schema} || stateSchemaVersion === ${schema})`);
const insertion = "  ];\n}\n\nexport const stateEngineSchema:";
const crossesWithdrawal = withdrawnSchema === previous.schema + 1;
const fromSchema = crossesWithdrawal ? "stateEngineSchema.postgresWithdrawal!.fromSchema" : "statePostgresSchema";
const bridge = crossesWithdrawal ? `    {
      version: ${withdrawnSchema},
      fromSchema: statePostgresSchema,
      schema: ${fromSchema},
      sql: "DROP INDEX idx_meeting_transcript_sessions_id; DROP INDEX idx_state_leases_expiry;" + statePostgresVersionSql(${withdrawnSchema}),
    },
` : "";
patch("src/state/openclaw-state-db-engine.ts", insertion,
  `${bridge}    {
      version: ${schema},
      fromSchema: ${fromSchema},
      schema: statePostgresSchema,
      sql: ${crossesWithdrawal ? "withdrawnStatePostgresIndexes + " : ""}statePostgresVersionSql(${schema}) +
        "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES ('proof.cutover.migrated', 'true', 1);",
    },
${insertion}`);
const transport = "    const transport = await createGatewayHttpTransport({";
patch("src/gateway/server-start.ts", transport,
  `    if (process.env.OPENCLAW_LAUNCHER_IPC === "1" && process.env.OPENCLAW_STATE_DIR === "/home/appuser/.openclaw") {
      const fs = await import("node:fs");
      if (fs.existsSync("/.dockerenv") && fs.existsSync("/home/appuser/.openclaw/cutover-arm.json")) {
        let witnessAttempt = 0;
        try {
          const trial = JSON.parse(fs.readFileSync("/home/appuser/.openclaw/git-install/releases/.trial", "utf8"));
          if (trial.phase === "trial" && (trial.attempts === 1 || trial.attempts === 2) &&
              typeof trial.runId === "string" && /^[0-9a-f-]{36}$/.test(trial.runId)) {
            fs.writeFileSync("/tmp/cutover-evidence/witness-hook-" + trial.attempts + ".json",
              JSON.stringify({runId: trial.runId, pid: process.pid}), {flag: "wx", mode: 0o644});
            witnessAttempt = trial.attempts;
          }
        } catch {}
        (await import("node:child_process")).execFileSync(process.execPath,
          ["/proof/observe.mjs", "witness", String(process.pid), String(witnessAttempt)], {stdio: "inherit", timeout: 30000});
        process.stderr.write("fixture: verified committed PostgreSQL migration before listen\\n", () => process.exit(73));
        await new Promise<never>(() => {});
      }
    }
${transport}`);
return {schema, agentSchema};
"""
    return (
        header + "export function projectSource(tree, manifest, previous) {\nconst sourceManifest ="
        + transform + "}\n\nif (import.meta.main) {\nconst [repo, sourceTarball, directory]" + archive
        + "const {schema, agentSchema} = projectSource(tree, manifest, previous);\nconst env = {"
        + build + "}\n"
    )


def driver(repo):
    source = stock(repo, "published-driver.mjs", "8cd906652d57ed382c66759a5a1b17604d02fab1c631fade8ef980c6b7ab5af8")
    source = section(source, "const requestedDriver = parseReleaseVersion(driverTag);", "const candidate = fs.realpathSync(candidateArg);")
    source = replace(source, "const env = {", """const env = {
  OPENCLAW_DATABASE_DSN: process.env.OPENCLAW_UPGRADE_TEST_POSTGRES_DSN,""")
    marker = r'fs.writeFileSync(path.join(artifacts, "phase.txt"), `${name}\n`);'
    source = replace(source, marker, "markPhase(name);")
    source = replace(source, "let commandSignal;", """let commandSignal;
let phaseFrozen = false;
function markPhase(name) {
  if (!phaseFrozen) { """ + marker + """ }
}""")
    source = replace(source, "function markPhase(name) {", r"""function recordFailureLocation(error) {
  const sources = new Map([
    [new URL("/proof/qualify.mjs", import.meta.url).href, "qualify"],
    [new URL("/proof/observe.mjs", import.meta.url).href, "observe"],
    [import.meta.url, "driver"],
  ]);
  let location = null;
  if (error instanceof Error && typeof error.stack === "string") {
    for (const frame of error.stack.slice(0, 8192).split("\n")) {
      const match = /^\s*at (?:[^()]*\()?([^()]+):([1-9][0-9]{0,5}):([1-9][0-9]{0,5})\)?$/u.exec(frame);
      const source = match && sources.get(match[1]);
      if (source) {
        location = { source, line: Number(match[2]), column: Number(match[3]) };
        break;
      }
    }
  }
  try { writeJson("failure-location", location); } catch {}
}
function markPhase(name) {""")
    source = replace(source, "  return result;\n}\n\nfunction output", '  markPhase("assertions");\n  return result;\n}\n\nfunction output')
    source = replace(source, r'fs.writeFileSync(path.join(artifacts, "phase.txt"), `${failures[0].command ?? "assertions"}\n`);',
                     'markPhase(failures[0].command ?? "assertions");')
    source = section(source, "    let driverVersion = driverTag;", "    const updateTo = async", """
    markPhase("driver-inputs");
    const { qualify, inputs, assertFresh } = await import("/proof/qualify.mjs");
    const bound = await inputs("/inputs", driverTag);
    assert.equal(candidate, "/inputs/next.tgz");
    assert.equal(observation, undefined);
    assert(!legacySqlite && !scopedRestore && !linkedRoot && !ownedPrefix && !followUp && !crashGateway);
    assert(env.OPENCLAW_DATABASE_DSN);
    await run("install-driver", "npm", ["install", "-g", "/inputs/t.tgz", "--no-fund", "--no-audit"]);
    markPhase("installed-identity");
    assert.equal(readJson(path.join(packageRoot, "package.json")).version, driverTag);
    const driverBuild = readJson(path.join(packageRoot, "dist/build-info.json"));
    assert.equal(driverBuild.buildId, bound.previous.buildId);
    assert.equal(driverBuild.commit, bound.previous.commit);
    markPhase("postgres-fresh");
    await assertFresh(packageRoot, env.OPENCLAW_DATABASE_DSN, process.env.CUTOVER_MODE);
    markPhase("assertions");
    const driverVersion = driverTag, reportsRun = true;
""")
    source = section(source, '    if (differential && driverVersion === "2026.9.9")', "    const port = await freePort();")
    source = replace(source, "commandEnv = env, cwd = root) {", "commandEnv = env, cwd = root, onStdout) {")
    source = replace(source, 'stdio: ["ignore", out, err]', 'stdio: ["ignore", onStdout ? "pipe" : out, err]')
    source = replace(source, 'onReady: (child) =>\n        child.once("exit",', """onReady: (child) => {
        if (onStdout) {
          child.stdout.on("data", (chunk) => {
            try {
              fs.writeFileSync(out, chunk);
              if (!failure) { onStdout(chunk); }
            } catch (error) {
              failure ??= toErrorObject(error, "Invalid capture RPC output");
            }
          });
        }
        child.once("exit",""")
    source = replace(source, "result.signal = signal;\n        }),", "result.signal = signal;\n        });\n      },")
    source = replace(source, "const gateway = async (name, method, params) =>", "const gateway = async (name, method, params, onStdout) =>")
    source = replace(source, "JSON.stringify(params),\n      ]);\n      return output(name);",
                     "JSON.stringify(params),\n      ], false, env, root, onStdout);\n      return output(name);")
    source = replace(source, "    let config = {", """    let config = {
      database: {engine: "postgres", postgres: {connection: {source:"env", provider:"default", id:"OPENCLAW_DATABASE_DSN"},
        schemaPrefix:"cutover_"+randomUUID().replaceAll("-","").slice(0,8)}},
      update: {checkOnStart:false},""")
    source = section(source, "    const sessions = [];", "  } catch (error) {\n    if (!failures.includes(error))", """
    await qualify({bound, mode:process.env.CUTOVER_MODE, state, artifacts, packageRoot, bin, env, run, updateTo,
      ready, port, probe, gateway, servicePid, beforePid, workspace:config.agents.entries.main.workspace, writeJson, output});
""")
    return replace(source, "  } catch (error) {\n    if (!failures.includes(error))",
                   "  } catch (error) {\n    recordFailureLocation(error);\n    phaseFrozen = true;\n    if (!failures.includes(error))")


def has_logical_min_reader(ddl):
    _, table = split(ddl, 'CREATE TABLE "schema_meta" (\n')
    body, end, _ = table.partition("\n);")
    require(end)
    columns = set()
    for line in body.splitlines():
        if line == '  PRIMARY KEY ("meta_key")':
            continue
        field = re.fullmatch(r'  "([a-z_][a-z0-9_]*)" [^,]+,', line)
        require(field and field[1] not in columns)
        columns.add(field[1])
    require({"meta_key", "schema_version"} <= columns)
    return "min_reader" in columns


def public_builds(admission_path, schemas_json, fixture_path, ddl):
    admission = json.loads(admission_path.read_bytes())
    schemas = json.loads(schemas_json)
    version, build_id, source = admission["version"], admission["buildId"], admission["source"]
    match = re.fullmatch(r"([0-9]+)\.([0-9]+)\.([0-9]+)(?:-[A-Za-z0-9_.-]+)?", version)
    if (not match or len(version) > 96 or not re.fullmatch(r"[A-Za-z0-9_.-]{1,96}", build_id)
            or not re.fullmatch(r"[0-9a-f]{40}", source)
            or admission["packageCommit"] not in (None, source)):
        raise ValueError()
    state, agent = schemas["state"], schemas["agent"]
    if not all(type(v) is int and 0 < v < 2**53 - 1 for v in (state, agent)):
        raise ValueError()
    previous = {"version": version, "buildId": build_id, "commit": admission["packageCommit"],
                "schema": 42 if state == 43 else state, "announcedSchema": state, "agentSchema": agent}
    major, minor, patch = match.groups()
    next_build = {"version": f"{major}.{minor}.{int(patch) + 1}-beta.1",
                  "buildId": f"{build_id}-schema-{state + 1}"[:96], "commit": source,
                  "schema": state + 1, "agentSchema": agent}
    if (int(patch) >= 2**53 - 1 or len(next_build["version"]) > 96
            or next_build["buildId"] == build_id):
        raise ValueError()
    with fixture_path.open("rb") as stream:
        data = stream.read(16385)
    if len(data) > 16384:
        raise ValueError()
    fixture = json.loads(data)
    if fixture["sourceCommit"] != source:
        raise ValueError()
    for key, expected in (("previous", previous), ("next", next_build)):
        if any(type(fixture[key][k]) is not type(v) or fixture[key][k] != v for k, v in expected.items()):
            raise ValueError()
    return {"sourceCommit": source, "previous": previous, "next": next_build,
            "hasLogicalMinReader": has_logical_min_reader(ddl)}


UUID = r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}"
CLONE = r"restore_[a-f0-9]{12}4[a-f0-9]{3}[89ab][a-f0-9]{15}"
SHA = r"[a-f0-9]{64}"
LIVE = "/home/appuser/.openclaw/state/openclaw.sqlite"


def require(condition):
    if not condition:
        raise ValueError()


def same(actual, expected):
    require(type(actual) is type(expected) and actual == expected)
    return expected


def matching(value, pattern):
    require(isinstance(value, str) and re.fullmatch(pattern, value))
    return value


def integer(value, low, high):
    require(type(value) is int and low <= value <= high)
    return value


def bounded_file(path, limit, *, single_link=False):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= limit)
        require(not single_link or info.st_nlink == 1)
        data = stream.read(limit + 1)
    require(len(data) == info.st_size)
    return data


def diagnostic_record(path):
    def unique(pairs):
        obj = dict(pairs)
        require(len(obj) == len(pairs))
        return obj

    try:
        data = bounded_file(path, 512, single_link=True)
        obj = json.loads(data, object_pairs_hook=unique)
        require(isinstance(obj, dict))
        return obj
    except FileNotFoundError:
        return "missing"
    except PermissionError:
        return "unreadable"
    except (OSError, ValueError, TypeError, RecursionError):
        return "rejected"


def observe_location(obj):
    return {"source": same(obj["source"], "observe"),
            "line": integer(obj["line"], 1, 999999), "column": integer(obj["column"], 1, 999999)}


def witness_view(root):
    capture = diagnostic_record(root / "during-capture-rpc.json")
    run = None
    binding = capture if isinstance(capture, str) else "rejected"
    if isinstance(capture, dict) and set(capture) == {"runId", "method", "seed"}:
        try:
            same(capture["method"], "voicewake.get")
            matching(capture["seed"], "cutover-seed-" + UUID)
            run = matching(capture["runId"], UUID)
            binding = "matched"
        except ValueError:
            pass
    view = {"binding": binding}
    for n in (1, 2):
        hook = diagnostic_record(root / f"witness-hook-{n}.json")
        fault = diagnostic_record(root / f"witness-fault-{n}.json")
        pid = None
        if isinstance(hook, dict):
            try:
                require(set(hook) == {"pid", "runId"})
                owner = integer(hook["pid"], 2, 4194304)
                if matching(hook["runId"], UUID) == run:
                    pid, hook = owner, "matched"
                else:
                    hook = "unbound"
            except ValueError:
                hook = "rejected"
        if isinstance(fault, dict):
            try:
                require(set(fault) == {"pid", "source", "line", "column"})
                loc = observe_location(fault)
                fault = loc if integer(fault["pid"], 2, 4194304) == pid else "unbound"
            except ValueError:
                fault = "rejected"
        view[f"hook{n}"], view[f"fault{n}"] = hook, fault
    return view


def app_witness_view(root):
    view = diagnostic_record(root / "app-view.json")
    if isinstance(view, str):
        return view
    try:
        require(set(view) == {"binding", "hook1", "fault1", "hook2", "fault2"})
        unknown = ("missing", "unreadable", "rejected")
        require(view["binding"] in (*unknown, "matched"))
        for n in (1, 2):
            hook, fault = view[f"hook{n}"], view[f"fault{n}"]
            require(hook in (*unknown, "unbound", "matched"))
            require(hook != "matched" or view["binding"] == "matched")
            if isinstance(fault, dict):
                require(hook == "matched" and set(fault) == {"source", "line", "column"})
                observe_location(fault)
            else:
                require(fault in (*unknown, "unbound"))
        return view
    except ValueError:
        return "rejected"


def read_receipt(path):
    value = json.loads(bounded_file(path, 16384))
    require(isinstance(value, dict))
    return value


def anchor(value):
    return {"store_id": matching(value["store_id"], UUID), "engine": same(value["engine"], "postgres"),
            "schema": value["schema"]}


def floors(image, version, present):
    same(image["version"], version)
    same(image["hasLogicalMinReader"], present)
    floor = integer(image["minReader"], 1, version)
    logical = image["logicalMinReader"]
    if logical is not None:
        require(present)
        same(logical, floor)
    return floor, logical


def public_receipts(raw, mode, builds):
    require(mode in ("reuse", "recapture"))
    reuse = mode == "reuse"
    previous, successor = builds["previous"], builds["next"]
    old, new = previous["schema"], successor["schema"]
    present = builds["hasLogicalMinReader"]
    require(type(present) is bool)
    stop = read_receipt(raw / "stop-service-exit.json")
    same(stop["exitCode"], 0)
    same(stop["processTreeState"], "terminated")

    product = read_receipt(raw / "product-evidence.json")
    before = read_receipt(raw / "state-before.json")
    activation = read_receipt(raw / "pre-activation.json")
    final = read_receipt(raw / "state-restored.json")
    capture = read_receipt(raw / "captured.json")
    row, snapshot = capture["receipt"], capture["image"]
    source = anchor(before["anchor"])
    prefix = matching(source["schema"], r"cutover_[a-f0-9]{8}_state_" + source["store_id"].replace("-", "")[:16]).split("_state_")[0]
    prepared = anchor(snapshot["anchor"])
    same(prepared["store_id"], source["store_id"])
    matching(prepared["schema"], CLONE)
    restored = anchor(final["anchor"])
    same(anchor(product["restoredAnchor"]), restored)
    same(restored["store_id"], source["store_id"])
    matching(restored["schema"], CLONE)
    same(restored == prepared, reuse)
    same(anchor(product["source"]), source)
    same(anchor(product["prepared"]), prepared)
    same(activation["mode"], mode)
    same(product["mode"], mode)
    decision = same(product["decision"], "reused" if reuse else "copied")
    run_id = matching(capture["runId"], UUID)
    for value in (activation["runId"], product["runId"], row["run_id"], snapshot["run"]["run_id"]):
        same(value, run_id)
    same(row["source_path"], LIVE)
    name = same(row["anchor_name"], hashlib.sha256(LIVE.encode()).hexdigest() + ".sqlite")
    captured_sha = matching(row["anchor_sha256"], SHA)
    same(row["refresh_metadata"], 1)
    same(snapshot["run"]["prepared"], False)
    prior_floors = floors(before, old, present)
    same(floors(snapshot, old, present), prior_floors)
    same(floors(final, old, present), prior_floors)
    same(final["run"]["run_id"], run_id)
    post = matching(product["postRestoreMarker"], "cutover-restored-" + UUID)
    same(final["vals"]["voicewake.triggers"], [post])
    seed = matching(activation["preparedMarker"], "cutover-seed-" + UUID)
    same(product["preparedMarker"], seed)
    witness = read_receipt(raw / "during-capture-rpc.json")
    public_read = {"method": same(witness["method"], "voicewake.get"), "runId": same(witness["runId"], run_id),
                   "seed": same(witness["seed"], seed)}
    for image in (before, snapshot):
        same(image["vals"]["voicewake.triggers"], [seed])
    method = "agents.files.set" if reuse else "voicewake.set"
    ack = activation["postCaptureAck"]
    public_ack = {"method": same(ack["method"], method), "value": matching(ack["value"], "cutover-ack-" + UUID),
                  "pid": integer(ack["pid"], 2, 4194304), "buildId": same(ack["buildId"], previous["buildId"])}
    for key, value in public_ack.items():
        same(product["postCaptureAck"][key], value)
    marker = seed if reuse else public_ack["value"]
    same(activation["sourceMarker"], marker)
    same(product["originalMarker"], marker)
    restored_pid = integer(product["restoredPid"], 2, 4194304)
    require(restored_pid != public_ack["pid"])
    launcher = matching(activation["launcherSha"], SHA)
    ledger = product["ledger"]
    verification = ledger["verification"]
    same(verification["runningVersion"], previous["version"])
    require(ledger["status"] in ("failed", "rolled-back"))
    same(final["run"]["phase"], ledger["phase"])
    same(final["run"]["status"], ledger["status"])
    same(final["run"]["running_build_id"], previous["buildId"])
    public_ledger = {"phase": same(ledger["phase"], "finished"), "status": ledger["status"],
                     "runningBuildId": same(verification["runningBuildId"], previous["buildId"]),
                     "rollback": same(verification["rollbackOutcome"]["status"], "succeeded"),
                     "coreReady": same(verification["coreReady"], True)}

    migrations = []
    migration_sha = None
    with os.scandir(raw) as entries:
        for index, entry in enumerate(entries):
            require(index < 512)
            if not entry.name.startswith("migration-"):
                continue
            require(len(migrations) < 2)
            matching(entry.name, r"migration-[1-9][0-9]{0,6}\.json")
            witness = read_receipt(raw / entry.name)
            pid = integer(witness["pid"], 2, 4194304)
            same(entry.name, f"migration-{pid}.json")
            require(pid not in (public_ack["pid"], restored_pid))
            active, pre = witness["active"], witness["pre"]
            same(anchor(active["anchor"]), source)
            same(anchor(pre["anchor"]), restored)
            floor, logical = floors(active, new, present)
            require(floor > old)
            same(logical, None if prior_floors[1] is None else new)
            same(floors(pre, old, present), prior_floors)
            same(pre["run"]["run_id"], run_id)
            same(pre["run"]["prepared"], True)
            for observation in (active, pre):
                same(observation["vals"]["voicewake.triggers"], [marker])
                same(observation["vals"]["state.schema.contentVersion"], observation["version"])
            same(active["vals"]["proof.cutover.migrated"], True)
            require("proof.cutover.migrated" not in pre["vals"])
            require(witness["image"] in (LIVE + ".pre-" + successor["buildId"], LIVE + ".pre-" + successor["version"]))
            image_sha = matching(witness["imageSha"], SHA)
            same(image_sha == captured_sha, reuse)
            if migration_sha is not None:
                same(image_sha, migration_sha)
            migration_sha = image_sha
            names = pre["ownedNamespaces"]
            require(isinstance(names, list) and 1 <= len(names) <= 64 and restored["schema"] in names)
            require(reuse or prepared["schema"] not in names)
            migrations.append({"pid": pid, "attempt": integer(witness["attempt"], 1, 2),
                               "runId": same(witness["trial"]["runId"], run_id),
                               "launcherSha": same(witness["launcherSha"], launcher),
                               "buildId": same(witness["build"]["buildId"], successor["buildId"]),
                               "version": new, "minReader": floor, "logicalMinReader": logical,
                               "hasLogicalMinReader": present, "preHasLogicalMinReader": present,
                               "preVersion": old, "preMinReader": prior_floors[0],
                               "preLogicalMinReader": prior_floors[1], "preimage": restored, "imageSha": image_sha})
    migrations.sort(key=lambda item: item["attempt"])
    require([item["attempt"] for item in migrations] in ([1], [1, 2]))
    same(product["attempts"], len(migrations))
    names = final["ownedNamespaces"]
    same(product["ownedNamespaces"], names)
    require(isinstance(names, list) and 1 <= len(names) <= 64 and len(names) == len(set(names)))
    require(restored["schema"] in names and (reuse or prepared["schema"] not in names))
    baseline = before["ownedNamespaces"]
    require(isinstance(baseline, list) and 1 <= len(baseline) <= 64 and source["schema"] in baseline)
    require(all(isinstance(ns, str) for ns in baseline) and len(baseline) == len(set(baseline)))
    def recovery_names(inventory):
        return {ns for ns in inventory if isinstance(ns, str) and re.fullmatch(CLONE, ns)}
    same(recovery_names(names), recovery_names(baseline) | {restored["schema"]})
    for ns in names:
        if isinstance(ns, str) and re.fullmatch(CLONE, ns):
            continue
        matching(ns, prefix + r"_(?:agent|state|workboard|logbook|team-reports)_[a-f0-9]{12}4[a-f0-9]{3}")
    return {"captured": {"runId": run_id,
                         "receipt": {"anchor_name": name, "anchor_sha256": captured_sha, "refresh_metadata": 1,
                                     "source_generation": matching(row["source_generation"], SHA),
                                     "image_generation": matching(row["image_generation"], SHA)},
                         "image": {"anchor": prepared, "version": old, "minReader": prior_floors[0],
                                   "logicalMinReader": prior_floors[1], "hasLogicalMinReader": present}},
            "product": {"mode": mode, "runId": run_id, "decision": decision, "source": source, "prepared": prepared,
                        "restoredAnchor": restored, "duringCaptureRpc": public_read,
                        "postCaptureAck": public_ack, "restoredPid": restored_pid,
                        "preparedMarker": seed, "originalMarker": marker,
                        "postRestoreMarker": post,
                        "ownedNamespaces": names, "ledger": public_ledger},
            "migrations": migrations}


if sys.argv[1] == "app-witness-view":
    root = Path(sys.argv[2])
    view = witness_view(root)
    with (root / "app-view.json").open("x", encoding="ascii") as out:
        json.dump(view, out)
elif sys.argv[1] == "public-witness-views":
    root, mode = Path(sys.argv[2]), sys.argv[3]
    require(mode in ("reuse", "recapture"))
    print(json.dumps({"mode": mode, "host": witness_view(root), "app": app_witness_view(root)}))
elif sys.argv[1] == "producer-source-sha":
    try:
        data = bounded_file(sys.argv[2], 16384)
        if hashlib.sha256(data).hexdigest() != sys.argv[3]:
            sys.exit("cutover manifest digest mismatch")
        print(matching(json.loads(data)["sourceArchiveSha256"], SHA))
    except (KeyError, ValueError, TypeError, OSError, RecursionError):
        sys.exit("invalid or oversized cutover producer manifest")
elif sys.argv[1] == "public-receipts":
    try:
        raw, mode, builds, output, cidfile = sys.argv[2:]
        cid = bounded_file(cidfile, 65)
        require(re.fullmatch(rb"[a-f0-9]{64}\n?", cid))
        receipts = public_receipts(Path(raw), mode, json.loads(builds))
        for name, value in receipts.items():
            (Path(output) / (name + ".json")).write_text(json.dumps(value) + "\n")
        print(cid.decode("ascii").strip())
    except (KeyError, IndexError, ValueError, TypeError, RecursionError, OSError):
        sys.exit("invalid cutover driver receipts")
elif sys.argv[1] == "public-builds":
    try:
        ddl_limit = 1024 * 1024
        ddl = sys.stdin.buffer.read(ddl_limit + 1)
        require(len(ddl) <= ddl_limit)
        builds = public_builds(Path(sys.argv[2]), sys.argv[3], Path(sys.argv[4]), ddl.decode("utf-8"))
    except (KeyError, ValueError, TypeError, RecursionError, OSError):
        sys.exit("invalid cutover successor metadata")
    print(json.dumps(builds))
else:
    repo, out = map(Path, sys.argv[1:])
    fixture, published = package_fixture(repo), driver(repo)
    out.mkdir(exist_ok=False)
    (out / "release-fixture.mjs").write_text(fixture)
    (out / "published-driver.mjs").write_text(published)
    for name, source in (
        ("release-changelog.mjs", "scripts/lib/release-changelog.mjs"),
        ("written-schemas.mjs", "scripts/e2e/lib/upgrade-survivor/written-schemas.mjs"),
    ):
        (out / name).write_bytes((repo / source).read_bytes())
