import crypto from "node:crypto";
import {
  computeDuplicateObjectKeys,
  formatCanonicalObjectRef,
} from "../engine/refs.js";
import { createVisibilityHelpers } from "../engine/visibility.js";
import { buildSnippetWithMeta } from "../format/snippet.js";
import { isRealmEffectivelyArchived, resolveAccessScope } from "../policy.js";
import type { DbPort } from "../ports.js";
import {
  MindError,
  type ActorActivityItem,
  type ActorActivityResult,
  type Principal,
} from "../types.js";
import type { MindPulseStore } from "./pulse.js";

const DEFAULT_ACTOR_ACTIVITY_LIMIT = 30;
const MAX_ACTOR_ACTIVITY_LIMIT = 50;
const MAX_ACTOR_ID_CHARS = 4096;
const MAX_CURSOR_CHARS = 512;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const VALID_ACTOR_ACTIVITY_KINDS = new Set([
  "all",
  "decision",
  "finding",
  "proposal",
  "claim",
  "rule",
  "raw",
]);

export type ActorActivityCanonicalKind =
  | "all"
  | "decision"
  | "finding"
  | "proposal"
  | "claim"
  | "rule"
  | "raw";

const CURSOR_HMAC_KEY = crypto.randomBytes(32);
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function normalizeActorKey(raw: string): string {
  return raw.trim().normalize("NFC").toLowerCase();
}

function computeActorCursorBinding(
  normalizedActorKey: string,
  kind: ActorActivityCanonicalKind,
  createdAt: string,
  id: string,
): string {
  return crypto
    .createHmac("sha256", CURSOR_HMAC_KEY)
    .update(`v2\0${normalizedActorKey}\0${kind}\0${createdAt}\0${id}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

function isValidIsoTimestamp(raw: string): boolean {
  if (!ISO_TIMESTAMP_RE.test(raw)) return false;
  const ms = Date.parse(raw);
  return Number.isFinite(ms);
}

export interface ActorActivityCursor {
  createdAt: string;
  id: string;
}

export function validateActorActivityActorParam(
  raw: string | null | undefined,
): string {
  if (
    typeof raw !== "string" ||
    raw.length > MAX_ACTOR_ID_CHARS ||
    CONTROL_CHARS_RE.test(raw)
  ) {
    throw new MindError(
      "INVALID_INPUT",
      'Query parameter "actor" must be a non-empty actor ID (max 4096 chars, no control characters).',
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new MindError(
      "INVALID_INPUT",
      'Query parameter "actor" must be a non-empty actor ID (max 4096 chars, no control characters).',
    );
  }
  return trimmed;
}

export function parseActorActivityKindParam(
  raw: string | null | undefined,
): ActorActivityCanonicalKind {
  if (raw === null || raw === undefined) {
    return "all";
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    throw new MindError(
      "INVALID_INPUT",
      'Query parameter "kind" must be one of: all, decision, finding, proposal, claim, rule, raw.',
    );
  }
  const normalized = raw.toLowerCase();
  if (!normalized || !VALID_ACTOR_ACTIVITY_KINDS.has(normalized)) {
    throw new MindError(
      "INVALID_INPUT",
      'Query parameter "kind" must be one of: all, decision, finding, proposal, claim, rule, raw.',
    );
  }
  return normalized as ActorActivityCanonicalKind;
}

export function parseActorActivityLimitParam(
  raw: string | null | undefined,
): number {
  if (raw === null || raw === undefined) {
    return DEFAULT_ACTOR_ACTIVITY_LIMIT;
  }
  if (CONTROL_CHARS_RE.test(raw) || !POSITIVE_INT_RE.test(raw)) {
    throw new MindError(
      "INVALID_INPUT",
      `Query parameter "limit" must be an integer between 1 and ${MAX_ACTOR_ACTIVITY_LIMIT}.`,
    );
  }
  const parsed = Number.parseInt(raw, 10);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < 1 ||
    parsed > MAX_ACTOR_ACTIVITY_LIMIT
  ) {
    throw new MindError(
      "INVALID_INPUT",
      `Query parameter "limit" must be an integer between 1 and ${MAX_ACTOR_ACTIVITY_LIMIT}.`,
    );
  }
  return parsed;
}

export function encodeActorActivityCursor(
  cursor: ActorActivityCursor,
  binding: { normalizedActorKey: string; kind: ActorActivityCanonicalKind },
): string {
  return Buffer.from(
    JSON.stringify({
      v: 2,
      b: computeActorCursorBinding(
        binding.normalizedActorKey,
        binding.kind,
        cursor.createdAt,
        cursor.id,
      ),
      c: cursor.createdAt,
      i: cursor.id,
    }),
    "utf8",
  ).toString("base64url");
}

export function parseActorActivityCursorParam(
  raw: string | null | undefined,
  expectedBinding: {
    normalizedActorKey: string;
    kind: ActorActivityCanonicalKind;
  },
): ActorActivityCursor | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (
    raw === "" ||
    raw.length > MAX_CURSOR_CHARS ||
    CONTROL_CHARS_RE.test(raw) ||
    !BASE64URL_RE.test(raw)
  ) {
    throw new MindError(
      "INVALID_INPUT",
      'Query parameter "cursor" is malformed.',
    );
  }
  try {
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as unknown;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      Object.keys(parsed).length !== 4 ||
      (parsed as { v?: unknown }).v !== 2 ||
      typeof (parsed as { b?: unknown }).b !== "string" ||
      typeof (parsed as { c?: unknown }).c !== "string" ||
      typeof (parsed as { i?: unknown }).i !== "string"
    ) {
      throw new Error("bad shape");
    }
    const bindingHash = (parsed as { b: string }).b;
    const createdAt = (parsed as { c: string }).c;
    const id = (parsed as { i: string }).i;
    if (
      !createdAt ||
      !id ||
      createdAt.length > 64 ||
      id.length > 160 ||
      CONTROL_CHARS_RE.test(createdAt) ||
      CONTROL_CHARS_RE.test(id) ||
      !isValidIsoTimestamp(createdAt)
    ) {
      throw new Error("bad bounds");
    }
    const expectedHash = computeActorCursorBinding(
      expectedBinding.normalizedActorKey,
      expectedBinding.kind,
      createdAt,
      id,
    );
    const actualBuf = Buffer.from(bindingHash, "utf8");
    const expectedBuf = Buffer.from(expectedHash, "utf8");
    if (
      actualBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(actualBuf, expectedBuf)
    ) {
      throw new Error("binding mismatch");
    }
    const canonical = Buffer.from(
      JSON.stringify({ v: 2, b: bindingHash, c: createdAt, i: id }),
      "utf8",
    ).toString("base64url");
    if (raw !== canonical) {
      throw new Error("non-canonical cursor");
    }
    return { createdAt, id };
  } catch {
    throw new MindError(
      "INVALID_INPUT",
      'Query parameter "cursor" is malformed or does not match the current actor/filter.',
    );
  }
}

/**
 * Read-only, zero-oracle durable activity history for an actor (human or agent).
 *
 * Security & visibility invariants:
 * 1. Every returned item is strictly readable by `principal` via `show <id>` (ledger vs seabed separated,
 *    `includeDescendantSeabed: false`, non-secret, non-redacted, non-retracted).
 * 2. Zero existence oracle: non-existent actors and actors with zero visible items/pulses (when not self)
 *    produce byte-identical responses (`displayName: null`, `kind: null`, `items: []`, `nextCursor: null`).
 * 3. Zero hidden counts: never emits `total`, hidden counts, or per-realm counts.
 * 4. Cursor is strictly derived from the last returned visible row, never from filtered-out rows.
 * 5. Realm paths pass `sanitizeRealmsForScope` (`vis.getSanitizedRealmPath`); `about` emits only visible
 *    canonical object refs owned in `scope.readableLedgerIds` (disambiguated via `formatCanonicalObjectRef`
 *    strictly against viewer-visible duplicate keys, never leaking hidden objects).
 * 6. Never writes to `pulseStore` or emits trail items.
 */
export function queryActorActivity(params: {
  db: DbPort;
  pulseStore: MindPulseStore;
  principal: Principal;
  actor: string | null | undefined;
  limit?: string | null | undefined;
  kind?: string | null | undefined;
  cursor?: string | null | undefined;
}): ActorActivityResult {
  const actorParam = validateActorActivityActorParam(params.actor);
  const normalizedActorParam = normalizeActorKey(actorParam);
  const limit = parseActorActivityLimitParam(params.limit);
  const kindFilter = parseActorActivityKindParam(params.kind);
  const initialCursor = parseActorActivityCursorParam(params.cursor, {
    normalizedActorKey: normalizedActorParam,
    kind: kindFilter,
  });

  const org = params.db.getOrg(params.principal.orgId);
  if (!org || params.db.isActorDisabled(org.id, actorParam)) {
    return {
      actor: { id: actorParam, displayName: null, kind: null },
      items: [],
      nextCursor: null,
    };
  }

  const realms = params.db.listRealms(org.id);
  const mounts = params.db.listMounts();
  const scope = resolveAccessScope({
    realms,
    mounts,
    viewerRealmId: params.principal.boundRealmId,
    orgPolicy: org.policy,
    includeDescendantSeabed: false,
  });
  const vis = createVisibilityHelpers({
    db: params.db,
    realms,
    mounts,
    actor: params.principal.actor,
    viewerRealmId: params.principal.boundRealmId,
    scope,
    includeDescendantSeabed: false,
  });

  const ledgerSet = new Set(scope.readableLedgerIds);
  const visibleObjects =
    scope.readableLedgerIds.length > 0
      ? params.db.listObjects({
          orgId: org.id,
          realmIds: scope.readableLedgerIds,
        })
      : [];
  const visibleDupKeys = computeDuplicateObjectKeys(visibleObjects);
  const archivedRealmIds = new Set(
    realms
      .filter((r) => isRealmEffectivelyArchived(realms, r.id))
      .map((r) => r.id),
  );

  const visibleItems: ActorActivityItem[] = [];
  let firstVisibleAuthorId: string | null = null;
  let firstVisibleAuthorKind: "human" | "agent" | null = null;

  let scanCursor: ActorActivityCursor | null = initialCursor;
  const batchSize = Math.min(120, Math.max(limit * 2, 40));

  while (visibleItems.length < limit + 1) {
    const candidates = params.db.listActorActivityCandidates({
      orgId: org.id,
      authorId: actorParam,
      ledgerRealmIds: scope.readableLedgerIds,
      seabedRealmIds: scope.readableSeabedIds,
      kind: kindFilter,
      cursor: scanCursor,
      limit: batchSize,
    });
    if (candidates.length === 0) break;

    const recordIds = candidates
      .filter((c) => c.sourceType === "record")
      .map((c) => c.id);
    const seabedIds = candidates
      .filter((c) => c.sourceType === "seabed")
      .map((c) => c.id);
    const recordsById = new Map(
      recordIds.length > 0
        ? params.db.getRecordsByIds(recordIds).map((r) => [r.id, r])
        : [],
    );
    const seabedById = new Map(
      seabedIds.length > 0
        ? params.db.getSeabedEntriesByIds(seabedIds).map((s) => [s.id, s])
        : [],
    );

    const refPool: string[] = [];
    for (const r of recordsById.values()) {
      for (const ref of r.refs) refPool.push(ref);
      if (r.supersedesId) refPool.push(r.supersedesId);
      if (r.supersedesIds) {
        for (const sid of r.supersedesIds) refPool.push(sid);
      }
      if (r.supersededById) refPool.push(r.supersededById);
    }
    if (refPool.length > 0) {
      vis.preloadRefs(refPool);
    }

    for (const cand of candidates) {
      if (visibleItems.length >= limit + 1) break;
      if (cand.sourceType === "record") {
        const rec = recordsById.get(cand.id);
        if (
          !rec ||
          rec.orgId !== org.id ||
          rec.redactedAt !== null ||
          rec.sensitivity === "secret" ||
          (rec.status !== "active" && rec.status !== "superseded") ||
          !vis.canSeeRecord(rec)
        ) {
          continue;
        }
        const clean = vis.sanitizeRecord(rec);
        const snippetMeta = buildSnippetWithMeta({
          title: clean.title,
          payload: clean.payload,
        });
        const linkedObjIds = params.db.listObjectIdsForEntry(clean.id, org.id);
        const about: string[] = [];
        if (linkedObjIds.length > 0) {
          const objs = params.db.getObjectsByIds(linkedObjIds);
          const seen = new Set<string>();
          for (const obj of objs) {
            if (obj.orgId !== org.id || !ledgerSet.has(obj.realmId)) continue;
            const ref = formatCanonicalObjectRef(
              obj,
              vis.getSanitizedRealmPath(obj.realmId),
              visibleDupKeys,
            );
            if (!seen.has(ref)) {
              seen.add(ref);
              about.push(ref);
            }
          }
        }
        if (firstVisibleAuthorId === null) {
          firstVisibleAuthorId = clean.authorId;
          if (clean.authorKind === "human" || clean.authorKind === "agent") {
            firstVisibleAuthorKind = clean.authorKind;
          }
        }
        visibleItems.push({
          sourceType: "record",
          id: clean.id,
          kind: clean.kind,
          ...(clean.extKind ? { extKind: clean.extKind } : {}),
          status: clean.status === "superseded" ? "superseded" : "active",
          title: clean.title,
          snippet: snippetMeta.snippet,
          realmPath: vis.getSanitizedRealmPath(clean.realmId),
          about,
          at: clean.createdAt,
          createdAt: clean.createdAt,
          occurredAt: clean.occurredAt,
          supersedesId: clean.supersedesId,
          supersededById: clean.supersededById,
          authorId: clean.authorId,
          ...(archivedRealmIds.has(clean.realmId) ? { realmArchived: true } : {}),
        });
      } else {
        const sea = seabedById.get(cand.id);
        if (
          !sea ||
          sea.orgId !== org.id ||
          sea.redactedAt !== null ||
          sea.sensitivity === "secret" ||
          !vis.canSeeSeabed(sea)
        ) {
          continue;
        }
        const clean = vis.sanitizeSeabed(sea);
        const snippetMeta = buildSnippetWithMeta({ text: clean.text });
        const linkedObjIds = params.db.listObjectIdsForEntry(clean.id, org.id);
        const about: string[] = [];
        if (linkedObjIds.length > 0) {
          const objs = params.db.getObjectsByIds(linkedObjIds);
          const seen = new Set<string>();
          for (const obj of objs) {
            if (obj.orgId !== org.id || !ledgerSet.has(obj.realmId)) continue;
            const ref = formatCanonicalObjectRef(
              obj,
              vis.getSanitizedRealmPath(obj.realmId),
              visibleDupKeys,
            );
            if (!seen.has(ref)) {
              seen.add(ref);
              about.push(ref);
            }
          }
        }
        if (firstVisibleAuthorId === null) {
          firstVisibleAuthorId = clean.authorId;
          if (clean.authorKind === "human" || clean.authorKind === "agent") {
            firstVisibleAuthorKind = clean.authorKind;
          }
        }
        visibleItems.push({
          sourceType: "seabed",
          id: clean.id,
          kind: clean.kind,
          status: "evidence",
          title: `${clean.kind}${clean.topicId ? ` (${clean.topicId})` : ""}`,
          snippet: snippetMeta.snippet,
          realmPath: vis.getSanitizedRealmPath(clean.realmId),
          about,
          at: clean.createdAt,
          createdAt: clean.createdAt,
          occurredAt: clean.occurredAt,
          authorId: clean.authorId,
          ...(archivedRealmIds.has(clean.realmId) ? { realmArchived: true } : {}),
        });
      }
    }

    if (candidates.length < batchSize) break;
    const lastCand = candidates[candidates.length - 1]!;
    scanCursor = { createdAt: lastCand.createdAt, id: lastCand.id };
  }

  const hasMore = visibleItems.length > limit;
  const pageItems = hasMore ? visibleItems.slice(0, limit) : visibleItems;
  const lastReturned =
    hasMore && pageItems.length > 0 ? pageItems[pageItems.length - 1]! : null;
  const nextCursor = lastReturned
    ? encodeActorActivityCursor(
        {
          createdAt: lastReturned.createdAt,
          id: lastReturned.id,
        },
        {
          normalizedActorKey: normalizedActorParam,
          kind: kindFilter,
        },
      )
    : null;

  const isSelf =
    normalizedActorParam === normalizeActorKey(params.principal.actor.id);
  const visiblePulses =
    pageItems.length > 0 || isSelf
      ? []
      : params.pulseStore
          .listVisible({ db: params.db, principal: params.principal })
          .filter((p) => normalizeActorKey(p.actorId) === normalizedActorParam);
  let hasAnyVisibleActivity = pageItems.length > 0;
  if (
    !hasAnyVisibleActivity &&
    !isSelf &&
    visiblePulses.length === 0 &&
    (kindFilter !== "all" || initialCursor !== null)
  ) {
    let probeCursor: ActorActivityCursor | null = null;
    const probeBatch = 40;
    while (!hasAnyVisibleActivity) {
      const probeCands = params.db.listActorActivityCandidates({
        orgId: org.id,
        authorId: actorParam,
        ledgerRealmIds: scope.readableLedgerIds,
        seabedRealmIds: scope.readableSeabedIds,
        kind: "all",
        cursor: probeCursor,
        limit: probeBatch,
      });
      if (probeCands.length === 0) break;
      const probeRecIds = probeCands
        .filter((c) => c.sourceType === "record")
        .map((c) => c.id);
      const probeSeaIds = probeCands
        .filter((c) => c.sourceType === "seabed")
        .map((c) => c.id);
      const probeRecs = new Map(
        probeRecIds.length > 0
          ? params.db.getRecordsByIds(probeRecIds).map((r) => [r.id, r])
          : [],
      );
      const probeSeas = new Map(
        probeSeaIds.length > 0
          ? params.db.getSeabedEntriesByIds(probeSeaIds).map((s) => [s.id, s])
          : [],
      );
      for (const cand of probeCands) {
        if (cand.sourceType === "record") {
          const rec = probeRecs.get(cand.id);
          if (
            rec &&
            rec.orgId === org.id &&
            rec.redactedAt === null &&
            rec.sensitivity !== "secret" &&
            (rec.status === "active" || rec.status === "superseded") &&
            vis.canSeeRecord(rec)
          ) {
            hasAnyVisibleActivity = true;
            if (firstVisibleAuthorId === null) {
              firstVisibleAuthorId = rec.authorId;
              if (rec.authorKind === "human" || rec.authorKind === "agent") {
                firstVisibleAuthorKind = rec.authorKind;
              }
            }
            break;
          }
        } else {
          const sea = probeSeas.get(cand.id);
          if (
            sea &&
            sea.orgId === org.id &&
            sea.redactedAt === null &&
            sea.sensitivity !== "secret" &&
            vis.canSeeSeabed(sea)
          ) {
            hasAnyVisibleActivity = true;
            if (firstVisibleAuthorId === null) {
              firstVisibleAuthorId = sea.authorId;
              if (sea.authorKind === "human" || sea.authorKind === "agent") {
                firstVisibleAuthorKind = sea.authorKind;
              }
            }
            break;
          }
        }
      }
      if (probeCands.length < probeBatch) break;
      const lastProbe = probeCands[probeCands.length - 1]!;
      probeCursor = { createdAt: lastProbe.createdAt, id: lastProbe.id };
    }
  }
  const canRevealMeta =
    hasAnyVisibleActivity || isSelf || visiblePulses.length > 0;

  if (!canRevealMeta) {
    return {
      actor: { id: actorParam, displayName: null, kind: null },
      items: [],
      nextCursor: null,
    };
  }

  const actorRow = params.db.getActor(org.id, actorParam);
  const pulseForMeta =
    visiblePulses.length > 0
      ? visiblePulses
      : params.pulseStore
          .listVisible({ db: params.db, principal: params.principal })
          .filter((p) => normalizeActorKey(p.actorId) === normalizedActorParam);
  const pulseDisplayName =
    pulseForMeta.find((p) => p.actorDisplayName)?.actorDisplayName ?? null;
  const pulseKind =
    pulseForMeta[0]?.actorKind === "human" ||
    pulseForMeta[0]?.actorKind === "agent"
      ? pulseForMeta[0].actorKind
      : null;

  const resolvedId =
    actorRow?.actorId ??
    (isSelf ? params.principal.actor.id : null) ??
    pulseForMeta[0]?.actorId ??
    firstVisibleAuthorId ??
    actorParam;
  const resolvedDisplayName =
    actorRow?.displayName ??
    (isSelf ? (params.principal.actor.displayName ?? null) : null) ??
    pulseDisplayName ??
    null;
  const resolvedKind: "human" | "agent" | null =
    isSelf &&
    (params.principal.actor.kind === "human" ||
      params.principal.actor.kind === "agent")
      ? params.principal.actor.kind
      : (pulseKind ?? firstVisibleAuthorKind ?? null);

  return {
    actor: {
      id: resolvedId,
      displayName: resolvedDisplayName,
      kind: resolvedKind,
    },
    items: pageItems,
    nextCursor,
  };
}
