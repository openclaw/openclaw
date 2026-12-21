import type {
  AdmittedRunOperatorAuthority,
  OperationalRunInstanceRef,
} from "../agents/admitted-run-context.js";
import type { ChannelOperatorDenial } from "../gateway/channel-operator-authority.js";
import { operatorRefusalText } from "../gateway/operator-refusal.js";
import type { MsgContext } from "./templating.js";

const REQUESTER_PROFILE = Symbol("openclaw.requesterProfile");
const LINKED_DISCORD_REQUESTER = Symbol("openclaw.linkedDiscordRequester");
const linkedDiscordRuns = new WeakMap<OperationalRunInstanceRef, PreparedRequesterProfile>();
const unlinkedChannelRuns = new WeakMap<OperationalRunInstanceRef, () => void>();

export type PreparedRequesterProfile = Readonly<{
  id: string;
  displayName: string | null;
  operatorAuthority?: AdmittedRunOperatorAuthority | ChannelOperatorDenial;
  isCurrent: () => boolean;
}>;

function requesterBinding(context: MsgContext) {
  return [
    context.SenderId,
    context.AccountId,
    context.Provider,
    context.Surface,
    context.OriginatingChannel,
  ] as const;
}

type PreparedRequesterIdentity =
  | PreparedRequesterProfile
  | Readonly<{ originallyUnlinked: true; isCurrent: () => boolean }>;

class RequesterProfile {
  readonly #profile: PreparedRequesterIdentity;
  readonly #binding: ReturnType<typeof requesterBinding>;
  #run?: OperationalRunInstanceRef;

  constructor(context: MsgContext, profile: PreparedRequesterIdentity) {
    this.#profile = Object.freeze({ ...profile });
    this.#binding = requesterBinding(context);
    Object.setPrototypeOf(this, null);
    Object.freeze(this);
  }

  static read(
    value: unknown,
    context?: MsgContext,
    current = true,
  ): PreparedRequesterIdentity | undefined {
    if (typeof value !== "object" || value === null || !(#profile in value)) {
      return undefined;
    }
    const binding = context && requesterBinding(context);
    return (!binding || value.#binding.every((part, index) => part === binding[index])) &&
      (!current || value.#profile.isCurrent())
      ? value.#profile
      : undefined;
  }

  static transferUnlinked(context: MsgContext, carrier: object): void {
    const value: unknown = Reflect.get(context, REQUESTER_PROFILE);
    const identity = RequesterProfile.read(value, context);
    if (
      !identity ||
      !("originallyUnlinked" in identity) ||
      context.SenderIsBot === true ||
      context.InternalTurnSource !== undefined ||
      (context.InputProvenance && context.InputProvenance.kind !== "external_user")
    ) {
      return;
    }
    Object.assign(carrier, { [REQUESTER_PROFILE]: value });
  }

  static admitUnlinked(
    carrier: object,
    run: OperationalRunInstanceRef,
    assertRunCurrent: () => void,
  ) {
    const value: unknown = Reflect.get(carrier, REQUESTER_PROFILE);
    if (value === null || typeof value !== "object" || !(#profile in value)) {
      return;
    }
    const identity = value.#profile;
    if (
      !("originallyUnlinked" in identity) ||
      !identity.isCurrent() ||
      (value.#run && value.#run !== run)
    ) {
      return;
    }
    value.#run = run;
    unlinkedChannelRuns.set(run, () => {
      assertRunCurrent();
      if (!identity.isCurrent()) {
        throw new Error("Original channel requester is no longer current.");
      }
    });
  }
}

export function bindRequesterProfile(context: MsgContext, profile: PreparedRequesterProfile): void {
  Object.assign(context, { [REQUESTER_PROFILE]: new RequesterProfile(context, profile) });
}

export function getRequesterProfile(context: MsgContext): PreparedRequesterProfile | undefined {
  const identity = RequesterProfile.read(Reflect.get(context, REQUESTER_PROFILE), context);
  return identity && "id" in identity ? identity : undefined;
}

export function readChannelOperatorRefusal(context: MsgContext): { text?: string } | undefined {
  const identity = RequesterProfile.read(Reflect.get(context, REQUESTER_PROFILE), context, false);
  const authority = identity && "id" in identity ? identity.operatorAuthority : undefined;
  const refusal = !authority
    ? undefined
    : "refusal" in authority
      ? authority.refusal
      : authority.channelOwner || identity?.isCurrent()
        ? undefined
        : "access-ended";
  if (!refusal) {
    return undefined;
  }
  return context.InboundEventKind === "room_event" ? {} : { text: operatorRefusalText(refusal) };
}

export function transferRequesterProfile(
  context: MsgContext,
  carrier: object,
  unlinkedRun?: object,
): void {
  if (getRequesterProfile(context)) {
    Object.assign(carrier, { [REQUESTER_PROFILE]: Reflect.get(context, REQUESTER_PROFILE) });
  }
  if (unlinkedRun) {
    const identity = RequesterProfile.read(Reflect.get(context, REQUESTER_PROFILE), context);
    if (
      identity &&
      "id" in identity &&
      context.Provider === "discord" &&
      context.SenderIsBot !== true &&
      context.InternalTurnSource === undefined &&
      (!context.InputProvenance || context.InputProvenance.kind === "external_user")
    ) {
      Object.assign(unlinkedRun, {
        [LINKED_DISCORD_REQUESTER]: Reflect.get(context, REQUESTER_PROFILE),
      });
    }
    RequesterProfile.transferUnlinked(context, unlinkedRun);
  }
}

export function readTransferredRequesterProfile(
  carrier: object,
): PreparedRequesterProfile | undefined {
  const identity = RequesterProfile.read(Reflect.get(carrier, REQUESTER_PROFILE));
  return identity && "id" in identity ? identity : undefined;
}

export function bindUnlinkedChannelRequester(context: MsgContext, isCurrent: () => boolean): void {
  Object.assign(context, {
    [REQUESTER_PROFILE]: new RequesterProfile(context, { originallyUnlinked: true, isCurrent }),
  });
}

export function readVerifiedChannelRequester(
  context: MsgContext,
): { profileId: string | null } | undefined {
  const identity = RequesterProfile.read(Reflect.get(context, REQUESTER_PROFILE), context);
  return identity && { profileId: "id" in identity ? identity.id : null };
}

export function admitLinkedDiscordRequester(carrier: object, run: OperationalRunInstanceRef): void {
  const requester = RequesterProfile.read(Reflect.get(carrier, LINKED_DISCORD_REQUESTER));
  if (requester && "id" in requester) {
    linkedDiscordRuns.set(run, requester);
  }
}

export function readAdmittedLinkedDiscordProfileId(
  run: OperationalRunInstanceRef,
): string | undefined {
  const requester = linkedDiscordRuns.get(run);
  return requester?.isCurrent() ? requester.id : undefined;
}

export function admitUnlinkedChannelRequester(
  carrier: object,
  run: OperationalRunInstanceRef,
  assertRunCurrent: () => void,
): void {
  RequesterProfile.admitUnlinked(carrier, run, assertRunCurrent);
}

export function readAdmittedUnlinkedChannelRequester(
  run: OperationalRunInstanceRef | undefined,
): (() => void) | undefined {
  return run ? unlinkedChannelRuns.get(run) : undefined;
}
