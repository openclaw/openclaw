import { randomUUID } from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  runSqliteImmediateTransactionSync,
  sqliteStringSet,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { Check } from "typebox/value";
import type { VaultAccess } from "./access.js";
import { annotationEvidence } from "./annotations.js";
import { EvidenceInspector, settledStamp } from "./evidence-files.js";
import {
  checkpointOriginal,
  GitHistory,
  GitUnavailable,
  type GitBatch,
  type GitChange,
} from "./git-history.js";
import { checkpointOriginalReader } from "./git-originals.js";
import { SqliteIdentityStore } from "./identity-store.js";
import type { SourceIdentity } from "./ingestion-contract.js";
import { applyLifecycleGuards } from "./lifecycle.js";
import type { LoadedRecord } from "./model.js";
import type { Receipt } from "./mutation-contract.js";
import { PublicationFiles } from "./publication-files.js";
import { RealVault, type StoreConfig } from "./real-vault.js";
import { observeWithdrawals, withdrawnIds } from "./retrieval.js";
import type { ScanDirectories } from "./scan-primitives.js";
import { readSourceDescriptor, recordSourceDependencies } from "./source-records.js";
import type { StorageTables } from "./storage-tables.js";
import {
  decodeClaimPlan,
  canonical,
  scopeKey,
  blocked,
  isSingleRecordUpdate,
  type JournalPlan,
  type Row,
  type PublicationHook,
} from "./storage-types.js";
import { Manifest, checkpointKey } from "./store-manifest.js";
import { digest, type SampleVault, type ScanCache } from "./vault.js";
export class StorageBase {
  protected readonly real: RealVault;
  private readonly observedHashes = new Map<string, { stamp: string; hash: string }>();
  private readonly git: GitHistory;
  private readonly announcedWithdrawals = new Set<string>();
  constructor(
    readonly config: StoreConfig,
    protected readonly store = new SqliteIdentityStore(config.statePath),
    protected readonly hook: PublicationHook = () => {},
    git?: GitHistory,
    private readonly onWithdrawal?: (id: string) => void,
  ) {
    this.git = git ?? new GitHistory(config.root);
    this.real = new RealVault(
      config,
      store,
      (records, access, evidence, manifest, files, directories) =>
        this.observe(records, access, evidence, manifest, files, directories),
    );
  }
  async run<T>(access: VaultAccess, operation: (vault: SampleVault) => Promise<T>): Promise<T> {
    access.assertCurrent();
    this.store.withDatabase((db) => {
      this.assertPublishedReadable(db);
      if (this.onWithdrawal) {
        for (const id of withdrawnIds(db, this.retrievalBinding(access))) {
          this.announceWithdrawal(id);
        }
      }
    });
    return this.real.run(access, operation, true);
  }
  protected announceWithdrawal(id: string) {
    if (!this.onWithdrawal || this.announcedWithdrawals.has(id)) {
      return;
    }
    this.onWithdrawal(id);
    this.announcedWithdrawals.add(id);
  }
  protected retrievalBinding(access: VaultAccess) {
    return `${this.config.vaultId}:${scopeKey(access.scope)}`;
  }
  async initialize(access: VaultAccess) {
    access.assertCurrent();
    if (!(await this.store.lookup(checkpointKey(this.config.vaultId)))) {
      await this.real.run(access, async () => undefined);
    }
  }
  protected identity(
    db: DatabaseSync,
    files: PublicationFiles,
    allowed?: Manifest,
    fallback?: string | null,
  ) {
    const manifest = JSON.parse(files.read("vault.json") ?? fallback ?? "null");
    const checkpoint = db
      .prepare("SELECT manifest FROM identities WHERE agent_key=?")
      .get(checkpointKey(this.config.vaultId));
    if (
      !Check(Manifest, manifest) ||
      manifest.vaultId !== this.config.vaultId ||
      !checkpoint ||
      (canonical(manifest) !== canonical(JSON.parse(String(checkpoint.manifest))) &&
        canonical(manifest) !== canonical(allowed))
    ) {
      throw new Error("Knowledge vault identity mismatch; recovery review required.");
    }
    return manifest;
  }
  protected assertCheckpoint(db: DatabaseSync, expected: Manifest) {
    const row = executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<StorageTables>(db)
        .selectFrom("identities")
        .select("manifest")
        .where("agent_key", "=", checkpointKey(this.config.vaultId)),
    );
    if (!row || canonical(JSON.parse(row.manifest)) !== canonical(expected)) {
      throw new Error("Stale publisher identity");
    }
  }
  assertReadable() {
    this.store.withDatabase((db) => this.assertNoPendingPublication(db));
  }
  protected assertNoPendingPublication(db: DatabaseSync) {
    if (db.prepare("SELECT 1 FROM mutations WHERE state!='published' LIMIT 1").get()) {
      throw db.isTransaction ? blocked() : this.publicationBlocked(db);
    }
  }
  private publicationBlocked(db: DatabaseSync): Error {
    return this.publisherRootChanged(db)
      ? new Error(
          "Knowledge publication blocked because the vault root identity changed. Ask the store owner to review recovery before retrying. No partial catalog returned.",
        )
      : blocked();
  }
  private assertPublishedReadable(db: DatabaseSync): boolean {
    const pending = executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<StorageTables>(db)
        .selectFrom("mutations")
        .select(["state", "plan", "receipt"])
        .where("state", "!=", "published")
        .limit(2),
    ).rows;
    if (
      pending.length &&
      (pending.length > 1 ||
        !this.config.writesEnabled ||
        !this.recordUpdateNotStarted(pending[0]!))
    ) {
      this.assertNoPendingPublication(db);
    }
    return pending.length > 0;
  }
  private recordUpdateNotStarted(
    row: Pick<StorageTables["mutations"], "state" | "plan" | "receipt">,
  ): boolean {
    if (row.state !== "accepted") {
      return false;
    }
    try {
      const plan: JournalPlan = JSON.parse(row.plan);
      if (
        !isSingleRecordUpdate(plan, JSON.parse(row.receipt)) ||
        plan.record.lifecycle !== "active"
      ) {
        return false;
      }
      const files = new PublicationFiles(this.config.root);
      return plan.changes.every((change) => files.isUntouchedUpdate(change));
    } catch {
      return false;
    }
  }
  private publisherRootChanged(db: DatabaseSync): boolean {
    try {
      const pending = executeSqliteQueryTakeFirstSync(
        db,
        getNodeSqliteKysely<StorageTables>(db)
          .selectFrom("mutations")
          .select((eb) =>
            eb
              .fn<string | null>("json_extract", [eb.ref("plan"), eb.val("$.rootIdentity")])
              .as("root"),
          )
          .where("state", "!=", "published")
          .where("state", "in", ["accepted", "bulk"])
          .limit(1),
      );
      return (
        typeof pending?.root === "string" &&
        /^\d+:\d+$/.test(pending.root) &&
        pending.root !== new PublicationFiles(this.config.root).identity()
      );
    } catch {
      return false;
    }
  }
  protected row(db: DatabaseSync, scope: string, request: string): Row | undefined {
    // SAFETY: mutation rows are written only by this storage layer, with Receipt states.
    return db.prepare("SELECT * FROM mutations WHERE scope=? AND request=?").get(scope, request) as
      | Row
      | undefined;
  }
  protected claimMembers(db: DatabaseSync, scope: string, publication: string): string[] {
    return db
      .prepare(
        "SELECT request FROM claim_publications_v1 WHERE scope=? AND publication=? ORDER BY ordinal",
      )
      .all(scope, publication)
      .map((row) => String(row.request));
  }
  protected claimOwner(db: DatabaseSync, scope: string, request: string): string {
    const row = db
      .prepare("SELECT publication FROM claim_publications_v1 WHERE scope=? AND request=?")
      .get(scope, request)!;
    return String(row.publication);
  }
  protected claimPlan(db: DatabaseSync, scope: string, publication: string) {
    const row = db
      .prepare("SELECT plan FROM claim_publications_v1 WHERE scope=? AND request=?")
      .get(scope, publication)!;
    return decodeClaimPlan(String(row.plan), this.claimMembers(db, scope, publication));
  }
  protected sourceReceipt(db: DatabaseSync, scope: string, raw: string): Receipt {
    const receipt: Receipt = JSON.parse(raw);
    if (receipt.state === "published" && receipt.git?.state !== "committed") {
      const owner = db
        .prepare(`SELECT m.receipt FROM claim_publications_v1 c
        JOIN mutations m ON m.scope=c.scope AND m.request=c.publication
        WHERE c.scope=? AND c.request=? AND c.publication!=c.request`)
        .get(scope, receipt.requestId);
      if (owner) {
        const group: Receipt = JSON.parse(String(owner.receipt));
        receipt.git = group.git;
      }
    }
    return receipt;
  }
  protected checkReplay(row: Row, intent: string) {
    if (row.intent !== intent) {
      throw new Error(
        "Request ID already belongs to a different payload. Nothing was accepted for this call. " +
          (row.state === "published"
            ? `For a distinct write, use this new requestId: ${randomUUID()}. For a retry of the earlier write, use its original ID and payload.`
            : "Inspect the original request with knowledge_mutation before proceeding."),
      );
    }
  }
  protected sourceRow(db: DatabaseSync, scope: string, source: SourceIdentity): Row | undefined {
    const row = executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<StorageTables>(db)
        .selectFrom("mutations")
        .select(["scope", "request", "intent", "state", "plan", "receipt"])
        .where("scope", "=", scope)
        .where(
          (eb) =>
            eb.fn<string | null>("json_extract", [eb.ref("plan"), eb.val("$.source.provider")]),
          "=",
          source.provider,
        )
        .where(
          (eb) => eb.fn<string | null>("json_extract", [eb.ref("plan"), eb.val("$.source.key")]),
          "=",
          source.key,
        )
        .orderBy("rowid", "desc")
        .limit(1),
    );
    // SAFETY: mutation rows are written only with Receipt states by this storage layer.
    return row as Row | undefined;
  }
  protected publicationToken(scope: string, request: string) {
    return digest(`${this.config.vaultId}:${scope}:${request}`);
  }
  protected enqueueGit(
    db: DatabaseSync,
    scope: string,
    changes: GitChange[],
    actor: string,
    token = digest(randomUUID()),
  ) {
    if (!changes.length || !this.config.writesEnabled) {
      return;
    }
    const batch: GitBatch = {
      token,
      changes,
      actor,
      at: new Date().toISOString(),
    };
    const kysely = getNodeSqliteKysely<StorageTables>(db);
    executeSqliteQuerySync(
      db,
      kysely
        .insertInto("git_jobs")
        .values({
          scope,
          token,
          batch: JSON.stringify(batch),
          state: "pending",
          message: "Local Git checkpoint pending.",
        })
        .onConflict((oc) => oc.doNothing()),
    );
    const byPath = [...new Map(changes.map((c) => [c.path, c])).values()];
    const removed = byPath.filter((c) => c.raw === null && !c.fileHash).map((c) => c.path);
    if (removed.length) {
      executeSqliteQuerySync(
        db,
        kysely
          .deleteFrom("git_files")
          .where("scope", "=", scope)
          .where("path", "in", sqliteStringSet(removed)),
      );
    }
    const retained = byPath.filter((c) => c.raw !== null || c.fileHash);
    for (let offset = 0; offset < retained.length; offset += 100) {
      const files = retained.slice(offset, offset + 100);
      executeSqliteQuerySync(
        db,
        kysely
          .insertInto("git_files")
          .values(files.map((c) => ({ scope, path: c.path, hash: c.fileHash ?? digest(c.raw!) })))
          .onConflict((oc) =>
            oc.columns(["scope", "path"]).doUpdateSet((eb) => ({ hash: eb.ref("excluded.hash") })),
          ),
      );
    }
  }
  protected gitStatus(db: DatabaseSync, scope: string) {
    const waiting = db
      .prepare(
        "SELECT state,message FROM git_jobs WHERE scope=? AND state!='committed' ORDER BY sequence LIMIT 1",
      )
      .get(scope);
    const last = db
      .prepare(
        "SELECT state,message,commit_id FROM git_jobs WHERE scope=? ORDER BY sequence DESC LIMIT 1",
      )
      .get(scope);
    const pending = Number(
      db
        .prepare("SELECT count(*) AS n FROM git_jobs WHERE scope=? AND state!='committed'")
        .get(scope)!.n,
    );
    // SAFETY: git_jobs rows waiting for a checkpoint are only pending or unavailable.
    const waitingState = waiting && (String(waiting.state) as "pending" | "unavailable");
    return {
      state: !this.config.writesEnabled
        ? ("read-only" as const)
        : waitingState
          ? waitingState
          : last
            ? ("committed" as const)
            : ("idle" as const),
      pending,
      message: String(
        waiting?.message ??
          last?.message ??
          (this.config.writesEnabled
            ? "Git will be used automatically when content is observed or published."
            : "Read-only vault; no Git changes."),
      ),
    };
  }
  protected flushGit(access: VaultAccess) {
    if (!this.config.writesEnabled) {
      return;
    }
    access.assertCurrent();
    this.store.withDatabase((db) => {
      this.identity(db, new PublicationFiles(this.config.root));
      const scope = scopeKey(access.scope);
      const pending = db
        .prepare(
          "SELECT sequence FROM git_jobs WHERE scope=? AND state!='committed' ORDER BY sequence",
        )
        .all(scope);
      if (!pending.length) {
        return;
      }
      const requests = new Map(
        db
          .prepare("SELECT request FROM mutations WHERE scope=? AND state='published'")
          .all(scope)
          .map((row) => [this.publicationToken(scope, String(row.request)), row.request!]),
      );
      const jobAt = db.prepare("SELECT token,batch,state FROM git_jobs WHERE sequence=?");
      const updateJob = db.prepare(
        "UPDATE git_jobs SET state=?,commit_id=?,message=?,batch=COALESCE(?,batch) WHERE sequence=? AND state!='committed'",
      );
      for (const { sequence } of pending) {
        const job = jobAt.get(sequence!)!;
        if (job.state === "committed") {
          continue;
        }
        access.assertCurrent();
        let result: NonNullable<Receipt["git"]>;
        const request = requests.get(String(job.token));
        let settledBatch: string | null = null;
        try {
          const batch: GitBatch = JSON.parse(String(job.batch));
          const commit = this.git.checkpoint(
            batch,
            this.hook,
            checkpointOriginalReader(db, scope, batch.token),
          );
          const excerpt =
            typeof request === "string" &&
            batch.changes.find((c) => c.path === `${scope}/artifacts/${request}/excerpt.txt`);
          if (excerpt && typeof excerpt.raw === "string") {
            excerpt.fileHash = digest(excerpt.raw);
            excerpt.raw = null;
            settledBatch = JSON.stringify(batch);
          }
          result = { state: "committed", commit, message: "Local Git history recorded." };
        } catch (e) {
          result = {
            state: e instanceof GitUnavailable ? "unavailable" : "pending",
            // SAFETY: Git checkpoint failures are Error instances.
            message: (e as Error).message.slice(0, 500),
          };
        }
        access.assertCurrent();
        runSqliteImmediateTransactionSync(
          db,
          () => {
            if (
              !updateJob.run(
                result.state,
                result.commit ?? null,
                result.message,
                settledBatch,
                sequence!,
              ).changes
            ) {
              return;
            }
            if (typeof request === "string") {
              const owner = db
                .prepare("SELECT receipt FROM mutations WHERE scope=? AND request=?")
                .get(scope, request)!;
              const receipt: Receipt = JSON.parse(String(owner.receipt));
              receipt.git = result;
              db.prepare("UPDATE mutations SET receipt=? WHERE scope=? AND request=?").run(
                JSON.stringify(receipt),
                scope,
                request,
              );
            }
          },
          { operationLabel: "knowledge.git.settle" },
        );
        if (result.state !== "committed") {
          break;
        }
      }
    });
  }
  protected recordObservations(
    db: DatabaseSync,
    scope: string,
    records: LoadedRecord[],
    provenance: string | ((recordId: string) => string),
    agentId?: string,
  ) {
    const sql = getNodeSqliteKysely<StorageTables>(db);
    const at = new Date().toISOString();
    for (let offset = 0; offset < records.length; offset += 100) {
      const rows = records
        .slice(offset, offset + 100)
        .map(({ id, path: recordPath, hash, revision, raw }) => ({
          scope,
          id,
          path: recordPath,
          hash,
          revision,
          raw,
        }));
      executeSqliteQuerySync(
        db,
        sql.insertInto("history").values(
          rows.map((r) => ({
            ...r,
            at,
            provenance: typeof provenance === "string" ? provenance : provenance(r.id),
            agent_id: agentId ?? null,
          })),
        ),
      );
      executeSqliteQuerySync(
        db,
        sql
          .insertInto("observations")
          .values(rows)
          .onConflict((oc) =>
            oc.columns(["scope", "id"]).doUpdateSet((eb) => ({
              path: eb.ref("excluded.path"),
              hash: eb.ref("excluded.hash"),
              revision: eb.ref("excluded.revision"),
              raw: eb.ref("excluded.raw"),
            })),
          ),
      );
    }
  }
  private observe(
    records: LoadedRecord[],
    access: VaultAccess,
    evidence: EvidenceInspector,
    manifest: Manifest,
    parsed: ScanCache["files"],
    directories: ScanDirectories | undefined,
  ) {
    const scope = access.scope;
    access.assertCurrent();
    const pending = this.store.withDatabase((db) => {
      const before = this.identity(db, new PublicationFiles(this.config.root));
      if (canonical(before) !== canonical(manifest)) {
        throw new Error("Knowledge vault identity changed during scan; retry the read.");
      }
      this.assertPublishedReadable(db);
      const key = scopeKey(scope);
      let changes: GitChange[] = [];
      const changedSources = new Set<string>();
      if (this.config.writesEnabled) {
        const files = new PublicationFiles(this.config.root);
        const snapshot = files.snapshot(key, true, directories);
        const current = new Map<string, string>();
        const originals = new Map<string, string>();
        // SAFETY: the snapshot is the JSON [path, stamp] list this class serialized.
        for (const [relative, stamp] of JSON.parse(snapshot) as [string, string][]) {
          if (stamp === "directory") {
            continue;
          }
          const scanned = parsed?.get(relative.slice(key.length + 1));
          if (
            scanned?.record &&
            (scanned.stamp === stamp || (directories && scanned.stamp === null))
          ) {
            current.set(relative, scanned.record.hash);
            continue;
          }
          const known = this.observedHashes.get(relative);
          if (known?.stamp === stamp) {
            current.set(relative, known.hash);
            continue;
          }
          const raw = files.read(relative);
          if (raw === null) {
            throw new Error("Vault changed during Git observation.");
          }
          const hash = digest(raw);
          if (settledStamp(stamp)) {
            this.observedHashes.set(relative, { stamp, hash });
          } else {
            this.observedHashes.delete(relative);
          }
          current.set(relative, hash);
        }
        for (const relative of this.observedHashes.keys()) {
          if (relative.startsWith(`${key}/`) && !current.has(relative)) {
            this.observedHashes.delete(relative);
          }
        }
        for (const r of records) {
          if (current.get(`${key}/${r.path}`) !== r.hash) {
            throw new Error("Vault changed during Git observation.");
          }
          const known = parsed?.get(r.path);
          if (
            known?.record?.hash === r.hash &&
            [...known.descriptors].every(
              ([p, stamp]) => settledStamp(stamp) && evidence.stamps.get(p) === stamp,
            )
          ) {
            for (const p of known.descriptors.keys()) {
              current.set(`${key}/${p}`, path.posix.basename(p, ".json"));
            }
          } else {
            const sources = recordSourceDependencies(r, (p) =>
              readSourceDescriptor(path.join(this.config.root, key), p),
            );
            for (const [p, raw] of Object.entries(sources)) {
              current.set(`${key}/${p}`, digest(raw));
            }
          }
          for (const file of [...(r.metadata.evidence ?? []), ...annotationEvidence(r.metadata)]) {
            if (!file.path.startsWith("artifacts/")) {
              continue;
            }
            const relative = `${key}/${file.path}`;
            try {
              const checked = evidence.inspect(file);
              if (checkpointOriginal(file, checked.size)) {
                originals.set(relative, file.sha256);
              }
            } catch {
              changedSources.add(r.id);
            }
          }
        }
        const prior = new Map(
          db
            .prepare("SELECT path,hash FROM git_files WHERE scope=?")
            .all(key)
            .map((r) => [String(r.path), String(r.hash)]),
        );
        changes = [...current]
          .filter(([p, hash]) => prior.get(p) !== hash)
          .map(([file, hash]) => {
            const scanned = parsed?.get(file.slice(key.length + 1))?.record;
            if (scanned?.hash === hash) {
              return { path: file, raw: scanned.raw };
            }
            const raw = files.read(file);
            if (raw === null || digest(raw) !== hash) {
              throw new Error("Vault changed during Git observation.");
            }
            return { path: file, raw };
          });
        for (const [file, fileHash] of originals) {
          if (prior.get(file) !== fileHash) {
            changes.push({ path: file, raw: null, fileHash });
          }
        }
        for (const p of prior.keys()) {
          if (!current.has(p) && !p.startsWith(`${key}/artifacts/`)) {
            changes.push({ path: p, raw: null });
          }
        }
        if (files.snapshot(key, true) !== snapshot) {
          throw new Error("Vault changed during Git observation.");
        }
      }
      const idCounts = new Map<string, number>();
      for (const r of records) {
        idCounts.set(r.id, (idCounts.get(r.id) ?? 0) + 1);
      }
      const kysely = getNodeSqliteKysely<StorageTables>(db);
      const writers = new Map(
        executeSqliteQuerySync(
          db,
          kysely
            .selectFrom("observations as o")
            .leftJoin("history as h", (join) =>
              join.on("h.sequence", "=", (eb) =>
                eb
                  .selectFrom("history")
                  .select("sequence")
                  .whereRef("scope", "=", "o.scope")
                  .whereRef("id", "=", "o.id")
                  .whereRef("hash", "=", "o.hash")
                  .orderBy("sequence", "desc")
                  .limit(1),
              ),
            )
            .select(["o.id", "o.hash", "o.revision"])
            .select((eb) =>
              eb
                .case()
                .when("h.provenance", "=", "conversion")
                .then(
                  eb
                    .selectFrom("history as original")
                    .select((original) =>
                      original
                        .case()
                        .when("original.provenance", "=", "agent")
                        .then(original.ref("original.agent_id"))
                        .else(null)
                        .end()
                        .as("agent_id"),
                    )
                    .whereRef("original.scope", "=", "o.scope")
                    .whereRef("original.id", "=", "o.id")
                    .whereRef("original.sequence", "<", "h.sequence")
                    .where("original.provenance", "!=", "conversion")
                    .orderBy("original.sequence", "desc")
                    .limit(1),
                )
                .when("h.provenance", "=", "agent")
                .then(eb.ref("h.agent_id"))
                .else(null)
                .end()
                .as("agent_id"),
            )
            .where("o.scope", "=", key)
            .where("o.id", "in", sqliteStringSet([...idCounts.keys()])),
        ).rows.map((row) => [row.id, row]),
      );
      access.assertCurrent();
      const rowsChanged = db.prepare("SELECT total_changes() AS n");
      return runSqliteImmediateTransactionSync(
        db,
        () => {
          this.assertCheckpoint(db, before);
          const editWaiting = this.assertPublishedReadable(db);
          const recorded = rowsChanged.get()!.n;
          observeWithdrawals(db, records, this.retrievalBinding(access));
          this.enqueueGit(db, key, changes, "external observation");
          const observations = new Map(
            executeSqliteQuerySync(
              db,
              getNodeSqliteKysely<StorageTables>(db)
                .selectFrom("observations")
                .select(["id", "path", "hash", "revision"])
                .where("scope", "=", key)
                .where((eb) =>
                  eb.or([
                    eb("hash", "!=", ""),
                    eb("id", "in", sqliteStringSet([...idCounts.keys()])),
                  ]),
                ),
            ).rows.map((row) => [row.id, row]),
          );
          const changed: LoadedRecord[] = [];
          for (const r of records.filter(
            (record) => record.valid && idCounts.get(record.id) === 1,
          )) {
            const prior = observations.get(r.id);
            if (prior && (prior.hash !== r.hash || prior.path !== r.path)) {
              r.revision = Math.max(r.revision, prior.revision + 1);
            } else if (prior) {
              r.revision = Math.max(r.revision, prior.revision);
            }
            if (!prior || prior.hash !== r.hash || prior.path !== r.path) {
              changed.push(r);
              continue;
            }
            const writer = writers.get(r.id);
            if (!writer || writer.hash !== prior.hash || writer.revision !== prior.revision) {
              throw new Error(
                "Knowledge observation changed during writer attribution; retry the scan.",
              );
            }
            if (writer.agent_id) {
              r.writtenByAgentId = writer.agent_id;
            }
          }
          if (changed.length) {
            this.recordObservations(db, key, changed, (id) =>
              observations.has(id) ? "external-edit" : "observed",
            );
          }
          const removed = [...observations.values()]
            .filter((prior) => prior.hash !== "" && !idCounts.has(prior.id))
            .map((prior) => prior.id);
          if (removed.length) {
            const ids = sqliteStringSet(removed);
            executeSqliteQuerySync(
              db,
              kysely
                .insertInto("history")
                .columns(["scope", "id", "provenance", "at", "path", "revision", "hash", "raw"])
                .expression((eb) =>
                  eb
                    .selectFrom("observations")
                    .select(["scope", "id"])
                    .select((row) => [
                      row.val("external-unavailable").as("provenance"),
                      row.val(new Date().toISOString()).as("at"),
                    ])
                    .select("path")
                    .select((row) => row("revision", "+", 1).as("revision"))
                    .select((row) => [row.val("").as("hash"), row.val("").as("raw")])
                    .where("scope", "=", key)
                    .where("id", "in", ids),
                ),
            );
            executeSqliteQuerySync(
              db,
              kysely
                .updateTable("observations")
                .set((eb) => ({ hash: "", revision: eb("revision", "+", 1) }))
                .where("scope", "=", key)
                .where("id", "in", ids),
            );
          }
          if (
            editWaiting &&
            (rowsChanged.get()!.n !== recorded ||
              records.some(
                (r) => changedSources.has(r.id) && observations.get(r.id)?.hash === r.hash,
              ))
          ) {
            throw this.publicationBlocked(db);
          }
          return editWaiting;
        },
        { operationLabel: "knowledge.observe" },
      );
    });
    const withdrawn = this.store.withDatabase((db) =>
      applyLifecycleGuards(db, records, this.retrievalBinding(access)),
    );
    for (const id of withdrawn) {
      this.announceWithdrawal(id);
    }
    if (!pending) {
      this.flushGit(access);
    }
  }
}
