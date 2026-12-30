import type {
  WebPushDevicePreferences,
  WebPushDevicePreferencesInput,
} from "../../packages/gateway-protocol/src/schema/push.js";
import { updateConfigMachineState } from "../state/config-machine-state-write.js";
import { ensureStatePostgresFragment } from "../state/openclaw-state-db-engine.js";
import {
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
  type OpenClawStateDatabaseOptions,
} from "../state/openclaw-state-db.js";
import { createOpenClawStateSchemaEnsurer } from "../state/openclaw-state-feature-schema-ensure.js";
import { selectResolvedUserProfileMetadataById } from "../state/user-profiles-internal.js";
import { ensureUserProfilesSchema } from "../state/user-profiles-schema.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "./kysely-sync.js";
import { normalizeWebPushDevicePreferences } from "./push-web-preferences.js";
import { boundWebPushSubscriptionsAdmission } from "./push-web-store.cache.js";
import {
  WEB_PUSH_VAPID_STATE_KEY,
  WebPushSubscriptionBindingError,
  hashWebPushEndpoint,
  webPushSubscriptionFromRow,
  webPushSubscriptionToRow,
  boundWebPushSubscriptionFromRow,
  type WebPushDatabase,
  type WebPushSubscription,
  type BoundWebPushSubscription,
  type VapidKeyPair,
  type WebPushMutationProfiles,
  type WebPushMutationProfileFacts,
  type WebPushSubscriptionBinding,
  webPushPrincipalJson,
} from "./push-web-store.records.js";
import { ensureWebPushSubscriptionBindingColumns } from "./push-web-store.schema.js";
import type { EngineConnection } from "./sql-connection.js";
import { isPostgresSqlConnection } from "./sql-connection.js";
import {
  getSqliteDatabaseAdmission,
  publishSqliteDatabaseAdmission,
} from "./sqlite-database-admission.js";
import { parseSqliteTableDefinition } from "./sqlite-schema-contract-assembly.js";
import { getAdmittedSqliteSchemaFacts, type SqliteSchemaFacts } from "./sqlite-schema-facts.js";
import { requestSqliteWorkerOperationAdmission } from "./sqlite-worker-operation-admission.js";
import { getSqliteWorkerStateContext } from "./sqlite-worker-state-context.js";

const WEB_PUSH_APPROVAL_RECOVERY_MAX_APPROVALS = 1_024;

const webPushBindingSchemas = new WeakSet<SqliteSchemaFacts>();
const ensureWebPushApprovalDeliveryStateSchema = createOpenClawStateSchemaEnsurer({
  table: "web_push_approval_deliveries",
  indexes: ["idx_web_push_approval_deliveries_subscription"],
  endMarker: "  ON web_push_approval_deliveries(subscription_id, approval_id);\n",
  operationLabel: "web-push.approval-delivery.schema.ensure",
});

const ensureWebPushOpenClawIdGrantStateSchema = createOpenClawStateSchemaEnsurer({
  table: "web_push_subscription_openclaw_id_grants",
  operationLabel: "web-push.openclaw-id-grant.schema.ensure",
});

function webPushDatabaseOptions(database: OpenClawStateDatabase): OpenClawStateDatabaseOptions {
  return { database, path: database.path, env: getSqliteWorkerStateContext().environment };
}

function ensureWebPushSubscriptionBindingSchema(database: OpenClawStateDatabase): void {
  if (isPostgresSqlConnection(database.db)) {
    ensureStatePostgresFragment(database.db, "web_push_subscriptions");
    return;
  }
  const schema = getAdmittedSqliteSchemaFacts(database.db);
  if (schema) {
    if (webPushBindingSchemas.has(schema)) {
      return;
    }
    const table = schema.tableSql.get("web_push_subscriptions");
    const columns = table
      ? parseSqliteTableDefinition(table, "web_push_subscriptions").columns
      : undefined;
    if (
      columns?.has("device_id") &&
      columns.has("user_profile_id") &&
      columns.has("preferences_json")
    ) {
      webPushBindingSchemas.add(schema);
      return;
    }
  }
  runOpenClawStateWriteTransaction(
    ({ db }) => ensureWebPushSubscriptionBindingColumns(db),
    webPushDatabaseOptions(database),
    { operationLabel: "web-push.subscription-binding.schema.ensure" },
  );
  const installed = getAdmittedSqliteSchemaFacts(database.db);
  if (installed) {
    webPushBindingSchemas.add(installed);
  }
}

function ensureWebPushApprovalDeliverySchema(database: OpenClawStateDatabase): void {
  ensureWebPushApprovalDeliveryStateSchema(webPushDatabaseOptions(database));
}

function ensureWebPushSubscriptionSchemas(database: OpenClawStateDatabase): void {
  ensureWebPushSubscriptionBindingSchema(database);
  ensureWebPushOpenClawIdGrantStateSchema(webPushDatabaseOptions(database));
}

function readOpenClawIdGrantJson(
  db: EngineConnection,
  subscriptionIds: readonly string[],
): Map<string, string> {
  if (subscriptionIds.length === 0) {
    return new Map();
  }
  return new Map(
    executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<WebPushDatabase>(db)
        .selectFrom("web_push_subscription_openclaw_id_grants")
        .select(["subscription_id", "principal_json"])
        .where("subscription_id", "in", [...subscriptionIds]),
    ).rows.map((row) => [row.subscription_id, row.principal_json]),
  );
}

function boundRowsWithOpenClawIdGrants(
  db: EngineConnection,
  rows: readonly Parameters<typeof boundWebPushSubscriptionFromRow>[0][],
): BoundWebPushSubscription[] {
  const grants = readOpenClawIdGrantJson(
    db,
    rows.map((row) => row.subscription_id),
  );
  return rows.flatMap((row) => {
    const subscription = boundWebPushSubscriptionFromRow(row, grants.get(row.subscription_id));
    return subscription ? [subscription] : [];
  });
}

type WebPushSubscriptionMutation = {
  database: OpenClawStateDatabase;
  requestProfiles?: WebPushMutationProfiles;
};

function runWebPushSubscriptionMutation<T>(
  params: WebPushSubscriptionMutation,
  boundProfile: string | null | undefined,
  mutate: (db: EngineConnection) => T,
): T {
  ensureWebPushSubscriptionBindingSchema(params.database);
  const options = webPushDatabaseOptions(params.database);
  if (params.requestProfiles?.original || params.requestProfiles?.current) {
    ensureUserProfilesSchema(options);
  }
  return runOpenClawStateWriteTransaction(({ db }) => {
    const profiles = params.requestProfiles;
    let facts: WebPushMutationProfileFacts | undefined;
    if (profiles) {
      const resolve = (reference: string | null | undefined) =>
        reference ? selectResolvedUserProfileMetadataById(db, reference)?.id : undefined;
      const original = resolve(profiles.original);
      const current = profiles.current === profiles.original ? original : resolve(profiles.current);
      const bound =
        boundProfile === profiles.original
          ? original
          : boundProfile === profiles.current
            ? current
            : resolve(boundProfile);
      facts = {
        profileId: current ?? null,
        bindingCurrent:
          (!profiles.original || original !== undefined) &&
          (!profiles.current || current !== undefined) &&
          (!boundProfile || bound !== undefined) &&
          original === current &&
          bound === current,
      };
    }
    requestSqliteWorkerOperationAdmission({ stage: "transaction", facts });
    return mutate(db);
  }, options);
}

export function findBoundWebPushSubscriptionByEndpointInDatabase(params: {
  endpoint: string;
  database: OpenClawStateDatabase;
}): BoundWebPushSubscription | null {
  ensureWebPushSubscriptionSchemas(params.database);
  const database = params.database;
  const row = executeSqliteQueryTakeFirstSync(
    database.db,
    getNodeSqliteKysely<WebPushDatabase>(database.db)
      .selectFrom("web_push_subscriptions")
      .selectAll()
      .where("endpoint_hash", "=", hashWebPushEndpoint(params.endpoint))
      .where("endpoint", "=", params.endpoint),
  );
  return row ? (boundRowsWithOpenClawIdGrants(database.db, [row])[0] ?? null) : null;
}

function parseStoredDevicePreferences(raw: string | null): unknown {
  if (!raw) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

export function setWebPushSubscriptionPreferencesInDatabase(
  params: WebPushSubscriptionMutation & {
    endpoint: string;
    preferences: WebPushDevicePreferencesInput;
    expectedDeviceId: string;
    expectedUserProfileId: string | null;
  },
): WebPushDevicePreferences | null {
  return runWebPushSubscriptionMutation(params, params.expectedUserProfileId, (db) => {
    const stateDb = getNodeSqliteKysely<WebPushDatabase>(db);
    const existing = executeSqliteQueryTakeFirstSync(
      db,
      stateDb
        .selectFrom("web_push_subscriptions")
        .select("preferences_json")
        .where("endpoint_hash", "=", hashWebPushEndpoint(params.endpoint))
        .where("endpoint", "=", params.endpoint)
        .where("device_id", "=", params.expectedDeviceId)
        .where(
          "user_profile_id",
          params.expectedUserProfileId === null ? "is" : "=",
          params.expectedUserProfileId,
        ),
    );
    if (!existing) {
      return null;
    }
    const normalized = normalizeWebPushDevicePreferences(
      params.preferences,
      parseStoredDevicePreferences(existing.preferences_json),
    );
    const result = executeSqliteQuerySync(
      db,
      stateDb
        .updateTable("web_push_subscriptions")
        .set({
          preferences_json: JSON.stringify(normalized),
          updated_at_ms: Date.now(),
        })
        .where("endpoint_hash", "=", hashWebPushEndpoint(params.endpoint))
        .where("endpoint", "=", params.endpoint)
        .where("device_id", "=", params.expectedDeviceId)
        .where(
          "user_profile_id",
          params.expectedUserProfileId === null ? "is" : "=",
          params.expectedUserProfileId,
        ),
    );
    return Number(result.numAffectedRows ?? 0) === 1 ? normalized : null;
  });
}

export function listWebPushSubscriptionsInDatabase(
  database: OpenClawStateDatabase,
): WebPushSubscription[] {
  ensureWebPushSubscriptionBindingSchema(database);
  const stateDb = getNodeSqliteKysely<WebPushDatabase>(database.db);
  return executeSqliteQuerySync(
    database.db,
    stateDb
      .selectFrom("web_push_subscriptions")
      .select(["subscription_id", "endpoint", "p256dh", "auth", "created_at_ms", "updated_at_ms"])
      .orderBy("created_at_ms", "asc")
      .orderBy("subscription_id", "asc"),
  ).rows.map(webPushSubscriptionFromRow);
}

export function hasBoundWebPushSubscriptionsInDatabase(database: OpenClawStateDatabase): boolean {
  ensureWebPushSubscriptionBindingSchema(database);
  const { db } = database;
  const admitted = getSqliteDatabaseAdmission(db, boundWebPushSubscriptionsAdmission);
  if (admitted !== undefined) {
    return admitted;
  }
  const hasBound = Boolean(
    executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<WebPushDatabase>(db)
        .selectFrom("web_push_subscriptions")
        .select("subscription_id")
        .where("device_id", "is not", null)
        .where("device_id", "!=", "")
        .limit(1),
    ),
  );
  publishSqliteDatabaseAdmission(db, boundWebPushSubscriptionsAdmission, hasBound);
  return hasBound;
}

export function listBoundWebPushSubscriptionsInDatabase(
  database: OpenClawStateDatabase,
): BoundWebPushSubscription[] {
  ensureWebPushSubscriptionSchemas(database);
  const rows = executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<WebPushDatabase>(database.db)
      .selectFrom("web_push_subscriptions")
      .selectAll()
      .where("device_id", "is not", null)
      .orderBy("created_at_ms", "asc")
      .orderBy("subscription_id", "asc"),
  ).rows;
  return boundRowsWithOpenClawIdGrants(database.db, rows);
}

export function prepareWebPushApprovalDeliveriesInDatabase(params: {
  approvalId: string;
  subscriptions: readonly BoundWebPushSubscription[];
  preparedAtMs: number;
  database: OpenClawStateDatabase;
}): string[] {
  const subscriptionsById = new Map(
    params.subscriptions.map((subscription) => [subscription.subscriptionId, subscription]),
  );
  if (subscriptionsById.size === 0) {
    return [];
  }
  ensureWebPushApprovalDeliverySchema(params.database);
  const options = webPushDatabaseOptions(params.database);
  return runOpenClawStateWriteTransaction(({ db }) => {
    const stateDb = getNodeSqliteKysely<WebPushDatabase>(db);
    const approval = executeSqliteQueryTakeFirstSync(
      db,
      stateDb
        .selectFrom("operator_approvals")
        .select("status")
        .where("approval_id", "=", params.approvalId),
    );
    if (approval?.status !== "pending") {
      return [];
    }
    const currentSubscriptions = executeSqliteQuerySync(
      db,
      stateDb
        .selectFrom("web_push_subscriptions")
        .select(["subscription_id", "device_id", "user_profile_id"])
        .where("subscription_id", "in", [...subscriptionsById.keys()]),
    ).rows.flatMap((row) => {
      const prepared = subscriptionsById.get(row.subscription_id);
      return prepared?.deviceId === row.device_id && prepared.userProfileId === row.user_profile_id
        ? [prepared]
        : [];
    });
    if (currentSubscriptions.length === 0) {
      return [];
    }
    executeSqliteQuerySync(
      db,
      stateDb
        .insertInto("web_push_approval_deliveries")
        .values(
          currentSubscriptions.map((subscription) => ({
            approval_id: params.approvalId,
            subscription_id: subscription.subscriptionId,
            device_id: subscription.deviceId,
            user_profile_id: subscription.userProfileId,
            prepared_at_ms: params.preparedAtMs,
          })),
        )
        .onConflict((conflict) =>
          conflict.columns(["approval_id", "subscription_id"]).doUpdateSet({
            device_id: (eb) => eb.ref("excluded.device_id"),
            user_profile_id: (eb) => eb.ref("excluded.user_profile_id"),
            prepared_at_ms: params.preparedAtMs,
          }),
        ),
    );
    return currentSubscriptions.map((subscription) => subscription.subscriptionId);
  }, options);
}

export function listWebPushApprovalDeliveryTargetsInDatabase(params: {
  approvalId: string;
  database: OpenClawStateDatabase;
}): BoundWebPushSubscription[] {
  ensureWebPushApprovalDeliverySchema(params.database);
  ensureWebPushOpenClawIdGrantStateSchema(webPushDatabaseOptions(params.database));
  return runOpenClawStateWriteTransaction(({ db }) => {
    const stateDb = getNodeSqliteKysely<WebPushDatabase>(db);
    const rows = executeSqliteQuerySync(
      db,
      stateDb
        .selectFrom("web_push_approval_deliveries")
        .innerJoin(
          "web_push_subscriptions",
          "web_push_subscriptions.subscription_id",
          "web_push_approval_deliveries.subscription_id",
        )
        .selectAll("web_push_subscriptions")
        .select([
          "web_push_approval_deliveries.device_id as delivery_device_id",
          "web_push_approval_deliveries.user_profile_id as delivery_user_profile_id",
        ])
        .where("web_push_approval_deliveries.approval_id", "=", params.approvalId)
        .orderBy("web_push_subscriptions.created_at_ms", "asc")
        .orderBy("web_push_subscriptions.subscription_id", "asc"),
    ).rows;
    const staleSubscriptionIds = new Set(
      rows
        .filter(
          (row) =>
            row.device_id !== row.delivery_device_id ||
            row.user_profile_id !== row.delivery_user_profile_id,
        )
        .map((row) => row.subscription_id),
    );
    if (staleSubscriptionIds.size > 0) {
      executeSqliteQuerySync(
        db,
        stateDb
          .deleteFrom("web_push_approval_deliveries")
          .where("approval_id", "=", params.approvalId)
          .where("subscription_id", "in", [...staleSubscriptionIds]),
      );
    }
    return boundRowsWithOpenClawIdGrants(
      db,
      rows.filter((row) => !staleSubscriptionIds.has(row.subscription_id)),
    );
  }, webPushDatabaseOptions(params.database));
}

export function deleteWebPushApprovalDeliveryTargetsInDatabase(params: {
  approvalId: string;
  subscriptionIds: readonly string[];
  database: OpenClawStateDatabase;
}): void {
  const subscriptionIds = [...new Set(params.subscriptionIds)];
  if (subscriptionIds.length === 0) {
    return;
  }
  ensureWebPushApprovalDeliverySchema(params.database);
  runOpenClawStateWriteTransaction(({ db }) => {
    executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<WebPushDatabase>(db)
        .deleteFrom("web_push_approval_deliveries")
        .where("approval_id", "=", params.approvalId)
        .where("subscription_id", "in", subscriptionIds),
    );
  }, webPushDatabaseOptions(params.database));
}

export function listTerminalWebPushApprovalDeliveryIdsInDatabase(params: {
  database: OpenClawStateDatabase;
  afterApprovalId?: string;
  throughApprovalId?: string;
}): {
  approvalIds: string[];
  nextAfterApprovalId: string | null;
  throughApprovalId: string | null;
} {
  ensureWebPushApprovalDeliverySchema(params.database);
  const database = params.database;
  const stateDb = getNodeSqliteKysely<WebPushDatabase>(database.db);
  const terminalApprovalQuery = () =>
    stateDb
      .selectFrom("web_push_approval_deliveries")
      .innerJoin(
        "operator_approvals",
        "operator_approvals.approval_id",
        "web_push_approval_deliveries.approval_id",
      )
      .select("web_push_approval_deliveries.approval_id")
      .distinct()
      .where("operator_approvals.status", "!=", "pending");
  const throughApprovalId =
    params.throughApprovalId ??
    executeSqliteQueryTakeFirstSync(
      database.db,
      terminalApprovalQuery().orderBy("web_push_approval_deliveries.approval_id", "desc").limit(1),
    )?.approval_id;
  if (!throughApprovalId) {
    return { approvalIds: [], nextAfterApprovalId: null, throughApprovalId: null };
  }
  let pageQuery = terminalApprovalQuery().where(
    "web_push_approval_deliveries.approval_id",
    "<=",
    throughApprovalId,
  );
  if (params.afterApprovalId) {
    pageQuery = pageQuery.where(
      "web_push_approval_deliveries.approval_id",
      ">",
      params.afterApprovalId,
    );
  }
  const rows = executeSqliteQuerySync(
    database.db,
    pageQuery
      .orderBy("web_push_approval_deliveries.approval_id", "asc")
      .limit(WEB_PUSH_APPROVAL_RECOVERY_MAX_APPROVALS + 1),
  ).rows;
  const approvalIds = rows
    .slice(0, WEB_PUSH_APPROVAL_RECOVERY_MAX_APPROVALS)
    .map((row) => row.approval_id);
  return {
    approvalIds,
    nextAfterApprovalId:
      rows.length > WEB_PUSH_APPROVAL_RECOVERY_MAX_APPROVALS ? (approvalIds.at(-1) ?? null) : null,
    throughApprovalId,
  };
}

export function upsertWebPushSubscriptionInDatabase(
  params: WebPushSubscriptionMutation & {
    endpointHash: string;
    endpoint: string;
    keys: { p256dh: string; auth: string };
    binding?: WebPushSubscriptionBinding;
    candidateSubscriptionId: string;
    nowMs: number;
  },
): WebPushSubscription {
  ensureWebPushOpenClawIdGrantStateSchema(webPushDatabaseOptions(params.database));
  return runWebPushSubscriptionMutation(params, params.binding?.userProfileId, (db) => {
    const stateDb = getNodeSqliteKysely<WebPushDatabase>(db);
    const existingRow = executeSqliteQueryTakeFirstSync(
      db,
      stateDb
        .selectFrom("web_push_subscriptions")
        .selectAll()
        .where("endpoint_hash", "=", params.endpointHash),
    );
    if (existingRow && existingRow.endpoint !== params.endpoint) {
      throw new Error("web push endpoint hash collision");
    }
    const subscription: WebPushSubscription = {
      subscriptionId: existingRow?.subscription_id ?? params.candidateSubscriptionId,
      endpoint: params.endpoint,
      keys: { ...params.keys },
      createdAtMs: existingRow?.created_at_ms ?? params.nowMs,
      updatedAtMs: params.nowMs,
    };
    const row = webPushSubscriptionToRow({
      endpointHash: params.endpointHash,
      subscription,
      binding: params.binding,
    });
    const principalJson = webPushPrincipalJson(params.binding?.openclawIdPrincipal);
    const existingPrincipalJson = existingRow
      ? (readOpenClawIdGrantJson(db, [existingRow.subscription_id]).get(
          existingRow.subscription_id,
        ) ?? null)
      : null;
    const ownerChanged = Boolean(
      existingRow &&
      (existingRow.device_id !== row.device_id ||
        existingRow.user_profile_id !== row.user_profile_id),
    );
    const bindingChanged =
      ownerChanged || Boolean(existingRow && existingPrincipalJson !== principalJson);
    if (
      bindingChanged &&
      existingRow &&
      (existingRow.p256dh !== params.keys.p256dh || existingRow.auth !== params.keys.auth)
    ) {
      throw new WebPushSubscriptionBindingError(
        "existing browser subscription keys required; reconnect from the owning browser",
      );
    }
    executeSqliteQuerySync(
      db,
      stateDb
        .insertInto("web_push_subscriptions")
        .values(row)
        .onConflict((conflict) =>
          conflict.column("endpoint_hash").doUpdateSet({
            subscription_id: row.subscription_id,
            endpoint: row.endpoint,
            p256dh: row.p256dh,
            auth: row.auth,
            device_id: row.device_id,
            user_profile_id: row.user_profile_id,
            preferences_json: ownerChanged ? null : (existingRow?.preferences_json ?? null),
            updated_at_ms: row.updated_at_ms,
          }),
        ),
    );
    const grants = getNodeSqliteKysely<WebPushDatabase>(db);
    executeSqliteQuerySync(
      db,
      principalJson === null
        ? grants
            .deleteFrom("web_push_subscription_openclaw_id_grants")
            .where("subscription_id", "=", subscription.subscriptionId)
        : grants
            .insertInto("web_push_subscription_openclaw_id_grants")
            .values({ subscription_id: subscription.subscriptionId, principal_json: principalJson })
            .onConflict((conflict) =>
              conflict.column("subscription_id").doUpdateSet({ principal_json: principalJson }),
            ),
    );
    publishSqliteDatabaseAdmission(
      db,
      boundWebPushSubscriptionsAdmission,
      row.device_id ? true : undefined,
    );
    return subscription;
  });
}

export function deleteBoundWebPushSubscriptionInDatabase(
  params: WebPushSubscriptionMutation & {
    endpointHash: string;
    endpoint: string;
    expectedDeviceId: string;
    expectedUserProfileId: string | null;
  },
): boolean {
  return runWebPushSubscriptionMutation(params, params.expectedUserProfileId, (db) => {
    const result = executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<WebPushDatabase>(db)
        .deleteFrom("web_push_subscriptions")
        .where("endpoint_hash", "=", params.endpointHash)
        .where("endpoint", "=", params.endpoint)
        .where("device_id", "=", params.expectedDeviceId)
        .where(
          "user_profile_id",
          params.expectedUserProfileId === null ? "is" : "=",
          params.expectedUserProfileId,
        ),
    );
    const deleted = Number(result.numAffectedRows ?? 0) > 0;
    if (deleted) {
      publishSqliteDatabaseAdmission(db, boundWebPushSubscriptionsAdmission, undefined);
    }
    return deleted;
  });
}

export function deleteWebPushSubscriptionIfCurrentInDatabase(params: {
  endpointHash: string;
  subscription: WebPushSubscription;
  database: OpenClawStateDatabase;
}): boolean {
  const subscription = params.subscription;
  ensureWebPushSubscriptionBindingSchema(params.database);
  return runOpenClawStateWriteTransaction(({ db }) => {
    const result = executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<WebPushDatabase>(db)
        .deleteFrom("web_push_subscriptions")
        .where("endpoint_hash", "=", params.endpointHash)
        .where("subscription_id", "=", subscription.subscriptionId)
        .where("endpoint", "=", subscription.endpoint)
        .where("p256dh", "=", subscription.keys.p256dh)
        .where("auth", "=", subscription.keys.auth)
        .where("updated_at_ms", "=", subscription.updatedAtMs),
    );
    const deleted = Number(result.numAffectedRows ?? 0) > 0;
    if (deleted) {
      publishSqliteDatabaseAdmission(db, boundWebPushSubscriptionsAdmission, undefined);
    }
    return deleted;
  }, webPushDatabaseOptions(params.database));
}

export function insertVapidKeyPairIfAbsentInDatabase(params: {
  candidate: VapidKeyPair;
  database: OpenClawStateDatabase;
}): VapidKeyPair {
  return updateConfigMachineState<VapidKeyPair>(
    WEB_PUSH_VAPID_STATE_KEY,
    (current) => current ?? params.candidate,
    webPushDatabaseOptions(params.database),
  );
}
