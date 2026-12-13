// Release preflight preload: pins the frozen source's Doctor deprecation clock.
// Deadlines that pass after a release line leaves main must not block its publication.
// The preflight reports those deadlines separately as warnings.
import path from "node:path";

const AS_OF_ENV = "OPENCLAW_RELEASE_DOCTOR_DEPRECATION_AS_OF";
const REGISTRY_SCRIPT = path.join("scripts", "check-doctor-deprecation-registry.ts");

export function pinDoctorDeprecationClock(
  argv = process.argv,
  env = process.env,
  cwd = process.cwd(),
) {
  const asOf = env[AS_OF_ENV] ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(asOf)) {
    return false;
  }
  const entry = argv[1];
  if (!entry || path.resolve(cwd, entry) !== path.resolve(cwd, REGISTRY_SCRIPT)) {
    return false;
  }
  // Only an argument-free check run is pinned; explicit dates stay authoritative.
  if (argv.length !== 2) {
    return false;
  }
  argv.push("--as-of", asOf);
  return true;
}

pinDoctorDeprecationClock();
