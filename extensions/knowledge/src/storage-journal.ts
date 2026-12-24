import path from "node:path";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  runSqliteImmediateTransactionSync,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { Check } from "typebox/value";
import { parseDocument } from "yaml";
import type { VaultAccess } from "./access.js";
import type { AttachInput } from "./attachment-contract.js";
import { attachChunks } from "./attachments.js";
import { fileStamp } from "./evidence-files.js";
import type { GitChange } from "./git-history.js";
import { SourceCheckInput, type SourceIdentity } from "./ingestion-contract.js";
import { releaseSupersessionGuards } from "./lifecycle.js";
import type { Receipt } from "./mutation-contract.js";
import { publicationRole, PublicationFiles } from "./publication-files.js";
import { claimReceipt } from "./publication-receipt.js";
import { observeWithdrawals } from "./retrieval.js";
import { appendActivity } from "./session-activity.js";
import { StorageBase } from "./storage-base.js";
import type { StorageTables } from "./storage-tables.js";
import {
  scopeKey,
  VERIFIED_OWNER_MESSAGE,
  type DuplicateRememberPlan,
  type JournalPlan,
  type Plan,
} from "./storage-types.js";
import { checkpointKey } from "./store-manifest.js";
import { textWindow } from "./text-window.js";
import { cachePublishedRecords, settleCatalogPublication } from "./vault-scan.js";
import { digest } from "./vault.js";
export class StorageJournal extends StorageBase {
  async attach(input: AttachInput, access: VaultAccess) {
    return (await this.attachMany([input], access))[0]!;
  }
  async attachMany(
    inputs: AttachInput[],
    access: VaultAccess,
    recoveryFileIds?: ReadonlyMap<string, string>,
  ) {
    access.assertCurrent();
    if (!this.config.writesEnabled) {
      throw new Error("Knowledge writes are disabled.");
    }
    if (
      inputs.some((input) => input.expectedVaultId && input.expectedVaultId !== this.config.vaultId)
    ) {
      throw new Error("Connected vault changed; do not upload this file here.");
    }
    if (new Set(inputs.map((input) => input.requestId)).size !== inputs.length) {
      throw new Error("Only one chunk per attachment request can be submitted together.");
    }
    if (!inputs.length) {
      return [];
    }
    await this.initialize(access);
    const results = [];
    for (let offset = 0; offset < inputs.length; offset += 64) {
      const group = inputs.slice(offset, offset + 64);
      results.push(
        ...this.store.withDatabase((db) => {
          this.assertNoPendingPublication(db);
          const before = this.identity(db, new PublicationFiles(this.config.root));
          return attachChunks(
            db,
            this.config.root,
            scopeKey(access.scope),
            group,
            () => access.assertCurrent(),
            this.hook,
            () => {
              this.assertCheckpoint(db, before);
              this.assertNoPendingPublication(db);
            },
            recoveryFileIds,
          );
        }),
      );
    }
    return results;
  }
  resume(access: VaultAccess, requested: string): Receipt {
    access.assertCurrent();
    let requestId = requested;
    let duplicateOnly = false;
    const published = this.store.withDatabase((db) => {
      let row = this.row(db, scopeKey(access.scope), requestId);
      if (!row) {
        throw new Error("Mutation unavailable in this scope.");
      }
      const journal: JournalPlan = JSON.parse(row.plan);
      if ("bulk" in journal) {
        requestId = this.claimOwner(db, scopeKey(access.scope), requested);
        row = this.row(db, scopeKey(access.scope), requestId)!;
        if (row.state === "published") {
          this.identity(db, new PublicationFiles(this.config.root));
          const receipt: Receipt = JSON.parse(row.receipt);
          return receipt;
        }
      }
      const plan: Plan | DuplicateRememberPlan =
        "bulk" in journal ? this.claimPlan(db, scopeKey(access.scope), requestId) : journal;
      const receipt: Receipt = JSON.parse(row.receipt);
      const files = new PublicationFiles(this.config.root);
      if (plan.scope !== scopeKey(access.scope)) {
        throw new Error("Mutation scope mismatch");
      }
      if ("duplicateOnly" in plan) {
        if (row.state !== "published" || receipt.id || receipt.items?.length !== 0) {
          throw new Error("Invalid duplicate-only remember receipt.");
        }
        this.identity(db, files);
        duplicateOnly = true;
        return receipt;
      }
      const installing = row.state === "accepted" || row.state === "bulk";
      if (installing) {
        if (files.identity() !== plan.rootIdentity) {
          throw new Error("Stale publisher root identity");
        }
        if (!plan.members) {
          for (const change of plan.changes) {
            files.repairStageLink(change);
          }
        }
      }
      const manifestChange = plan.changes.at(-1)!;
      const fallback =
        row.state !== "published" &&
        files.read(manifestChange.backup, true, publicationRole(manifestChange.path)) ===
          manifestChange.before
          ? manifestChange.before
          : undefined;
      this.identity(db, files, row.state !== "published" ? plan.after : undefined, fallback);
      if (!installing) {
        access.assertCurrent();
        return receipt;
      }
      this.assertCheckpoint(db, plan.before);
      const verified = new Map<string, string>();
      const scopedRoot = path.join(files.root, plan.scope);
      const scanCache = this.real.scanCache(scopedRoot);
      const rememberStamp = (relative: string) => {
        if (plan.originals || scanCache.preview) {
          verified.set(relative, fileStamp(scopedRoot, relative));
        }
      };
      try {
        const destinations = new Set(plan.changes.map((change) => change.path));
        for (const [p, raw] of Object.entries(plan.descriptors ?? {})) {
          if (!destinations.has(`${plan.scope}/${p}`) && files.read(`${plan.scope}/${p}`) !== raw) {
            throw new Error("conflict");
          }
        }
        const publish = (changes: typeof plan.changes) =>
          files.publishGroup(
            changes,
            Boolean(plan.members),
            access.assertCurrent,
            (stage, change) => this.hook(stage + ":" + change.path),
          );
        let start = 0;
        for (const [index, change] of plan.changes.entries()) {
          if (change.before !== null || change === manifestChange) {
            if (index > start) {
              publish(plan.changes.slice(start, index));
            }
            publish([change]);
            start = index + 1;
          }
        }
        this.hook("before-receipt");
        for (const [p, raw] of Object.entries(plan.descriptors ?? {})) {
          rememberStamp(p);
          if (files.read(`${plan.scope}/${p}`) !== raw) {
            throw new Error("conflict");
          }
        }
        for (const change of plan.changes) {
          if (change.path.startsWith(`${plan.scope}/`)) {
            rememberStamp(change.path.slice(plan.scope.length + 1));
          }
          if (
            files.read(change.path) !== change.after ||
            (change.before !== null &&
              files.read(change.backup, false, publicationRole(change.path)) !== change.before)
          ) {
            throw new Error("conflict");
          }
        }
        receipt.state = "published";
        receipt.message =
          "Published and available to exact reads; keyword indexing is pending until the next search reconciles this scope.";
        receipt.git = { state: "pending", message: "Published; local Git checkpoint pending." };
      } catch (e) {
        // SAFETY: publication failures are Error instances.
        if ((e as Error).message !== "conflict") {
          throw e;
        }
        receipt.state = "conflict";
        receipt.message =
          "Concurrent filesystem change preserved. Publication is blocked; retained before/after material requires recovery review. No automatic overwrite or rollback.";
      }
      receipt.at = new Date().toISOString();
      const gitFiles = new Map(
        plan.changes.filter((c) => c.path !== "vault.json").map((c) => [c.path, c.after]),
      );
      for (const [p, raw] of Object.entries(plan.descriptors ?? {})) {
        gitFiles.set(`${plan.scope}/${p}`, raw);
      }
      const after = JSON.stringify(plan.after),
        serializedReceipt = JSON.stringify(receipt);
      const excerptPath = plan.rememberPlan && `${plan.scope}/artifacts/${requestId}/excerpt.txt`;
      const gitChanges: GitChange[] = [...gitFiles].map(([file, raw]) => ({ path: file, raw }));
      for (const [relative, fileHash] of Object.entries(plan.originals ?? {})) {
        gitChanges.push({ path: `${plan.scope}/${relative}`, fileHash, raw: null });
      }
      const publishedPlan =
        receipt.state === "published" && excerptPath && gitFiles.has(excerptPath)
          ? JSON.stringify({ ...plan, changes: plan.changes.filter((c) => c.path !== excerptPath) })
          : null;
      this.hook("before-settlement");
      access.assertCurrent();
      const result = runSqliteImmediateTransactionSync(
        db,
        () => {
          const current = db
            .prepare("SELECT state,receipt FROM mutations WHERE scope=? AND request=?")
            .get(row.scope, row.request)!;
          if (current.state !== row.state) {
            // SAFETY: only this owner writes serialized Receipt rows.
            return JSON.parse(String(current.receipt)) as Receipt;
          }
          this.assertCheckpoint(db, plan.before);
          if (receipt.state === "published") {
            db.prepare("UPDATE identities SET manifest=? WHERE agent_key=?").run(
              after,
              checkpointKey(this.config.vaultId),
            );
            const records = plan.records ?? [plan.record];
            observeWithdrawals(db, records, this.retrievalBinding(access));
            releaseSupersessionGuards(db, plan.restored ?? [], this.retrievalBinding(access));
            const verifiedClaims = new Set(
              records
                .filter(
                  (r) =>
                    plan.ownerExcerptHash &&
                    r.kind === "claim" &&
                    r.lifecycle === "active" &&
                    r.metadata.evidence?.length === 1 &&
                    r.metadata.evidence[0]?.sha256 === plan.ownerExcerptHash,
                )
                .map((r) => r.id),
            );
            this.recordObservations(
              db,
              plan.scope,
              records,
              (id) => (verifiedClaims.has(id) ? VERIFIED_OWNER_MESSAGE : plan.actor),
              plan.agentId,
            );
            if (plan.activity && plan.agentId) {
              appendActivity(db, plan.scope, plan.agentId, plan.activity, "write", records);
            }
            this.enqueueGit(
              db,
              plan.scope,
              gitChanges,
              plan.actor,
              this.publicationToken(plan.scope, requestId),
            );
          }
          if (plan.members && receipt.state === "conflict") {
            db.prepare("DELETE FROM claim_git_originals_v1 WHERE scope=? AND token=?").run(
              plan.scope,
              this.publicationToken(plan.scope, requestId),
            );
          }
          if (plan.members) {
            const settle = db.prepare(
              "UPDATE mutations SET state=?,receipt=? WHERE scope=? AND request=?",
            );
            for (const [index, member] of plan.members.entries()) {
              if (member === requestId) {
                continue;
              }
              settle.run(
                receipt.state,
                JSON.stringify(claimReceipt(receipt, member, plan.records![index]!)),
                plan.scope,
                member,
              );
            }
          }
          db.prepare(
            "UPDATE mutations SET state=?,receipt=?,plan=COALESCE(?,plan) WHERE scope=? AND request=?",
          ).run(receipt.state, serializedReceipt, publishedPlan, row.scope, row.request);
          return receipt;
        },
        { operationLabel: "knowledge.resume" },
      );
      if (result.state === "published") {
        const records = plan.records ?? [plan.record];
        if (plan.originals) {
          cachePublishedRecords(scanCache, records, verified, plan.descriptors ?? {});
        }
        settleCatalogPublication(
          scanCache,
          records,
          verified,
          plan.changes.flatMap((change) =>
            change.path.startsWith(plan.scope + "/")
              ? [change.path.slice(plan.scope.length + 1)]
              : [],
          ),
        );
      } else {
        scanCache.preview = undefined;
      }
      return result;
    });
    if (duplicateOnly) {
      return published;
    }
    this.hook("after-settlement");
    if (published.state === "published") {
      this.flushGit(access);
    }
    return this.store.withDatabase((db) => {
      const row = db
        .prepare("SELECT receipt FROM mutations WHERE scope=? AND request=?")
        .get(scopeKey(access.scope), requested)!;
      return this.sourceReceipt(db, scopeKey(access.scope), String(row.receipt));
    });
  }
  history(access: VaultAccess, input: { offset?: number; limit?: number; id?: string }) {
    access.assertCurrent();
    return this.store.withDatabase((db) => {
      const pending = db
        .prepare("SELECT plan FROM mutations WHERE state!='published' LIMIT 1")
        .get();
      const files = new PublicationFiles(this.config.root),
        plan: Plan | undefined = pending ? JSON.parse(String(pending.plan)) : undefined;
      const last = plan?.changes.at(-1);
      const fallback =
        plan &&
        files.identity() === plan.rootIdentity &&
        last &&
        files.read(last.backup, true, publicationRole(last.path)) === last.before
          ? last.before
          : undefined;
      this.identity(db, files, plan?.after, fallback);
      const scope = scopeKey(access.scope),
        offset = input.offset ?? 0,
        limit = input.limit ?? 50;
      const id = input.id;
      let historyQuery = getNodeSqliteKysely<StorageTables>(db)
        .selectFrom("history")
        .select(["sequence", "id", "provenance", "at", "path", "revision", "hash"])
        .where("scope", "=", scope);
      if (id !== undefined) {
        historyQuery = historyQuery.where("id", "=", id);
      }
      const rows = executeSqliteQuerySync(
        db,
        historyQuery
          .orderBy("sequence", "desc")
          .limit(limit + 1)
          .offset(offset),
      ).rows;
      let query = getNodeSqliteKysely<StorageTables>(db)
        .selectFrom("mutations")
        .select("receipt")
        .where("scope", "=", scope);
      if (id !== undefined) {
        query = query.where((eb) =>
          eb.or([
            eb(eb.fn<string | null>("json_extract", [eb.ref("receipt"), eb.val("$.id")]), "=", id),
            eb(
              eb.fn<string | null>("json_extract", [eb.ref("receipt"), eb.val("$.targetId")]),
              "=",
              id,
            ),
          ]),
        );
      }
      const mutations = executeSqliteQuerySync(
        db,
        query
          .orderBy("rowid", "desc")
          .limit(limit + 1)
          .offset(offset),
      ).rows.map((r) => this.sourceReceipt(db, scope, r.receipt));
      access.assertCurrent();
      return {
        git: this.gitStatus(db, scope),
        entries: rows
          .slice(0, limit)
          .map((row) =>
            row.provenance === VERIFIED_OWNER_MESSAGE
              ? Object.assign({}, row, { provenance: "agent" })
              : row,
          ),
        mutations: mutations.slice(0, limit),
        nextOffset: rows.length > limit || mutations.length > limit ? offset + limit : null,
      };
    });
  }
  revision(
    access: VaultAccess,
    sequence: number,
    input: { offset?: number; maxChars?: number } = {},
  ) {
    this.history(access, { limit: 1 });
    const result = this.store.withDatabase((db) => {
      const row = db
        .prepare("SELECT raw FROM history WHERE scope=? AND sequence=?")
        .get(scopeKey(access.scope), sequence);
      if (!row) {
        return { raw: null, content: null };
      }
      const raw = String(row.raw),
        page = textWindow(raw, input.offset, input.maxChars),
        frontmatter = input.offset
          ? null
          : /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw),
        title = frontmatter && parseDocument(frontmatter[1]!).get("title");
      return {
        raw: page.text,
        content: page.content,
        ...(typeof title === "string" ? { title } : {}),
      };
    });
    access.assertCurrent();
    return result;
  }
  mutation(
    access: VaultAccess,
    requestId: string,
    input: {
      includeFiles?: boolean;
      offset?: number;
      limit?: number;
      charOffset?: number;
      maxChars?: number;
      contentField?: "before" | "proposed" | "displaced";
    } = {},
  ) {
    this.history(access, { limit: 1 });
    const result = this.store.withDatabase((db) => {
      const row = this.row(db, scopeKey(access.scope), requestId);
      if (!row) {
        return { receipt: null, files: [] };
      }
      const plan: JournalPlan = JSON.parse(row.plan);
      const receipt = this.sourceReceipt(db, scopeKey(access.scope), row.receipt);
      if ("bulk" in plan && input.includeFiles === false) {
        return { receipt, totalFiles: plan.files.length, nextOffset: null, files: [] };
      }
      const files = new PublicationFiles(this.config.root);
      let changed: Plan["changes"];
      if ("bulk" in plan) {
        const group = this.claimPlan(
          db,
          scopeKey(access.scope),
          this.claimOwner(db, scopeKey(access.scope), requestId),
        );
        changed = plan.files.map((i) => group.changes[i]!);
      } else {
        changed =
          "duplicateOnly" in plan ? [] : plan.changes.filter((c) => c.path !== "vault.json");
      }
      return {
        receipt,
        ...(changed.length > 3 ||
        input.includeFiles === false ||
        input.offset !== undefined ||
        input.limit !== undefined
          ? {
              totalFiles: changed.length,
              nextOffset:
                input.includeFiles === false
                  ? null
                  : (input.offset ?? 0) + (input.limit ?? 3) < changed.length
                    ? (input.offset ?? 0) + (input.limit ?? 3)
                    : null,
            }
          : {}),
        files: (input.includeFiles === false
          ? []
          : changed.slice(input.offset ?? 0, (input.offset ?? 0) + (input.limit ?? 3))
        ).map((c) => {
          const window = (raw: string | null, field: "before" | "proposed" | "displaced") => {
            if (raw === null) {
              return null;
            }
            const page = textWindow(
              raw,
              field === (input.contentField ?? "proposed") ? input.charOffset : 0,
              input.maxChars,
            );
            return { ...page, content: { ...page.content, hash: digest(raw) } };
          };
          const before = window(c.before, "before"),
            proposed = window(c.after, "proposed")!,
            retained = files.read(c.backup, true, publicationRole(c.path)),
            displaced = window(
              "bulk" in plan && c.before === null && retained === "" ? null : retained,
              "displaced",
            );
          return {
            path: c.path.slice(plan.scope.length + 1),
            before: before?.text ?? null,
            proposed: proposed.text,
            displaced: displaced?.text ?? null,
            content: {
              before: before?.content ?? null,
              proposed: proposed.content,
              displaced: displaced?.content ?? null,
            },
          };
        }),
      };
    });
    access.assertCurrent();
    return result;
  }
  async sourceCheck(input: SourceIdentity, access: VaultAccess) {
    if (!Check(SourceCheckInput, input)) {
      throw new Error("Invalid source identity.");
    }
    await this.initialize(access);
    this.history(access, { limit: 1 });
    const row = this.store.withDatabase((db) => this.sourceRow(db, scopeKey(access.scope), input));
    access.assertCurrent();
    return {
      state: !row
        ? ("missing" as const)
        : JSON.parse(row.plan).source.sha256 === input.sha256
          ? ("unchanged" as const)
          : ("changed" as const),
      // SAFETY: receipts are serialized Receipt values written by this storage layer.
      receipt: row ? (JSON.parse(row.receipt) as Receipt) : null,
      message: row
        ? "Receipt is publication history, not proof outputs remain current. Verify its IDs; never recreate withdrawn or superseded outputs. Changed source bytes require explicit reconciliation."
        : "No batch source receipt in this scope. Legacy individual writes are not registered; resolve existing records before creating anything.",
    };
  }
}
