import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthorityAccepted, AuthorityRefusal } from "./authority-result.js";
import type { InvitePublicationResult, InvitePublicationTarget } from "./invite-profile.js";
import {
  decodeInviteProfile,
  decodeInviteProofKey,
  decodeInvitePublicationTarget,
} from "./invites-view.js";

const TUNNEL_API_PREFIX = "/_openclaw-id/v1/";

const MAX_BODY_BYTES = 64 * 1024;

export type TunnelApiOwner = {
  isAdmitted: (peerKey: string) => Promise<boolean>;
  membership: (peerKey: string) => Promise<unknown>;
  prepareOwnerCheck: (peerKey: string) => Promise<() => boolean>;
  submit: (statement: unknown) => Promise<AuthorityAccepted | AuthorityRefusal>;
  registerInvite: (input: {
    cap: unknown;
    proofKey: Uint8Array;
    existingProfileId?: string;
  }) => Promise<AuthorityAccepted | AuthorityRefusal>;
  retryInvitePublication: (
    input: InvitePublicationTarget,
    isOwner: () => boolean,
  ) => Promise<InvitePublicationResult>;
  registerNodeInvite: (
    input: {
      cap: unknown;
      proofKey: Uint8Array;
    },
    isCallerOwner: () => boolean,
  ) => Promise<AuthorityAccepted | AuthorityRefusal>;
  seq: () => Promise<number>;
  signOut: (peerKey: string) => Promise<boolean>;
};

type Route =
  | "membership"
  | "statements"
  | "invites"
  | "invite-publication"
  | "node-invites"
  | "signout";

function refusalStatus(code: string): number {
  if (code === "malformed") {
    return 400;
  }
  if (code === "not_linked") {
    return 404;
  }
  return code === "seq_conflict" || code.startsWith("invite_") ? 409 : 403;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } });
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    // SAFETY: IncomingMessage without setEncoding yields Buffer chunks.
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      return undefined;
    }
    // SAFETY: IncomingMessage without setEncoding yields Buffer chunks.
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    // SAFETY: checked above to be a non-null, non-array object; handlers validate each field.
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function routeOf(url: string | undefined): Route | undefined {
  const pathname = new URL(url ?? "/", "http://claw.invalid").pathname;
  if (!pathname.startsWith(TUNNEL_API_PREFIX)) {
    return undefined;
  }
  const name = pathname.slice(TUNNEL_API_PREFIX.length);
  return name === "membership" ||
    name === "statements" ||
    name === "invites" ||
    name === "invite-publication" ||
    name === "node-invites" ||
    name === "signout"
    ? name
    : undefined;
}

async function answerWrite(
  res: ServerResponse,
  owner: TunnelApiOwner,
  result: AuthorityAccepted | AuthorityRefusal,
): Promise<void> {
  if (!result.ok) {
    sendError(res, refusalStatus(result.code), result.code, result.detail);
    return;
  }
  sendJson(res, 200, { status: result.status, seq: await owner.seq() });
}

export function isTunnelApiRequest(req: IncomingMessage): boolean {
  return (req.url ?? "").startsWith(TUNNEL_API_PREFIX);
}

export async function handleTunnelApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  peerKey: string,
  owner: TunnelApiOwner,
): Promise<void> {
  if (!(await owner.isAdmitted(peerKey))) {
    sendError(res, 403, "not_admitted", "this device is not admitted");
    return;
  }
  const route = routeOf(req.url);
  if (!route) {
    sendError(res, 404, "not_found", "no such OpenClaw ID endpoint");
    return;
  }
  const method = route === "membership" ? "GET" : "POST";
  if (req.method !== method) {
    res.setHeader("allow", method);
    sendError(res, 405, "method_not_allowed", `use ${method}`);
    return;
  }
  if (route === "membership") {
    const view = await owner.membership(peerKey);
    if (!view) {
      sendError(res, 403, "not_member_device", "only owner or member devices read membership");
      return;
    }
    sendJson(res, 200, view);
    return;
  }
  if (route === "signout") {
    if (!(await owner.signOut(peerKey))) {
      sendError(res, 403, "not_admitted", "this device is not admitted");
      return;
    }
    sendJson(res, 200, { signedOut: true });
    return;
  }
  const body = await readJsonObject(req);
  if (!body) {
    sendError(res, 400, "malformed", "expected a JSON object of at most 64 KiB");
    return;
  }
  if (route === "statements") {
    if (!body.statement) {
      sendError(res, 400, "malformed", "statement is required");
      return;
    }
    await answerWrite(res, owner, await owner.submit(body.statement));
    return;
  }
  if (route === "invite-publication") {
    const input = decodeInvitePublicationTarget(body.claw_id, body.invite_id, body.secret_hash);
    if ("ok" in input) {
      sendError(res, refusalStatus(input.code), input.code, input.detail);
      return;
    }
    const isOwner = await owner.prepareOwnerCheck(peerKey);
    const result = await owner.retryInvitePublication(input, isOwner);
    if (!result.ok) {
      sendError(res, refusalStatus(result.code), result.code, result.detail);
      return;
    }
    sendJson(res, 200, {
      status: result.status,
      ...(result.profileId ? { profileId: result.profileId } : {}),
    });
    return;
  }
  const proofKey = decodeInviteProofKey(body.proof_key);
  if (!body.cap || !proofKey) {
    sendError(res, 400, "malformed", "cap and a 32-byte base64url proof_key are required");
    return;
  }
  const isOwner = await owner.prepareOwnerCheck(peerKey);
  if (!isOwner()) {
    sendError(res, 403, "not_owner_device", "only owner devices register invites");
    return;
  }
  if (route === "node-invites") {
    await answerWrite(
      res,
      owner,
      await owner.registerNodeInvite({ cap: body.cap, proofKey }, isOwner),
    );
    return;
  }
  const profile = decodeInviteProfile(body.existingProfileId);
  if ("ok" in profile) {
    sendError(res, 400, profile.code, profile.detail);
    return;
  }
  await answerWrite(
    res,
    owner,
    await owner.registerInvite({ cap: body.cap, proofKey, ...profile }),
  );
}
