import { createHash } from "node:crypto";
import { canonicalAsciiJson, compareAscii } from "./canonical-json.mjs";

export const BROWSER_RELAY_AUTH_RECORD_SCHEMA = "openclaw.browser-relay-auth-release.v1";
export const BROWSER_RELAY_AUTH_ROLLOUT_PATH = "scripts/lib/browser-relay-auth-rollout.json";
const repositories = { extension: "openclaw/openclaw", mcporter: "openclaw/mcporter" };
const day = 86_400_000;

function fail(message) {
  throw new Error("Browser relay release: " + message);
}
function exact(value, keys, label) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).toSorted(compareAscii).join(",") !== keys.toSorted(compareAscii).join(",")
  ) {
    fail("invalid " + label);
  }
}
function utc(value) {
  if (
    typeof value !== "string" ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    fail("expected canonical UTC timestamp");
  }
  return Date.parse(value);
}
function sha256(value) {
  if (typeof value !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value)) {
    fail("invalid public artifact digest");
  }
  return value;
}
function receipt(value, kind) {
  exact(
    value,
    ["repository", "tag", "releaseId", "assetId", "assetName", "digest", "availableAt"],
    kind + " receipt",
  );
  if (
    value.repository !== repositories[kind] ||
    !/^[A-Za-z0-9._-]{1,128}$/.test(value.tag) ||
    !Number.isSafeInteger(value.releaseId) ||
    value.releaseId < 1 ||
    !Number.isSafeInteger(value.assetId) ||
    value.assetId < 1 ||
    !/^[A-Za-z0-9._-]{1,180}$/.test(value.assetName)
  ) {
    fail("invalid public predecessor identity");
  }
  sha256(value.digest);
  utc(value.availableAt);
  return value;
}
export function validateBrowserRelayAuthRecord(value) {
  exact(
    value,
    ["schema", "phase", "clients", "clientsAvailableAt", "v2ExpiresAt"],
    "qualified record",
  );
  if (
    value.schema !== BROWSER_RELAY_AUTH_RECORD_SCHEMA ||
    !["grace", "strict"].includes(value.phase)
  ) {
    fail("invalid qualified phase");
  }
  exact(value.clients, ["extension", "mcporter"], "client receipts");
  const extension = receipt(value.clients.extension, "extension");
  const mcporter = receipt(value.clients.mcporter, "mcporter");
  const available = Math.max(utc(extension.availableAt), utc(mcporter.availableAt));
  if (
    utc(value.clientsAvailableAt) !== available ||
    utc(value.v2ExpiresAt) < available + 30 * day
  ) {
    fail("v2 deadline must allow 30 days after both public clients");
  }
  return {
    schema: BROWSER_RELAY_AUTH_RECORD_SCHEMA,
    phase: value.phase,
    clients: { extension, mcporter },
    clientsAvailableAt: value.clientsAvailableAt,
    v2ExpiresAt: value.v2ExpiresAt,
  };
}
export function browserRelayAuthRecordJson(value) {
  return canonicalAsciiJson(validateBrowserRelayAuthRecord(value)).trimEnd();
}
export function validateBrowserRelayAuthSelection(value) {
  exact(value, ["phase", "extensionTag", "mcporterTag", "v2ExpiresAt"], "rollout selection");
  if (
    !["grace", "strict"].includes(value.phase) ||
    ![value.extensionTag, value.mcporterTag].every(
      (tag) => typeof tag === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(tag),
    )
  ) {
    fail("invalid rollout selection");
  }
  utc(value.v2ExpiresAt);
  return value;
}
export function browserRelayPublicReceiptRequests(selection) {
  validateBrowserRelayAuthSelection(selection);
  return Object.entries(repositories).map(([kind, repository]) => ({
    kind,
    args: [
      "api",
      "repos/" + repository + "/releases/tags/" + selection[kind + "Tag"],
      "--method",
      "GET",
    ],
  }));
}
export function produceBrowserRelayAuthRecord(selection, runGh, now = Date.now()) {
  validateBrowserRelayAuthSelection(selection);
  const clients = {};
  for (const { kind, args } of browserRelayPublicReceiptRequests(selection)) {
    const release = JSON.parse(runGh(args));
    if (
      release.draft !== false ||
      release.tag_name !== selection[kind + "Tag"] ||
      !release.published_at ||
      !Array.isArray(release.assets)
    ) {
      fail("predecessor is not a public release");
    }
    const marker = release.assets.find((asset) => asset.name === "browser-relay-auth-v3.json");
    if (!marker || marker.state !== "uploaded" || marker.size > 16 * 1024) {
      fail("public v3 compatibility receipt is missing");
    }
    const markerArgs = [
      "api",
      "repos/" + repositories[kind] + "/releases/assets/" + marker.id,
      "--method",
      "GET",
      "-H",
      "Accept: application/octet-stream",
    ];
    const bytes = runGh(markerArgs);
    if ("sha256:" + createHash("sha256").update(bytes).digest("hex") !== sha256(marker.digest)) {
      fail("public compatibility receipt digest differs");
    }
    const manifest = JSON.parse(bytes);
    exact(
      manifest,
      ["schema", "kind", "version", "authVersions", "assetName", "digest"],
      "public compatibility receipt",
    );
    if (
      manifest.schema !== "openclaw.browser-relay-client.v1" ||
      manifest.kind !== kind ||
      manifest.version !== release.tag_name.replace(/^v/, "") ||
      !Array.isArray(manifest.authVersions) ||
      !manifest.authVersions.includes(3)
    ) {
      fail("predecessor has no v3 client");
    }
    const asset = release.assets.find((entry) => entry.name === manifest.assetName);
    if (
      !asset ||
      asset.state !== "uploaded" ||
      asset.size < 1 ||
      asset.digest !== sha256(manifest.digest)
    ) {
      fail("compatible client artifact is not public");
    }
    const available = Math.max(
      Date.parse(release.published_at),
      Date.parse(asset.created_at),
      Date.parse(marker.created_at),
    );
    if (!Number.isFinite(available) || available > now) {
      fail("public predecessor availability is invalid");
    }
    clients[kind] = {
      repository: repositories[kind],
      tag: release.tag_name,
      releaseId: release.id,
      assetId: asset.id,
      assetName: asset.name,
      digest: asset.digest,
      availableAt: new Date(available).toISOString(),
    };
  }
  const clientsAvailableAt = new Date(
    Math.max(...Object.values(clients).map((client) => Date.parse(client.availableAt))),
  ).toISOString();
  const record = validateBrowserRelayAuthRecord({
    schema: BROWSER_RELAY_AUTH_RECORD_SCHEMA,
    phase: selection.phase,
    clients,
    clientsAvailableAt,
    v2ExpiresAt: selection.v2ExpiresAt,
  });
  if (record.phase === "strict" && now < Date.parse(record.v2ExpiresAt)) {
    fail("strict publication precedes the v2 deadline");
  }
  return record;
}
