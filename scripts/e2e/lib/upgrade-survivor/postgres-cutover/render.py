"""Project the pinned installed-driver and package builder into a new directory."""

import hashlib
import json
import re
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
    source = stock(repo, "release-fixture.mjs", "322460faf3b63ebb6c3d796332e27b36933ae89c6d28982d7f13c7385e39bf74")
    header, main = split(source, "const [repo, sourceTarball, directory]")
    archive, tail = split(main, "const sourceManifest =")
    transform, build = split(tail, "const env = {")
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
const insertion = "  ];\n}\n\nexport const stateEngineSchema:";
patch("src/state/openclaw-state-db-engine.ts", insertion,
  `    {
      version: ${schema},
      fromSchema: statePostgresSchema,
      schema: statePostgresSchema,
      sql: statePostgresVersionSql(${schema}) +
        "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES ('proof.cutover.migrated', 'true', 1);",
    },
${insertion}`);
const transport = "    const transport = await createGatewayHttpTransport({";
patch("src/gateway/server-start.ts", transport,
  `    if (process.env.OPENCLAW_LAUNCHER_IPC === "1" && process.env.OPENCLAW_STATE_DIR === "/home/appuser/.openclaw") {
      const fs = await import("node:fs");
      if (fs.existsSync("/.dockerenv") && fs.existsSync("/home/appuser/.openclaw/cutover-arm.json")) {
        (await import("node:child_process")).execFileSync(process.execPath,
          ["/proof/observe.mjs", "witness", String(process.pid)], {stdio: "inherit", timeout: 30000});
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
    source = stock(repo, "published-driver.mjs", "4a1e64a87e8e4d345b9c3af80948eef73f4564c330db500b20356a24cd1d8eee")
    source = section(source, "const requestedDriver = parseReleaseVersion(driverTag);", "const candidate = fs.realpathSync(candidateArg);")
    source = replace(source, "const env = {", """const env = {
  OPENCLAW_DATABASE_DSN: process.env.OPENCLAW_UPGRADE_TEST_POSTGRES_DSN,""")
    source = section(source, "    let driverVersion = driverTag;", "    const updateTo = async", """
    const { qualify, inputs, assertFresh } = await import("/proof/qualify.mjs");
    const bound = await inputs("/inputs", driverTag);
    assert.equal(candidate, "/inputs/next.tgz");
    assert.equal(observation, undefined);
    assert(!legacySqlite && !scopedRestore && !linkedRoot && !ownedPrefix && !followUp && !crashGateway);
    assert(env.OPENCLAW_DATABASE_DSN);
    await run("install-driver", "npm", ["install", "-g", "/inputs/t.tgz", "--no-fund", "--no-audit"]);
    assert.equal(readJson(path.join(packageRoot, "package.json")).version, driverTag);
    const driverBuild = readJson(path.join(packageRoot, "dist/build-info.json"));
    assert.equal(driverBuild.buildId, bound.previous.buildId);
    assert.equal(driverBuild.commit, bound.previous.commit);
    await assertFresh(packageRoot, env.OPENCLAW_DATABASE_DSN, process.env.CUTOVER_MODE);
    const driverVersion = driverTag, reportsRun = true;
""")
    source = section(source, '    if (differential && driverVersion === "2026.9.9")', "    const port = await freePort();")
    source = replace(source, "    const config = {", """    const config = {
      database: {engine: "postgres", postgres: {connection: {source:"env", provider:"default", id:"OPENCLAW_DATABASE_DSN"},
        schemaPrefix:"cutover_"+randomUUID().replaceAll("-","").slice(0,8)}},
      update: {checkOnStart:false},""")
    return section(source, "    const sessions = [];", "  } catch (error) {\n    if (!failures.includes(error))", """
    await qualify({bound, mode:process.env.CUTOVER_MODE, state, artifacts, packageRoot, bin, env, run, updateTo,
      ready, port, probe, gateway, servicePid, beforePid, workspace:config.agents.entries.main.workspace, writeJson, output});
""")


def public_builds(admission_path, schemas_json, fixture_path):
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
                "schema": state, "agentSchema": agent}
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
    return {"sourceCommit": source, "previous": previous, "next": next_build}


if sys.argv[1] == "public-builds":
    try:
        builds = public_builds(Path(sys.argv[2]), sys.argv[3], Path(sys.argv[4]))
    except (KeyError, ValueError, TypeError, RecursionError, OSError):
        sys.exit("invalid cutover successor metadata")
    print(json.dumps(builds))
else:
    repo, out = map(Path, sys.argv[1:])
    fixture, published = package_fixture(repo), driver(repo)
    out.mkdir(exist_ok=False)
    (out / "release-fixture.mjs").write_text(fixture)
    (out / "published-driver.mjs").write_text(published)
