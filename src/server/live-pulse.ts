import type { DbPort } from "../ports.js";
import type { MindSurface } from "../surface.js";
import type { Principal, PulseActionKind, PulseMode, ShowResult } from "../types.js";
import type { MindPulseStore } from "./pulse.js";
import { extractDeterministicKeysFromText } from "./pulse-keys.js";

export interface LivePulseSessionContext {
  db: DbPort;
  pulseStore: MindPulseStore;
  principal: Principal;
  sessionTag: string;
  parentSessionTag?: string | null;
  clientHint: string | null;
}

/**
 * Wraps a `MindSurface` at the single `http-server.ts:createSurface` seam so BOTH
 * REST (`/v1/*`) and Streamable HTTP MCP (`/mcp`) get passive MindPulse observation,
 * deterministic key extraction, and `show <realm|object>` `activePeers` without
 * JSON-RPC sniffing or mutating `LocalMindSurface`.
 *
 * Structural guarantees:
 * - `write()` observes strictly AFTER commit and NEVER reads `pulseStore` (Invariant #2).
 * - `observe()` errors are always swallowed so hot telemetry never breaks or retries commits.
 * - `changes()` long-poll is intentionally excluded (polling is not active work).
 */
export function withLivePulse(
  inner: MindSurface,
  ctx: LivePulseSessionContext,
): MindSurface {
  const safeObserve = (opts?: {
    realmId?: string | null;
    realmRef?: string | null;
    actionKind?: PulseActionKind;
    activity?: string | null;
    keys?: string[];
    targetRef?: string | null;
    mode?: PulseMode;
  }): void => {
    try {
      ctx.pulseStore.observe({
        db: ctx.db,
        principal: ctx.principal,
        sessionTag: ctx.sessionTag,
        parentSessionTag: ctx.parentSessionTag ?? null,
        clientHint: ctx.clientHint,
        realmId: opts?.realmId ?? null,
        realmRef: opts?.realmRef ?? null,
        actionKind: opts?.actionKind,
        activity: opts?.activity ?? null,
        keys: opts?.keys,
        targetRef: opts?.targetRef ?? null,
        mode: opts?.mode,
      });
    } catch {
      // Never allow ephemeral telemetry failures to disrupt committed reads/writes
    }
  };

  const isPublicOrInternal = (sensitivity?: string | null): boolean =>
    sensitivity !== "confidential" && sensitivity !== "secret";

  return {
    get mode() {
      return inner.mode;
    },
    get principal() {
      return inner.principal;
    },

    // `whoami` is a lightweight connection/identity probe (called by RemoteMindSurface.connect);
    // do not register passive domain presence on identity probes alone.
    whoami: () => inner.whoami(),

    async tree(params) {
      const out = await inner.tree(params);
      safeObserve();
      return out;
    },

    async ls(params) {
      const out = await inner.ls(params);
      safeObserve();
      return out;
    },

    async show(params): Promise<ShowResult> {
      const out = await inner.show(params);
      if (out.refType === "realm") {
        safeObserve({ realmId: out.brief.realm.id });
        try {
          const activePeers = ctx.pulseStore.listActivePeersForRealm({
            db: ctx.db,
            principal: ctx.principal,
            realmId: out.brief.realm.id,
            excludeSessionTag: ctx.sessionTag,
            limit: 5,
          });
          if (activePeers.length > 0) {
            return { ...out, activePeers };
          }
        } catch {
          // Swallow peer-lookup errors; return canonical brief cleanly
        }
        return out;
      }
      if (out.refType === "object") {
        const objKey = `${out.card.kind}:${out.card.name}`;
        if (out.card.object) {
          safeObserve({
            realmId: out.card.object.realmId,
            actionKind: "read",
            activity: `inspecting ${objKey}`,
            keys: [objKey],
            targetRef: objKey,
          });
        } else {
          safeObserve();
        }
        try {
          const activePeers = ctx.pulseStore.listActivePeersForTarget({
            db: ctx.db,
            principal: ctx.principal,
            targetKey: objKey,
            excludeSessionTag: ctx.sessionTag,
            limit: 5,
          });
          if (activePeers.length > 0) {
            return { ...out, activePeers };
          }
        } catch {
          // Swallow peer-lookup errors; return canonical object card cleanly
        }
        return out;
      }
      if (out.refType === "entry") {
        const entry = out.entry;
        if (entry.kind === "record") {
          const safe = isPublicOrInternal(entry.record.sensitivity);
          safeObserve({
            realmId: entry.record.realmId,
            actionKind: "read",
            activity: safe ? `reading "${entry.record.title}"` : "reading entry",
            keys: safe ? extractDeterministicKeysFromText(entry.record.title) : undefined,
            targetRef: safe ? entry.record.id : undefined,
          });
        } else if (entry.kind === "seabed") {
          safeObserve({
            realmId: entry.seabed.realmId,
            actionKind: "read",
            activity: isPublicOrInternal(entry.seabed.sensitivity)
              ? `reading raw (${entry.seabed.kind})`
              : "reading raw entry",
          });
        } else if (entry.kind === "distillation") {
          safeObserve({
            realmId: entry.distillation.realmId,
            actionKind: "read",
            activity: `reading distillation (${entry.distillation.periodKey})`,
            targetRef: entry.distillation.id,
          });
        } else {
          safeObserve();
        }
        return out;
      }
      if (out.refType === "file") {
        const baseName = out.file.relPath.split("/").pop() || "file";
        safeObserve({
          realmId: out.file.realmId,
          actionKind: "read",
          activity: `reading file:${baseName}`,
          keys: [`file:${baseName}`],
          targetRef: `file:${baseName}`,
        });
        return out;
      }
      safeObserve();
      return out;
    },

    async search(params) {
      const out = await inner.search(params);
      if (params.in?.trim()) {
        safeObserve({
          realmRef: params.in.trim(),
          actionKind: "search",
          activity: `searching "${params.query}"`,
          keys: extractDeterministicKeysFromText(params.query),
        });
      } else {
        safeObserve();
      }
      return out;
    },

    // Long-poll / incremental change reads intentionally do NOT count as active work
    changes: (params) => inner.changes(params),

    async write(params) {
      const out = await inner.write(params);
      // Strictly post-commit and write-only into pulseStore (never calls listVisible)
      const safe = isPublicOrInternal(out.record.sensitivity);
      const writeKeys = safe
        ? [
            ...(params.about ?? []),
            ...extractDeterministicKeysFromText(out.record.title),
          ]
        : [];
      safeObserve({
        realmId: out.record.realmId,
        actionKind: "write",
        activity: safe
          ? `wrote ${out.record.kind}: "${out.record.title}"`
          : "wrote entry",
        keys: writeKeys.length > 0 ? writeKeys : undefined,
        targetRef: safe ? out.record.id : undefined,
        mode: "working",
      });
      return out;
    },

    async rawAdd(params) {
      const out = await inner.rawAdd(params);
      const safe = isPublicOrInternal(out.sensitivity);
      safeObserve({
        realmId: out.realmId,
        actionKind: "raw",
        activity: safe
          ? `added raw (${out.kind})`
          : "added raw entry",
        targetRef: safe ? out.id : undefined,
        mode: "working",
      });
      return out;
    },

    settle: (params) => inner.settle(params),
    move: (params) => inner.move(params),
    getEntryChain: (entryId) => inner.getEntryChain(entryId),
    addRule: (params) => inner.addRule(params),
    redact: (params) => inner.redact(params),
    createRealm: (params) => inner.createRealm(params),
    updateRealm: (params) => inner.updateRealm(params),
    mountRealm: (params) => inner.mountRealm(params),
    unmountRealm: (params) => inner.unmountRealm(params),
    archiveRealm: (params) => inner.archiveRealm(params),
    unarchiveRealm: (params) => inner.unarchiveRealm(params),
    setOrgPolicy: (params) => inner.setOrgPolicy(params),
    listTokens: (params) => inner.listTokens(params),
    createToken: (params) => inner.createToken(params),
    revokeToken: (params) => inner.revokeToken(params),
    createObject: (params) => inner.createObject(params),
    moveObject: (params) => inner.moveObject(params),
    deleteObject: (params) => inner.deleteObject(params),
    linkObject: (params) => inner.linkObject(params),
    unlinkObject: (params) => inner.unlinkObject(params),
    setObjectState: (params) => inner.setObjectState(params),
    setObjectScope: (params) => inner.setObjectScope(params),
    updateObjectAliases: (params) => inner.updateObjectAliases(params),
    importBatch: (params) => inner.importBatch(params),
    verifyImport: (params) => inner.verifyImport(params),
    bindWork: (params) => inner.bindWork(params),
    unbindWork: (params) => inner.unbindWork(params),
    listWorkBindings: () => inner.listWorkBindings(),
    resolveWork: (params) => inner.resolveWork(params),
    listReadyWork: (params) => inner.listReadyWork(params),
    close: () => inner.close(),
  };
}
