import { AsyncLocalStorage } from "node:async_hooks";
import type { WorkspaceFilesystemEvidence } from "../../agents/workspace-state-guard.js";
import { throwSqliteLifecycleErrors } from "../../infra/sqlite-lifecycle-errors.js";
import { runWithAsyncStore } from "../../shared/async-store.js";
import type { SessionAdmissionTransition } from "./session-admission-transition.types.js";
import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import type { SessionPendingInputAuthorityFacts } from "./session-pending-input-authority.js";
import type { SessionStoreReadCustody } from "./session-store-read-candidates.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export type SessionSourceConversationPredicate = {
  conversationRef: string;
  sessionKey: string | null;
};

export type SessionSourcePredicate = {
  source: CapturedSessionEntryReadSource;
  sessionKey: string;
  fields: (keyof SessionEntry)[];
  expected: Partial<SessionEntry> | undefined;
  members?: readonly string[];
  transcript?: { sessionId: string; version: SessionTranscriptContextVersion };
  conversationAlternatives?: readonly (readonly SessionSourceConversationPredicate[])[];
};

export type SessionSourcePredicateFacts = {
  entry: SessionEntry | undefined;
  members?: readonly string[];
};

const publishedSourceAdmissions = new WeakMap<SessionSourcePredicate, () => void>();

export function bindPublishedSessionSourceAdmission(
  predicate: SessionSourcePredicate,
  admit: () => void,
): void {
  publishedSourceAdmissions.set(predicate, admit);
}

export function admitPublishedSessionSource(predicate: SessionSourcePredicate): boolean {
  const admit = publishedSourceAdmissions.get(predicate);
  if (!admit) {
    return false;
  }
  admit();
  return true;
}

export type SessionSourceTransactionGrant = {
  source: CapturedSessionEntryReadSource;
  agentId: string;
  sessionKey: string;
  assertCurrent: (facts: SessionPendingInputAuthorityFacts) => void;
};

export type SessionSourceWriteGrant = {
  assertCurrent: () => void;
  assertLifetimeCurrent: () => void;
  release: () => void | Promise<void>;
  transaction?: SessionSourceTransactionGrant;
};

export type SessionSourceValidation = {
  refusedSource?: { index: number; facts: SessionSourcePredicateFacts };
  conversationMatches: Array<{
    index: number;
    alternatives: number[];
    acceptedAlternatives?: number[];
  }>;
};

export type PreparedSessionSourceAuthority = {
  readCustody?: readonly SessionStoreReadCustody[];
  workspaceEvidence?: readonly WorkspaceFilesystemEvidence[];
  transaction?: SessionSourceTransactionGrant;
  nativeSource?: boolean;
  opaqueCommitGuard?: boolean;
  hasOpaqueCheck?: boolean;
  assertCurrent: () => void;
  assertPreparedCurrent?: () => void;
  checks: {
    predicate: SessionSourcePredicate;
    refuse: (facts: SessionSourcePredicateFacts) => never;
    acceptConversationMatches?: (alternatives: readonly number[]) => number[];
  }[];
  release?: () => void | Promise<void>;
  scopedSources?: ReadonlyMap<SessionSourceAssertion, PreparedSessionSourceAuthority>;
};

export type PreparedSessionSourceEffect = {
  readCustody?: readonly SessionStoreReadCustody[];
  workspaceEvidence?: readonly WorkspaceFilesystemEvidence[];
  assertCurrent: () => void;
  release?: () => void | Promise<void>;
  scopedSources?: ReadonlyMap<SessionSourceAssertion, PreparedSessionSourceEffect>;
};

export type SessionSourceAssertion = (() => void) & {
  nativeSource?: boolean;
  opaqueCommitGuard?: boolean;
  onSessionCompactionCommitted?: (
    transition: SessionAdmissionTransition,
    entry: SessionEntry,
  ) => void;
  onSessionResetCommitted?: (transition: SessionAdmissionTransition, entry: SessionEntry) => void;
  retain?: () => () => void;
  assertScopeCurrent?: () => void;
  prepareSessionSource?: () => Promise<PreparedSessionSourceAuthority>;
  prepareSessionSourceScope?: () => Promise<PreparedSessionSourceAuthority | undefined>;
  prepareSessionSourceEffect?: () => Promise<PreparedSessionSourceEffect>;
  prepareSessionSourceStorageEffect?: () => Promise<PreparedSessionSourceEffect>;
};

export type PreparedSessionSourceAssertion = SessionSourceAssertion & {
  prepareSessionSource: () => Promise<PreparedSessionSourceAuthority>;
};

export type SessionSourceCheck = (() => boolean) & { sessionSource?: SessionSourceAssertion };

export type AsyncSessionSourceCheck = (() => Promise<boolean>) & {
  sessionSource: PreparedSessionSourceAssertion & { assertScopeCurrent: () => void };
};

export function sessionEntryCommitGuardOptions(source: SessionSourceAssertion | undefined) {
  return source?.nativeSource ? { assertCommitAllowed: source } : { workerGuard: { source } };
}

export function acceptSessionSourceValidation(
  source: PreparedSessionSourceAuthority,
  validation: SessionSourceValidation | undefined,
): void {
  const refused = validation?.refusedSource;
  if (refused) {
    source.checks[refused.index]?.refuse(refused.facts);
    throw new Error("Session source refusal omitted its prepared assertion");
  }
  for (const [index, check] of source.checks.entries()) {
    if (!check.acceptConversationMatches) {
      continue;
    }
    const matched = validation?.conversationMatches.find((entry) => entry.index === index);
    if (
      !matched ||
      matched.alternatives.some(
        (alternative) =>
          !Number.isSafeInteger(alternative) ||
          alternative < 0 ||
          alternative >= (check.predicate.conversationAlternatives?.length ?? 0),
      )
    ) {
      throw new Error("Session source validation omitted its matching alternatives");
    }
    matched.acceptedAlternatives = check.acceptConversationMatches(matched.alternatives);
  }
}

const sessionSourceScopes = new AsyncLocalStorage<
  ReadonlyMap<SessionSourceAssertion, Pick<PreparedSessionSourceAuthority, "assertCurrent">>
>();

const exactEntryChecks = new WeakMap<
  SessionSourceAssertion,
  { path: string; sessionKey: string }
>();

const independentChecks = new WeakSet<SessionSourceAssertion>();

export function bindSessionIndependentCheck(
  source: SessionSourceAssertion,
  guard?: SessionSourceAssertion,
) {
  if (!guard || independentChecks.has(guard)) {
    independentChecks.add(source);
  }
}

export function isSessionSourceLocalTo(
  source: SessionSourceAssertion,
  target: { path: string; sessionKey: string },
): boolean {
  if (independentChecks.has(source)) {
    return true;
  }
  const entry = exactEntryChecks.get(source);
  if (entry) {
    return entry.path === target.path && entry.sessionKey === target.sessionKey;
  }
  const composed = composedSources.get(source);
  return Boolean(
    composed?.transparent &&
    composed.sources.every((part) => !part || isSessionSourceLocalTo(part, target)),
  );
}

export function bindExactSessionEntryCheck(
  source: SessionSourceAssertion,
  target: { path: string; sessionKey: string },
) {
  exactEntryChecks.set(source, { path: target.path, sessionKey: target.sessionKey });
}

const synchronousSources = new WeakSet<SessionSourceAssertion>();
const plainEntryKeys = new WeakMap<
  SessionSourceAssertion,
  { databaseKey: string; sessionKey: string }
>();

export function bindPlainSessionEntrySource(
  source: PreparedSessionSourceAssertion,
  databaseKey: string,
  sessionKey: string,
) {
  plainEntryKeys.set(source, { databaseKey, sessionKey });
}

export function plainSessionEntryKeys(
  source: SessionSourceAssertion,
  databaseKey: string,
): string[] | undefined {
  const entry = plainEntryKeys.get(source);
  if (entry) {
    return entry.databaseKey === databaseKey && entry.sessionKey.trim()
      ? [entry.sessionKey]
      : undefined;
  }
  const composed = composedSources.get(source);
  if (!composed?.transparent) {
    return undefined;
  }
  const keys: string[] = [];
  for (const part of composed.sources) {
    if (part) {
      const nested = plainSessionEntryKeys(part, databaseKey);
      if (!nested) {
        return undefined;
      }
      keys.push(...nested);
    }
  }
  return keys;
}

const composedSources = new WeakMap<
  SessionSourceAssertion,
  { sources: readonly (SessionSourceAssertion | undefined)[]; transparent: boolean }
>();

const dynamicSources = new WeakMap<
  SessionSourceAssertion,
  () => SessionSourceAssertion | undefined
>();

export function canPrepareSessionPredicates(source?: SessionSourceAssertion): boolean {
  if (!source?.prepareSessionSource) {
    return false;
  }
  const select = dynamicSources.get(source);
  if (select) {
    return canPrepareSessionPredicates(select());
  }
  return composedSources.get(source)?.sources.some(canPrepareSessionPredicates) ?? true;
}
let validatedSources: Map<SessionSourceAssertion, object> | undefined;

export function bindSynchronousSessionSource(assertion: SessionSourceAssertion): void {
  synchronousSources.add(assertion);
}

export function withSessionSourceValidation<T>(run: () => T): T {
  const previous = validatedSources;
  validatedSources = new Map();
  try {
    return run();
  } finally {
    previous?.clear();
    validatedSources = previous;
  }
}

function assertSessionSource(assertion: SessionSourceAssertion, run = assertion): void {
  if (!synchronousSources.has(assertion)) {
    const previous = validatedSources;
    previous?.clear();
    validatedSources = undefined;
    try {
      run();
    } finally {
      previous?.clear();
      validatedSources = previous;
    }
    return;
  }
  const validate = () => {
    const key = sessionSourceScopes.getStore()?.get(assertion) ?? assertion;
    if (validatedSources!.get(assertion) !== key) {
      run();
      validatedSources!.set(assertion, key);
    }
  };
  if (validatedSources) {
    validate();
  } else {
    withSessionSourceValidation(validate);
  }
}

export async function prepareSessionSourceEffect(
  assertion: SessionSourceAssertion,
): Promise<PreparedSessionSourceEffect> {
  const prepared = assertion.prepareSessionSourceEffect
    ? await assertion.prepareSessionSourceEffect()
    : { assertCurrent: assertion };
  const scopes = new Map([
    ...(sessionSourceScopes.getStore() ?? []),
    ...(prepared.scopedSources ?? []),
  ]);
  scopes.set(assertion, prepared);
  let active = true;
  return {
    workspaceEvidence: prepared.workspaceEvidence,
    readCustody: prepared.readCustody,
    assertCurrent: () => {
      if (!active) {
        throw new Error("Session source effect authority is released");
      }
      runWithAsyncStore(sessionSourceScopes, scopes, prepared.assertCurrent);
    },
    release: async () => {
      if (active) {
        active = false;
        await prepared.release?.();
      }
    },
  };
}

export function captureExternalSessionCommitGuard(guard: SessionSourceAssertion | undefined) {
  return guard && !guard.prepareSessionSource
    ? Object.assign(() => guard(), {
        nativeSource: true,
        opaqueCommitGuard: true,
        prepareSessionSourceStorageEffect: guard.prepareSessionSourceStorageEffect?.bind(guard),
        onSessionResetCommitted: (transition: SessionAdmissionTransition, entry: SessionEntry) =>
          guard.onSessionResetCommitted?.(transition, entry),
      })
    : guard;
}

export async function releaseSessionSourceAuthorities(
  sources: readonly Pick<PreparedSessionSourceAuthority, "release">[],
  priorErrors: readonly unknown[] = [],
): Promise<void> {
  const errors: unknown[] = [...priorErrors];
  for (const source of sources.toReversed()) {
    try {
      await source.release?.();
    } catch (error) {
      errors.push(error);
    }
  }
  throwSqliteLifecycleErrors(errors, "Session source cleanup failed");
}

export async function prepareSessionSourceAuthority(
  assertion: SessionSourceAssertion | undefined,
): Promise<PreparedSessionSourceAuthority> {
  return assertion?.prepareSessionSource
    ? assertion.prepareSessionSource()
    : {
        assertCurrent: () => assertion?.(),
        checks: [],
        nativeSource: assertion?.nativeSource,
        opaqueCommitGuard: assertion?.opaqueCommitGuard,
      };
}

export function assertPreparedSessionSourceCurrent(source: PreparedSessionSourceAuthority): void {
  if (source.assertPreparedCurrent) {
    source.assertPreparedCurrent();
  } else if (!source.nativeSource) {
    source.assertCurrent();
  }
}

export async function prepareSessionSourceScope(
  assertion: SessionSourceAssertion | undefined,
): Promise<PreparedSessionSourceAuthority | undefined> {
  return assertion?.prepareSessionSourceScope?.();
}

export async function runWithSessionSourceScope<T>(
  assertion: SessionSourceAssertion | undefined,
  run: () => Promise<T>,
  options: { checkAfter?: boolean } = {},
): Promise<T> {
  const prepared = assertion?.prepareSessionSourceScope
    ? await prepareSessionSourceScope(assertion)
    : undefined;
  if (!assertion || !prepared) {
    assertion?.assertScopeCurrent?.();
    const result = await run();
    if (options.checkAfter !== false) {
      assertion?.assertScopeCurrent?.();
    }
    return result;
  }
  const scopes = new Map([
    ...(sessionSourceScopes.getStore() ?? []),
    ...(prepared.scopedSources ?? []),
  ]);
  scopes.set(assertion, prepared);
  const errors: unknown[] = [];
  try {
    return await runWithAsyncStore(sessionSourceScopes, scopes, async () => {
      (prepared.assertPreparedCurrent ?? prepared.assertCurrent)();
      const result = await run();
      if (options.checkAfter !== false) {
        (prepared.assertPreparedCurrent ?? prepared.assertCurrent)();
      }
      return result;
    });
  } catch (error) {
    errors.push(error);
    throw error;
  } finally {
    await releaseSessionSourceAuthorities([prepared], errors);
  }
}

export function createDynamicSessionSourceAssertion(
  select: () => SessionSourceAssertion | undefined,
  refuse: () => never,
): PreparedSessionSourceAssertion {
  const prepareSelected = <T>(
    prepare: (assertion: ReturnType<typeof composeSessionSourceAssertion>) => Promise<T>,
  ) => {
    const selected = select();
    return prepare(
      composeSessionSourceAssertion([selected], (assertSource) => {
        if (select() !== selected) {
          refuse();
        }
        assertSource();
      }),
    );
  };
  const assertion: PreparedSessionSourceAssertion = Object.assign(
    () => {
      const scoped = sessionSourceScopes.getStore()?.get(assertion);
      return scoped ? scoped.assertCurrent() : select()?.();
    },
    {
      onSessionCompactionCommitted: (transition: SessionAdmissionTransition, entry: SessionEntry) =>
        select()?.onSessionCompactionCommitted?.(transition, entry),
      onSessionResetCommitted: (transition: SessionAdmissionTransition, entry: SessionEntry) =>
        select()?.onSessionResetCommitted?.(transition, entry),
      prepareSessionSource: () => prepareSelected(prepareSessionSourceAuthority),
      prepareSessionSourceScope: () => prepareSelected(prepareSessionSourceScope),
      prepareSessionSourceEffect: () =>
        prepareSelected((source) => source.prepareSessionSourceEffect()),
      prepareSessionSourceStorageEffect: async () => {
        const selected = select();
        const prepared = await composeSessionSourceAssertion([
          selected,
        ]).prepareSessionSourceStorageEffect();
        return {
          assertCurrent: () => {
            if (select() !== selected) {
              refuse();
            }
            prepared.assertCurrent();
          },
          release: prepared.release,
        };
      },
    },
  );
  dynamicSources.set(assertion, select);
  return Object.defineProperty(assertion, "nativeSource", {
    enumerable: true,
    get: () => select()?.nativeSource,
  });
}

const forwardSessionSources = (assertSources: () => void) => assertSources();

export function composeSessionSourceAssertion(
  sources: readonly (SessionSourceAssertion | undefined)[],
  check: (assertSources: () => void) => void = forwardSessionSources,
  options?: {
    preparedCheck?: (assertSources: () => void) => void;
    hasOpaqueCheck?: boolean;
    synchronousCheck?: true;
  },
): PreparedSessionSourceAssertion & {
  prepareSessionSourceEffect: () => Promise<PreparedSessionSourceEffect>;
  prepareSessionSourceStorageEffect: () => Promise<PreparedSessionSourceEffect>;
} {
  function prepare(scoped: true): Promise<PreparedSessionSourceAuthority | undefined>;
  function prepare(scoped?: false): Promise<PreparedSessionSourceAuthority>;
  async function prepare(scoped = false): Promise<PreparedSessionSourceAuthority | undefined> {
    const prepared: PreparedSessionSourceAuthority[] = [];
    const scopedSources = scoped
      ? new Map<SessionSourceAssertion, PreparedSessionSourceAuthority>()
      : undefined;
    const release = () => releaseSessionSourceAuthorities(prepared);
    const assertCurrentSources = () => {
      for (const source of prepared) {
        source.assertCurrent();
      }
    };
    const assertPreparedSources = () => {
      for (const source of prepared) {
        assertPreparedSessionSourceCurrent(source);
      }
    };
    try {
      for (const source of sources) {
        const value = scoped
          ? await prepareSessionSourceScope(source)
          : await prepareSessionSourceAuthority(source);
        if (scopedSources && value && source) {
          for (const [assertion, nested] of value.scopedSources ?? []) {
            scopedSources.set(assertion, nested);
          }
          scopedSources.set(source, value);
        }
        prepared.push(
          value ?? {
            assertCurrent: () => source?.(),
            ...(scoped ? { assertPreparedCurrent: () => source?.assertScopeCurrent?.() } : {}),
            checks: [],
            nativeSource: source?.nativeSource,
            opaqueCommitGuard: source?.opaqueCommitGuard,
          },
        );
      }
      if (scopedSources?.size === 0) {
        return undefined;
      }
      return {
        workspaceEvidence: prepared.flatMap((source) => source.workspaceEvidence ?? []),
        readCustody: prepared.flatMap((source) => source.readCustody ?? []),
        nativeSource: prepared.some((source) => source.nativeSource),
        opaqueCommitGuard: prepared.some((source) => source.opaqueCommitGuard),
        hasOpaqueCheck: options?.hasOpaqueCheck || prepared.some((source) => source.hasOpaqueCheck),
        assertCurrent: () => check(assertCurrentSources),
        assertPreparedCurrent: () => (options?.preparedCheck ?? check)(assertPreparedSources),
        ...(scoped ? { scopedSources } : {}),
        checks: prepared.flatMap((source, index) =>
          source.checks.length === 0
            ? source.checks
            : source.checks.map(({ refuse, ...preparedCheck }) => ({
                ...preparedCheck,
                refuse: (facts) => {
                  check(() => {
                    prepared.slice(0, index).forEach((previous) => previous.assertCurrent());
                    refuse(facts);
                  });
                  throw new Error("Source authority refusal was suppressed");
                },
              })),
        ),
        release,
      };
    } catch (error) {
      let failure = error;
      try {
        (scoped ? (options?.preparedCheck ?? check) : check)(() => {
          if (scoped) {
            assertPreparedSources();
          } else {
            assertCurrentSources();
          }
          throw error;
        });
      } catch (translatedError) {
        failure = translatedError;
      }
      await releaseSessionSourceAuthorities(prepared, [failure]);
      throw failure;
    }
  }
  const assertSources = () => {
    for (const source of sources) {
      if (source) {
        if (composedSources.has(source)) {
          source();
        } else {
          assertSessionSource(source);
        }
      }
    }
  };
  const prepareEffect = async (): Promise<PreparedSessionSourceEffect> => {
    const prepared: PreparedSessionSourceEffect[] = [];
    const scopedSources = new Map<SessionSourceAssertion, PreparedSessionSourceEffect>();
    try {
      for (const source of sources) {
        if (!source) {
          continue;
        }
        const value = source.prepareSessionSourceEffect
          ? await source.prepareSessionSourceEffect()
          : { assertCurrent: source };
        prepared.push(value);
        for (const [nested, authority] of value.scopedSources ?? []) {
          scopedSources.set(nested, authority);
        }
        if (source.prepareSessionSourceEffect) {
          scopedSources.set(source, value);
        }
      }
      return {
        workspaceEvidence: prepared.flatMap((source) => source.workspaceEvidence ?? []),
        readCustody: prepared.flatMap((source) => source.readCustody ?? []),
        assertCurrent: () =>
          check(() => {
            for (const source of prepared) {
              source.assertCurrent();
            }
          }),
        scopedSources,
        release: () => releaseSessionSourceAuthorities(prepared),
      };
    } catch (error) {
      let failure = error;
      try {
        check(() => {
          throw error;
        });
      } catch (translated) {
        failure = translated;
      }
      await releaseSessionSourceAuthorities(prepared, [failure]);
      throw failure;
    }
  };
  const synchronous = sources.every((source) => !source || synchronousSources.has(source));
  const forward = check === forwardSessionSources && synchronous;
  const run = () => {
    const scoped = sessionSourceScopes.getStore()?.get(assertion);
    return scoped ? scoped.assertCurrent() : check(assertSources);
  };
  const assertion: PreparedSessionSourceAssertion & {
    prepareSessionSourceEffect: () => Promise<PreparedSessionSourceEffect>;
    prepareSessionSourceStorageEffect: () => Promise<PreparedSessionSourceEffect>;
  } = Object.assign(
    () => (forward && validatedSources ? run() : assertSessionSource(assertion, run)),
    {
      onSessionCompactionCommitted: (
        transition: SessionAdmissionTransition,
        entry: SessionEntry,
      ) => {
        for (const source of new Set(sources)) {
          source?.onSessionCompactionCommitted?.(transition, entry);
        }
      },
      onSessionResetCommitted: (transition: SessionAdmissionTransition, entry: SessionEntry) => {
        for (const source of new Set(sources)) {
          source?.onSessionResetCommitted?.(transition, entry);
        }
      },
      prepareSessionSource: () => prepare(),
      prepareSessionSourceScope: () => prepare(true),
      prepareSessionSourceEffect: prepareEffect,
      prepareSessionSourceStorageEffect: async () => {
        const prepared: PreparedSessionSourceEffect[] = [];
        try {
          for (const source of sources) {
            if (source?.prepareSessionSourceStorageEffect) {
              prepared.push(await source.prepareSessionSourceStorageEffect());
            }
          }
          return {
            assertCurrent: () => {
              for (const source of prepared) {
                source.assertCurrent();
              }
            },
            release: () => releaseSessionSourceAuthorities(prepared),
          };
        } catch (error) {
          await releaseSessionSourceAuthorities(prepared, [error]);
          throw error;
        }
      },
    },
  );
  composedSources.set(assertion, {
    sources,
    transparent:
      check === forwardSessionSources && !options?.hasOpaqueCheck && !options?.preparedCheck,
  });
  if ((options?.synchronousCheck || check === forwardSessionSources) && synchronous) {
    bindSynchronousSessionSource(assertion);
  }
  if (sources.some((source) => source?.retain)) {
    Object.assign(assertion, {
      retain: () => {
        using acquired = new DisposableStack();
        for (const source of sources) {
          const release = source?.retain?.();
          if (release) {
            acquired.defer(release);
          }
        }
        const retained = acquired.move();
        return () => retained.dispose();
      },
    });
  }
  return Object.defineProperty(assertion, "nativeSource", {
    enumerable: true,
    get: () => sources.some((source) => source?.nativeSource),
  });
}

export function composePreparedOnlySessionSource(caller?: {
  operationalRunInstance?: object;
  approvalSignals?: readonly AbortSignal[];
  receiptAuthority?: SessionSourceAssertion;
}) {
  if (!caller?.operationalRunInstance) {
    return undefined;
  }
  const assertNotStopped = () =>
    caller.approvalSignals?.forEach((signal) => signal.throwIfAborted());
  const fences = composeSessionSourceAssertion([caller.receiptAuthority], (assertSources) => {
    assertNotStopped();
    assertSources();
  });
  return Object.assign(assertNotStopped, fences);
}
