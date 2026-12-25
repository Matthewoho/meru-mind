import { isInternalIdempotentReplay } from "../engine/ledger.js";
import { resolveVisibleRealm } from "../engine/objects.js";
import { parseRefSyntax, resolveUnifiedObjectRead } from "../engine/refs.js";
import { createVisibilityHelpers } from "../engine/visibility.js";
import { getAncestorIds, resolveAccessScope } from "../policy.js";
import type { DbPort } from "../ports.js";
import { grepResultHasSeabedMatch } from "../engine/grep.js";
import type { MindSurface } from "../surface.js";
import {
  isObjectInactive,
  type Principal,
  type PulseActionDetail,
  type ShowResult,
} from "../types.js";
import type { MindPulseStore, PulseKeyInput } from "./pulse.js";
import { sanitizeObservedActivity } from "./pulse.js";
import {
  containsPrivateAssetRef,
  isCredentialLikeText,
  stripPrivateAssetRefs,
} from "./pulse-action.js";
import { extractDeterministicKeysFromText } from "./pulse-keys.js";

export interface LivePulseSessionContext {
  db: DbPort;
  pulseStore: MindPulseStore;
  principal: Principal;
  sessionTag: string;
  parentSessionTag?: string | null;
  clientHint: string | null;
  /** Optional sanitized Home Realm intent note decoded from `X-Meru-Pulse-Note` */
  pulseNote?: string | null;
  /** Cookie-only Studio background revalidation hint decoded from `X-Meru-Pulse-Revalidate` */
  pulseRevalidate?: boolean;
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
    action?: PulseActionDetail | null;
    keys?: ReadonlyArray<string | PulseKeyInput>;
    targetRef?: string | null;
    opaqueTargetId?: string | null;
    updateCursor?: boolean;
    authorizedDescendantSeabed?: boolean;
  }): void => {
    if (ctx.principal.noPulse === true) return;
    try {
      ctx.pulseStore.observe({
        db: ctx.db,
        principal: ctx.principal,
        sessionTag: ctx.sessionTag,
        parentSessionTag: ctx.parentSessionTag ?? null,
        clientHint: ctx.clientHint,
        realmId: opts?.realmId ?? null,
        realmRef: opts?.realmRef ?? null,
        action: opts?.action ?? null,
        keys: opts?.keys,
        targetRef: opts?.targetRef ?? null,
        opaqueTargetId: opts?.opaqueTargetId ?? null,
        updateCursor: opts?.updateCursor === true,
        authorizedDescendantSeabed: opts?.authorizedDescendantSeabed === true,
        revalidating: ctx.pulseRevalidate === true,
        pulseNote: ctx.pulseNote ?? null,
      });
    } catch {
      // Never allow ephemeral telemetry failures to disrupt committed reads/writes
    }
  };

  const extractSafeLedgerKeysFromText = (text: string): string[] => {
    if (!text) return [];
    const scrubbed = stripPrivateAssetRefs(text);
    return extractDeterministicKeysFromText(scrubbed).filter(
      (k) => !containsPrivateAssetRef(k),
    );
  };

  const isPublicOrInternal = (sensitivity?: string | null): boolean =>
    sensitivity !== "confidential" && sensitivity !== "secret";

  const canExposeObjectKeyInRealm = (
    objRealmId: string,
    targetRealmId: string,
  ): boolean => {
    if (objRealmId === targetRealmId) return true;
    try {
      const org = ctx.db.getOrg(ctx.principal.orgId);
      if (!org) return false;
      if (org.policy === "open") return true;
      const realmsById = new Map(ctx.db.listRealms().map((r) => [r.id, r]));
      return getAncestorIds(realmsById, targetRealmId).includes(objRealmId);
    } catch {
      return false;
    }
  };

  const resolveObjectMetaSafe = (
    rawRef: string,
  ): { realmId: string; key: string } | null => {
    try {
      const trimmed = rawRef.trim();
      if (!trimmed) return null;
      const org = ctx.db.getOrg(ctx.principal.orgId);
      if (!org) return null;
      const realms = ctx.db.listRealms();
      const mounts = ctx.db.listMounts();
      const scope = resolveAccessScope({
        realms,
        mounts,
        viewerRealmId: ctx.principal.boundRealmId,
        orgPolicy: org.policy,
        includeDescendantSeabed: false,
      });
      if (trimmed.startsWith("obj_")) {
        const direct = ctx.db.getObject(trimmed);
        if (
          direct &&
          direct.orgId === org.id &&
          scope.readableLedgerIds.includes(direct.realmId)
        ) {
          return {
            realmId: direct.realmId,
            key: `${direct.kind}:${direct.name}`,
          };
        }
        return null;
      }
      const parsed = parseRefSyntax(trimmed);
      if (parsed.kind !== "object") return null;
      const vis = createVisibilityHelpers({
        db: ctx.db,
        realms,
        mounts,
        actor: ctx.principal.actor,
        viewerRealmId: ctx.principal.boundRealmId,
        scope,
      });
      const resolved = resolveUnifiedObjectRead({
        db: ctx.db,
        realms,
        orgId: org.id,
        parsed,
        scope,
        vis,
        verb: "show",
      });
      if (!resolved.object) return null;
      return {
        realmId: resolved.object.realmId,
        key: `${resolved.object.kind}:${resolved.object.name}`,
      };
    } catch {
      return null;
    }
  };

  const resolveEntryRealmIdSafe = (entryId: string): string | null => {
    try {
      const trimmed = entryId.trim();
      if (!trimmed) return null;
      const rec = ctx.db.getRecord(trimmed);
      if (rec && rec.orgId === ctx.principal.orgId) return rec.realmId;
      const sea = ctx.db.getSeabedEntry(trimmed);
      if (sea && sea.orgId === ctx.principal.orgId) return sea.realmId;
      return null;
    } catch {
      return null;
    }
  };

  /**
   * Collects safe, canonical pulse keys for a committed ledger entry (`write` / `addRule`):
   * - Linked `MindObject` rows emit canonical `<kind>:<name>` ONLY when `canExposeObjectKeyInRealm` passes
   *   (never raw `params.about`, never uncanonicalized alias text, never cross-realm object leaks).
   * - Persisted lightweight `resource_tags` are included ONLY when not backed by a non-exposable `thing`
   *   record or a realm-qualified `--about` targeting a non-exposable realm.
   * - Deterministic ticket/work keys are extracted from the non-confidential title as before.
   */
  const collectSafeEntryPulseKeys = (
    record: {
      id: string;
      realmId: string;
      title: string;
      thingId?: string | null;
    },
    rawAbout?: string[],
  ): Array<string | PulseKeyInput> => {
    const keys: Array<string | PulseKeyInput> = [];
    try {
      const orgId = ctx.principal.orgId;
      const landingRealmId = record.realmId;

      const linkedObjIds = ctx.db.listObjectIdsForEntry(record.id, orgId);
      if (linkedObjIds.length > 0) {
        const objects = ctx.db.getObjectsByIds(linkedObjIds);
        for (const obj of objects) {
          if (
            obj.orgId === orgId &&
            canExposeObjectKeyInRealm(obj.realmId, landingRealmId)
          ) {
            keys.push({
              key: `${obj.kind}:${obj.name}`,
              ownerRealmId: obj.realmId,
            });
          }
        }
      }

      const linkedTags = ctx.db.listResourceTagsForEntry(record.id, orgId);
      if (linkedTags.length > 0) {
        const blockedTags = new Set<string>();
        if (record.thingId) {
          const thingRec = ctx.db.getRecord(record.thingId);
          if (
            thingRec &&
            thingRec.orgId === orgId &&
            !canExposeObjectKeyInRealm(thingRec.realmId, landingRealmId) &&
            thingRec.externalRef?.trim()
          ) {
            const ext = thingRec.externalRef.trim().toLowerCase();
            blockedTags.add(ext);
            if (!ext.includes(":")) {
              blockedTags.add(`thing:${ext}`);
            }
          }
        }
        if (rawAbout && rawAbout.length > 0) {
          const org = ctx.db.getOrg(orgId);
          const realms = org ? ctx.db.listRealms() : [];
          const mounts = org ? ctx.db.listMounts() : [];
          const scope = org
            ? resolveAccessScope({
                realms,
                mounts,
                viewerRealmId: ctx.principal.boundRealmId,
                orgPolicy: org.policy,
                includeDescendantSeabed: false,
              })
            : null;
          for (const raw of rawAbout) {
            const parsed = parseRefSyntax(raw.trim());
            if (parsed.kind === "object" && parsed.realmRef && scope && org) {
              try {
                const scopedRealm = resolveVisibleRealm({
                  realms,
                  orgId: org.id,
                  ref: parsed.realmRef,
                  scope,
                });
                if (!canExposeObjectKeyInRealm(scopedRealm.id, landingRealmId)) {
                  if (parsed.objectKind && parsed.objectName) {
                    blockedTags.add(
                      `${parsed.objectKind.toLowerCase()}:${parsed.objectName.toLowerCase()}`,
                    );
                  }
                }
              } catch {
                // Ignore unresolvable scoped realm refs
              }
            }
          }
        }
        for (const tag of linkedTags) {
          if (
            !blockedTags.has(tag.toLowerCase()) &&
            !containsPrivateAssetRef(tag)
          ) {
            keys.push(tag);
          }
        }
      }
    } catch {
      // Telemetry lookup must never disrupt committed writes
    }

    if (sanitizeObservedActivity(record.title) !== null) {
      keys.push(...extractSafeLedgerKeysFromText(record.title));
    }
    return keys;
  };

  return {
    get mode() {
      return inner.mode;
    },
    get principal() {
      return inner.principal;
    },

    // `whoami` is a lightweight connection/identity probe (called by RemoteMindSurface.connect);
    // do not register passive domain presence on identity probes alone UNLESS the caller
    // explicitly declared session intent via `X-Meru-Pulse-Note` (`MERU_MIND_PULSE_NOTE`).
    async whoami() {
      const out = await inner.whoami();
      if (ctx.pulseNote) {
        safeObserve();
      }
      return out;
    },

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
        safeObserve({ realmId: out.brief.realm.id, updateCursor: true });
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
            action: { op: "inspect_object", target: objKey },
            keys: [{ key: objKey, ownerRealmId: out.card.object.realmId }],
            targetRef: objKey,
            updateCursor: true,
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
          const recordKeys =
            safe && sanitizeObservedActivity(entry.record.title) !== null
              ? extractSafeLedgerKeysFromText(entry.record.title)
              : [];
          safeObserve({
            realmId: entry.record.realmId,
            action: safe
              ? { op: "read_entry", title: entry.record.title }
              : { op: "read_entry" },
            keys: recordKeys.length > 0 ? recordKeys : undefined,
            targetRef: safe ? entry.record.id : undefined,
            opaqueTargetId: !safe ? entry.record.id : undefined,
            updateCursor: true,
          });
        } else if (entry.kind === "seabed") {
          const safe = isPublicOrInternal(entry.seabed.sensitivity);
          safeObserve({
            realmId: entry.seabed.realmId,
            action: safe
              ? { op: "read_raw", rawKind: entry.seabed.kind }
              : { op: "read_raw" },
            targetRef: safe ? entry.seabed.id : undefined,
            opaqueTargetId: !safe ? entry.seabed.id : undefined,
            updateCursor: true,
            authorizedDescendantSeabed: true,
          });
        } else if (entry.kind === "distillation") {
          safeObserve({
            realmId: entry.distillation.realmId,
            action: {
              op: "read_distillation",
              periodKey: entry.distillation.periodKey,
            },
            targetRef: entry.distillation.id,
            updateCursor: true,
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
          action: { op: "read_file", target: baseName },
          keys: [`file:${baseName}`],
          targetRef: `file:${baseName}`,
          updateCursor: true,
        });
        return out;
      }
      safeObserve();
      return out;
    },

    async search(params) {
      const out = await inner.search(params);
      const org = ctx.db.getOrg(ctx.principal.orgId);
      const isHuman = ctx.principal.actor.kind === "human";
      let targetRealmId: string | null = null;
      let targetRealmRef: string | null = null;
      let targetIsRoot = true;

      if (params.in?.trim()) {
        targetRealmRef = params.in.trim();
        if (org) {
          try {
            const realms = ctx.db.listRealms();
            const mounts = ctx.db.listMounts();
            const scope = resolveAccessScope({
              realms,
              mounts,
              viewerRealmId: ctx.principal.boundRealmId,
              orgPolicy: org.policy,
              includeDescendantSeabed: false,
            });
            const resolved = resolveVisibleRealm({
              realms,
              orgId: org.id,
              ref: targetRealmRef,
              scope,
            });
            targetRealmId = resolved.id;
            targetIsRoot = resolved.parentId === null;
          } catch {
            targetRealmId = null;
            targetIsRoot = true;
          }
        }
      } else {
        targetRealmId = ctx.principal.boundRealmId;
        const boundRealm = ctx.db.getRealm(ctx.principal.boundRealmId);
        targetIsRoot = boundRealm ? boundRealm.parentId === null : true;
      }

      // Privacy invariant: human search terms are NEVER published; tree-mode org-root agent
      // search terms are NEVER published org-wide.
      const suppressQuery =
        isHuman || (org?.policy === "tree" && targetIsRoot);
      const rawQuery = typeof params.query === "string" ? params.query : "";
      if (suppressQuery) {
        safeObserve({
          realmId: targetRealmId,
          realmRef: targetRealmId ? null : targetRealmRef,
          action: { op: "search" },
        });
      } else if (
        !isCredentialLikeText(rawQuery) &&
        containsPrivateAssetRef(rawQuery)
      ) {
        // Invariant P-3: suppress private seabed (`sea_*`) and drive (`file:*`) refs from
        // ledger-visible search detail, summary, and keys while keeping the generic search event.
        safeObserve({
          realmId: targetRealmId,
          realmRef: targetRealmId ? null : targetRealmRef,
          action: { op: "search" },
        });
      } else {
        const querySafe = sanitizeObservedActivity(params.query) !== null;
        const searchKeys = querySafe
          ? extractSafeLedgerKeysFromText(params.query)
          : [];
        safeObserve({
          realmId: targetRealmId,
          realmRef: targetRealmId ? null : targetRealmRef,
          action: { op: "search", query: params.query },
          keys: searchKeys.length > 0 ? searchKeys : undefined,
        });
      }
      return out;
    },

    async grep(params) {
      const out = await inner.grep(params);
      const org = ctx.db.getOrg(ctx.principal.orgId);
      const isHuman = ctx.principal.actor.kind === "human";
      let targetRealmId: string | null = null;
      let targetRealmRef: string | null = null;
      let targetIsRoot = true;

      if (params.in?.trim()) {
        targetRealmRef = params.in.trim();
        if (org) {
          try {
            const realms = ctx.db.listRealms();
            const mounts = ctx.db.listMounts();
            const scope = resolveAccessScope({
              realms,
              mounts,
              viewerRealmId: ctx.principal.boundRealmId,
              orgPolicy: org.policy,
              includeDescendantSeabed: false,
            });
            const resolved = resolveVisibleRealm({
              realms,
              orgId: org.id,
              ref: targetRealmRef,
              scope,
            });
            targetRealmId = resolved.id;
            targetIsRoot = resolved.parentId === null;
          } catch {
            targetRealmId = null;
            targetIsRoot = true;
          }
        }
      } else {
        targetRealmId = ctx.principal.boundRealmId;
        const boundRealm = ctx.db.getRealm(ctx.principal.boundRealmId);
        targetIsRoot = boundRealm ? boundRealm.parentId === null : true;
      }

      const suppressQuery =
        isHuman || (org?.policy === "tree" && targetIsRoot);
      const rawPattern = typeof params.pattern === "string" ? params.pattern : "";
      const canonicalSeabedKinds = new Set([
        "message",
        "artifact",
        "evidence",
        "signal",
      ]);
      const anySeabedHitInScan =
        grepResultHasSeabedMatch(out) ||
        out.items.some((item) => item.sourceType === "seabed") ||
        (out.countsByKind !== undefined &&
          Object.entries(out.countsByKind).some(
            ([k, count]) => count > 0 && canonicalSeabedKinds.has(k),
          ));
      // Fail-closed: suppress pattern/keys whenever ANY seabed entry matched across the
      // entire scan (even off-page) OR when a capped scan leaves seabed coverage unknown.
      const seabedUnsafe = anySeabedHitInScan || !out.scanComplete;
      if (
        suppressQuery ||
        seabedUnsafe ||
        (!isCredentialLikeText(rawPattern) && containsPrivateAssetRef(rawPattern))
      ) {
        safeObserve({
          realmId: targetRealmId,
          realmRef: targetRealmId ? null : targetRealmRef,
          action: { op: "search" },
        });
      } else {
        const patternSafe = sanitizeObservedActivity(rawPattern) !== null;
        const grepKeys = patternSafe
          ? extractSafeLedgerKeysFromText(rawPattern)
          : [];
        safeObserve({
          realmId: targetRealmId,
          realmRef: targetRealmId ? null : targetRealmRef,
          action: { op: "search", query: rawPattern },
          keys: grepKeys.length > 0 ? grepKeys : undefined,
        });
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
        ? collectSafeEntryPulseKeys(out.record, params.about)
        : [];
      safeObserve({
        realmId: out.record.realmId,
        action: safe
          ? {
              op: "write_entry",
              recordKind: out.record.kind,
              title: out.record.title,
            }
          : { op: "write_entry" },
        keys: writeKeys.length > 0 ? writeKeys : undefined,
        targetRef: safe ? out.record.id : undefined,
      });
      return out;
    },

    async rawAdd(params) {
      const out = await inner.rawAdd(params);
      const safe = isPublicOrInternal(out.sensitivity);
      safeObserve({
        realmId: out.realmId,
        action: safe
          ? { op: "add_raw", rawKind: out.kind }
          : { op: "add_raw" },
        targetRef: safe ? out.id : undefined,
      });
      return out;
    },

    async settle(params) {
      const out = await inner.settle(params);
      let aboutKey: PulseKeyInput | null = null;
      let sameRealmObjKey: string | null = null;
      if (params.about?.trim()) {
        const meta = resolveObjectMetaSafe(params.about);
        if (meta && canExposeObjectKeyInRealm(meta.realmId, out.realmId)) {
          aboutKey = { key: meta.key, ownerRealmId: meta.realmId };
          if (meta.realmId === out.realmId) {
            sameRealmObjKey = meta.key;
          }
        }
        // N2: Never fall back to raw params.about text extraction when no visible object resolves
      }
      safeObserve({
        realmId: out.realmId,
        action: sameRealmObjKey
          ? { op: "settle", layer: out.layer, target: sameRealmObjKey }
          : { op: "settle", layer: out.layer, periodKey: out.periodKey },
        keys: aboutKey ? [aboutKey] : undefined,
        targetRef: sameRealmObjKey ?? out.id,
      });
      return out;
    },

    async move(params) {
      const out = await inner.move(params);
      if (out.dryRun) {
        safeObserve();
        return out;
      }
      safeObserve({
        realmId: out.targetRealmId,
        action: { op: "move_entries", count: out.moved.length },
      });
      return out;
    },

    getEntryChain: (entryId) => inner.getEntryChain(entryId),

    addRule: (async (params: Parameters<MindSurface["addRule"]>[0]) => {
      const out = await inner.addRule(params);
      if ("preview" in out) {
        return out;
      }
      if (params.mode === "preview") {
        return out;
      }
      if (isInternalIdempotentReplay(out)) {
        safeObserve();
        return out;
      }
      const safe = isPublicOrInternal(out.sensitivity);
      const ruleKeys = safe
        ? collectSafeEntryPulseKeys(out, params.about)
        : [];
      safeObserve({
        realmId: out.realmId,
        action: safe
          ? { op: "add_rule", title: out.title }
          : { op: "add_rule" },
        keys: ruleKeys.length > 0 ? ruleKeys : undefined,
        targetRef: safe ? out.id : undefined,
      });
      return out;
    }) as MindSurface["addRule"],

    async approveRule(params) {
      const out = await inner.approveRule(params);
      if (params.mode === "preview" || out.preview) {
        return out;
      }
      if (out.replayed) {
        safeObserve();
        return out;
      }
      const safe = isPublicOrInternal(out.rule.sensitivity);
      const ruleKeys = safe ? collectSafeEntryPulseKeys(out.rule) : [];
      safeObserve({
        realmId: out.rule.realmId,
        action: safe
          ? { op: "add_rule", title: out.rule.title }
          : { op: "add_rule" },
        keys: ruleKeys.length > 0 ? ruleKeys : undefined,
        targetRef: safe ? out.rule.id : undefined,
      });
      return out;
    },

    rejectRule: (async (params: Parameters<MindSurface["rejectRule"]>[0]) => {
      const out = await inner.rejectRule(params);
      if ("preview" in out) {
        return out;
      }
      if (params.mode === "preview") {
        return out;
      }
      if (out.replayed) {
        safeObserve();
        return out;
      }
      const safe = isPublicOrInternal(out.closure.sensitivity);
      const closureKeys = safe ? collectSafeEntryPulseKeys(out.closure) : [];
      safeObserve({
        realmId: out.closure.realmId,
        action: safe
          ? { op: "write_entry", recordKind: "verdict", title: out.closure.title }
          : { op: "write_entry" },
        keys: closureKeys.length > 0 ? closureKeys : undefined,
        targetRef: safe ? out.closure.id : undefined,
      });
      return out;
    }) as MindSurface["rejectRule"],

    async redact(params) {
      let priorRecord: { orgId: string; title: string } | null = null;
      try {
        const rec = ctx.db.getRecord(params.entryId);
        if (rec) {
          priorRecord = { orgId: rec.orgId, title: rec.title };
        }
      } catch {
        // Ignore pre-redaction lookup errors; never touch pulseStore before inner.redact succeeds
      }
      const out = await inner.redact(params);
      try {
        const redactedTitles =
          priorRecord &&
          priorRecord.orgId === out.orgId &&
          typeof priorRecord.title === "string" &&
          priorRecord.title.trim()
            ? [priorRecord.title]
            : undefined;
        const knownStructuredRefs = new Set<string>();
        const realms = ctx.db.listRealms(out.orgId);
        const realmPathById = new Map<string, string>();
        for (const r of realms) {
          realmPathById.set(r.id, r.path);
          knownStructuredRefs.add(r.path.toLowerCase());
          knownStructuredRefs.add(r.id.toLowerCase());
        }
        const objs = ctx.db.listObjects({ orgId: out.orgId });
        const objById = new Map<string, (typeof objs)[number]>();
        for (const obj of objs) {
          objById.set(obj.id, obj);
          const canonical = `${obj.kind}:${obj.name}`.toLowerCase();
          knownStructuredRefs.add(canonical);
          knownStructuredRefs.add(obj.id.toLowerCase());
          const rPath = realmPathById.get(obj.realmId);
          if (rPath) {
            const prefix = rPath === "/" ? "" : rPath;
            knownStructuredRefs.add(`${prefix}/${canonical}`.toLowerCase());
          }
        }
        if (objs.length > 0) {
          const aliases = ctx.db.listObjectAliases(objs.map((o) => o.id));
          for (const al of aliases) {
            const owner = objById.get(al.objectId);
            if (!owner) continue;
            const aliasRef = `${owner.kind}:${al.alias}`.toLowerCase();
            knownStructuredRefs.add(aliasRef);
            const rPath = realmPathById.get(owner.realmId);
            if (rPath) {
              const prefix = rPath === "/" ? "" : rPath;
              knownStructuredRefs.add(`${prefix}/${aliasRef}`.toLowerCase());
            }
          }
        }
        ctx.pulseStore.purgeTargetRef(out.orgId, out.entryId, {
          redactedTitles,
          purgeSearchTrails: true,
          knownStructuredRefs,
        });
        for (const distId of out.retractedDistillationIds ?? []) {
          ctx.pulseStore.purgeTargetRef(out.orgId, distId);
        }
      } catch {
        // Never allow telemetry purge failures to disrupt committed redactions
      }
      return out;
    },
    createRealm: (params) => inner.createRealm(params),
    updateRealm: (params) => inner.updateRealm(params),
    mountRealm: (params) => inner.mountRealm(params),
    unmountRealm: (params) => inner.unmountRealm(params),
    archiveRealm: (params) => inner.archiveRealm(params),
    unarchiveRealm: (params) => inner.unarchiveRealm(params),
    setOrgPolicy: (params) => inner.setOrgPolicy(params),
    listTokens: (params) => inner.listTokens(params),
    createToken: (params) => inner.createToken(params),
    updateToken: (params) => inner.updateToken(params),
    revokeToken: (params) => inner.revokeToken(params),

    async createObject(params) {
      const out = await inner.createObject(params);
      const objKey = `${out.object.kind}:${out.object.name}`;
      safeObserve({
        realmId: out.object.realmId,
        action: {
          op: out.created ? "create_object" : "ensure_object",
          target: objKey,
        },
        keys: [{ key: objKey, ownerRealmId: out.object.realmId }],
        targetRef: objKey,
      });
      return out;
    },

    async moveObject(params) {
      const out = await inner.moveObject(params);
      const objKey = `${out.kind}:${out.name}`;
      safeObserve({
        realmId: out.realmId,
        action: { op: "move_object", target: objKey },
        keys: [{ key: objKey, ownerRealmId: out.realmId }],
        targetRef: objKey,
      });
      return out;
    },

    async deleteObject(params) {
      const preObj = resolveObjectMetaSafe(params.ref);
      const removed = await inner.deleteObject(params);
      if (removed && preObj) {
        safeObserve({
          realmId: preObj.realmId,
          action: { op: "delete_object", target: preObj.key },
          keys: [{ key: preObj.key, ownerRealmId: preObj.realmId }],
          targetRef: preObj.key,
        });
      }
      return removed;
    },

    async linkObject(params) {
      const out = await inner.linkObject(params);
      const entryRealmId = resolveEntryRealmIdSafe(out.entryId);
      if (entryRealmId) {
        const obj = out.objectId ? ctx.db.getObject(out.objectId) : null;
        const canExpose =
          obj !== null && canExposeObjectKeyInRealm(obj.realmId, entryRealmId);
        const objKey = canExpose ? `${obj.kind}:${obj.name}` : null;
        const sameRealmKey =
          canExpose && obj.realmId === entryRealmId ? objKey : null;
        safeObserve({
          realmId: entryRealmId,
          action: sameRealmKey
            ? { op: "link_object", target: sameRealmKey }
            : { op: "link_object" },
          keys:
            objKey && obj
              ? [{ key: objKey, ownerRealmId: obj.realmId }]
              : undefined,
          targetRef: sameRealmKey ?? undefined,
        });
      }
      return out;
    },

    async unlinkObject(params) {
      const removed = await inner.unlinkObject(params);
      if (removed) {
        const entryRealmId = resolveEntryRealmIdSafe(params.entryId);
        if (entryRealmId) {
          const objMeta = resolveObjectMetaSafe(params.objectRef);
          const canExpose =
            objMeta !== null &&
            canExposeObjectKeyInRealm(objMeta.realmId, entryRealmId);
          const objKey = canExpose ? objMeta.key : null;
          const sameRealmKey =
            canExpose && objMeta.realmId === entryRealmId ? objKey : null;
          safeObserve({
            realmId: entryRealmId,
            action: sameRealmKey
              ? { op: "unlink_object", target: sameRealmKey }
              : { op: "unlink_object" },
            keys:
              objKey && objMeta
                ? [{ key: objKey, ownerRealmId: objMeta.realmId }]
                : undefined,
            targetRef: sameRealmKey ?? undefined,
          });
        }
      }
      return removed;
    },

    async setObjectState(params) {
      const out = await inner.setObjectState(params);
      const objKey = `${out.object.kind}:${out.object.name}`;
      safeObserve({
        realmId: out.object.realmId,
        action: {
          op: "set_object_state",
          target: objKey,
          state: isObjectInactive(out.object) ? "inactive" : "active",
        },
        keys: [{ key: objKey, ownerRealmId: out.object.realmId }],
        targetRef: objKey,
      });
      return out;
    },

    async setObjectScope(params) {
      const out = await inner.setObjectScope(params);
      const objKey = `${out.object.kind}:${out.object.name}`;
      safeObserve({
        realmId: out.object.realmId,
        action: { op: "update_object_scope", target: objKey },
        keys: [{ key: objKey, ownerRealmId: out.object.realmId }],
        targetRef: objKey,
      });
      return out;
    },

    async updateObjectAliases(params) {
      const out = await inner.updateObjectAliases(params);
      const objKey = `${out.object.kind}:${out.object.name}`;
      safeObserve({
        realmId: out.object.realmId,
        action: { op: "update_object_aliases", target: objKey },
        keys: [{ key: objKey, ownerRealmId: out.object.realmId }],
        targetRef: objKey,
      });
      return out;
    },
    importBatch: (params) => inner.importBatch(params),
    verifyImport: (params) => inner.verifyImport(params),
    bindWork: (params) => inner.bindWork(params),
    unbindWork: (params) => inner.unbindWork(params),
    listWorkBindings: () => inner.listWorkBindings(),
    resolveWork: (params) => inner.resolveWork(params),
    listReadyWork: (params) => inner.listReadyWork(params),
    createUploadTicket: (params) => inner.createUploadTicket(params),
    getAttachmentDownloadTicket: (attachmentId, options) =>
      inner.getAttachmentDownloadTicket(attachmentId, options),
    close: () => inner.close(),
  };
}
