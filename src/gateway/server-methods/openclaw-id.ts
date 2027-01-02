import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import type { Ed25519PublicKey } from "../../../packages/openclaw-id-protocol/src/index.js";
import { isEd25519PublicKey } from "../../../packages/openclaw-id-protocol/src/index.js";
import { isOpenClawIdEnabled } from "../../shared/openclaw-id-policy.js";
import { captureResidentProfileLinks } from "../../state/user-profile-list.js";
import { VERSION } from "../../version.js";
import {
  createOpenClawIdSignIn,
  type OpenClawIdSignIn,
  type OpenClawIdSignInRefusal,
} from "../openclaw-id/account-sign-in.js";
import {
  OpenClawIdSetupError,
  OpenClawIdSetupRefusal,
  type AuthorityRefusal,
} from "../openclaw-id/authority-result.js";
import {
  resolveOpenClawIdClientChannel,
  resolveOpenClawIdClientPeerKey,
  resolveOpenClawIdSignInRoute,
} from "../openclaw-id/channel.js";
import type { OpenClawIdAccount } from "../openclaw-id/claw-store.js";
import type { InviteRegistration } from "../openclaw-id/invite-profile.js";
import { decodeInviteProfile, decodeInviteProofKey } from "../openclaw-id/invites-view.js";
import { resolveOpenClawIdOwnerAccount } from "../openclaw-id/owner-account.js";
import type { OpenClawIdService } from "../openclaw-id/service.js";
import { browserChannelGuard } from "../openclaw-id/tunnel-principal.js";
import {
  hasCurrentPersonalGatewaySource,
  resolveAuthenticatedPersonalGatewayProfileId,
} from "./gateway-personal-caller.js";
import {
  connectionVerifiedEmail,
  existingProfileLink,
  matchesConnectionEmail,
  resolveVerifiedProfileLink,
} from "./openclaw-id-profile-link.js";
import {
  auditRemoteAccessSetup,
  prepareRemoteAccessSetup,
  resolveRemoteAccessSetupRoute,
  type RemoteAccessSetup,
} from "./openclaw-id-remote-access.js";
import { preparePersonalProfileAction } from "./personal-profile-authorization.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";

function requireService(opts: GatewayRequestHandlerOptions) {
  const service = opts.context.openclawIdService;
  if (!service) {
    opts.respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, "OpenClaw ID is unavailable"),
    );
  }
  return service;
}

function refuse(opts: GatewayRequestHandlerOptions, result: { code: string; detail: string }) {
  opts.respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, result.detail, { details: { code: result.code } }),
  );
}

function optionalCode(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function isOwnerCaller(service: OpenClawIdService, opts: GatewayRequestHandlerOptions) {
  return await service.isOwnerClient(
    resolveOpenClawIdClientChannel(opts.client),
    resolveOpenClawIdClientPeerKey(opts.client),
  );
}

async function linkAfterWrite(service: OpenClawIdService, opts: GatewayRequestHandlerOptions) {
  return (await isOwnerCaller(service, opts))
    ? await service.linkStatus()
    : await service.linkSummary();
}

const accountSignIn = createOpenClawIdSignIn();

function respondSignIn(
  opts: GatewayRequestHandlerOptions,
  result: Awaited<
    ReturnType<
      OpenClawIdSignIn["begin" | "complete" | "enrollmentCode" | "beginDevice" | "pollDevice"]
    >
  >,
) {
  if ("ok" in result && !result.ok) {
    refuse(opts, result);
    return;
  }
  opts.respond(true, result);
}

function isCurrent(setup: RemoteAccessSetup): boolean {
  try {
    setup.assertCurrent();
    return true;
  } catch {
    return false;
  }
}

async function guarded<T>(
  setup: RemoteAccessSetup,
  run: () => Promise<T>,
): Promise<T | AuthorityRefusal> {
  try {
    return await run();
  } catch (error) {
    if (!isCurrent(setup)) {
      return { ok: false, code: "not_admin", detail: "this connection changed" };
    }
    throw error;
  }
}

function refuseChanged(
  opts: GatewayRequestHandlerOptions,
  action: string,
  setup: RemoteAccessSetup,
) {
  auditRemoteAccessSetup(opts, { action, setup, outcome: "denied", code: "not_admin" });
  refuse(opts, { code: "not_admin", detail: "this connection changed" });
}

async function admitCeremony(
  opts: GatewayRequestHandlerOptions,
  action: string,
): Promise<RemoteAccessSetup | undefined> {
  const setup = await prepareRemoteAccessSetup(opts);
  if ("ok" in setup) {
    auditRemoteAccessSetup(opts, { action, setup: null, outcome: "denied", code: setup.code });
    refuse(opts, setup);
    return undefined;
  }
  return setup;
}

async function handleLinkCode(
  opts: GatewayRequestHandlerOptions,
  discoveryUrl: string | undefined,
  idToken: unknown,
) {
  const setup = await admitCeremony(opts, "link_code");
  if (!setup) {
    return;
  }
  if (!discoveryUrl) {
    refuse(opts, { code: "unconfigured", detail: "set discoveryUrl to get a link code" });
    return;
  }
  try {
    const code = await accountSignIn.enrollmentCode({ discoveryUrl, idToken });
    if (!isCurrent(setup)) {
      refuseChanged(opts, "link_code", setup);
      return;
    }
    const failed = "ok" in code ? code.code : undefined;
    auditRemoteAccessSetup(opts, {
      action: "link_code",
      setup,
      outcome: failed ? "failure" : "success",
      ...(failed ? { code: failed } : {}),
    });
    respondSignIn(opts, code);
  } catch (error) {
    opts.respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, `OpenClaw ID sign-in failed: ${String(error)}`),
    );
  }
}

async function linkRunnerProfile(
  opts: GatewayRequestHandlerOptions,
  service: OpenClawIdService,
  setup: RemoteAccessSetup,
  idToken: unknown,
): Promise<string> {
  const held = verifyHeldOpenClawIdSignIn(opts, idToken);
  if ("ok" in held) {
    return held.code;
  }
  if (held.owner !== setup.profileId) {
    return "not_admin";
  }
  try {
    setup.assertCurrent();
    await service.recordVerifiedAccount(held.account);
    return await resolveVerifiedProfileLink(opts, held.owner, held.account, setup.assertCurrent);
  } catch {
    return "not_admin";
  }
}

/**
 * The held sign-in this admin obtained through this Gateway. An account that neither a profile link
 * nor a verified email ties to them can become the owner only after they confirm it. Resuming
 * needs neither check: the saved setup already fixes the owner, and only that account can finish it.
 */
async function verifySetupAccount(
  opts: GatewayRequestHandlerOptions,
  setup: RemoteAccessSetup,
  action: SetupAction,
  params: Record<string, unknown>,
  upgradeOwner: string | null,
): Promise<OpenClawIdAccount | OpenClawIdSignInRefusal> {
  const held = verifyHeldOpenClawIdSignIn(opts, params.idToken);
  if ("ok" in held) {
    return held;
  }
  if (held.owner !== setup.profileId) {
    return { ok: false, code: "not_admin", detail: "this connection changed" };
  }
  if (upgradeOwner && held.account.sub !== upgradeOwner) {
    throw new OpenClawIdSetupError("upgrade_account_mismatch");
  }
  if (action === "setup_resume") {
    return held.account;
  }
  const existing = await existingProfileLink(held.owner, held.account.sub);
  if (existing && existing !== "linked") {
    throw new OpenClawIdSetupError(upgradeOwner ? "upgrade_profile_conflict" : existing);
  }
  if (
    !existing &&
    !matchesConnectionEmail(opts.client, held.account) &&
    params.ownerAccountId !== held.account.sub
  ) {
    throw new OpenClawIdSetupError("account_unconfirmed");
  }
  return held.account;
}

const SETUP_ACTIONS = [
  "setup_key",
  "setup_prepare",
  "setup_commit",
  "setup_resume",
  "setup_cancel",
] as const;
type SetupAction = (typeof SETUP_ACTIONS)[number];

async function handleSetup(
  opts: GatewayRequestHandlerOptions,
  service: OpenClawIdService,
  action: SetupAction,
  params: Record<string, unknown>,
) {
  const connection = opts.client?.connectionSignal;
  const setup = await admitCeremony(opts, action);
  if (!setup) {
    return;
  }
  const saves = action === "setup_commit" || action === "setup_resume";
  const fail = (code: string) => {
    if (saves) {
      auditRemoteAccessSetup(opts, { action, setup, outcome: "failure", code });
    }
  };
  const remote = setup.route === "personal_admin";
  try {
    let input = params;
    let assertAccount = () => {};
    let account: OpenClawIdAccount | undefined;
    if (connection && remote) {
      if (action === "setup_cancel") {
        const held = verifyHeldOpenClawIdSignIn(opts, params.idToken);
        if ("account" in held && held.owner === setup.profileId) {
          account = held.account;
        }
      } else {
        const linksUnchanged = captureResidentProfileLinks();
        const verified = await verifySetupAccount(
          opts,
          setup,
          action,
          params,
          await service.upgradeOwner(),
        );
        if ("ok" in verified) {
          fail(verified.code);
          refuse(opts, verified);
          return;
        }
        account = verified;
        assertAccount = () => {
          if (action !== "setup_resume" && !linksUnchanged()) {
            throw new OpenClawIdSetupError("profile_links_changed");
          }
        };
      }
      const { idToken, ownerAccountId: _ownerAccountId, ...rest } = params;
      input = saves ? { ...rest, idToken } : rest;
    }
    setup.assertCurrent();
    const flow = await service.localSetup({
      mayStage: action === "setup_key",
      accountId: account?.sub,
    });
    if (flow && connection && account) {
      setup.assertCurrent();
      flow.signedIn(connection, account);
    }
    const request = readGatewayRequestMutationAuthority(opts);
    const result =
      connection &&
      (await flow?.run(connection, input, () => {
        request.assertCurrent();
        setup.assertCurrent();
        assertAccount();
      }));
    if (result) {
      let profileLink: string | undefined;
      if (saves) {
        auditRemoteAccessSetup(opts, { action, setup, outcome: "success" });
        profileLink = remote ? await linkSetupProfile(opts, setup, params.idToken) : undefined;
      }
      opts.respond(true, profileLink ? { ...result, profileLink } : result);
      return;
    }
  } catch (error) {
    if (!isCurrent(setup)) {
      refuseChanged(opts, action, setup);
      return;
    }
    if (error instanceof OpenClawIdSetupRefusal) {
      const { step, httpStatus, discoveryCode } = error;
      opts.context.logGateway.warn(`openclaw-id: setup refused at ${error.diagnostic}`);
      fail(step);
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, error.message, {
          details: { code: "setup_refused", step, httpStatus, discoveryCode },
        }),
      );
      return;
    }
    const failure = error instanceof OpenClawIdSetupError ? error : null;
    const code = failure?.code ?? "setup_unavailable";
    opts.context.logGateway.warn(`openclaw-id: setup failed (${code})`);
    fail(code);
    if (failure) {
      const signInEmail =
        failure.code === "account_unconfirmed" ? connectionVerifiedEmail(opts.client) : undefined;
      opts.respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, failure.message, {
          details: { code: failure.code, ...(signInEmail ? { signInEmail } : {}) },
        }),
      );
      return;
    }
    opts.respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.UNAVAILABLE,
        "OpenClaw ID setup could not finish. Check Discovery and your sign-in.",
      ),
    );
    return;
  }
  fail("setup_refused");
  refuse(opts, {
    code: "setup_refused",
    detail: "Sign in and approve the current OpenClaw ID setup",
  });
}

async function linkSetupProfile(
  opts: GatewayRequestHandlerOptions,
  setup: RemoteAccessSetup,
  idToken: unknown,
): Promise<string> {
  let link: string;
  try {
    const held = verifyHeldOpenClawIdSignIn(opts, idToken);
    link =
      "ok" in held
        ? held.code
        : await resolveVerifiedProfileLink(opts, held.owner, held.account, setup.assertCurrent);
  } catch {
    link = "not_admin";
  }
  auditRemoteAccessSetup(opts, {
    action: "link_profile",
    setup,
    outcome: link === "linked" ? "success" : "failure",
    ...(link === "linked" ? {} : { code: link }),
  });
  return link;
}

async function handleAccount(opts: GatewayRequestHandlerOptions, action: string) {
  const config = opts.context.getRuntimeConfig().gateway?.openclawId;
  if (config?.enabled !== true) {
    opts.respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "OpenClaw ID is off"));
    return;
  }
  const route = resolveOpenClawIdSignInRoute(opts.client);
  const params = isRecord(opts.params) ? opts.params : {};
  if (action === "account_link_code") {
    await handleLinkCode(opts, config.discoveryUrl, params.idToken);
    return;
  }
  if (route !== "popup") {
    refuse(opts, {
      code: "not_local_operator",
      detail: "Sign in with OpenClaw ID from the Control UI on this machine",
    });
    return;
  }
  try {
    if (action === "account_begin") {
      if (!config.issuerUrl || !config.clientId) {
        refuse(opts, { code: "unconfigured", detail: "set issuerUrl and clientId to sign in" });
        return;
      }
      respondSignIn(
        opts,
        await accountSignIn.begin({
          issuerUrl: config.issuerUrl,
          clientId: config.clientId,
          redirectUri: params.redirectUri,
        }),
      );
      return;
    }
    if (action === "account_complete") {
      const service = requireService(opts);
      if (!service) {
        return;
      }
      respondSignIn(
        opts,
        await accountSignIn.complete({
          state: params.state,
          code: params.code,
          onVerifiedAccount: async (account) => {
            await service.recordVerifiedAccount(account);
            const setup = await service.localSetup().catch((error: unknown) => {
              opts.context.logGateway.warn(
                `openclaw-id: signed in, but setup could not be prepared: ${String(error)}`,
              );
              return null;
            });
            const connection = opts.client?.connectionSignal;
            if (setup && connection) {
              readGatewayRequestMutationAuthority(opts).assertCurrent();
              setup.signedIn(connection, account);
            }
          },
        }),
      );
      return;
    }
    refuse(opts, { code: "malformed", detail: `unknown account action ${action}` });
  } catch (error) {
    opts.respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, `OpenClaw ID sign-in failed: ${String(error)}`),
    );
  }
}

function isCurrentDeviceSignIn(opts: GatewayRequestHandlerOptions, owner: string): boolean {
  return (
    opts.context.getRuntimeConfig().gateway?.openclawId?.enabled === true &&
    hasCurrentPersonalGatewaySource(opts.client, opts.context) &&
    resolveOpenClawIdSignInRoute(opts.client) === "device" &&
    opts.client.authenticatedUserProfile?.profileId === owner
  );
}

async function prepareProfileLink(
  opts: GatewayRequestHandlerOptions,
  owner: string,
): Promise<(() => void) | undefined> {
  const assertRoute = () => {
    if (
      opts.context.getRuntimeConfig().gateway?.openclawId?.enabled !== true ||
      resolveOpenClawIdSignInRoute(opts.client) !== "device" ||
      opts.client?.authenticatedUserProfile?.profileId !== owner
    ) {
      throw new Error("this connection changed");
    }
  };
  try {
    assertRoute();
    const action = await preparePersonalProfileAction(opts);
    if (action.owner !== owner) {
      throw new Error("this connection changed");
    }
    return () => {
      action.assertCurrent();
      assertRoute();
    };
  } catch {
    refuse(opts, { code: "not_personal_connection", detail: "this connection changed" });
    return undefined;
  }
}

export function verifyHeldOpenClawIdSignIn(
  opts: GatewayRequestHandlerOptions,
  idToken: unknown,
): { owner: string; account: OpenClawIdAccount } | OpenClawIdSignInRefusal {
  const config = opts.context.getRuntimeConfig().gateway?.openclawId;
  const owner = opts.client?.authenticatedUserProfile?.profileId;
  if (!owner || !isCurrentDeviceSignIn(opts, owner)) {
    return {
      ok: false,
      code: "not_personal_connection",
      detail: "Sign in with OpenClaw ID through a personal sign-in such as Tailscale",
    };
  }
  if (!config?.issuerUrl || !config.clientId) {
    return { ok: false, code: "unconfigured", detail: "set issuerUrl and clientId to sign in" };
  }
  const held = accountSignIn.verifyHeld({
    idToken,
    owner,
    issuerUrl: config.issuerUrl,
    clientId: config.clientId,
  });
  return "account" in held ? { owner, account: held.account } : held;
}

async function confirmVerifiedAccountLink(
  opts: GatewayRequestHandlerOptions,
  owner: string,
  account: OpenClawIdAccount,
): Promise<string | undefined> {
  const assertCurrent = await prepareProfileLink(opts, owner);
  if (!assertCurrent) {
    return undefined;
  }
  const link = await resolveVerifiedProfileLink(opts, owner, account, assertCurrent);
  if (!isCurrentDeviceSignIn(opts, owner)) {
    refuse(opts, { code: "not_personal_connection", detail: "this connection changed" });
    return undefined;
  }
  return link;
}

async function handleDeviceAccount(opts: GatewayRequestHandlerOptions) {
  const config = opts.context.getRuntimeConfig().gateway?.openclawId;
  if (config?.enabled !== true) {
    opts.respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "OpenClaw ID is off"));
    return;
  }
  const params = isRecord(opts.params) ? opts.params : {};
  const owner = resolveAuthenticatedPersonalGatewayProfileId(opts.client);
  const route = resolveOpenClawIdSignInRoute(opts.client);
  if (!owner || (params.action !== "link_status" && route !== "device")) {
    refuse(opts, {
      code: "not_personal_connection",
      detail: "Sign in with OpenClaw ID through a personal sign-in such as Tailscale",
    });
    return;
  }
  try {
    if (params.action === "device_begin") {
      if (!config.issuerUrl || !config.clientId) {
        refuse(opts, { code: "unconfigured", detail: "set issuerUrl and clientId to sign in" });
        return;
      }
      respondSignIn(
        opts,
        await accountSignIn.beginDevice({
          issuerUrl: config.issuerUrl,
          clientId: config.clientId,
          owner,
        }),
      );
      return;
    }
    if (params.action === "device_poll") {
      const result = await accountSignIn.pollDevice({ state: params.state, owner });
      if ("account" in result && !isCurrentDeviceSignIn(opts, owner)) {
        refuse(opts, { code: "not_personal_connection", detail: "this connection changed" });
        return;
      }
      if (params.link !== true || !("account" in result)) {
        respondSignIn(opts, result);
        return;
      }
      const link = await confirmVerifiedAccountLink(opts, owner, result.account);
      if (link) {
        opts.respond(true, { ...result, link });
      }
      return;
    }
    if (params.action === "link_held") {
      const held = verifyHeldOpenClawIdSignIn(opts, params.idToken);
      if ("ok" in held) {
        refuse(opts, held);
        return;
      }
      const link = await confirmVerifiedAccountLink(opts, owner, held.account);
      if (link) {
        opts.respond(true, { account: held.account, link });
      }
      return;
    }
    if (params.action === "link_status") {
      const action = await preparePersonalProfileAction(opts);
      const { readOpenClawIdLinksOfProfile } =
        await import("../../state/user-profile-openclaw-id.js");
      const links = await readOpenClawIdLinksOfProfile(action.owner);
      action.assertCurrent();
      const ownerAccount = resolveOpenClawIdOwnerAccount();
      opts.respond(true, {
        linked: links.map(({ email, accountId }) => ({ email, owner: accountId === ownerAccount })),
      });
      return;
    }
    if (params.action === "unlink") {
      const assertCurrent = await prepareProfileLink(opts, owner);
      if (!assertCurrent) {
        return;
      }
      const { unlinkCanonicalOpenClawIdUserProfile } =
        await import("../../state/user-profile-openclaw-id.js");
      opts.respond(
        true,
        await unlinkCanonicalOpenClawIdUserProfile({ profileId: owner }, { assertCurrent }),
      );
      return;
    }
    refuse(opts, { code: "malformed", detail: `unknown account action ${String(params.action)}` });
  } catch (error) {
    opts.respond(
      false,
      undefined,
      errorShape(ErrorCodes.UNAVAILABLE, `OpenClaw ID sign-in failed: ${String(error)}`),
    );
  }
}

async function handleDeviceEnrollment(opts: GatewayRequestHandlerOptions) {
  const service = requireService(opts);
  if (!service) {
    return;
  }
  const channel = resolveOpenClawIdClientChannel(opts.client);
  const principal = opts.client?.internal?.openclawIdPrincipal;
  const enrolled =
    channel === "tunnel" &&
    (principal?.kind === "owner" || principal?.kind === "member") &&
    principal.peerKey === resolveOpenClawIdClientPeerKey(opts.client)
      ? browserChannelGuard(principal)
      : undefined;
  const local =
    channel === "local_operator" &&
    !principal &&
    !opts.client?.internal?.remoteIngressPrincipal &&
    opts.client?.connect?.scopes?.includes("operator.admin") === true;
  if (!local && !enrolled?.()) {
    refuse(opts, {
      code: "not_owner",
      detail: "Use this claw’s computer or an enrolled owner device",
    });
    return;
  }
  const member =
    principal?.kind === "member"
      ? { accountId: principal.accountId, peerKey: principal.peerKey }
      : undefined;
  if (!member && !opts.client?.connect?.scopes?.includes("operator.admin")) {
    refuse(opts, { code: "not_owner", detail: "Administrator access required." });
    return;
  }
  const live =
    isOpenClawIdEnabled(opts.context.getRuntimeConfig().gateway?.openclawId) &&
    (await service.liveAuthority());
  if (!live || !live.reset.available()) {
    refuse(opts, {
      code: "not_available",
      detail: "Device approval requires OpenClaw ID v2 with Discovery",
    });
    return;
  }
  const authority = readGatewayRequestMutationAuthority(opts);
  let signed: Awaited<ReturnType<typeof live.approvals.consume>> | undefined;
  const assertCurrent = () => {
    signed?.assertCurrent();
    authority.assertCurrent();
    if (enrolled && !enrolled()) {
      throw new Error("Owner device disconnected");
    }
  };
  assertCurrent();
  const actor = member
    ? { kind: "member" as const, ...member }
    : { kind: "owner" as const, peerKey: principal?.peerKey };
  const { authorization, ...params } = opts.params;
  const membership = opts.req.method === "openclawId.membership";
  try {
    if (membership && params.action === "prepare") {
      const statement = local ? null : live.approvals.prepare(actor, params);
      opts.respond(true, { statement });
      return;
    }
    if (
      !local &&
      ((membership && params.action !== "list") ||
        opts.req.method === "openclawId.enrollment.approve")
    ) {
      signed = await live.approvals.consume(actor, opts.req.method, params, authorization);
      assertCurrent();
    }
  } catch {
    refuse(opts, {
      code: "approval_required",
      detail: "Review and sign this change on your enrolled device.",
    });
    return;
  }
  if (membership) {
    try {
      if (opts.params.action === "list" && Object.keys(opts.params).length === 1) {
        const roles =
          actor.kind === "owner"
            ? (await service.linkStatus({ includeRoleReadiness: true })).roles
            : undefined;
        const inventory = await live.membership.list(
          actor,
          assertCurrent,
          service.describeMemberActivity,
        );
        assertCurrent();
        opts.respond(true, { ...inventory, roles });
      } else {
        const result = await live.membership.mutate(actor, params, assertCurrent);
        opts.respond(
          true,
          params.action === "inviteNode"
            ? {
                ...result,
                version: VERSION,
                discoveryUrl:
                  opts.context.getRuntimeConfig().gateway?.openclawId?.discoveryUrl ?? null,
              }
            : result,
        );
      }
    } catch (error) {
      refuse(opts, {
        code: "membership_changed",
        detail: error instanceof Error ? error.message : "Refresh membership and try again.",
      });
    }
    return;
  }
  if (opts.req.method === "openclawId.enrollment.pending") {
    opts.respond(true, { pending: live.enrollment.pending(member?.accountId) });
    return;
  }
  const { operationId, code, deny } = params;
  if (
    typeof operationId !== "string" ||
    typeof code !== "string" ||
    (deny !== undefined && deny !== true) ||
    Object.keys(params).length !== (deny === true ? 3 : 2)
  ) {
    refuse(opts, { code: "malformed", detail: "Confirm the matching device code" });
    return;
  }
  if (deny === true) {
    opts.respond(true, {
      ok: await live.enrollment.deny(operationId, code, assertCurrent, member?.accountId),
    });
    return;
  }
  const approval = await live.enrollment.approve(
    operationId,
    code,
    assertCurrent,
    opts.signal,
    actor,
    signed?.expiresAtMs,
  );
  if (!approval.ok) {
    opts.context.logGateway.warn(`openclaw-id: device approval refused (${approval.refused})`);
    if (approval.refused === "approval_expired") {
      refuse(opts, {
        code: "approval_expired",
        detail: "Your approval expired. Compare the codes and approve the device again.",
      });
      return;
    }
  }
  opts.respond(true, { ok: approval.ok });
}

export const openclawIdHandlers: GatewayRequestHandlers = {
  "openclawId.account": handleDeviceAccount,
  "openclawId.membership": handleDeviceEnrollment,
  "openclawId.enrollment.pending": handleDeviceEnrollment,
  "openclawId.enrollment.approve": handleDeviceEnrollment,
  "openclawId.reset": async (opts) => {
    const { handleOpenClawIdReset } = await import("./openclaw-id-reset.js");
    await handleOpenClawIdReset(opts);
  },
  "openclawId.status": async (opts) => {
    const service = requireService(opts);
    if (!service) {
      return;
    }
    const config = opts.context.getRuntimeConfig().gateway?.openclawId;
    const channel = resolveOpenClawIdClientChannel(opts.client);
    const services = {
      issuerUrl: config?.issuerUrl ?? null,
      discoveryUrl: config?.discoveryUrl ?? null,
      loaderDomain: config?.loaderDomain ?? null,
      clientId: config?.clientId ?? null,
    };
    const unavailable = await service.unavailableV2Status();
    if (unavailable) {
      const { protocol, upgrade } = await service.protocolStatus();
      const signIn = resolveOpenClawIdSignInRoute(opts.client);
      opts.respond(true, {
        protocol,
        upgrade: channel === "local_operator" ? upgrade : null,
        pendingSetup: null,
        status: unavailable,
        link: { version: 2, linked: false },
        channel: channel ?? null,
        remoteAccessSetup: null,
        accountSignIn: config?.issuerUrl && config.clientId ? signIn : null,
        owner: false,
        connection: { kind: "none" },
        services,
      });
      return;
    }
    const peerKey = resolveOpenClawIdClientPeerKey(opts.client);
    const ownerCheck = await service.prepareOwnerClientCheck(channel, peerKey);
    const ownerDeviceCount = ownerCheck() ? await service.ownerDeviceCount() : undefined;
    const connection = await service.connectionIdentity(channel, peerKey);
    const link = await service.linkSummary(channel);
    const remoteAccessSetup = resolveRemoteAccessSetupRoute(opts.client);
    const prepared =
      remoteAccessSetup === "personal_admin" && !ownerCheck()
        ? await prepareRemoteAccessSetup(opts)
        : undefined;
    const setup = prepared && !("ok" in prepared) ? prepared : undefined;
    const publication = setup && link.linked ? (await service.linkStatus()).publication : undefined;
    const principal = opts.client?.internal?.openclawIdPrincipal;
    const owner =
      ownerCheck() || (principal?.kind === "owner" && browserChannelGuard(principal)?.() === true);
    const localAdmin =
      ownerCheck() &&
      channel === "local_operator" &&
      !principal &&
      !opts.client?.internal?.remoteIngressPrincipal &&
      opts.client?.connect?.scopes?.includes("operator.admin") === true;
    const { protocol, upgrade, setupProblem } = await service.protocolStatus(
      localAdmin || setup !== undefined,
      owner || setup !== undefined,
    );
    const unknownCommands =
      owner || setup !== undefined ? await service.unknownCommands() : undefined;
    const remoteAdmin = setup !== undefined && isCurrent(setup);
    opts.respond(true, {
      ...(unknownCommands && (owner || remoteAdmin) ? { unknownCommands } : {}),
      remoteAccessSetup,
      ...(publication && remoteAdmin ? { publication } : {}),
      protocol,
      upgrade: owner || remoteAdmin ? upgrade : null,
      ...(setupProblem && (owner || remoteAdmin) ? { setupProblem } : {}),
      pendingSetup: !link.linked && (localAdmin || remoteAdmin) ? service.pendingSetup() : null,
      status: service.status(),
      link,
      channel: channel ?? null,
      accountSignIn: resolveOpenClawIdSignInRoute(opts.client),
      owner,
      ...(owner ? { ownerDeviceCount: ownerDeviceCount ?? 0 } : {}),
      connection,
      services,
    });
  },

  "openclawId.formerPeople": async (opts) => {
    const service = requireService(opts);
    if (!service) {
      return;
    }
    const setup = await prepareRemoteAccessSetup(opts);
    if ("ok" in setup) {
      refuse(opts, setup);
      return;
    }
    const params = opts.params;
    if (
      !isRecord(params) ||
      Object.keys(params).some((key) => key !== "dismiss") ||
      (params.dismiss !== undefined && typeof params.dismiss !== "boolean")
    ) {
      refuse(opts, { code: "malformed", detail: "Expected an optional boolean dismiss flag" });
      return;
    }
    const dismiss = params.dismiss === true;
    if (dismiss && setup.route !== "local") {
      refuse(opts, {
        code: "not_local_operator",
        detail: "Dismiss this list on the computer that runs this claw",
      });
      return;
    }
    const ownerCheck = await service.prepareOwnerClientCheck(setup.channel, undefined);
    const allowed = () => ownerCheck() && isCurrent(setup);
    if (!allowed()) {
      refuse(opts, {
        code: "not_owner",
        detail: "Only an admin of this claw can reconnect people",
      });
      return;
    }
    const { assertCurrent } = readGatewayRequestMutationAuthority(opts);
    const snapshot = await service.formerPeople(dismiss, assertCurrent);
    if (!allowed()) {
      refuse(opts, {
        code: "not_owner",
        detail: "Only an admin of this claw can reconnect people",
      });
      return;
    }
    opts.respond(true, snapshot);
  },

  "openclawId.people": async (opts) => {
    const service = requireService(opts);
    if (!service) {
      return;
    }
    const ownerCheck = await service.prepareOwnerClientCheck(
      resolveOpenClawIdClientChannel(opts.client),
      resolveOpenClawIdClientPeerKey(opts.client),
    );
    if (!ownerCheck()) {
      refuse(opts, { code: "not_owner", detail: "only an owner device of this claw sees people" });
      return;
    }
    const link = await service.linkStatus({ includeRoleReadiness: true });
    if (!ownerCheck()) {
      refuse(opts, { code: "not_owner", detail: "only an owner device of this claw sees people" });
      return;
    }
    opts.respond(true, { link });
  },

  "openclawId.authority": async (opts) => {
    if (!isOpenClawIdEnabled(opts.context.getRuntimeConfig().gateway?.openclawId)) {
      opts.respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "OpenClaw ID is off"));
      return;
    }
    const service = requireService(opts);
    if (!service) {
      return;
    }
    const params = isRecord(opts.params) ? opts.params : {};
    if (typeof params.action === "string" && params.action.startsWith("account_")) {
      await handleAccount(opts, params.action);
      return;
    }
    if (typeof params.action === "string" && params.action.startsWith("setup_")) {
      const setupAction = SETUP_ACTIONS.find((known) => known === params.action);
      if (setupAction) {
        await handleSetup(opts, service, setupAction, params);
      } else {
        refuse(opts, { code: "malformed", detail: "unknown setup action" });
      }
      return;
    }
    if (params.action === "device_mail") {
      const { handleOpenClawIdDeviceMail } = await import("./openclaw-id-device-mail.js");
      await handleOpenClawIdDeviceMail(opts, service);
      return;
    }
    const channel = resolveOpenClawIdClientChannel(opts.client);
    const nameRequest = {
      enrollmentCode: optionalCode(params.enrollmentCode),
      name: optionalCode(params.name),
    };
    if (params.action === "check_name" || params.action === "prepare") {
      const action = params.action;
      const setup = await admitCeremony(opts, action);
      if (!setup) {
        return;
      }
      const result =
        action === "check_name"
          ? await service.checkClawName(setup.channel, nameRequest)
          : await guarded(setup, () =>
              service.prepareLink(setup.channel, { ...nameRequest, guard: setup.assertCurrent }),
            );
      if ("ok" in result) {
        auditRemoteAccessSetup(opts, {
          action,
          setup,
          outcome: result.code === "not_admin" ? "denied" : "failure",
          code: result.code,
        });
        refuse(opts, result);
        return;
      }
      if (!isCurrent(setup)) {
        refuseChanged(opts, action, setup);
        return;
      }
      if (action === "prepare") {
        auditRemoteAccessSetup(opts, { action, setup, outcome: "success" });
      }
      opts.respond(true, result);
      return;
    }
    if (params.action === "publish") {
      const ownerCheck = await service.prepareOwnerClientCheck(
        channel,
        resolveOpenClawIdClientPeerKey(opts.client),
      );
      const prepared = ownerCheck() ? undefined : await prepareRemoteAccessSetup(opts);
      const setup = prepared && !("ok" in prepared) ? prepared : undefined;
      const allowed = () => ownerCheck() || (setup !== undefined && isCurrent(setup));
      if (!allowed()) {
        if (prepared && "ok" in prepared) {
          auditRemoteAccessSetup(opts, {
            action: "publish",
            setup: null,
            outcome: "denied",
            code: prepared.code,
          });
        }
        refuse(opts, { code: "not_owner", detail: "only an owner device of this claw publishes" });
        return;
      }
      const publication = await service.publish(optionalCode(params.enrollmentCode));
      if (!allowed()) {
        refuse(opts, { code: "not_owner", detail: "only an owner device of this claw publishes" });
        return;
      }
      if (setup) {
        auditRemoteAccessSetup(opts, {
          action: "publish",
          setup,
          outcome: publication?.state === "failed" ? "failure" : "success",
          ...(publication?.state === "failed" ? { code: publication.code } : {}),
        });
      }
      opts.respond(true, { publication: publication ?? null });
      return;
    }
    if (params.action === "submit") {
      const result = await service.submitStatement(channel, params.statement);
      if (!result.ok) {
        refuse(opts, result);
        return;
      }
      opts.respond(true, {
        status: result.status,
        removal: result.removal ?? null,
        link: await linkAfterWrite(service, opts),
      });
      return;
    }
    const isMemberInvite = params.action === "register_invite";
    if (isMemberInvite || params.action === "register_node_invite") {
      const proofKey = decodeInviteProofKey(params.proofKey);
      if (!params.cap || !proofKey) {
        refuse(opts, { code: "malformed", detail: "cap and a 32-byte proofKey are required" });
        return;
      }
      const profile = isMemberInvite
        ? decodeInviteProfile(params.existingProfileId, params.placeholder)
        : {};
      if ("ok" in profile) {
        return refuse(opts, profile);
      }
      const input: InviteRegistration = { cap: params.cap, proofKey, ...profile };
      if (isMemberInvite && params.returning === "invite_token") {
        const issuer = opts.context.getRuntimeConfig().gateway?.openclawId?.issuerUrl;
        if (!issuer) {
          return refuse(opts, { code: "unconfigured", detail: "OpenClaw ID is not configured." });
        }
        input.issueToken = (email, expiresAt) =>
          accountSignIn.inviteToken(issuer, email, expiresAt);
      }
      const result = isMemberInvite
        ? await service.registerInvite(channel, input)
        : await service.registerNodeInvite(channel, input);
      if (!result.ok) {
        return refuse(opts, result);
      }
      opts.respond(true, {
        status: result.status,
        link: await linkAfterWrite(service, opts),
        ...("token" in result && result.token ? { token: result.token } : {}),
        ...("profileId" in result && result.profileId ? { profileId: result.profileId } : {}),
        ...(!isMemberInvite
          ? {
              discoveryUrl:
                opts.context.getRuntimeConfig().gateway?.openclawId?.discoveryUrl ?? null,
              version: VERSION,
            }
          : {}),
      });
      return;
    }
    if (
      typeof params.action === "string" &&
      (params.action.startsWith("rebind_") || params.action.startsWith("unlink"))
    ) {
      const { handleOpenClawIdMachineAction } = await import("./openclaw-id-machine.js");
      await handleOpenClawIdMachineAction(opts, service, channel, params);
      return;
    }
    if (params.action !== "commit") {
      refuse(opts, {
        code: "malformed",
        detail:
          "action must be check_name, prepare, commit, publish, submit, register_invite, register_node_invite, rebind_* or unlink*",
      });
      return;
    }
    if (!isEd25519PublicKey(params.rootPub) || !params.ownerDevice || !params.binding) {
      refuse(opts, { code: "malformed", detail: "rootPub, ownerDevice and binding are required" });
      return;
    }
    const setup = await admitCeremony(opts, "commit");
    if (!setup) {
      return;
    }
    const result = await guarded(setup, () =>
      service.commitLink(
        setup.channel,
        {
          // SAFETY: checked by isEd25519PublicKey above.
          root_pub: params.rootPub as Ed25519PublicKey,
          owner_device: params.ownerDevice,
          binding: params.binding,
        },
        optionalCode(params.enrollmentCode),
        setup.assertCurrent,
      ),
    );
    if (!result.ok) {
      auditRemoteAccessSetup(opts, {
        action: "commit",
        setup,
        outcome: result.code === "not_admin" ? "denied" : "failure",
        code: result.code,
      });
      refuse(opts, result);
      return;
    }
    auditRemoteAccessSetup(opts, { action: "commit", setup, outcome: "success" });
    const profileLink =
      setup.route === "personal_admin"
        ? await linkRunnerProfile(opts, service, setup, params.idToken)
        : null;
    if (profileLink) {
      auditRemoteAccessSetup(opts, {
        action: "link_profile",
        setup,
        outcome: profileLink === "linked" ? "success" : "failure",
        ...(profileLink === "linked" ? {} : { code: profileLink }),
      });
    }
    opts.respond(true, {
      linked: true,
      publication: result.publication ?? null,
      profileLink,
    });
  },
};
