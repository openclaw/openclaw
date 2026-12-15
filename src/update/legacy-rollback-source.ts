export const LEGACY_ROLLBACK_SOURCE = String.raw`
function collectPreserved(dir, suffix, since, depth, found) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0 && !["git-install", "npm", "node_modules", "tmp", "logs"].includes(entry.name)) {
        collectPreserved(file, suffix, since, depth - 1, found);
      }
    } else if (entry.name.endsWith(suffix) && fs.lstatSync(file).ctimeMs >= since) {
      found.push(file.slice(0, -suffix.length));
    }
  }
  return found;
}

function restoreState(files, suffix) {
  const restored = new Set(files);
  for (const file of files) {
    for (const companion of ["-wal", "-journal", "-shm", ".seal"]) {
      if (!restored.has(file + companion)) {
        fs.rmSync(file + companion, { force: true });
      }
    }
  }
  for (const file of files) {
    if (fs.existsSync(file + suffix)) {
      fs.renameSync(file + suffix, file);
    }
  }
}

function inspectPendingHistoricalUpgradePlanHoldLauncher(stateDir) {
  const doc = "docs/cli/doctor/sqlite-maintenance.md#historical-upgrade-plan-recovery";
  try {
    fs.lstatSync(stateDir);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    return "HOLD: Cannot inspect " + stateDir + " for historical interrupted state upgrade plans (" + (error?.message ?? String(error)) + "). Activation stays stopped; see " + doc + ".";
  }
  let entries;
  try {
    entries = fs.readdirSync(stateDir);
  } catch (error) {
    return "HOLD: Cannot inspect " + stateDir + " for historical interrupted state upgrade plans (" + (error?.message ?? String(error)) + "). Activation stays stopped; see " + doc + ".";
  }
  const findings = [];
  for (const entry of entries.toSorted()) {
    if (!entry.startsWith(".upgrade-")) continue;
    const workDir = path.join(stateDir, entry);
    const planPath = path.join(workDir, "plan.json");
    let entryStat;
    try {
      entryStat = fs.lstatSync(workDir, { throwIfNoEntry: false });
    } catch (error) {
      findings.push(planPath + " (unreadable: " + (error?.message ?? String(error)) + ")");
      continue;
    }
    if (!entryStat || entryStat.isFile()) continue;
    if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
      findings.push(planPath + " (unreadable: upgrade work entry is not a regular directory)");
      continue;
    }
    let stat;
    try {
      stat = fs.lstatSync(planPath, { throwIfNoEntry: false });
    } catch (error) {
      findings.push(planPath + " (unreadable: " + (error?.message ?? String(error)) + ")");
      continue;
    }
    if (!stat) continue;
    if (!stat.isFile() || stat.isSymbolicLink()) {
      findings.push(planPath + " (unreadable: plan.json is present but not a regular file)");
      continue;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(planPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.ops)) {
        findings.push(planPath + " (unreadable: plan.json does not contain a valid ops array)");
      } else {
        findings.push(workDir + " (appVersion=" + (typeof parsed.appVersion === "string" ? parsed.appVersion : "unknown") + ")");
      }
    } catch (error) {
      findings.push(planPath + " (unreadable: " + (error?.message ?? String(error)) + ")");
    }
  }
  if (findings.length === 0) return undefined;
  return "HOLD: Historical interrupted copy-and-swap state upgrade plan(s) found (" + findings.join(", ") + "). In-product live database replacement is disabled for this pilot; activation stays stopped with all cached handles untouched and all plan/recovery files preserved. Stop and inhibit relaunch of ALL state-directory users and follow " + doc + ".";
}

function retirePlans(stateDir, generation, since = 0) {
  const historicalHold = inspectPendingHistoricalUpgradePlanHoldLauncher(stateDir);
  if (historicalHold) {
    console.error(historicalHold);
    process.exit(1);
  }
  const applied = path.join(stateDir, ".upgraded-" + generation + ".json");
  if ((fs.lstatSync(applied, { throwIfNoEntry: false })?.ctimeMs ?? -Infinity) >= since) {
    let record;
    try {
      record = JSON.parse(fs.readFileSync(applied, "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    // Keep the current trial's record on failure so interrupted removals replay.
    for (const op of record?.ops ?? []) {
      if (op.kind === "add") fs.rmSync(op.live, { force: true });
    }
    fs.rmSync(applied, { force: true });
  }
  for (const entry of fs.readdirSync(stateDir)) {
    if (!entry.startsWith(".upgrade-" + generation + "-")) continue;
    const dir = path.join(stateDir, entry);
    if (fs.lstatSync(dir).ctimeMs < since) continue;
    let plan;
    try {
      plan = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf8"));
    } catch {}
    for (const op of plan?.ops ?? []) {
      if (op.kind === "add" && op.next && !fs.existsSync(op.next)) {
        fs.rmSync(op.live, { force: true });
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
`;
