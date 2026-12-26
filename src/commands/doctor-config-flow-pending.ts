import type { ConfigFileSnapshot } from "../config/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PreparedAgentDatabaseMigrationDiscovery } from "../infra/state-migrations.media-persistence-targets.js";
import type { LegacyStateDetection } from "../infra/state-migrations.types.js";
import type { PreparedLegacySessionSurfaces } from "../plugins/legacy-session-surfaces.types.js";
import type {
  DoctorMaintenancePending,
  DoctorMaintenancePendingCheck,
} from "./doctor-maintenance-pending.js";

export type DoctorConfigFlowPendingParams = {
  env: NodeJS.ProcessEnv;
  integrityCheck?: "quick" | "full";
  agentDatabaseMigrationDiscovery?: PreparedAgentDatabaseMigrationDiscovery;
};

type DoctorConfigFlowPendingInput = { id: string; check?: DoctorMaintenancePendingCheck };

type DetectionRead = {
  decision: DoctorMaintenancePending;
  detected?: LegacyStateDetection;
  legacySessionSurfaces?: PreparedLegacySessionSurfaces;
};

const decided = (work: boolean): DoctorMaintenancePending => (work ? "work" : "none");

function doctorConfigFlowPendingInputs(
  params: DoctorConfigFlowPendingParams,
): ReadonlyArray<DoctorConfigFlowPendingInput> {
  const env = params.env;
  let snapshotRead: Promise<ConfigFileSnapshot> | undefined;
  const readSnapshot = () =>
    (snapshotRead ??= import("../config/io.factory.js").then(({ createConfigIO }) =>
      createConfigIO({ env, observe: false }).readConfigFileSnapshot({ observe: false }),
    ));
  const readMigrationInput = async () => {
    const snapshot = await readSnapshot();
    const { resolveStateMigrationConfigInput } =
      await import("./doctor/shared/legacy-config-state-migration-input.js");
    const input = await resolveStateMigrationConfigInput({
      snapshot,
      baseConfig: snapshot.sourceConfig ?? snapshot.config ?? {},
    });
    return input?.cfg ? { ...input, cfg: input.cfg, snapshot } : undefined;
  };
  const stateDatabase = async () =>
    (await import("../state/openclaw-state-db.paths.js")).resolveOpenClawStateSqlitePath(env);
  const agentDatabases = () =>
    params.agentDatabaseMigrationDiscovery?.discovery.targets.map((target) => target.realPath) ??
    [];
  const decideLive = async (
    stores: readonly string[],
    decide: () => DoctorMaintenancePending | Promise<DoctorMaintenancePending>,
  ) => {
    const { decideDoctorPendingFromLiveStores } = await import("./doctor-live-store-pending.js");
    return decideDoctorPendingFromLiveStores([await stateDatabase(), ...stores], decide);
  };
  const decideWithAgentStores = (
    cfg: OpenClawConfig,
    stores: readonly string[],
    decide: () => DoctorMaintenancePending | Promise<DoctorMaintenancePending>,
  ) =>
    decideLive(agentDatabases(), async () => {
      const [{ listExistingAgentDatabaseTargets }, { decideDoctorPendingFromLiveStores }] =
        await Promise.all([
          import("../infra/session-sqlite-migration-readers.js"),
          import("./doctor-live-store-pending.js"),
        ]);
      return decideDoctorPendingFromLiveStores(
        [
          ...stores,
          ...listExistingAgentDatabaseTargets(cfg, env).map((target) => target.sqlitePath),
        ],
        decide,
      );
    });
  const withMigrationConfig = async (
    decide: (
      input: NonNullable<Awaited<ReturnType<typeof readMigrationInput>>>,
    ) => Promise<DoctorMaintenancePending>,
  ) => {
    const input = await readMigrationInput();
    return input ? decide(input) : "undecidable";
  };
  let detectionRead: Promise<DetectionRead> | undefined;
  const readDetection = () =>
    (detectionRead ??= (async (): Promise<DetectionRead> => {
      const input = await readMigrationInput();
      if (!input) {
        return { decision: "undecidable" };
      }
      const [
        { detectLegacyStateMigrations },
        { prepareLegacySessionSurfaces },
        { resolveClientCredentialStorePath },
      ] = await Promise.all([
        import("../infra/state-migrations.doctor.js"),
        import("../plugins/legacy-session-surfaces.js"),
        import("../infra/client-credential-paths.js"),
      ]);
      let read: DetectionRead = { decision: "undecidable" };
      await decideWithAgentStores(input.cfg, [resolveClientCredentialStorePath(env)], async () => {
        const legacySessionSurfaces = await prepareLegacySessionSurfaces({
          config: input.cfg,
          env,
        });
        if (legacySessionSurfaces.failures.length > 0) {
          return "undecidable";
        }
        const detected = await detectLegacyStateMigrations({
          cfg: input.cfg,
          sourceConfigBeforeMigrations: input.sourceConfigBeforeMigrations,
          ...(input.pluginDoctorConfig ? { pluginDoctorConfig: input.pluginDoctorConfig } : {}),
          mode: "doctor",
          env,
          doctorOnlyStateMigrations: true,
          legacySessionSurfaces,
        });
        const decision =
          detected.warnings.length > 0 && detected.warningDisposition !== "recoverable"
            ? "undecidable"
            : decided(detected.preview.length > 0);
        read = { decision, detected, legacySessionSurfaces };
        return decision;
      });
      return read;
    })());
  const withDetection = async (
    decide: (
      detection: Required<DetectionRead>,
      input: NonNullable<Awaited<ReturnType<typeof readMigrationInput>>>,
    ) => Promise<DoctorMaintenancePending>,
  ) => {
    const [detection, input] = await Promise.all([readDetection(), readMigrationInput()]);
    const { detected, legacySessionSurfaces } = detection;
    return detected && legacySessionSurfaces && input
      ? decide({ decision: detection.decision, detected, legacySessionSurfaces }, input)
      : "undecidable";
  };
  return [
    {
      id: "state-write-admission",
      check: async () => {
        const [{ existsSync }, { hasOrphanedSqliteSidecars }, { hasOpenClawStatePermissionDrift }] =
          await Promise.all([
            import("node:fs"),
            import("../infra/sqlite-files.js"),
            import("../state/openclaw-state-db-permissions.js"),
          ]);
        const databasePath = await stateDatabase();
        return decided(
          hasOrphanedSqliteSidecars(databasePath) ||
            (existsSync(databasePath) && hasOpenClawStatePermissionDrift(databasePath, env)),
        );
      },
    },
    {
      id: "legacy-state-dir",
      check: async () => {
        const { resolvePendingLegacyStateDirMigrationPaths } =
          await import("../infra/state-migrations.state-dir.js");
        return decided(Boolean(resolvePendingLegacyStateDirMigrationPaths({ env })));
      },
    },
    {
      id: "legacy-config",
      check: async () => {
        const { hasDoctorConfigRecoveryWork, hasPendingLegacyDoctorConfigFile } =
          await import("./doctor-config-preflight-legacy-config.js");
        if (await hasPendingLegacyDoctorConfigFile(env)) {
          return "work";
        }
        const snapshot = await readSnapshot();
        if (!snapshot.exists) {
          return "none";
        }
        if (!snapshot.valid || snapshot.legacyIssues.length > 0) {
          return "work";
        }
        return decideWithAgentStores(snapshot.config, [], async () => {
          const { canPlanAutomaticConfigRepair, planAutomaticConfigRepair } =
            await import("./doctor/shared/automatic-config-repair.js");
          if (
            canPlanAutomaticConfigRepair(snapshot) &&
            (await planAutomaticConfigRepair(snapshot, undefined, env)) !== null
          ) {
            return "work";
          }
          return decided(await hasDoctorConfigRecoveryWork(snapshot));
        });
      },
    },
    {
      id: "state-schema",
      check: async () => {
        const { planOpenClawStateDatabaseDoctorRepair } =
          await import("../state/openclaw-state-db-doctor-repair-plan.js");
        return (await planOpenClawStateDatabaseDoctorRepair(params)).decision;
      },
    },
    {
      id: "retired-state",
      check: async () => {
        const { hasRetiredDoctorStateWork } = await import("./doctor-retired-state-repair.js");
        return decided(hasRetiredDoctorStateWork(env));
      },
    },
    {
      id: "session-entry-state",
      check: () =>
        withMigrationConfig(async ({ cfg }) => {
          const { repairLegacySessionEntryStates } =
            await import("./doctor-session-delivery-state.js");
          return decideWithAgentStores(cfg, [], async () => {
            const report = await repairLegacySessionEntryStates({ apply: false, cfg, env });
            return report.warnings?.length ? "undecidable" : decided(report.found > 0);
          });
        }),
    },
    {
      id: "plugin-convergence",
      check: async () => {
        const snapshot = await readSnapshot();
        const { planStartupPluginConvergence } =
          await import("./doctor/shared/startup-plugin-convergence-plan.js");
        return decideLive([], async () =>
          decided(
            (
              await planStartupPluginConvergence({
                config: snapshot.sourceConfig ?? snapshot.config ?? {},
                env,
              })
            ).required,
          ),
        );
      },
    },
    {
      id: "plugin-obligations",
      check: async () => {
        const snapshot = await readSnapshot();
        const { checkDeferredPluginObligationsPending } =
          await import("./doctor-config-preflight-plugin-migrations.js");
        return decideLive([], () =>
          checkDeferredPluginObligationsPending({
            cfg: snapshot.exists ? (snapshot.sourceConfig ?? {}) : undefined,
            env,
          }),
        );
      },
    },
    {
      id: "cron",
      check: () =>
        withMigrationConfig(async ({ cfg, pluginDoctorConfig, snapshot }) => {
          const [{ checkDoctorPreflightCronPending }, { withLegacyConfig }] = await Promise.all([
            import("./doctor/cron/legacy-repair.js"),
            import("./doctor-config-preflight.cron.js"),
          ]);
          const selectionConfig: OpenClawConfig =
            snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig ?? cfg;
          return decideWithAgentStores(cfg, [], () =>
            checkDoctorPreflightCronPending({
              selectionConfig,
              repairConfig: withLegacyConfig(cfg, pluginDoctorConfig),
              migrationConfig: cfg,
              env,
            }),
          );
        }),
    },
    {
      id: "legacy-state-detection",
      check: async () => (await readDetection()).decision,
    },
    {
      id: "agent-databases",
      check: async () => {
        const discovery = params.agentDatabaseMigrationDiscovery;
        if (!discovery) {
          return "undecidable";
        }
        const { planAgentDatabaseMigration } =
          await import("../infra/state-migrations.agent-database-plan.js");
        return decideLive(
          agentDatabases(),
          async () =>
            (
              await planAgentDatabaseMigration({
                env,
                configuredAgentDatabaseTargets: discovery.configuredAgentDatabaseTargets,
                preparedDiscovery: discovery,
                integrityCheck: params.integrityCheck,
              })
            ).pending,
        );
      },
    },
    {
      id: "legacy-state-steps.config-machine-state",
      check: () =>
        withMigrationConfig(async (input) => {
          const [
            { resolveDaemonRuntimePinStorePath },
            { hasDaemonRuntimePinMigrationWork },
            { hasLegacyConfigMachineState },
          ] = await Promise.all([
            import("../daemon/runtime-pin-paths.js"),
            import("../infra/state-migrations.daemon-runtime-pins.js"),
            import("../infra/state-migrations.config-machine-state.js"),
          ]);
          return decideLive([resolveDaemonRuntimePinStorePath(env)], () =>
            decided(
              hasDaemonRuntimePinMigrationWork(env) ||
                hasLegacyConfigMachineState({ config: input.pluginDoctorConfig ?? input.cfg, env }),
            ),
          );
        }),
    },
    {
      id: "legacy-state-steps.transcript-directives",
      check: async () => {
        const discovery = params.agentDatabaseMigrationDiscovery;
        if (!discovery) {
          return "undecidable";
        }
        const { hasHistoricalTranscriptDirectiveWork } =
          await import("../infra/state-migrations.transcript-directives.js");
        return decideLive(agentDatabases(), async () =>
          decided(
            await hasHistoricalTranscriptDirectiveWork({
              targets: discovery.discovery.targets,
              env,
            }),
          ),
        );
      },
    },
    {
      id: "legacy-state-steps.worker-placement-execution-mode",
      check: async () => {
        const { hasWorkerPlacementExecutionModeWork } =
          await import("./doctor-worker-placement-execution-mode.js");
        return decideLive([], async () => decided(await hasWorkerPlacementExecutionModeWork(env)));
      },
    },
    {
      id: "legacy-state-steps.orphan-session-keys",
      check: () =>
        withDetection(async ({ detected, legacySessionSurfaces }, { cfg }) => {
          const { checkOrphanedSessionKeysPending } =
            await import("../infra/state-migrations.session-store.js");
          return decideLive([], () =>
            checkOrphanedSessionKeysPending({
              cfg,
              env,
              additionalAgentIds: detected.pluginSessionStoreAgentIds,
              legacySessionSurfaces,
            }),
          );
        }),
    },
    {
      id: "legacy-state-steps.shared-auth-store",
      check: () =>
        withDetection(async ({ detected }) => decided(detected.sharedAuthStore.hasLegacy)),
    },
    {
      id: "legacy-state-steps.delivery-queues",
      check: async () => {
        const [{ resolveStateDir }, { hasDoctorDeliveryQueueWork }] = await Promise.all([
          import("../config/paths.js"),
          import("./doctor-outbound-delivery.js"),
        ]);
        return decideLive([], async () =>
          decided(await hasDoctorDeliveryQueueWork({ stateDir: resolveStateDir(env), env })),
        );
      },
    },
    {
      id: "legacy-state-steps.workspace-aliases",
      check: () =>
        withMigrationConfig(async ({ cfg }) => {
          const [{ resolveStateDir }, { collectRepointedWorkspaceAliasFindings }] =
            await Promise.all([
              import("../config/paths.js"),
              import("./doctor-workspace-alias.js"),
            ]);
          if (resolveStateDir(env) !== resolveStateDir(process.env)) {
            return "undecidable";
          }
          return decideWithAgentStores(cfg, [], async () =>
            decided((await collectRepointedWorkspaceAliasFindings(cfg)).length > 0),
          );
        }),
    },
    {
      id: "legacy-state-steps.skill-workshop",
      check: () =>
        withMigrationConfig(async ({ cfg }) => {
          const { hasSkillWorkshopProposalRetirementWork } =
            await import("./doctor-skill-workshop-retire-proposals.js");
          return decideLive([], () =>
            decided(hasSkillWorkshopProposalRetirementWork({ config: cfg, env })),
          );
        }),
    },
    {
      id: "legacy-state-steps.acp-session-metadata",
      check: () =>
        withDetection(async ({ detected, legacySessionSurfaces }, { cfg }) => {
          const { checkLegacyAcpSessionMetadataPending } =
            await import("../infra/state-migrations.acp-session-metadata.js");
          return decideLive([], () =>
            checkLegacyAcpSessionMetadataPending({
              cfg,
              env,
              pluginSessionStoreAgentIds: detected.pluginSessionStoreAgentIds,
              legacySessionSurfaces,
            }),
          );
        }),
    },
    {
      id: "a2ui-widgets",
      check: () =>
        withMigrationConfig(async ({ cfg }) => {
          const { checkDoctorA2uiWidgetsPending } = await import("./doctor-a2ui-widgets.js");
          return decideWithAgentStores(cfg, [], () => checkDoctorA2uiWidgetsPending({ cfg, env }));
        }),
    },
    {
      id: "former-agent-databases",
      check: () =>
        withMigrationConfig(async ({ cfg }) => {
          const { findFormerAgentDatabasePaths, hasFormerAgentDatabaseWork } =
            await import("./doctor-former-agent-database.js");
          const { decideDoctorPendingFromLiveStores } =
            await import("./doctor-live-store-pending.js");
          return decideLive([], () =>
            decideDoctorPendingFromLiveStores(findFormerAgentDatabasePaths(cfg, env), () =>
              hasFormerAgentDatabaseWork(cfg, env) ? "work" : "none",
            ),
          );
        }),
    },
    {
      id: "relative-session-stores",
      check: () =>
        withMigrationConfig(async ({ cfg }) => {
          const { checkRelativeSessionStoresPending } =
            await import("./doctor-relative-session-store.js");
          return decideLive([], () =>
            checkRelativeSessionStoresPending({
              cfg,
              env,
              registeredDatabases: params.agentDatabaseMigrationDiscovery?.registeredAgentDatabases,
            }),
          );
        }),
    },
    {
      id: "update-history",
      check: async () => {
        const [{ existsSync }, { isStatePostgres }, { openNodeSqliteDatabase }, kernel, store] =
          await Promise.all([
            import("node:fs"),
            import("../state/openclaw-state-db-engine.js"),
            import("../infra/node-sqlite.js"),
            import("../infra/update-run-read.kernel.js"),
            import("../infra/update-run-interruption-store.js"),
          ]);
        if (isStatePostgres()) {
          return "undecidable";
        }
        const databasePath = await stateDatabase();
        return decideLive([], () => {
          if (!existsSync(databasePath)) {
            return "none";
          }
          using db = openNodeSqliteDatabase(databasePath, { readOnly: true });
          const run = kernel.readInterruptedUpdateCandidate(db);
          return decided(run !== undefined && store.canSettleInterruptedUpdate(run));
        });
      },
    },
    { id: "config-repairs" },
  ];
}

function combinePending(answers: readonly DoctorMaintenancePending[]): DoctorMaintenancePending {
  return answers.includes("work")
    ? "work"
    : answers.includes("undecidable")
      ? "undecidable"
      : "none";
}

export async function traceConfigFlowPendingInputs(
  trace: (step: string, check?: DoctorMaintenancePendingCheck) => Promise<boolean> | undefined,
  params: DoctorConfigFlowPendingParams,
): Promise<void> {
  const answers: DoctorMaintenancePending[] = [];
  for (const input of doctorConfigFlowPendingInputs(params)) {
    const check = input.check;
    let answer: DoctorMaintenancePending = "work";
    await trace(
      `config-flow.${input.id}`,
      check &&
        (async () => {
          try {
            answer = await check();
          } catch {
            answer = "undecidable";
          }
          return answer;
        }),
    );
    answers.push(answer);
  }
  await trace("config-flow", () => combinePending(answers));
}
