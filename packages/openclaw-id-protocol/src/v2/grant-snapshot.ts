import { bytesToBase64url, utf8 } from "../bytes.js";
import { sha256 } from "../crypto.js";
import { canonicalize } from "../jcs.js";
import type { BrowserDeviceKeys } from "./browser-device.js";
import { digest, validateSigningKey, type OwnerContext } from "./ownership.js";
import { kitIdentity } from "./recovery-kit.js";
import type { ClientRecoveryRequest } from "./recovery-request.js";

type Grant = Pick<ClientRecoveryRequest, "accountId" | "role" | "grantId" | "scopeDigest">;
type Binding = { bindingDigest: string | null };
type Registration = Binding &
  Pick<
    ClientRecoveryRequest,
    "clawId" | "generation" | "rootPin" | "role" | "grantId" | "accountId" | "recoveryKey"
  >;
type GrantDevice = { keys: BrowserDeviceKeys; scopeDigest: string };
export type GrantInventory = {
  subjects: readonly {
    grant: Grant;
    registration: Registration | null;
    devices: readonly GrantDevice[];
  }[];
  nodes: readonly { nodeId: string; grantId: string; keyId: string; scopeDigest: string }[];
};

function fields(value: object, expected: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== expected.length ||
    expected.some((key) => !Object.hasOwn(value, key))
  ) {
    throw new Error("Invalid grant snapshot fields");
  }
}

function unique(seen: Set<string>, value: string) {
  if (seen.has(value)) {
    throw new Error("Duplicate grant identity or key");
  }
  seen.add(value);
  return value;
}

function id(value: string) {
  if (typeof value !== "string" || !value.trim() || value.length > 256) {
    throw new Error("Invalid grant identifier");
  }
  return value;
}

function compare(left: string, right: string) {
  return left < right ? -1 : left === right ? 0 : 1;
}

export async function prepareGrantSnapshot(
  context: OwnerContext & Binding,
  inventory: GrantInventory,
) {
  const { clawId, generation, accountId: owner } = kitIdentity(context);
  const rootPin = digest(context.rootPin);
  const bindingDigest = context.bindingDigest === null ? null : digest(context.bindingDigest);
  fields(inventory, ["subjects", "nodes"]);
  if (
    context.role !== "owner" ||
    !Array.isArray(inventory.subjects) ||
    !Array.isArray(inventory.nodes)
  ) {
    throw new Error("Invalid grant inventory");
  }
  const accounts = new Set<string>();
  const grants = new Set<string>();
  const edKeys = new Set<string>();
  const mlKeys = new Set<string>();
  const nodeIds = new Set<string>();
  const nodeKeys = new Set<string>();
  const subjects = Array.from(inventory.subjects, (subject: GrantInventory["subjects"][number]) => {
    fields(subject, ["grant", "registration", "devices"]);
    const { grant, registration, devices } = subject;
    fields(grant, ["accountId", "role", "grantId", "scopeDigest"]);
    const accountId = unique(accounts, id(grant.accountId));
    const grantId = unique(grants, id(grant.grantId));
    const role: Grant["role"] = accountId === owner ? "owner" : "member";
    if (
      grant.role !== role ||
      !Array.isArray(devices) ||
      (role === "owner" && registration === null)
    ) {
      throw new Error("Invalid grant subject");
    }
    let recoveryKey: string | null = null;
    if (registration !== null) {
      fields(registration, [
        "accountId",
        "role",
        "grantId",
        "clawId",
        "generation",
        "rootPin",
        "bindingDigest",
        "recoveryKey",
      ]);
      if (
        registration.clawId !== clawId ||
        registration.generation !== generation ||
        registration.rootPin !== rootPin ||
        registration.bindingDigest !== bindingDigest ||
        registration.accountId !== accountId ||
        registration.grantId !== grantId ||
        registration.role !== role
      ) {
        throw new Error("Registration does not match current binding and grant");
      }
      validateSigningKey(registration.recoveryKey);
      recoveryKey = unique(mlKeys, registration.recoveryKey);
    }
    const pairs = Array.from(devices, (device: GrantDevice) => {
      fields(device, ["keys", "scopeDigest"]);
      fields(device.keys, ["ed25519", "mlDsa87"]);
      const ed25519 = unique(edKeys, digest(device.keys.ed25519));
      validateSigningKey(device.keys.mlDsa87);
      const mlDsa87 = unique(mlKeys, device.keys.mlDsa87);
      return { keys: { ed25519, mlDsa87 }, scopeDigest: digest(device.scopeDigest) };
    }).toSorted((a, b) => compare(a.keys.ed25519, b.keys.ed25519));
    return {
      accountId,
      grantId,
      role,
      scopeDigest: digest(grant.scopeDigest),
      recoveryKey,
      devices: pairs,
    };
  }).toSorted((a, b) => compare(a.accountId, b.accountId));
  if (!accounts.has(owner)) {
    throw new Error("Missing owner grant");
  }
  const nodes = Array.from(inventory.nodes, (node: GrantInventory["nodes"][number]) => {
    fields(node, ["nodeId", "grantId", "keyId", "scopeDigest"]);
    return {
      nodeId: unique(nodeIds, id(node.nodeId)),
      grantId: unique(grants, id(node.grantId)),
      keyId: unique(nodeKeys, digest(node.keyId)),
      scopeDigest: digest(node.scopeDigest),
    };
  }).toSorted((a, b) => compare(a.nodeId, b.nodeId));
  const text = canonicalize({
    v: 2,
    kind: "grant-snapshot",
    clawId,
    generation,
    rootPin,
    subjects,
    nodes,
  });
  const grantDigest = bytesToBase64url(await sha256(utf8("openclaw/grant-snapshot/v2\0" + text)));
  function recoveryGrant(accountId: string) {
    const subject = subjects.find((entry) => entry.accountId === accountId);
    if (!subject?.recoveryKey || !bindingDigest) {
      return null;
    }
    const { role, grantId, scopeDigest, recoveryKey } = subject;
    return {
      clawId,
      generation,
      rootPin,
      bindingDigest,
      accountId,
      role,
      grantId,
      scopeDigest,
      recoveryKey,
    };
  }
  return Object.freeze({ text, grantDigest, recoveryGrant });
}
