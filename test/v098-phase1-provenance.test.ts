import { afterEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  computeOriginSessionHash,
  computeOriginSessionRowMac,
  createAuthToken,
  createMindEngine,
  decodeOriginSessionHeaderValue,
  encodeOriginSessionHeaderValue,
  isVerifiedStoredOriginSessionHash,
  LocalMindSurface,
  MERU_MIND_VERSION,
  OPAQUE_ORIGIN_SESSION_HASH_RE,
  ORIGIN_SESSION_ENV,
  ORIGIN_SESSION_HEADER,
  originSessionHmacMetaKey,
  PULSE_SNAPSHOT_VERSION,
  RemoteMindSurface,
  resolveAccessScope,
  resolvePrivateOriginSessionId,
  restoreWritablePermissions,
  startMindServer,
  STORED_ORIGIN_SESSION_HASH_PREFIX,
  VALID_PULSE_ACTION_OPS,
  validateRawOriginSessionInput,
  type MindEngine,
  type MindServerHandle,
  type Principal,
} from "../src/index.js";
import {
  formatCatMarkdown,
  formatGenericMarkdown,
  formatShowMarkdown,
} from "../src/format/markdown.js";
import { computePayloadHash } from "../src/engine/content-hash.js";
import { createMindMcpServer } from "../src/mcp.js";

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];

const EXPECTED_DESCENDANT_HINT_MD =
  "> Descendant seabed is excluded by default. Use `--include-descendant-seabed` to inspect additional permitted evidence.";

function makeTempDir(prefix: string): string {
  const baseTmp = (() => {
    try {
      return fs.realpathSync(os.tmpdir());
    } catch {
      return os.tmpdir();
    }
  })();
  const dir = fs.mkdtempSync(path.join(baseTmp, prefix));
  tempDirs.push(dir);
  return dir;
}

function walkFilesText(dir: string): Array<{ rel: string; content: string }> {
  const out: Array<{ rel: string; content: string }> = [];
  const walk = (cur: string, prefix: string) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        out.push({ rel, content: fs.readFileSync(full, "utf8") });
      }
    }
  };
  walk(dir, "");
  return out;
}

async function uploadAttachmentViaHttp(params: {
  srvUrl: string;
  token: string;
  filename: string;
  mime: string;
  content: Buffer;
}): Promise<{ uploadId: string; sha256: string }> {
  const sha256 = crypto.createHash("sha256").update(params.content).digest("hex");
  const ticketRes = await fetch(`${params.srvUrl}/v1/uploads`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      filename: params.filename,
      mime: params.mime,
      bytes: params.content.byteLength,
      sha256,
    }),
  });
  expect(ticketRes.status).toBe(200);
  const ticket = (await ticketRes.json()) as {
    uploadId: string;
    method: string;
    uploadUrl: string;
    headers: Record<string, string>;
  };
  const putRes = await fetch(ticket.uploadUrl, {
    method: ticket.method || "PUT",
    headers: ticket.headers,
    body: new Uint8Array(params.content),
  });
  expect(putRes.status).toBe(200);
  return { uploadId: ticket.uploadId, sha256 };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await s.close();
  }
  while (openEngines.length > 0) {
    const e = openEngines.pop()!;
    e.close();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    restoreWritablePermissions(d);
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("v0.9.8 — Phase 1 Provenance & Reference Lifecycle Verification", () => {
  it("1. P1-1 Citation lifecycle, hop-by-hop visibility matrix, suppression rules, and Object Card citedStatusAlerts", async () => {
    const homeDir = makeTempDir("meru-v098-p1-1-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = engine.ledger.createOrg({ name: "ProvOrg", policy: "tree" });
    const ops = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const opsChild = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: ops.id,
      slug: "child",
      name: "OpsChild",
    });
    const sibling = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "sibling",
      name: "Sibling",
    });
    const mountedRo = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "mounted-ro",
      name: "MountedRo",
    });
    const mountedAll = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "mounted-all",
      name: "MountedAll",
    });
    engine.ledger.mountRealm({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: mountedRo.id,
      scope: "ledger",
    });
    engine.ledger.mountRealm({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: mountedAll.id,
      scope: "all",
    });

    // Second organization for strict cross-org isolation
    const { org: otherOrg, rootRealm: otherRoot } = engine.ledger.createOrg({
      name: "OtherOrg",
      policy: "tree",
    });
    expect(otherOrg.id).not.toBe(org.id);
    const recOtherOrgOld = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: otherRoot.id,
      targetRealmId: otherRoot.id,
      kind: "decision",
      title: "OtherOrg old decision",
      payload: { body: "Cross-org old" },
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: otherRoot.id,
      targetRealmId: otherRoot.id,
      kind: "decision",
      title: "OtherOrg head decision",
      payload: { body: "Cross-org head" },
      supersedesIds: [recOtherOrgOld.id],
    });

    // Active record -> omitted from refStatuses
    const recActive = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Active baseline finding",
      payload: { body: "Still active" },
    });

    // Superseded record with visible active head
    const recSupOld = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Superseded v1 decision",
      payload: { body: "Old version" },
    });
    const recSupHead = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Superseded v2 head",
      payload: { body: "Active head" },
      supersedesIds: [recSupOld.id],
    });

    // Orphan superseded record (status = 'superseded', superseded_by_id = NULL)
    const recOrphan = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Orphan superseded decision",
      payload: { body: "No successor" },
    });
    engine.db.rawDb
      .prepare("UPDATE records SET status = 'superseded', superseded_by_id = NULL WHERE id = ?")
      .run(recOrphan.id);

    // Merged multi-predecessor supersede chain
    const recMergeA = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Merge branch A",
      payload: { body: "Predecessor A" },
    });
    const recMergeB = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Merge branch B",
      payload: { body: "Predecessor B" },
    });
    const recMergedHead = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Merged head decision",
      payload: { body: "Consolidates A and B" },
      supersedesIds: [recMergeA.id, recMergeB.id],
    });

    // CRITICAL P1: visible predecessor -> secret intermediate -> visible active successor
    // MUST stop at the secret intermediate and return currentHeadId: null!
    const recVisPred = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Visible predecessor before secret hop",
      payload: { body: "Visible v1" },
    });
    const recSecretMid = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Secret intermediate hop",
      payload: { body: "Secret v2" },
      sensitivity: "secret",
      supersedesIds: [recVisPred.id],
    });
    const recVisSucc = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Visible successor after secret hop",
      payload: { body: "Visible v3" },
      supersedesIds: [recSecretMid.id],
    });
    expect(recVisSucc.status).toBe("active");

    // Superseded -> retracted head (pure retracted status without redacted_at)
    const recSupToRetract = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Superseded pointing to retracted head",
      payload: { body: "Old" },
    });
    const recRetractedHead = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Pure retracted head",
      payload: { body: "Will be marked retracted" },
      supersedesIds: [recSupToRetract.id],
    });
    engine.db.rawDb
      .prepare("UPDATE records SET status = 'retracted', redacted_at = NULL WHERE id = ?")
      .run(recRetractedHead.id);

    // Redacted record (SQLite sets BOTH status='retracted' AND redacted_at; redacted MUST take precedence!)
    const recRedacted = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Record to redact",
      payload: { body: "Will be redacted" },
    });
    engine.ledger.redact({
      actor: human,
      entryId: recRedacted.id,
      reason: "test precedence",
    });
    const rawRedactedRow = engine.db.rawDb
      .prepare("SELECT status, redacted_at FROM records WHERE id = ?")
      .get(recRedacted.id) as { status: string; redacted_at: string | null };
    expect(rawRedactedRow.status).toBe("retracted");
    expect(rawRedactedRow.redacted_at).not.toBeNull();

    // Redacted seabed in /ops, /mounted-all (visible), and /mounted-ro (ledger-only -> invisible seabed!)
    const seaRedactedOps = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "evidence",
      text: "Raw ops log to redact",
    });
    engine.ledger.redact({ actor: human, entryId: seaRedactedOps.id, reason: "ops redact" });

    const seaRedactedMountedAll = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: mountedAll.id,
      targetRealmId: mountedAll.id,
      kind: "evidence",
      text: "Mounted-all seabed to redact",
    });
    engine.ledger.redact({
      actor: human,
      entryId: seaRedactedMountedAll.id,
      reason: "mounted-all redact",
    });

    const seaRedactedMountedRo = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: mountedRo.id,
      targetRealmId: mountedRo.id,
      kind: "evidence",
      text: "Mounted-ro seabed to redact",
    });
    engine.ledger.redact({
      actor: human,
      entryId: seaRedactedMountedRo.id,
      reason: "mounted-ro redact",
    });

    // Mounted-ro ledger record (superseded -> visible head via ledger mount)
    const recMountedRoOld = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: mountedRo.id,
      targetRealmId: mountedRo.id,
      kind: "decision",
      title: "Mounted-ro old decision",
      payload: { body: "Old mounted-ro" },
    });
    const recMountedRoHead = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: mountedRo.id,
      targetRealmId: mountedRo.id,
      kind: "decision",
      title: "Mounted-ro head decision",
      payload: { body: "Head mounted-ro" },
      supersedesIds: [recMountedRoOld.id],
    });

    // Invisible sibling superseded record
    const recSiblingOld = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: sibling.id,
      targetRealmId: sibling.id,
      kind: "decision",
      title: "Sibling old decision",
      payload: { body: "Sibling old" },
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: sibling.id,
      targetRealmId: sibling.id,
      kind: "decision",
      title: "Sibling head decision",
      payload: { body: "Sibling head" },
      supersedesIds: [recSiblingOld.id],
    });

    // Excluded confidential superseded record
    const recConfOld = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Confidential old decision",
      payload: { body: "Confidential old" },
      sensitivity: "confidential",
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Confidential head decision",
      payload: { body: "Confidential head" },
      sensitivity: "confidential",
      supersedesIds: [recConfOld.id],
    });

    // Master citing record with duplicate refs, dangling refs, cross-org, sibling, confidential, and all lifecycle cases
    const recMaster = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Master citation matrix record",
      payload: { body: "Cites every target class in deterministic order" },
    });
    const matrixRefs = [
      recActive.id,
      recSupOld.id,
      recSupOld.id, // duplicate -> deduped keeping first-seen order
      recOrphan.id,
      recMergeA.id,
      recMergeB.id,
      recVisPred.id,
      recSupToRetract.id,
      recRetractedHead.id,
      recRedacted.id,
      seaRedactedOps.id,
      recSupOld.id, // duplicate again
      seaRedactedMountedAll.id,
      seaRedactedMountedRo.id, // invisible via ledger-only mount
      recMountedRoOld.id, // visible via ledger-only mount
      recSiblingOld.id, // invisible sibling
      recOtherOrgOld.id, // cross-org
      recConfOld.id, // excluded when excludeSensitivities includes confidential
      "rec_dangling_nonexistent_0000", // dangling
    ];
    engine.db.rawDb
      .prepare("UPDATE records SET refs_json = ? WHERE id = ?")
      .run(JSON.stringify(matrixRefs), recMaster.id);

    const showMaster = await engine.sea.show({
      actor: human,
      viewerRealmId: ops.id,
      ref: recMaster.id,
      excludeSensitivities: ["confidential"],
    });
    expect(showMaster.refType).toBe("entry");
    if (showMaster.refType !== "entry" || showMaster.entry.kind !== "record") {
      throw new Error("Expected record entry");
    }

    expect(showMaster.entry.refStatuses).toEqual([
      {
        id: recSupOld.id,
        targetType: "record",
        status: "superseded",
        currentHeadId: recSupHead.id,
      },
      {
        id: recOrphan.id,
        targetType: "record",
        status: "superseded",
        currentHeadId: null,
        orphanSuperseded: true,
      },
      {
        id: recMergeA.id,
        targetType: "record",
        status: "superseded",
        currentHeadId: recMergedHead.id,
      },
      {
        id: recMergeB.id,
        targetType: "record",
        status: "superseded",
        currentHeadId: recMergedHead.id,
      },
      {
        id: recVisPred.id,
        targetType: "record",
        status: "superseded",
        currentHeadId: null, // MUST stop at secret intermediate, never leap to recVisSucc!
      },
      {
        id: recSupToRetract.id,
        targetType: "record",
        status: "superseded",
        currentHeadId: null, // head is retracted
      },
      {
        id: recRetractedHead.id,
        targetType: "record",
        status: "retracted",
        currentHeadId: null,
      },
      {
        id: recRedacted.id,
        targetType: "record",
        status: "redacted", // redacted_at takes precedence over status='retracted'
        currentHeadId: null,
      },
      {
        id: seaRedactedOps.id,
        targetType: "seabed",
        status: "redacted",
      },
      {
        id: seaRedactedMountedAll.id,
        targetType: "seabed",
        status: "redacted",
      },
      {
        id: recMountedRoOld.id,
        targetType: "record",
        status: "superseded",
        currentHeadId: recMountedRoHead.id,
      },
    ]);

    const masterMd = formatShowMarkdown(showMaster);
    expect(masterMd).toContain("### Citation Statuses");
    expect(masterMd).toContain(`current head: \`${recSupHead.id}\``);
    expect(masterMd).toContain("orphan superseded");
    expect(masterMd).not.toContain(recVisSucc.id);
    expect(masterMd).not.toContain(recSiblingOld.id);
    expect(masterMd).not.toContain(recOtherOrgOld.id);
    expect(masterMd).not.toContain(recConfOld.id);
    expect(masterMd).not.toContain(seaRedactedMountedRo.id);

    // Exact-ID secret record anchor -> suppresses BOTH refStatuses AND seabedScopeHint!
    const recSecretAnchor = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: opsChild.id,
      targetRealmId: opsChild.id,
      kind: "finding",
      title: "Secret anchor in child realm",
      payload: { body: "Secret anchor body" },
      sensitivity: "secret",
      refs: [recSupOld.id],
    });
    const showSecret = await engine.sea.show({
      actor: human,
      viewerRealmId: ops.id,
      ref: recSecretAnchor.id,
    });
    expect(showSecret.refType).toBe("entry");
    if (showSecret.refType !== "entry" || showSecret.entry.kind !== "record") {
      throw new Error("Expected secret record entry");
    }
    expect(showSecret.entry.refStatuses).toBeUndefined();
    expect(showSecret.entry.seabedScopeHint).toBeUndefined();

    // Continuation page (--chars 40 --cursor 40) -> suppresses refStatuses AND seabedScopeHint!
    const recLongChild = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: opsChild.id,
      targetRealmId: opsChild.id,
      kind: "finding",
      title: "Long child record for paging",
      payload: {
        body: "Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega.",
      },
      refs: [recSupOld.id],
    });
    const page1 = await engine.sea.show({
      actor: human,
      viewerRealmId: ops.id,
      ref: recLongChild.id,
      chars: 40,
    });
    expect(page1.refType).toBe("entry");
    if (page1.refType !== "entry" || page1.entry.kind !== "record") {
      throw new Error("Expected record entry page 1");
    }
    expect(page1.entry.refStatuses?.length).toBe(1);
    expect(page1.entry.seabedScopeHint).toBe("descendant_dive_available");

    const page2 = await engine.sea.show({
      actor: human,
      viewerRealmId: ops.id,
      ref: recLongChild.id,
      chars: 40,
      cursor: "40",
    });
    expect(page2.refType).toBe("entry");
    if (page2.refType !== "entry" || page2.entry.kind !== "record") {
      throw new Error("Expected record entry page 2");
    }
    expect(page2.entry.refStatuses).toBeUndefined();
    expect(page2.entry.seabedScopeHint).toBeUndefined();

    // Empty visible refs Markdown renders "No visible refs in scope" with zero hidden count/boolean
    const recHiddenOnly = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Record whose only ref is invisible",
      payload: { body: "No visible refs" },
    });
    engine.db.rawDb
      .prepare("UPDATE records SET refs_json = ? WHERE id = ?")
      .run(JSON.stringify([recSiblingOld.id]), recHiddenOnly.id);
    const showHiddenOnly = await engine.sea.show({
      actor: human,
      viewerRealmId: ops.id,
      ref: recHiddenOnly.id,
    });
    const catHiddenOnly = await engine.sea.cat({
      actor: human,
      viewerRealmId: ops.id,
      target: recHiddenOnly.id,
    });
    const showHiddenMd = formatShowMarkdown(showHiddenOnly);
    const catHiddenMd = formatCatMarkdown(catHiddenOnly);
    expect(showHiddenMd).toContain("- **Refs**: No visible refs in scope");
    expect(catHiddenMd).toContain("- **Refs**: No visible refs in scope");
    expect(showHiddenMd).not.toContain(recSiblingOld.id);
    expect(showHiddenMd).not.toMatch(/hidden|omitted/i);
    expect(catHiddenMd).not.toContain(recSiblingOld.id);
    expect(catHiddenMd).not.toMatch(/hidden|omitted/i);

    // Object Card citedStatusAlerts: emitted ONLY for activeDecisions / recentFindings / recentProposals,
    // does NOT alter counts, cardFreshness, or applicableGuidance, and renders "### Cited Status Alerts".
    const paymentsObj = engine.objects.createObject({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmRef: "/ops",
      kind: "service",
      name: "payments",
    });
    // Add an object-scoped rule so applicableGuidance is populated and verified unchanged
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "rule",
      title: "Payments idempotency key mandatory",
      payload: { body: "All payment mutations require an explicit idempotency key." },
      objectIds: [paymentsObj.id],
    });
    // Target record that starts active and is later superseded to verify zero drift in counts/cardFreshness/applicableGuidance
    const recCardTarget = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Card cited target v1",
      payload: { body: "Initially active" },
    });
    const decOnCard = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Payments settlement batch size",
      payload: { body: "Depends on recCardTarget" },
      objectIds: [paymentsObj.id],
      refs: [recCardTarget.id],
      occurredAt: "2026-12-10T10:00:00.000Z",
    });
    const propOnCard = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "proposal",
      title: "Payments retry queue proposal",
      payload: { body: "Depends on recCardTarget" },
      objectIds: [paymentsObj.id],
      refs: [recCardTarget.id],
      occurredAt: "2026-12-11T10:00:00.000Z",
    });
    // Old finding pushed outside recentFindings slice (slice cap = 10)
    const oldFindingOutsideSlice = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Old finding outside recentFindings slice",
      payload: { body: "Should NOT appear in citedStatusAlerts" },
      objectIds: [paymentsObj.id],
      refs: [recCardTarget.id],
      occurredAt: "2026-11-01T10:00:00.000Z",
    });
    // 10 newer findings (9 clean + 1 newest citing target) so oldFindingOutsideSlice is evicted
    for (let i = 1; i <= 9; i += 1) {
      await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: ops.id,
        targetRealmId: ops.id,
        kind: "finding",
        title: `Clean recent finding #${i}`,
        payload: { body: "No stale refs" },
        objectIds: [paymentsObj.id],
        occurredAt: `2026-12-12T0${i}:00:00.000Z`,
      });
    }
    const newestFindingOnCard = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Newest finding citing target",
      payload: { body: "In recentFindings slice" },
      objectIds: [paymentsObj.id],
      refs: [recCardTarget.id],
      occurredAt: "2026-12-12T10:00:00.000Z",
    });

    const cardBefore = await engine.sea.show({
      actor: human,
      viewerRealmId: ops.id,
      ref: "service:payments",
    });
    expect(cardBefore.refType).toBe("object");
    if (cardBefore.refType !== "object") throw new Error("Expected object card");
    expect(cardBefore.card.citedStatusAlerts).toBeUndefined();

    // Supersede recCardTarget -> now decOnCard, propOnCard, newestFindingOnCard have non-active citations
    const recCardTargetHead = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Card cited target v2",
      payload: { body: "Supersedes v1" },
      supersedesIds: [recCardTarget.id],
    });

    const cardAfter = await engine.sea.show({
      actor: human,
      viewerRealmId: ops.id,
      ref: "service:payments",
    });
    expect(cardAfter.refType).toBe("object");
    if (cardAfter.refType !== "object") throw new Error("Expected object card");

    // counts, cardFreshness, and applicableGuidance MUST remain untouched
    expect(cardAfter.card.counts).toEqual(cardBefore.card.counts);
    expect(cardAfter.card.cardFreshness).toEqual(cardBefore.card.cardFreshness);
    expect(cardAfter.applicableGuidance).toEqual(cardBefore.applicableGuidance);

    const emittedPrimaryIds = new Set([
      ...cardAfter.card.activeDecisions.items.map((e) => e.id),
      ...cardAfter.card.recentFindings.items.map((e) => e.id),
      ...cardAfter.card.recentProposals.items.map((e) => e.id),
    ]);
    expect(emittedPrimaryIds.has(oldFindingOutsideSlice.id)).toBe(false);

    const alerts = cardAfter.card.citedStatusAlerts ?? {};
    for (const citingId of Object.keys(alerts)) {
      expect(emittedPrimaryIds.has(citingId)).toBe(true);
    }
    expect(alerts[decOnCard.id]).toEqual([
      {
        id: recCardTarget.id,
        targetType: "record",
        status: "superseded",
        currentHeadId: recCardTargetHead.id,
      },
    ]);
    expect(alerts[propOnCard.id]).toEqual([
      {
        id: recCardTarget.id,
        targetType: "record",
        status: "superseded",
        currentHeadId: recCardTargetHead.id,
      },
    ]);
    expect(alerts[newestFindingOnCard.id]).toEqual([
      {
        id: recCardTarget.id,
        targetType: "record",
        status: "superseded",
        currentHeadId: recCardTargetHead.id,
      },
    ]);
    expect(alerts[oldFindingOutsideSlice.id]).toBeUndefined();

    const cardAfterMd = formatShowMarkdown(cardAfter);
    expect(cardAfterMd).toContain("### Cited Status Alerts");
    expect(cardAfterMd).toContain(decOnCard.id);
    expect(cardAfterMd).toContain(recCardTargetHead.id);
    expect(cardAfterMd).not.toContain(oldFindingOutsideSlice.id);
  });

  it("2. P1-2 Reverse reference lookup (show sea_x), cap 20, suppression, redacted seabed, and guarded json_each edge cases", async () => {
    const homeDir = makeTempDir("meru-v098-p1-2-rev-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = engine.ledger.createOrg({ name: "RevOrg", policy: "tree" });
    const ops = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const sibling = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "sibling",
      name: "Sibling",
    });
    const hiddenParent = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "secret-parent",
      name: "SecretParent",
    });
    const mountedLeaf = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: hiddenParent.id,
      slug: "mounted-leaf",
      name: "MountedLeaf",
    });
    engine.ledger.mountRealm({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: mountedLeaf.id,
      scope: "ledger",
    });

    const { org: otherOrg, rootRealm: otherRoot } = engine.ledger.createOrg({
      name: "OtherRevOrg",
      policy: "tree",
    });
    expect(otherOrg.id).not.toBe(org.id);

    const seaTarget = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "evidence",
      text: "Canonical benchmark trace exceeding thirty characters for continuation pagination verification in test 2.",
    });

    const recActiveOps = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Active ops finding citing seaTarget",
      payload: { body: "Active ops" },
      refs: [seaTarget.id],
    });
    const recSupOps = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Superseded ops decision citing seaTarget",
      payload: { body: "Superseded ops" },
      refs: [seaTarget.id],
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Replacement decision not citing seaTarget",
      payload: { body: "Head" },
      supersedesIds: [recSupOps.id],
    });
    const recSecretOps = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Secret citing record",
      payload: { body: "Secret" },
      sensitivity: "secret",
      refs: [seaTarget.id],
    });
    const recConfOps = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Confidential citing record",
      payload: { body: "Confidential" },
      sensitivity: "confidential",
      refs: [seaTarget.id],
    });
    // Record in mountedLeaf whose parent (/secret-parent) is NOT visible to /ops -> path must be sanitized!
    const recMountedLeaf = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: mountedLeaf.id,
      targetRealmId: mountedLeaf.id,
      kind: "finding",
      title: "Mounted leaf citing record",
      payload: { body: "Mounted leaf" },
    });
    engine.db.rawDb
      .prepare("UPDATE records SET refs_json = ? WHERE id = ?")
      .run(JSON.stringify([seaTarget.id]), recMountedLeaf.id);

    // Invisible sibling citing record
    const recSibling = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: sibling.id,
      targetRealmId: sibling.id,
      kind: "finding",
      title: "Sibling citing record",
      payload: { body: "Sibling" },
    });
    engine.db.rawDb
      .prepare("UPDATE records SET refs_json = ? WHERE id = ?")
      .run(JSON.stringify([seaTarget.id]), recSibling.id);

    // Cross-org citing record
    const recCrossOrg = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: otherRoot.id,
      targetRealmId: otherRoot.id,
      kind: "finding",
      title: "Cross-org citing record",
      payload: { body: "Cross-org" },
    });
    engine.db.rawDb
      .prepare("UPDATE records SET refs_json = ? WHERE id = ?")
      .run(JSON.stringify([seaTarget.id]), recCrossOrg.id);

    // Default (no --history, excluding confidential): ONLY visible active non-secret/non-confidential records
    const showDefault = await engine.sea.show({
      actor: human,
      viewerRealmId: ops.id,
      ref: seaTarget.id,
      excludeSensitivities: ["confidential"],
    });
    expect(showDefault.refType).toBe("entry");
    if (showDefault.refType !== "entry" || showDefault.entry.kind !== "seabed") {
      throw new Error("Expected seabed entry");
    }
    expect(showDefault.entry.referencedByTotal).toBe(2);
    const defaultIds = showDefault.entry.referencedBy!.map((r) => r.id);
    expect(new Set(defaultIds)).toEqual(new Set([recActiveOps.id, recMountedLeaf.id]));
    expect(defaultIds).not.toContain(recSupOps.id);
    expect(defaultIds).not.toContain(recSecretOps.id);
    expect(defaultIds).not.toContain(recConfOps.id);
    expect(defaultIds).not.toContain(recSibling.id);
    expect(defaultIds).not.toContain(recCrossOrg.id);
    // Mounted leaf realmPath MUST NOT leak invisible ancestor "/secret-parent"
    const mountedRefItem = showDefault.entry.referencedBy!.find((r) => r.id === recMountedLeaf.id)!;
    expect(mountedRefItem.realmPath).not.toContain("secret-parent");

    // With --history (and confidential included): expands to active + superseded visible records
    const showHist = await engine.sea.show({
      actor: human,
      viewerRealmId: ops.id,
      ref: seaTarget.id,
      history: true,
    });
    if (showHist.refType !== "entry" || showHist.entry.kind !== "seabed") {
      throw new Error("Expected seabed entry");
    }
    expect(showHist.entry.referencedByTotal).toBe(4);
    expect(new Set(showHist.entry.referencedBy!.map((r) => r.id))).toEqual(
      new Set([recActiveOps.id, recSupOps.id, recConfOps.id, recMountedLeaf.id]),
    );

    // Continuation page suppresses referencedBy and referencedByTotal
    const showCont = await engine.sea.show({
      actor: human,
      viewerRealmId: ops.id,
      ref: seaTarget.id,
      chars: 30,
      cursor: "30",
    });
    if (showCont.refType !== "entry" || showCont.entry.kind !== "seabed") {
      throw new Error("Expected seabed entry");
    }
    expect(showCont.entry.referencedBy).toBeUndefined();
    expect(showCont.entry.referencedByTotal).toBeUndefined();

    // Exact-ID secret seabed anchor suppresses referencedBy and referencedByTotal
    const seaSecretAnchor = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "message",
      text: "Secret seabed anchor",
      sensitivity: "secret",
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Active record citing secret seabed",
      payload: { body: "Cites secret seabed" },
      refs: [seaSecretAnchor.id],
    });
    const showSecretSea = await engine.sea.show({
      actor: human,
      viewerRealmId: ops.id,
      ref: seaSecretAnchor.id,
    });
    if (showSecretSea.refType !== "entry" || showSecretSea.entry.kind !== "seabed") {
      throw new Error("Expected secret seabed entry");
    }
    expect(showSecretSea.entry.referencedBy).toBeUndefined();
    expect(showSecretSea.entry.referencedByTotal).toBeUndefined();

    // Redacted seaTarget STILL surfaces live visible citing records so operators can inspect dependents!
    engine.ledger.redact({
      actor: human,
      entryId: seaTarget.id,
      reason: "redact target seabed",
    });
    const showRedactedSea = await engine.sea.show({
      actor: human,
      viewerRealmId: ops.id,
      ref: seaTarget.id,
      excludeSensitivities: ["confidential"],
    });
    if (showRedactedSea.refType !== "entry" || showRedactedSea.entry.kind !== "seabed") {
      throw new Error("Expected redacted seabed entry");
    }
    expect(showRedactedSea.entry.seabed.redactedAt).not.toBeNull();
    expect(showRedactedSea.entry.referencedByTotal).toBe(2);
    expect(new Set(showRedactedSea.entry.referencedBy!.map((r) => r.id))).toEqual(
      new Set([recActiveOps.id, recMountedLeaf.id]),
    );

    // Cap 20 + exact referencedByTotal with 25 active citing records
    const seaCap = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "evidence",
      text: "Seabed cited by 25 active records",
    });
    for (let i = 1; i <= 25; i += 1) {
      await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: ops.id,
        targetRealmId: ops.id,
        kind: "finding",
        title: `Citing record #${String(i).padStart(2, "0")}`,
        payload: { body: `Cites seaCap #${i}` },
        refs: [seaCap.id],
      });
    }
    const showCap = await engine.sea.show({
      actor: human,
      viewerRealmId: ops.id,
      ref: seaCap.id,
    });
    if (showCap.refType !== "entry" || showCap.entry.kind !== "seabed") {
      throw new Error("Expected seaCap seabed entry");
    }
    expect(showCap.entry.referencedBy).toHaveLength(20);
    expect(showCap.entry.referencedByTotal).toBe(25);
    expect(formatShowMarkdown(showCap)).toContain("(showing 20 of 25)");
    expect(formatCatMarkdown(showCap.entry)).toContain("(showing 20 of 25)");

    // SQLite findRecordsReferencingEntry guarded json_each edge cases
    const makeEdgeRec = async (title: string, rawRefsJson: string) => {
      const r = await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: ops.id,
        targetRealmId: ops.id,
        kind: "finding",
        title,
        payload: { body: title },
      });
      engine.db.rawDb
        .prepare("UPDATE records SET refs_json = ? WHERE id = ?")
        .run(rawRefsJson, r.id);
      return r;
    };

    const recPrefix1 = await makeEdgeRec("prefix-1", JSON.stringify(["sea_1"]));
    const recPrefix10 = await makeEdgeRec("prefix-10", JSON.stringify(["sea_10"]));
    const recUpperCase = await makeEdgeRec("upper-case", JSON.stringify(["SEA_1"]));
    const recWildcardExact = await makeEdgeRec("wildcard-exact", JSON.stringify(["sea_a_b"]));
    const recWildcardOther = await makeEdgeRec("wildcard-other", JSON.stringify(["sea_axb"]));
    const escapedTarget = 'sea_"quoted"\\slash';
    const recEscaped = await makeEdgeRec("escaped-json", JSON.stringify([escapedTarget]));
    const recDup = await makeEdgeRec("duplicate-refs", JSON.stringify(["sea_dup", "sea_dup", "sea_dup"]));
    await makeEdgeRec("malformed-invalid-json", "{bad");
    await makeEdgeRec("malformed-scalar", "123");
    await makeEdgeRec("malformed-object", '{"a":1}');
    const recMixedArray = await makeEdgeRec("mixed-array", '[123, true, null, "sea_mixed"]');

    const findIds = (targetId: string) =>
      engine.db
        .findRecordsReferencingEntry({
          orgId: org.id,
          targetId,
          ledgerRealmIds: [ops.id],
          includeSuperseded: false,
          excludeSensitivities: ["secret"],
        })
        .map((r) => r.id);

    expect(findIds("sea_1")).toEqual([recPrefix1.id]);
    expect(findIds("sea_10")).toEqual([recPrefix10.id]);
    expect(findIds("SEA_1")).toEqual([recUpperCase.id]);
    expect(findIds("sea_a_b")).toEqual([recWildcardExact.id]);
    expect(findIds("sea_axb")).toEqual([recWildcardOther.id]);
    expect(findIds(escapedTarget)).toEqual([recEscaped.id]);
    expect(findIds("sea_dup")).toEqual([recDup.id]); // returned ONCE despite 3 duplicate refs
    expect(findIds("sea_mixed")).toEqual([recMixedArray.id]);
    expect(
      engine.db.findRecordsReferencingEntry({
        orgId: org.id,
        targetId: "sea_1",
        ledgerRealmIds: [],
        includeSuperseded: true,
        excludeSensitivities: [],
      }),
    ).toEqual([]);
  });

  it("3. P1-2 redact() caller-scoped visible citing-record echo, zero leak, distillation cascade, and direct omit", async () => {
    const homeDir = makeTempDir("meru-v098-p1-2-redact-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = engine.ledger.createOrg({ name: "RedactOrg", policy: "tree" });
    const ops = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
    });
    const sibling = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "sibling",
      name: "Sibling",
    });

    const seaS = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "evidence",
      text: "Sensitive seabed entry sea_s to redact",
    });
    const recVisActive = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Visible active finding citing sea_s",
      payload: { body: "Active citing sea_s" },
      refs: [seaS.id],
    });
    const recVisSup = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Visible superseded decision citing sea_s",
      payload: { body: "Superseded citing sea_s" },
      refs: [seaS.id],
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "decision",
      title: "Successor not citing sea_s",
      payload: { body: "Head" },
      supersedesIds: [recVisSup.id],
    });

    const siblingCanaryTitle = "INVISIBLE_SIBLING_CITING_CANARY_7744";
    const recInvisibleSibling = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: sibling.id,
      targetRealmId: sibling.id,
      kind: "finding",
      title: siblingCanaryTitle,
      payload: { body: "Sibling citing sea_s" },
    });
    engine.db.rawDb
      .prepare("UPDATE records SET refs_json = ? WHERE id = ?")
      .run(JSON.stringify([seaS.id]), recInvisibleSibling.id);

    const dist = await engine.sea.settle({
      actor: human,
      viewerRealmId: ops.id,
      layer: "card_realm",
      periodKey: "2026-12-15",
      narrativeMd: "Distillation summarizing sea_s",
      sourceIds: [seaS.id],
    });

    const opsPrincipal: Principal = {
      tokenId: null,
      orgId: org.id,
      actor: human,
      boundRealmId: ops.id,
      boundSource: "test-local",
      authKind: "local",
      writeScope: "subtree",
    };
    const opsSurface = new LocalMindSurface({
      engine,
      principal: opsPrincipal,
      ownsEngine: false,
    });

    const redactRes = await opsSurface.redact({
      entryId: seaS.id,
      reason: "remove sensitive raw log",
    });

    // Returns ONLY visible active + superseded citing records (NOT invisible sibling!)
    expect(redactRes.referencingRecords).toBeDefined();
    expect(new Set(redactRes.referencingRecords!.map((r) => r.id))).toEqual(
      new Set([recVisActive.id, recVisSup.id]),
    );
    expect(redactRes.retractedDistillationIds).toContain(dist.id);

    const redactJson = JSON.stringify(redactRes);
    const redactMd = formatGenericMarkdown("Redacted", redactRes);
    expect(redactJson).not.toContain(recInvisibleSibling.id);
    expect(redactJson).not.toContain(siblingCanaryTitle);
    expect(redactJson).not.toMatch(/hidden|omitted|invisible/i);
    expect(redactMd).not.toContain(recInvisibleSibling.id);
    expect(redactMd).not.toContain(siblingCanaryTitle);
    expect(redactMd).toContain(
      "Visible records citing this entry (inspect manually for any copied/transcribed material; citations do not establish transcription):",
    );

    // Direct engine.ledger.redact(...) WITHOUT trusted visibility context MUST omit referencingRecords
    const seaDirect = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "evidence",
      text: "Direct redact target",
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: ops.id,
      targetRealmId: ops.id,
      kind: "finding",
      title: "Record citing seaDirect",
      payload: { body: "Cites seaDirect" },
      refs: [seaDirect.id],
    });
    const directRes = engine.ledger.redact({
      actor: human,
      entryId: seaDirect.id,
      reason: "direct call without trusted visibility context",
    });
    expect(directRes.referencingRecords).toBeUndefined();
    await opsSurface.close();
  });

  it("4. P1-3 Atomic private session provenance, lazy HMAC, privacy separation, idempotency matrix, canary sweep, and MCP parity", async () => {
    const CANARY_SESSION = "canary-private-session-998877";
    const BODY_SPOOF_CANARY = "body-spoof-canary";

    // 4a. Validation before lossy normalization & fail-closed env resolution
    for (const invalid of [
      "default",
      "DEFAULT",
      "~derived:demo",
      "derived:demo",
      "codex",
      "claude",
      "antigravity",
      "abc\ndef",
      "abc\uD800",
      "x".repeat(257),
      "",
      "   ",
      null,
      undefined,
      123,
    ]) {
      expect(validateRawOriginSessionInput(invalid)).toBeNull();
    }
    // B2 zero-coercion invariant: leading/trailing whitespace and BOM are rejected (never silently trimmed)
    expect(validateRawOriginSessionInput(`  ${CANARY_SESSION}  `)).toBeNull();
    expect(validateRawOriginSessionInput(`\uFEFF${CANARY_SESSION}`)).toBeNull();
    expect(validateRawOriginSessionInput(CANARY_SESSION)).toBe(CANARY_SESSION);

    // Strict isolation: resolvePrivateOriginSessionId reads ONLY MERU_MIND_ORIGIN_SESSION_ID
    // and NEVER silently harvests public MindPulse harness vars (CODEX_THREAD_ID, CLAUDE_SESSION_ID, etc.)!
    expect(
      resolvePrivateOriginSessionId({
        [ORIGIN_SESSION_ENV]: "default",
        CODEX_THREAD_ID: "ambient-codex-thread-12345",
      }),
    ).toBeNull();
    expect(
      resolvePrivateOriginSessionId({
        CODEX_THREAD_ID: "ambient-codex-thread-12345",
        CLAUDE_SESSION_ID: "ambient-claude-12345",
        ANTIGRAVITY_CONVERSATION_ID: "ambient-agy-12345",
        OPENCODE_SESSION_ID: "ambient-opencode-12345",
        MERU_MIND_SESSION_ID: "ambient-pulse-12345",
      }),
    ).toBeNull();
    expect(
      resolvePrivateOriginSessionId({
        [ORIGIN_SESSION_ENV]: "explicit-private-origin-session-12345",
        CODEX_THREAD_ID: "ambient-codex-thread-12345",
      }),
    ).toBe("explicit-private-origin-session-12345");

    // 4b. Lazy HMAC key side-effect freedom + cross-org distinct hashes + legacy idempotency + redaction clear
    const unitHome = makeTempDir("meru-v098-p1-3-unit-");
    const engine = await createMindEngine({ homeDir: unitHome, enableVector: false });
    openEngines.push(engine);

    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org: org1, rootRealm: root1 } = engine.ledger.createOrg({ name: "HmacOrg1", policy: "tree" });
    const { org: org2, rootRealm: root2 } = engine.ledger.createOrg({ name: "HmacOrg2", policy: "tree" });
    const hmacKey1Name = originSessionHmacMetaKey(org1.id);

    // Reads must NEVER create an HMAC key
    await engine.sea.show({ actor: human, viewerRealmId: root1.id, ref: "/" });
    engine.sea.ls({ actor: human, viewerRealmId: root1.id });
    await engine.sea.search({ actor: human, viewerRealmId: root1.id, query: "anything" });
    expect(engine.db.getMeta(hmacKey1Name)).toBeNull();

    // Rejected writes (strict-about NOT_FOUND, invalid ref, invalid origin session) must NEVER create an HMAC key
    const strictSurface = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: org1.id,
        actor: human,
        boundRealmId: root1.id,
        boundSource: "test",
        authKind: "local",
        writeScope: "subtree",
        strictAbout: true,
      },
      ownsEngine: false,
    });
    await expect(
      strictSurface.write({
        in: "/",
        kind: "finding",
        title: "Strict about reject",
        body: "Unknown object",
        about: ["service:missing-object"],
        strictAbout: true,
        originSessionId: CANARY_SESSION,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(engine.db.getMeta(hmacKey1Name)).toBeNull();

    await expect(
      engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: root1.id,
        targetRealmId: root1.id,
        kind: "finding",
        title: "Invalid supersede reject",
        payload: { body: "Bad ref" },
        supersedesIds: ["rec_nonexistent_bad_ref"],
        originSessionId: CANARY_SESSION,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(engine.db.getMeta(hmacKey1Name)).toBeNull();

    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root1.id,
      targetRealmId: root1.id,
      kind: "finding",
      title: "Invalid origin session ignored",
      payload: { body: "Fallback tag ignored" },
      originSessionId: "default",
    });
    expect(engine.db.getMeta(hmacKey1Name)).toBeNull();
    await strictSurface.close();

    // First committed provenance-bearing insert creates 64-hex HMAC key and stores sh_<32hex> in SQLite
    const recOrg1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root1.id,
      targetRealmId: root1.id,
      kind: "finding",
      title: "First provenance write in org1",
      payload: { body: "Committed with private session" },
      originSessionId: CANARY_SESSION,
    });
    const org1HmacKey = engine.db.getMeta(hmacKey1Name);
    expect(org1HmacKey).toMatch(/^[0-9a-f]{64}$/);
    expect(recOrg1.originSessionId).toBeNull();
    expect(recOrg1.originSessionHash).toMatch(OPAQUE_ORIGIN_SESSION_HASH_RE);
    const rawRecCol = engine.db.rawDb
      .prepare("SELECT origin_session_id FROM records WHERE id = ?")
      .get(recOrg1.id) as { origin_session_id: string | null };
    expect(rawRecCol.origin_session_id).toBe(
      `${STORED_ORIGIN_SESSION_HASH_PREFIX}${recOrg1.originSessionHash}:${computeOriginSessionRowMac(org1HmacKey!, recOrg1.id, recOrg1.originSessionHash!)}`,
    );
    expect(
      isVerifiedStoredOriginSessionHash(
        rawRecCol.origin_session_id,
        recOrg1.id,
        org1HmacKey!,
      ),
    ).toBe(true);
    expect(rawRecCol.origin_session_id).not.toContain(CANARY_SESSION);

    // Different org produces a DIFFERENT sh_<32hex> hash for the exact same raw session string
    const recOrg2 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root2.id,
      targetRealmId: root2.id,
      kind: "finding",
      title: "First provenance write in org2",
      payload: { body: "Same raw session in org2" },
      originSessionId: CANARY_SESSION,
    });
    expect(recOrg2.originSessionHash).toMatch(OPAQUE_ORIGIN_SESSION_HASH_RE);
    expect(recOrg2.originSessionHash).not.toBe(recOrg1.originSessionHash);

    // Human attribution Markdown: "written by human:" while JSON confirmedByHuman stays boolean
    const agent = { id: "agent-worker", kind: "agent" as const, role: "member" as const };
    const recAgentAttr = await engine.ledger.appendRecord({
      actor: agent,
      viewerRealmId: root1.id,
      targetRealmId: root1.id,
      kind: "finding",
      title: "Agent written finding",
      payload: { body: "Authored by agent" },
      originSessionId: CANARY_SESSION,
    });
    expect(recOrg1.confirmedByHuman).toBe(true);
    expect(recAgentAttr.confirmedByHuman).toBe(false);
    const showHuman = await engine.sea.show({ actor: human, viewerRealmId: root1.id, ref: recOrg1.id });
    const showAgent = await engine.sea.show({ actor: human, viewerRealmId: root1.id, ref: recAgentAttr.id });
    if (showHuman.refType !== "entry" || showHuman.entry.kind !== "record") throw new Error("expected record");
    if (showAgent.refType !== "entry" || showAgent.entry.kind !== "record") throw new Error("expected record");
    expect(formatShowMarkdown(showHuman)).toContain("written by human: true");
    expect(formatCatMarkdown(showHuman.entry)).toContain("written by human: true");
    expect(formatShowMarkdown(showAgent)).toContain("written by human: false");
    expect(formatCatMarkdown(showAgent.entry)).toContain("written by human: false");
    expect(formatShowMarkdown(showHuman)).toContain(`session: \`${recOrg1.originSessionHash}\``);

    // Idempotency across Session A -> Session B (appendRecord & captureSeabed: omitted / null / explicit occurredAt)
    for (const [label, occurredAt] of [
      ["omitted", undefined],
      ["explicit-null", null],
      ["explicit-iso", "2026-12-15T10:00:00.000Z"],
    ] as const) {
      const rKey = `idem-rec-${label}`;
      const rA = await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: root1.id,
        targetRealmId: root1.id,
        kind: "finding",
        title: `Idem rec ${label}`,
        payload: { body: `Body ${label}` },
        ...(occurredAt !== undefined ? { occurredAt } : {}),
        idempotencyKey: rKey,
        originSessionId: "session-alpha-111",
      });
      const rB = await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: root1.id,
        targetRealmId: root1.id,
        kind: "finding",
        title: `Idem rec ${label}`,
        payload: { body: `Body ${label}` },
        ...(occurredAt !== undefined ? { occurredAt } : {}),
        idempotencyKey: rKey,
        originSessionId: "session-beta-222",
      });
      expect(rB.id).toBe(rA.id);
      expect(rB.originSessionId).toBeNull();
      expect(rB.originSessionHash).toBe(rA.originSessionHash);

      const sKey = `idem-sea-${label}`;
      const sA = await engine.ledger.captureSeabed({
        actor: human,
        viewerRealmId: root1.id,
        targetRealmId: root1.id,
        kind: "message",
        text: `Idem sea ${label}`,
        ...(occurredAt !== undefined ? { occurredAt } : {}),
        idempotencyKey: sKey,
        originSessionId: "session-alpha-111",
      });
      const sB = await engine.ledger.captureSeabed({
        actor: human,
        viewerRealmId: root1.id,
        targetRealmId: root1.id,
        kind: "message",
        text: `Idem sea ${label}`,
        ...(occurredAt !== undefined ? { occurredAt } : {}),
        idempotencyKey: sKey,
        originSessionId: "session-beta-222",
      });
      expect(sB.id).toBe(sA.id);
      expect(sB.originSessionId).toBeNull();
      expect(sB.originSessionHash).toBe(sA.originSessionHash);
    }

    // Legacy pre-v0.9.8 non-null raw originSessionId replay compatibility (record & seabed)
    const legacyRecKey = "legacy-pre-v098-rec";
    const legacyRec = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root1.id,
      targetRealmId: root1.id,
      kind: "finding",
      title: "Legacy pre-v098 record",
      payload: { body: "Legacy payload" },
      occurredAt: "2026-12-01T00:00:00.000Z",
      idempotencyKey: legacyRecKey,
    });
    const legacyRecHash = computePayloadHash({
      targetTable: "records",
      targetRealmId: root1.id,
      thingId: null,
      kind: "finding",
      extKind: null,
      title: "Legacy pre-v098 record",
      payload: { body: "Legacy payload" },
      refs: [],
      supersedesId: null,
      occurredAt: "2026-12-01T00:00:00.000Z",
      originSessionId: "legacy-raw-sess",
      sensitivity: "internal",
    });
    engine.db.rawDb
      .prepare("UPDATE records SET origin_session_id = 'legacy-raw-sess' WHERE id = ?")
      .run(legacyRec.id);
    engine.db.rawDb
      .prepare("UPDATE idempotency_keys SET payload_hash = ? WHERE org_id = ? AND key = ?")
      .run(legacyRecHash, org1.id, legacyRecKey);

    const replayedLegacyRec = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root1.id,
      targetRealmId: root1.id,
      kind: "finding",
      title: "Legacy pre-v098 record",
      payload: { body: "Legacy payload" },
      occurredAt: "2026-12-01T00:00:00.000Z",
      idempotencyKey: legacyRecKey,
      originSessionId: "new-v098-session",
    });
    expect(replayedLegacyRec.id).toBe(legacyRec.id);
    expect(replayedLegacyRec.originSessionId).toBeNull();
    expect(replayedLegacyRec.originSessionHash).toBe(
      computeOriginSessionHash(org1HmacKey!, "legacy-raw-sess"),
    );
    expect(JSON.stringify(replayedLegacyRec)).not.toContain("legacy-raw-sess");

    // Legacy seabed replay compatibility
    const legacySeaKey = "legacy-pre-v098-sea";
    const legacySea = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: root1.id,
      targetRealmId: root1.id,
      kind: "message",
      text: "Legacy pre-v098 seabed",
      occurredAt: "2026-12-01T00:00:00.000Z",
      idempotencyKey: legacySeaKey,
    });
    const legacySeaHash = computePayloadHash({
      targetTable: "seabed_entries",
      targetRealmId: root1.id,
      kind: "message",
      topicId: null,
      text: "Legacy pre-v098 seabed",
      blobSha256: null,
      sourceRef: null,
      metadata: {},
      occurredAt: "2026-12-01T00:00:00.000Z",
      originSessionId: "legacy-raw-sess",
      sensitivity: "internal",
    });
    engine.db.rawDb
      .prepare("UPDATE seabed_entries SET origin_session_id = 'legacy-raw-sess' WHERE id = ?")
      .run(legacySea.id);
    engine.db.rawDb
      .prepare("UPDATE idempotency_keys SET payload_hash = ? WHERE org_id = ? AND key = ?")
      .run(legacySeaHash, org1.id, legacySeaKey);

    const replayedLegacySea = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: root1.id,
      targetRealmId: root1.id,
      kind: "message",
      text: "Legacy pre-v098 seabed",
      occurredAt: "2026-12-01T00:00:00.000Z",
      idempotencyKey: legacySeaKey,
      originSessionId: "new-v098-session",
    });
    expect(replayedLegacySea.id).toBe(legacySea.id);
    expect(replayedLegacySea.originSessionId).toBeNull();
    expect(replayedLegacySea.originSessionHash).toBe(
      computeOriginSessionHash(org1HmacKey!, "legacy-raw-sess"),
    );

    // Redaction atomically sets origin_session_id = NULL on BOTH records and seabed_entries,
    // and legacy replay after redaction fails closed (IDEMPOTENCY_MISMATCH) while tombstone omits originSessionHash!
    engine.ledger.redact({ actor: human, entryId: legacyRec.id, reason: "clear rec provenance" });
    engine.ledger.redact({ actor: human, entryId: legacySea.id, reason: "clear sea provenance" });
    const recAfterRedactCol = engine.db.rawDb
      .prepare("SELECT origin_session_id FROM records WHERE id = ?")
      .get(legacyRec.id) as { origin_session_id: string | null };
    const seaAfterRedactCol = engine.db.rawDb
      .prepare("SELECT origin_session_id FROM seabed_entries WHERE id = ?")
      .get(legacySea.id) as { origin_session_id: string | null };
    expect(recAfterRedactCol.origin_session_id).toBeNull();
    expect(seaAfterRedactCol.origin_session_id).toBeNull();

    await expect(
      engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: root1.id,
        targetRealmId: root1.id,
        kind: "finding",
        title: "Legacy pre-v098 record",
        payload: { body: "Legacy payload" },
        occurredAt: "2026-12-01T00:00:00.000Z",
        idempotencyKey: legacyRecKey,
        originSessionId: "new-v098-session",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_MISMATCH" });

    // Pre-v0.9.8 redacted tombstone with stale origin_session_id STILL fails closed & omits originSessionHash
    engine.db.rawDb
      .prepare("UPDATE records SET origin_session_id = 'legacy-raw-sess' WHERE id = ?")
      .run(legacyRec.id);
    await expect(
      engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: root1.id,
        targetRealmId: root1.id,
        kind: "finding",
        title: "Legacy pre-v098 record",
        payload: { body: "Legacy payload" },
        occurredAt: "2026-12-01T00:00:00.000Z",
        idempotencyKey: legacyRecKey,
        originSessionId: "new-v098-session",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_MISMATCH" });
    const showStaleTombstone = await engine.sea.show({
      actor: human,
      viewerRealmId: root1.id,
      ref: legacyRec.id,
    });
    if (showStaleTombstone.refType !== "entry" || showStaleTombstone.entry.kind !== "record") {
      throw new Error("Expected redacted record tombstone");
    }
    expect(showStaleTombstone.entry.record.originSessionId).toBeNull();
    expect(showStaleTombstone.entry.record.originSessionHash).toBeUndefined();
    expect(JSON.stringify(showStaleTombstone)).not.toContain("legacy-raw-sess");

    // 4c. SliceExporter canary + HMAC key absence check
    const sliceDir = makeTempDir("meru-v098-slice-");
    await engine.slice.exportSlice({
      actor: human,
      viewerRealmId: root1.id,
      outDir: sliceDir,
    });
    const sliceFiles = walkFilesText(sliceDir);
    expect(sliceFiles.length).toBeGreaterThan(0);
    for (const f of sliceFiles) {
      expect(f.content).not.toContain(CANARY_SESSION);
      expect(f.content).not.toContain("origin_session_hmac_key");
      expect(f.content).not.toContain(org1HmacKey!);
    }

    // 4d. Live HTTP server + MindPulse privacy separation + body spoof rejection + attachment idempotency + full canary sweep + stdio vs HTTP MCP parity
    const srvHome = makeTempDir("meru-v098-p1-3-srv-");
    const seedEng = await createMindEngine({ homeDir: srvHome, enableVector: false });
    const { org: srvOrg, rootRealm: srvRoot } = seedEng.ledger.createOrg({
      name: "SrvProvOrg",
      policy: "tree",
    });
    const writerTok = createAuthToken({
      db: seedEng.db,
      orgId: srvOrg.id,
      actorId: "alice",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: srvRoot.id,
      writeScope: "self",
      createdBy: "alice",
      label: "writer",
    });
    const peerTok = createAuthToken({
      db: seedEng.db,
      orgId: srvOrg.id,
      actorId: "bob",
      actorKind: "human",
      actorRole: "member",
      boundRealmId: srvRoot.id,
      writeScope: "self",
      createdBy: "alice",
      label: "peer",
    });
    seedEng.close();

    // Local CLI JSON & Markdown canary sweep BEFORE starting server (no writer lock conflict)
    const cliEnv = {
      ...process.env,
      MERU_MIND_VIEWER_REALM_ID: srvRoot.id,
      [ORIGIN_SESSION_ENV]: CANARY_SESSION,
    };
    const cliWriteJson = spawnSync(
      "node",
      [
        "dist/cli.js",
        "write",
        "--in",
        "/",
        "--kind",
        "finding",
        "--title",
        "CLI canary write",
        "--body",
        "CLI body",
        "--json",
        "--home",
        srvHome,
      ],
      { encoding: "utf8", env: cliEnv },
    );
    expect(cliWriteJson.status).toBe(0);
    expect(cliWriteJson.stdout).not.toContain(CANARY_SESSION);
    const cliWritten = JSON.parse(cliWriteJson.stdout) as {
      id: string;
      originSessionId: string | null;
      originSessionHash?: string;
    };
    expect(cliWritten.originSessionId).toBeNull();
    expect(cliWritten.originSessionHash).toMatch(OPAQUE_ORIGIN_SESSION_HASH_RE);

    const cliRawJson = spawnSync(
      "node",
      [
        "dist/cli.js",
        "raw",
        "add",
        "--in",
        "/",
        "--kind",
        "message",
        "--text",
        "CLI canary raw note",
        "--json",
        "--home",
        srvHome,
      ],
      { encoding: "utf8", env: cliEnv },
    );
    expect(cliRawJson.status).toBe(0);
    expect(cliRawJson.stdout).not.toContain(CANARY_SESSION);

    for (const args of [
      ["show", cliWritten.id, "--json", "--home", srvHome],
      ["show", cliWritten.id, "--home", srvHome],
      ["ls", "/", "--json", "--home", srvHome],
      ["ls", "/", "--home", srvHome],
      ["search", "CLI canary", "--json", "--home", srvHome],
      ["search", "CLI canary", "--home", srvHome],
    ]) {
      const r = spawnSync("node", ["dist/cli.js", ...args], { encoding: "utf8", env: cliEnv });
      expect(r.status).toBe(0);
      expect(r.stdout).not.toContain(CANARY_SESSION);
    }

    // Stdio MCP canary sweep & parity write (before starting HTTP server)
    const stdioMcp = await createMindMcpServer({
      homeDir: srvHome,
      viewerRealmId: srvRoot.id,
      actorId: "alice",
      originSessionId: CANARY_SESSION,
    });
    const [stdioClientTransport, stdioServerTransport] = InMemoryTransport.createLinkedPair();
    await stdioMcp.server.connect(stdioServerTransport);
    const stdioClient = new Client({ name: "v098-stdio-prov", version: "1.0.0" });
    await stdioClient.connect(stdioClientTransport);

    const parityTimestamp = "2026-12-15T12:00:00.000Z";
    const stdioWriteRes = await stdioClient.callTool({
      name: "mind_write",
      arguments: {
        in: "/",
        kind: "finding",
        title: "Alpha beacon telemetry",
        body: "Deterministic stdio write payload",
        occurred_at: parityTimestamp,
      },
    });
    const stdioWriteText = (stdioWriteRes.content as Array<{ text?: string }>)[0]?.text ?? "";
    expect(stdioWriteText).not.toContain(CANARY_SESSION);
    const stdioWriteJson = JSON.parse(stdioWriteText) as Record<string, unknown>;
    expect(stdioWriteJson.originSessionId).toBeNull();
    expect(stdioWriteJson.originSessionHash).toMatch(OPAQUE_ORIGIN_SESSION_HASH_RE);
    expect(stdioWriteJson.realmPath).toBe("/");

    for (const [name, args] of [
      ["mind_show", { ref: String(stdioWriteJson.id) }],
      ["mind_ls", { ref: "/" }],
      ["mind_search", { query: "beacon" }],
    ] as const) {
      const r = await stdioClient.callTool({ name, arguments: args });
      const txt = (r.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(txt).not.toContain(CANARY_SESSION);
    }
    await stdioClient.close();
    await stdioMcp.server.close();
    await stdioMcp.engine.close();

    // Start live HTTP server
    const srv = await startMindServer({
      homeDir: srvHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);

    // Write via REST with public X-Meru-Session-Id AND private X-Meru-Origin-Session-Id
    const restWriteRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${writerTok.token}`,
        "Content-Type": "application/json",
        "X-Meru-Session-Id": "public-pulse-tag",
        [ORIGIN_SESSION_HEADER]: CANARY_SESSION,
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "REST privacy separation finding",
        body: "Written with both public pulse tag and private origin session header",
      }),
    });
    expect(restWriteRes.status).toBe(200);
    const restWriteBody = await restWriteRes.text();
    expect(restWriteBody).not.toContain(CANARY_SESSION);
    const restWriteJson = JSON.parse(restWriteBody) as {
      record: { id: string; originSessionId: string | null; originSessionHash?: string };
    };
    expect(restWriteJson.record.originSessionId).toBeNull();
    expect(restWriteJson.record.originSessionHash).toMatch(OPAQUE_ORIGIN_SESSION_HASH_RE);
    expect(restWriteJson.record.originSessionHash).toBe(stdioWriteJson.originSessionHash);

    // Peer calls GET /v1/show?ref=/ -> activePeers shows "public-pulse-tag" and NEVER contains CANARY_SESSION!
    const peerShowRootRes = await fetch(`${srv.url}/v1/show?ref=%2F`, {
      headers: {
        Authorization: `Bearer ${peerTok.token}`,
        "X-Meru-Session-Id": "observer-peer-tag",
      },
    });
    expect(peerShowRootRes.status).toBe(200);
    const peerShowRootText = await peerShowRootRes.text();
    expect(peerShowRootText).toContain("public-pulse-tag");
    expect(peerShowRootText).not.toContain(CANARY_SESSION);
    const peerShowRootJson = JSON.parse(peerShowRootText) as {
      activePeers?: Array<{ sessionId: string; sessionTag?: string | null }>;
    };
    expect(
      peerShowRootJson.activePeers?.some(
        (p) => p.sessionTag === "public-pulse-tag" || p.sessionId.includes("public-pulse-tag"),
      ),
    ).toBe(true);

    // Untrusted JSON body { originSessionId: "body-spoof-canary" } on POST /v1/write & POST /v1/raw is ignored completely!
    const spoofWriteRes = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${writerTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "Body spoof write",
        body: "Should ignore body originSessionId",
        originSessionId: BODY_SPOOF_CANARY,
      }),
    });
    expect(spoofWriteRes.status).toBe(200);
    const spoofWriteText = await spoofWriteRes.text();
    expect(spoofWriteText).not.toContain(BODY_SPOOF_CANARY);
    const spoofWriteJson = JSON.parse(spoofWriteText) as {
      record: { originSessionId: string | null; originSessionHash?: string };
    };
    expect(spoofWriteJson.record.originSessionId).toBeNull();
    expect(spoofWriteJson.record.originSessionHash).toBeUndefined();

    const spoofRawRes = await fetch(`${srv.url}/v1/raw`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${writerTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "message",
        text: "Body spoof raw",
        originSessionId: BODY_SPOOF_CANARY,
      }),
    });
    expect(spoofRawRes.status).toBe(200);
    const spoofRawText = await spoofRawRes.text();
    expect(spoofRawText).not.toContain(BODY_SPOOF_CANARY);
    const spoofRawJson = JSON.parse(spoofRawText) as {
      originSessionId: string | null;
      originSessionHash?: string;
    };
    expect(spoofRawJson.originSessionId).toBeNull();
    expect(spoofRawJson.originSessionHash).toBeUndefined();

    // Idempotency with attachments across Session A -> Session B (both write & rawAdd via RemoteMindSurface)
    const upRec = await uploadAttachmentViaHttp({
      srvUrl: srv.url,
      token: writerTok.token,
      filename: "proof.txt",
      mime: "text/plain",
      content: Buffer.from("attachment-proof-record"),
    });
    const upSea = await uploadAttachmentViaHttp({
      srvUrl: srv.url,
      token: writerTok.token,
      filename: "raw-proof.txt",
      mime: "text/plain",
      content: Buffer.from("attachment-proof-seabed"),
    });
    const remoteSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: writerTok.token,
      originSessionId: "attach-session-a",
    });
    const attRecA = await remoteSurf.write({
      in: "/",
      kind: "finding",
      title: "Attachment idempotency record",
      body: "With attachment",
      idempotencyKey: "idem-attach-rec-1",
      attachments: [{ uploadId: upRec.uploadId, caption: "proof file" }],
      originSessionId: "attach-session-a",
    });
    const attRecB = await remoteSurf.write({
      in: "/",
      kind: "finding",
      title: "Attachment idempotency record",
      body: "With attachment",
      idempotencyKey: "idem-attach-rec-1",
      attachments: [{ uploadId: upRec.uploadId, caption: "proof file" }],
      originSessionId: "attach-session-b",
    });
    expect(attRecB.record.id).toBe(attRecA.record.id);
    expect(attRecB.record.originSessionHash).toBe(attRecA.record.originSessionHash);

    const attSeaA = await remoteSurf.rawAdd({
      in: "/",
      kind: "message",
      text: "Attachment idempotency seabed",
      idempotencyKey: "idem-attach-sea-1",
      attachments: [{ uploadId: upSea.uploadId, caption: "raw proof file" }],
      originSessionId: "attach-session-a",
    });
    const attSeaB = await remoteSurf.rawAdd({
      in: "/",
      kind: "message",
      text: "Attachment idempotency seabed",
      idempotencyKey: "idem-attach-sea-1",
      attachments: [{ uploadId: upSea.uploadId, caption: "raw proof file" }],
      originSessionId: "attach-session-b",
    });
    expect(attSeaB.id).toBe(attSeaA.id);
    expect(attSeaB.originSessionHash).toBe(attSeaA.originSessionHash);

    // REST read/history/context/pulse canary sweep
    for (const urlPath of [
      `/v1/show?ref=${encodeURIComponent(restWriteJson.record.id)}&history=1`,
      `/v1/show?ref=%2F`,
      `/v1/ls?ref=%2F`,
      `/v1/search?query=privacy`,
      `/v1/changes?since=0`,
      `/v1/pulse`,
    ]) {
      const resp = await fetch(`${srv.url}${urlPath}`, {
        headers: { Authorization: `Bearer ${writerTok.token}` },
      });
      expect(resp.status).toBe(200);
      expect(await resp.text()).not.toContain(CANARY_SESSION);
    }

    // HTTP MCP (/mcp) canary sweep + stdio vs HTTP MCP mind_write parity
    const httpMcpClient = new Client({ name: "v098-http-prov", version: "1.0.0" });
    const httpMcpTransport = new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${writerTok.token}`,
          [ORIGIN_SESSION_HEADER]: CANARY_SESSION,
        },
      },
    });
    await httpMcpClient.connect(httpMcpTransport);

    const httpWriteRes = await httpMcpClient.callTool({
      name: "mind_write",
      arguments: {
        in: "/",
        kind: "finding",
        title: "Omega lantern telemetry",
        body: "Deterministic http write payload",
        occurred_at: parityTimestamp,
      },
    });
    const httpWriteText = (httpWriteRes.content as Array<{ text?: string }>)[0]?.text ?? "";
    expect(httpWriteText).not.toContain(CANARY_SESSION);
    const httpWriteJson = JSON.parse(httpWriteText) as Record<string, unknown>;

    // Compare projected fields & keys between stdio MCP and HTTP MCP mind_write
    const coreKeys = (obj: Record<string, unknown>) =>
      Object.keys(obj)
        .filter((k) => k !== "collisionHints" && k !== "relatedActive")
        .sort();
    expect(coreKeys(httpWriteJson)).toEqual(coreKeys(stdioWriteJson));
    expect(httpWriteJson.realmPath).toBe(stdioWriteJson.realmPath);
    expect(httpWriteJson.originSessionId).toBeNull();
    expect(httpWriteJson.originSessionHash).toBe(stdioWriteJson.originSessionHash);
    expect(httpWriteJson.routedBy).toBe(stdioWriteJson.routedBy);
    expect(httpWriteJson.aboutSource).toBe(stdioWriteJson.aboutSource);
    expect(httpWriteJson.kind).toBe(stdioWriteJson.kind);
    expect(httpWriteJson.status).toBe(stdioWriteJson.status);
    expect(httpWriteJson.occurredAt).toBe(stdioWriteJson.occurredAt);

    for (const [name, args] of [
      ["mind_show", { ref: String(httpWriteJson.id) }],
      ["mind_ls", { ref: "/" }],
      ["mind_search", { query: "lantern" }],
    ] as const) {
      const r = await httpMcpClient.callTool({ name, arguments: args });
      const txt = (r.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(txt).not.toContain(CANARY_SESSION);
    }
    await httpMcpClient.close();
  });

  it("5. P1-5 Pure scope-only seabedScopeHint byte-for-byte identity across all 4 surfaces and all 9 negative scopes", async () => {
    const homeDir = makeTempDir("meru-v098-p1-5-");
    const seedEngine = await createMindEngine({ homeDir, enableVector: false });
    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = seedEngine.ledger.createOrg({ name: "HintOrg", policy: "tree" });
    const sub = seedEngine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "sub",
      name: "Sub",
    });

    const seaSubActive = await seedEngine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: sub.id,
      targetRealmId: sub.id,
      kind: "evidence",
      text: "Descendant active seabed in /sub",
    });
    const seaSubRedacted = await seedEngine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: sub.id,
      targetRealmId: sub.id,
      kind: "evidence",
      text: "Descendant redacted seabed in /sub",
    });
    seedEngine.ledger.redact({
      actor: human,
      entryId: seaSubRedacted.id,
      reason: "test zero oracle",
    });

    const fixedTime = "2026-12-15T08:00:00.000Z";
    const recWithHiddenRef = await seedEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: sub.id,
      targetRealmId: sub.id,
      kind: "finding",
      title: "Identical child conclusion",
      payload: { body: "Identical body text for zero-oracle comparison." },
      occurredAt: fixedTime,
      refs: [seaSubActive.id],
    });
    const recWithRedactedRef = await seedEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: sub.id,
      targetRealmId: sub.id,
      kind: "finding",
      title: "Identical child conclusion",
      payload: { body: "Identical body text for zero-oracle comparison." },
      occurredAt: fixedTime,
      refs: [seaSubRedacted.id],
    });
    const recNoRef = await seedEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: sub.id,
      targetRealmId: sub.id,
      kind: "finding",
      title: "Identical child conclusion",
      payload: { body: "Identical body text for zero-oracle comparison." },
      occurredAt: fixedTime,
      refs: [],
    });

    // Align created_at so ONLY the record's own ID differs in storage
    for (const r of [recWithHiddenRef, recWithRedactedRef, recNoRef]) {
      seedEngine.db.rawDb
        .prepare("UPDATE records SET created_at = ? WHERE id = ?")
        .run(fixedTime, r.id);
    }

    const rootTok = createAuthToken({
      db: seedEngine.db,
      orgId: org.id,
      actorId: "alice",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      writeScope: "self",
      createdBy: "alice",
      label: "root-viewer",
    });
    seedEngine.close();

    const recordIds = [recWithHiddenRef.id, recWithRedactedRef.id, recNoRef.id];
    const normalizeOwnId = (text: string, id: string) => text.split(id).join("<REC_ID>");

    // Surface 1: Local CLI (JSON & Markdown)
    const cliJsonNorms: string[] = [];
    const cliMdNorms: string[] = [];
    for (const id of recordIds) {
      const rJson = spawnSync(
        "node",
        ["dist/cli.js", "show", id, "--json", "--home", homeDir],
        { encoding: "utf8", env: { ...process.env, MERU_MIND_VIEWER_REALM_ID: rootRealm.id } },
      );
      expect(rJson.status).toBe(0);
      const parsed = JSON.parse(rJson.stdout) as { entry?: { seabedScopeHint?: string } };
      expect(parsed.entry?.seabedScopeHint).toBe("descendant_dive_available");
      cliJsonNorms.push(normalizeOwnId(rJson.stdout, id));

      const rMd = spawnSync(
        "node",
        ["dist/cli.js", "show", id, "--home", homeDir],
        { encoding: "utf8", env: { ...process.env, MERU_MIND_VIEWER_REALM_ID: rootRealm.id } },
      );
      expect(rMd.status).toBe(0);
      expect(rMd.stdout).toContain(EXPECTED_DESCENDANT_HINT_MD);
      cliMdNorms.push(normalizeOwnId(rMd.stdout, id));
    }
    expect(cliJsonNorms[0]).toBe(cliJsonNorms[1]);
    expect(cliJsonNorms[1]).toBe(cliJsonNorms[2]);
    expect(cliMdNorms[0]).toBe(cliMdNorms[1]);
    expect(cliMdNorms[1]).toBe(cliMdNorms[2]);

    // Surface 2: Stdio MCP (mind_show)
    const stdioMcp = await createMindMcpServer({
      homeDir,
      viewerRealmId: rootRealm.id,
      actorId: "alice",
    });
    const [stdioClientTransport, stdioServerTransport] = InMemoryTransport.createLinkedPair();
    await stdioMcp.server.connect(stdioServerTransport);
    const stdioClient = new Client({ name: "v098-p1-5-stdio", version: "1.0.0" });
    await stdioClient.connect(stdioClientTransport);

    const stdioNorms: string[] = [];
    for (const id of recordIds) {
      const res = await stdioClient.callTool({ name: "mind_show", arguments: { ref: id } });
      const txt = (res.content as Array<{ text?: string }>)[0]?.text ?? "";
      const parsed = JSON.parse(txt) as { entry?: { seabedScopeHint?: string } };
      expect(parsed.entry?.seabedScopeHint).toBe("descendant_dive_available");
      stdioNorms.push(normalizeOwnId(txt, id));
    }
    expect(stdioNorms[0]).toBe(stdioNorms[1]);
    expect(stdioNorms[1]).toBe(stdioNorms[2]);
    await stdioClient.close();
    await stdioMcp.server.close();
    await stdioMcp.engine.close();

    // Start HTTP server for Surface 3 (REST) & Surface 4 (HTTP MCP)
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);

    // Surface 3: HTTP REST (GET /v1/show + formatted Markdown)
    const restJsonNorms: string[] = [];
    const restMdNorms: string[] = [];
    for (const id of recordIds) {
      const resp = await fetch(`${srv.url}/v1/show?ref=${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${rootTok.token}` },
      });
      expect(resp.status).toBe(200);
      const rawText = await resp.text();
      const parsed = JSON.parse(rawText);
      expect(parsed.entry?.seabedScopeHint).toBe("descendant_dive_available");
      restJsonNorms.push(normalizeOwnId(rawText, id));
      const md = formatShowMarkdown(parsed);
      expect(md).toContain(EXPECTED_DESCENDANT_HINT_MD);
      restMdNorms.push(normalizeOwnId(md, id));
    }
    expect(restJsonNorms[0]).toBe(restJsonNorms[1]);
    expect(restJsonNorms[1]).toBe(restJsonNorms[2]);
    expect(restMdNorms[0]).toBe(restMdNorms[1]);
    expect(restMdNorms[1]).toBe(restMdNorms[2]);

    // Surface 4: HTTP MCP (/mcp mind_show)
    const httpMcpClient = new Client({ name: "v098-p1-5-http", version: "1.0.0" });
    const httpMcpTransport = new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${rootTok.token}` } },
    });
    await httpMcpClient.connect(httpMcpTransport);
    const httpMcpNorms: string[] = [];
    for (const id of recordIds) {
      const res = await httpMcpClient.callTool({ name: "mind_show", arguments: { ref: id } });
      const txt = (res.content as Array<{ text?: string }>)[0]?.text ?? "";
      const parsed = JSON.parse(txt) as { entry?: { seabedScopeHint?: string } };
      expect(parsed.entry?.seabedScopeHint).toBe("descendant_dive_available");
      httpMcpNorms.push(normalizeOwnId(txt, id));
    }
    expect(httpMcpNorms[0]).toBe(httpMcpNorms[1]);
    expect(httpMcpNorms[1]).toBe(httpMcpNorms[2]);
    await httpMcpClient.close();

    // Negative matrix: verify seabedScopeHint is OMITTED in all 9 disallowed / non-applicable cases
    const negHome = makeTempDir("meru-v098-p1-5-neg-");
    const negEngine = await createMindEngine({ homeDir: negHome, enableVector: false });
    openEngines.push(negEngine);

    const { org: tOrg, rootRealm: tRoot } = negEngine.ledger.createOrg({ name: "NegTreeOrg", policy: "tree" });
    const subA = negEngine.ledger.createRealm({ actor: human, orgId: tOrg.id, parentId: tRoot.id, slug: "sub-a", name: "SubA" });
    const subB = negEngine.ledger.createRealm({ actor: human, orgId: tOrg.id, parentId: tRoot.id, slug: "sub-b", name: "SubB" });
    const opsRealm = negEngine.ledger.createRealm({ actor: human, orgId: tOrg.id, parentId: tRoot.id, slug: "ops", name: "Ops" });
    const mntAll = negEngine.ledger.createRealm({ actor: human, orgId: tOrg.id, parentId: tRoot.id, slug: "mnt-all", name: "MntAll" });
    const mntLedger = negEngine.ledger.createRealm({ actor: human, orgId: tOrg.id, parentId: tRoot.id, slug: "mnt-ledger", name: "MntLedger" });
    negEngine.ledger.mountRealm({ actor: human, viewerRealmId: opsRealm.id, targetRealmId: mntAll.id, scope: "all" });
    negEngine.ledger.mountRealm({ actor: human, viewerRealmId: opsRealm.id, targetRealmId: mntLedger.id, scope: "ledger" });

    const recRoot = await negEngine.ledger.appendRecord({
      actor: human, viewerRealmId: tRoot.id, targetRealmId: tRoot.id, kind: "finding", title: "Root rec", payload: { body: "Root" },
    });
    const recSubA = await negEngine.ledger.appendRecord({
      actor: human, viewerRealmId: subA.id, targetRealmId: subA.id, kind: "finding", title: "SubA rec",
      payload: { body: "A sufficiently long body for testing continuation paging suppression cleanly." },
    });
    const recSubB = await negEngine.ledger.appendRecord({
      actor: human, viewerRealmId: subB.id, targetRealmId: subB.id, kind: "finding", title: "SubB rec", payload: { body: "SubB" },
    });
    const recMntAll = await negEngine.ledger.appendRecord({
      actor: human, viewerRealmId: mntAll.id, targetRealmId: mntAll.id, kind: "finding", title: "MntAll rec", payload: { body: "MntAll" },
    });
    const recMntLedger = await negEngine.ledger.appendRecord({
      actor: human, viewerRealmId: mntLedger.id, targetRealmId: mntLedger.id, kind: "finding", title: "MntLedger rec", payload: { body: "MntLedger" },
    });
    const recSecretSubA = await negEngine.ledger.appendRecord({
      actor: human, viewerRealmId: subA.id, targetRealmId: subA.id, kind: "finding", title: "Secret SubA", payload: { body: "Secret" }, sensitivity: "secret",
    });

    const assertNoHint = (res: Awaited<ReturnType<typeof negEngine.sea.show>>) => {
      expect(res.refType).toBe("entry");
      if (res.refType !== "entry" || res.entry.kind !== "record") throw new Error("Expected record entry");
      expect(res.entry.seabedScopeHint).toBeUndefined();
      expect(formatShowMarkdown(res)).not.toContain(EXPECTED_DESCENDANT_HINT_MD);
    };

    // (1) --include-descendant-seabed
    assertNoHint(
      await negEngine.sea.show({
        actor: human,
        viewerRealmId: tRoot.id,
        ref: recSubA.id,
        includeDescendantSeabed: true,
      }),
    );
    // (2) self realm (/ viewed from /)
    assertNoHint(await negEngine.sea.show({ actor: human, viewerRealmId: tRoot.id, ref: recRoot.id }));
    // (3) ancestor realm (/ viewed from /sub-a)
    assertNoHint(await negEngine.sea.show({ actor: human, viewerRealmId: subA.id, ref: recRoot.id }));
    // (4) all mount
    assertNoHint(await negEngine.sea.show({ actor: human, viewerRealmId: opsRealm.id, ref: recMntAll.id }));
    // (5) ledger-only mount
    assertNoHint(await negEngine.sea.show({ actor: human, viewerRealmId: opsRealm.id, ref: recMntLedger.id }));

    // (6) open org
    const { org: openOrg, rootRealm: openRoot } = negEngine.ledger.createOrg({ name: "OpenHintOrg", policy: "open" });
    const openSub = negEngine.ledger.createRealm({ actor: human, orgId: openOrg.id, parentId: openRoot.id, slug: "open-sub", name: "OpenSub" });
    const recOpenSub = await negEngine.ledger.appendRecord({
      actor: human, viewerRealmId: openSub.id, targetRealmId: openSub.id, kind: "finding", title: "OpenSub rec", payload: { body: "Open" },
    });
    assertNoHint(await negEngine.sea.show({ actor: human, viewerRealmId: openRoot.id, ref: recOpenSub.id }));

    // (7a) restricted scopeCeiling with seabed stripped (readableSeabedIds: [])
    const baseRootScope = resolveAccessScope({
      realms: negEngine.db.listRealms(),
      mounts: negEngine.db.listMounts(),
      viewerRealmId: tRoot.id,
      orgPolicy: "tree",
      includeDescendantSeabed: false,
    });
    assertNoHint(
      await negEngine.sea.show({
        actor: human,
        viewerRealmId: tRoot.id,
        ref: recSubA.id,
        scopeCeiling: { ...baseRootScope, readableSeabedIds: [] },
      }),
    );

    // (7b) pre-dived selective scopeCeiling including /sub-a but omitting /sub-b -> viewing /sub-b MUST omit hint!
    assertNoHint(
      await negEngine.sea.show({
        actor: human,
        viewerRealmId: tRoot.id,
        ref: recSubB.id,
        scopeCeiling: {
          ...baseRootScope,
          readableSeabedIds: [...baseRootScope.readableSeabedIds, subA.id],
        },
      }),
    );

    // (8) secret record anchor
    assertNoHint(await negEngine.sea.show({ actor: human, viewerRealmId: tRoot.id, ref: recSecretSubA.id }));

    // (9) continuation page (--cursor > 0)
    assertNoHint(
      await negEngine.sea.show({
        actor: human,
        viewerRealmId: tRoot.id,
        ref: recSubA.id,
        chars: 30,
        cursor: "30",
      }),
    );
  });

  it("6. Five-quantity provenance accounting contract (3 requests, 2 committed ops, 2 active conclusions, 1 canonical source, 1 evidence unit)", async () => {
    const homeDir = makeTempDir("meru-v098-accounting-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = engine.ledger.createOrg({ name: "AccountingOrg", policy: "tree" });

    // Pre-create canonical source OUTSIDE the 3-request window
    const seaCanon = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "evidence",
      text: "Canonical benchmark measurement created before the 3-request window.",
      occurredAt: "2026-12-10T00:00:00.000Z",
    });

    const seqBefore = (
      engine.db.rawDb
        .prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM change_log WHERE org_id = ?")
        .get(org.id) as { s: number }
    ).s;

    // Execute 3 requests citing seaCanon with keys A, A, B across 2 distinct private sessions
    const responses = [];
    responses.push(
      await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: "Conclusion A from session 1",
        payload: { body: "First interpretation of seaCanon" },
        refs: [seaCanon.id],
        idempotencyKey: "acct-key-A",
        originSessionId: "acct-private-session-1",
      }),
    );
    responses.push(
      await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: "Conclusion A from session 1",
        payload: { body: "First interpretation of seaCanon" },
        refs: [seaCanon.id],
        idempotencyKey: "acct-key-A",
        originSessionId: "acct-private-session-2",
      }),
    );
    responses.push(
      await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: "Conclusion B from session 2",
        payload: { body: "Second interpretation of seaCanon" },
        refs: [seaCanon.id],
        idempotencyKey: "acct-key-B",
        originSessionId: "acct-private-session-2",
      }),
    );

    // Quantity 1: 3 requests executed
    expect(responses).toHaveLength(3);
    expect(responses[1]!.id).toBe(responses[0]!.id);
    expect(responses[1]!.originSessionHash).toBe(responses[0]!.originSessionHash);
    expect(responses[2]!.id).not.toBe(responses[0]!.id);
    expect(responses[2]!.originSessionHash).not.toBe(responses[0]!.originSessionHash);

    // Quantity 2: 2 committed operations inside the window
    const committedChangeCount = (
      engine.db.rawDb
        .prepare("SELECT COUNT(*) AS c FROM change_log WHERE org_id = ? AND seq > ?")
        .get(org.id, seqBefore) as { c: number }
    ).c;
    const committedKeyCount = (
      engine.db.rawDb
        .prepare("SELECT COUNT(*) AS c FROM idempotency_keys WHERE org_id = ?")
        .get(org.id) as { c: number }
    ).c;
    expect(committedChangeCount).toBe(2);
    expect(committedKeyCount).toBe(2);

    // Quantity 3: 2 distinct active conclusions
    const distinctConclusions = Array.from(
      new Map(responses.map((r) => [r.id, r])).values(),
    );
    expect(distinctConclusions).toHaveLength(2);
    expect(distinctConclusions.every((r) => r.status === "active")).toBe(true);

    // Quantity 4: 1 canonical source referenced by both active conclusions
    const showCanon = await engine.sea.show({
      actor: human,
      viewerRealmId: rootRealm.id,
      ref: seaCanon.id,
    });
    expect(showCanon.refType).toBe("entry");
    if (showCanon.refType !== "entry" || showCanon.entry.kind !== "seabed") {
      throw new Error("Expected seaCanon seabed entry");
    }
    expect(showCanon.entry.referencedByTotal).toBe(2);
    expect(new Set(showCanon.entry.referencedBy!.map((r) => r.id))).toEqual(
      new Set([responses[0]!.id, responses[2]!.id]),
    );

    // Quantity 5: 1 independent evidence unit (shared canonical source ID)
    const independentEvidenceUnits = new Set(
      distinctConclusions.flatMap((r) => r.refs),
    );
    expect(independentEvidenceUnits.size).toBe(1);
    expect(independentEvidenceUnits.has(seaCanon.id)).toBe(true);
  });

  it("7. P1-6 Eval harness self-test & v0.9.8 hard architectural invariants", async () => {
    // 7a. P1-6 eval-phase1.mjs --mode self-test
    const selfTestRes = spawnSync("node", ["scripts/eval-phase1.mjs", "--mode", "self-test"], {
      encoding: "utf8",
    });
    expect(selfTestRes.status).toBe(0);
    const selfTestJson = JSON.parse(selfTestRes.stdout) as {
      ok: boolean;
      aclPolicy: string;
      excludedLegacyReleaseReceipts: number;
      lossyExportMdAvoided: boolean;
      experimentBShape: { totalReadTrials: number };
      scenarios: {
        passing: { gates: { readEnhancementGate: string; falseReversalGate: string; objectCardAlertGate: string; p14ReopenGate: string } };
        tieHalt: { netQuestionWins: number; readEnhancementGate: string };
        falseReversal: { falseReversalGate: string };
        objectCardRollback: { bySample: string; byQ06: string };
        p14Reopen: { eligible: string; holdLowSavings: string; holdRegression: string; holdOmitted: string };
        shapeValidationCaught: boolean;
      };
    };
    expect(selfTestJson.ok).toBe(true);
    expect(selfTestJson.aclPolicy).toBe("tree");
    expect(selfTestJson.excludedLegacyReleaseReceipts).toBe(10);
    expect(selfTestJson.lossyExportMdAvoided).toBe(true);
    expect(selfTestJson.experimentBShape.totalReadTrials).toBe(60);
    expect(selfTestJson.scenarios.passing.gates).toMatchObject({
      readEnhancementGate: "PASS",
      falseReversalGate: "PASS",
      objectCardAlertGate: "PASS",
      p14ReopenGate: "ELIGIBLE_FOR_V099",
    });
    expect(selfTestJson.scenarios.tieHalt).toEqual({
      netQuestionWins: 1,
      readEnhancementGate: "TIE_HALT_READ_ENHANCEMENTS",
    });
    expect(selfTestJson.scenarios.falseReversal.falseReversalGate).toBe("FAIL");
    expect(selfTestJson.scenarios.objectCardRollback).toEqual({
      bySample: "ROLLBACK_OBJECT_CARD_ALERTS",
      byQ06: "ROLLBACK_OBJECT_CARD_ALERTS",
    });
    expect(selfTestJson.scenarios.p14Reopen).toEqual({
      eligible: "ELIGIBLE_FOR_V099",
      holdLowSavings: "HOLD",
      holdRegression: "HOLD",
      holdOmitted: "HOLD",
    });
    expect(selfTestJson.scenarios.shapeValidationCaught).toBe(true);

    // Also exercise --mode export-corpus and --mode score CLI paths end-to-end
    const evalTmp = makeTempDir("meru-v098-eval-cli-");
    const exportDir = path.join(evalTmp, "frozen-corpus");
    const expRes = spawnSync(
      "node",
      ["scripts/eval-phase1.mjs", "--mode", "export-corpus", "--out", exportDir],
      { encoding: "utf8" },
    );
    expect(expRes.status).toBe(0);
    expect(fs.existsSync(path.join(exportDir, "manifest.json"))).toBe(true);
    expect(fs.existsSync(path.join(exportDir, "markdown-corpus/README.md"))).toBe(true);
    expect(fs.existsSync(path.join(exportDir, "experiment-a-prompts.json"))).toBe(true);
    expect(fs.existsSync(path.join(exportDir, "experiment-b-questions.json"))).toBe(true);

    // Exercise --mode score --results <path.json> via CLI subprocess
    const qSuite = JSON.parse(
      fs.readFileSync(path.join(exportDir, "experiment-b-questions.json"), "utf8"),
    ) as {
      questions: Array<{ id: string; expectedVerdict: string; conditionFlags: { hasBlockingCondition: boolean } }>;
    };
    const scoreResultsPath = path.join(evalTmp, "results.json");
    const syntheticTrials: Array<Record<string, unknown>> = [];
    for (const q of qSuite.questions) {
      for (const arm of ["markdown_grep", "meru_v097_baseline", "meru_v098_candidate"]) {
        const pass = arm === "meru_v098_candidate" || !q.conditionFlags.hasBlockingCondition;
        for (const repetition of [1, 2]) {
          syntheticTrials.push({
            questionId: q.id,
            arm,
            repetition,
            score: pass ? 1 : 0,
            verdict: pass ? q.expectedVerdict : "GO",
          });
        }
      }
    }
    fs.writeFileSync(
      scoreResultsPath,
      JSON.stringify({
        experimentB: syntheticTrials,
        objectCardAlertSample: { sampleSize: 20, usefulCount: 15 },
        p14Measurement: { representativeSavingsPct: 16, readingRegressionCount: 0 },
      }),
      "utf8",
    );
    const scoreRes = spawnSync(
      "node",
      ["scripts/eval-phase1.mjs", "--mode", "score", "--results", scoreResultsPath],
      { encoding: "utf8" },
    );
    expect(scoreRes.status).toBe(0);
    const scoredJson = JSON.parse(scoreRes.stdout) as {
      experimentB: { totalReadTrials: number; comparisonVsMarkdown: { netQuestionWins: number } };
      gates: {
        readEnhancementGate: string;
        falseReversalGate: string;
        objectCardAlertGate: string;
        p14ReopenGate: string;
      };
    };
    expect(scoredJson.experimentB.totalReadTrials).toBe(60);
    expect(scoredJson.experimentB.comparisonVsMarkdown.netQuestionWins).toBe(8);
    expect(scoredJson.gates).toMatchObject({
      readEnhancementGate: "PASS",
      falseReversalGate: "PASS",
      objectCardAlertGate: "PASS",
      p14ReopenGate: "ELIGIBLE_FOR_V099",
    });

    // 7b. Version parity, Pulse 5/20, TOP_LEVEL_HELP <= 30, SKILL.md === 25 lines
    const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")) as {
      version: string;
    };
    expect(pkg.version).toBe("0.9.8");
    expect(MERU_MIND_VERSION).toBe("0.9.8");
    expect(PULSE_SNAPSHOT_VERSION).toBe(5);
    expect(VALID_PULSE_ACTION_OPS.size).toBe(20);

    const helpRes = spawnSync("node", ["dist/cli.js", "--help"], { encoding: "utf8" });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout.trim().split("\n").length).toBeLessThanOrEqual(30);
    expect(
      fs.readFileSync(path.resolve("skills/meru-mind/SKILL.md"), "utf8").trim().split("\n").length,
    ).toBe(25);

    // 7c. Fresh DB Schema v18 / 33 core tables / 38 explicit indexes / 0 sqlite_stat%
    const schemaHome = makeTempDir("meru-v098-schema-");
    const engine = await createMindEngine({ homeDir: schemaHome, enableVector: false });
    openEngines.push(engine);
    const verRow = engine.db.rawDb
      .prepare("SELECT MAX(version) AS v FROM schema_migrations")
      .get() as { v: number };
    expect(verRow.v).toBe(18);
    const tables = engine.db.rawDb
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'",
      )
      .all() as Array<{ name: string }>;
    expect(tables.length).toBe(33);
    const indexes = engine.db.rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
      .all() as Array<{ name: string }>;
    expect(indexes.length).toBe(38);
    const stats = engine.db.rawDb
      .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'")
      .all();
    expect(stats.length).toBe(0);

    // 7d. MCP strictly 7 tools, stdio === HTTP deep equal, serialized tools/list JSON <= 6000 chars
    const mcpHome = makeTempDir("meru-v098-mcp-inv-");
    const mcpSeed = await createMindEngine({ homeDir: mcpHome, enableVector: false });
    const { org: mcpOrg, rootRealm: mcpRoot } = mcpSeed.ledger.createOrg({ name: "McpInvOrg", policy: "tree" });
    const mcpTok = createAuthToken({
      db: mcpSeed.db,
      orgId: mcpOrg.id,
      actorId: "alice",
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: mcpRoot.id,
      createdBy: "alice",
      label: "mcp-inv",
    });
    mcpSeed.close();

    const stdioMcp = await createMindMcpServer({
      homeDir: mcpHome,
      viewerRealmId: mcpRoot.id,
      actorId: "alice",
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    await stdioMcp.server.connect(sTrans);
    const stdioClient = new Client({ name: "v098-inv-stdio", version: "1.0.0" });
    await stdioClient.connect(cTrans);
    const stdioTools = await stdioClient.listTools();
    await stdioClient.close();
    await stdioMcp.server.close();
    await stdioMcp.engine.close();

    const srv = await startMindServer({ homeDir: mcpHome, host: "127.0.0.1", port: 0, enableVector: false });
    openServers.push(srv);
    const httpClient = new Client({ name: "v098-inv-http", version: "1.0.0" });
    const httpTransport = new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${mcpTok.token}` } },
    });
    await httpClient.connect(httpTransport);
    const httpTools = await httpClient.listTools();
    await httpClient.close();

    expect(stdioTools.tools.length).toBe(7);
    expect(httpTools.tools).toEqual(stdioTools.tools);
    expect(JSON.stringify(stdioTools).length).toBeLessThanOrEqual(6000);

    // 7e. Exact SHA-256 pins and 0-byte diff vs v0.9.7 (840b4f33279d49ca69f40aa237ab2e8d6d0bd311)
    const V097_BASELINE_COMMIT = "840b4f33279d49ca69f40aa237ab2e8d6d0bd311";
    const sha256File = (rel: string) =>
      crypto.createHash("sha256").update(fs.readFileSync(path.resolve(rel))).digest("hex");
    expect(sha256File("src/policy.ts")).toBe(
      "e74ee385ee3f332084262308bcf3f18df28861aaac46e0ec6b3e9235bde28f17",
    );
    expect(sha256File("src/server/ui-assets.ts")).toBe(
      "54dd211c454e0c9489b1a5e158c9928c1e1f518080fd5c398d634e6031ca3e02",
    );
    expect(sha256File("skills/meru-mind/SKILL.md")).toBe(
      "2cfc8afcb6ad46affcb147c89ca511eb80cd9c7198ad3352f10250775bc259fa",
    );

    const hasBaseline =
      spawnSync("git", ["cat-file", "-e", `${V097_BASELINE_COMMIT}^{commit}`], {
        encoding: "utf8",
      }).status === 0;
    if (hasBaseline) {
      const diffOut = execFileSync(
        "git",
        [
          "diff",
          V097_BASELINE_COMMIT,
          "--",
          "src/policy.ts",
          "src/server/ui-assets.ts",
          "skills/meru-mind/SKILL.md",
          "src/ui/shell/",
        ],
        { encoding: "utf8" },
      );
      expect(diffOut).toBe("");
    }

    // 7f. OSS hygiene & UI asset sync check
    const oss = spawnSync("node", ["scripts/check-oss.mjs"], { encoding: "utf8" });
    expect(oss.status).toBe(0);
    const uiSync = spawnSync("node", ["scripts/generate-ui-assets.mjs", "--check"], {
      encoding: "utf8",
    });
    expect(uiSync.status).toBe(0);
  });

  it("8. R1 blind-QA regressions: chain barriers, non-standard restricted ceiling, pre-trim/C1 validator, hash-shaped v0.9.7 token, history/context hash, Pulse isolation & Unicode HTTP transport", async () => {
    const homeDir = makeTempDir("meru-v098-r1-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = engine.ledger.createOrg({ name: "R1Org", policy: "tree" });
    const left = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "left",
      name: "Left",
    });
    const right = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "right",
      name: "Right",
    });
    const { rootRealm: otherRoot } = engine.ledger.createOrg({
      name: "R1OtherOrg",
      policy: "tree",
    });

    // 8a (C2). Chain barriers across sibling / secret / excluded confidential / cross-org
    // MUST stop refStatuses, entry.currentHeadId, AND history.currentHeadId/nodes!
    for (const barrier of ["sibling", "secret", "excluded", "cross-org"] as const) {
      const a = await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: left.id,
        targetRealmId: left.id,
        kind: "finding",
        title: `Barrier-${barrier} A`,
        payload: { body: `A ${barrier}` },
      });
      const bRealm =
        barrier === "sibling"
          ? right
          : barrier === "cross-org"
            ? otherRoot
            : left;
      const b = await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: bRealm.id,
        targetRealmId: bRealm.id,
        kind: "finding",
        title: `Barrier-${barrier} B`,
        payload: { body: `B ${barrier}` },
        sensitivity:
          barrier === "secret"
            ? "secret"
            : barrier === "excluded"
              ? "confidential"
              : "internal",
      });
      const c = await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: left.id,
        targetRealmId: left.id,
        kind: "finding",
        title: `Barrier-${barrier} C`,
        payload: { body: `C ${barrier}` },
      });
      // Wire A -> B -> C directly in SQLite to simulate cross-barrier supersession
      engine.db.rawDb
        .prepare("UPDATE records SET status = 'superseded', superseded_by_id = ? WHERE id = ?")
        .run(b.id, a.id);
      engine.db.rawDb
        .prepare(
          "UPDATE records SET status = 'superseded', supersedes_id = ?, supersedes_ids_json = ?, superseded_by_id = ? WHERE id = ?",
        )
        .run(a.id, JSON.stringify([a.id]), c.id, b.id);
      engine.db.rawDb
        .prepare("UPDATE records SET supersedes_id = ?, supersedes_ids_json = ? WHERE id = ?")
        .run(b.id, JSON.stringify([b.id]), c.id);

      const citer = await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: left.id,
        targetRealmId: left.id,
        kind: "finding",
        title: `Citer-${barrier}`,
        payload: { body: `Citing A ${barrier}` },
        refs: [a.id],
      });
      const excludeSensitivities =
        barrier === "excluded" ? (["confidential"] as const) : undefined;
      const showCiter = await engine.sea.show({
        actor: human,
        viewerRealmId: left.id,
        ref: citer.id,
        excludeSensitivities: excludeSensitivities ? [...excludeSensitivities] : undefined,
      });
      expect(showCiter.refType).toBe("entry");
      if (showCiter.refType === "entry" && showCiter.entry.kind === "record") {
        expect(showCiter.entry.refStatuses).toEqual([
          { id: a.id, targetType: "record", status: "superseded", currentHeadId: null },
        ]);
      }
      const showAnchor = await engine.sea.show({
        actor: human,
        viewerRealmId: left.id,
        ref: a.id,
        history: true,
        excludeSensitivities: excludeSensitivities ? [...excludeSensitivities] : undefined,
      });
      expect(showAnchor.refType).toBe("entry");
      if (showAnchor.refType === "entry" && showAnchor.entry.kind === "record") {
        expect(showAnchor.entry.currentHeadId).toBeNull();
        expect(showAnchor.history?.currentHeadId).toBeNull();
        expect(showAnchor.history?.nodes.some((n) => n.id === c.id)).toBe(false);
      }
    }

    // 8b (D3). Non-standard restricted scopeCeiling matching normal non-dive seabed set
    // MUST NOT advertise seabedScopeHint when the same ceiling denies dive!
    const childRec = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: left.id,
      targetRealmId: left.id,
      kind: "finding",
      title: "Descendant finding for D3",
      payload: { body: "D3 body" },
    });
    const childSea = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: left.id,
      targetRealmId: left.id,
      kind: "message",
      text: "D3 raw evidence",
    });
    const cap = resolveAccessScope({
      realms: engine.db.listRealms(),
      mounts: engine.db.listMounts(),
      viewerRealmId: rootRealm.id,
      orgPolicy: "tree",
      includeDescendantSeabed: true,
    });
    cap.readableSeabedIds = cap.readableSeabedIds.filter(
      (id) => id !== left.id && id !== right.id,
    );
    cap.readableLedgerIds = cap.readableLedgerIds.filter((id) => id !== right.id);
    const d3Show = await engine.sea.show({
      actor: human,
      viewerRealmId: rootRealm.id,
      ref: childRec.id,
      scopeCeiling: cap,
    });
    expect(d3Show.refType).toBe("entry");
    if (d3Show.refType === "entry" && d3Show.entry.kind === "record") {
      expect(d3Show.entry.seabedScopeHint).toBeUndefined();
    }
    await expect(
      engine.sea.show({
        actor: human,
        viewerRealmId: rootRealm.id,
        ref: childSea.id,
        scopeCeiling: cap,
        includeDescendantSeabed: true,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // 8c (P2). Raw validator checks controls/C1/length BEFORE trim & rejects claude-code/opencode
    for (const bad of [
      "\nqa.example.session\t",
      `${" ".repeat(260)}qa.example.session`,
      "qa\u0085example.session",
      "qa\u009fexample.session",
      "claude-code",
      "opencode",
      "codex-cli",
    ]) {
      expect(validateRawOriginSessionInput(bad)).toBeNull();
    }

    // 8d (P5). Pre-v0.9.8 hash-shaped raw token (`sh_<32hex>`) MUST NOT echo raw when no HMAC key exists
    // AND MUST replay cleanly under legacy idempotency fallback!
    const { org: legacyOrg, rootRealm: legacyRoot } = engine.ledger.createOrg({
      name: "LegacyHashShapeOrg",
      policy: "tree",
    });
    const fakeHashRaw = "sh_0123456789abcdef0123456789abcdef";
    const legacyRecKey = "legacy-hash-shaped-rec";
    const legacySeaKey = "legacy-hash-shaped-sea";
    const lRec = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: legacyRoot.id,
      targetRealmId: legacyRoot.id,
      kind: "finding",
      title: "Pre-v0.9.8 hash-shaped rec",
      payload: { body: "legacy rec body" },
      occurredAt: null,
      idempotencyKey: legacyRecKey,
    });
    const lSea = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: legacyRoot.id,
      targetRealmId: legacyRoot.id,
      kind: "message",
      text: "legacy sea text",
      occurredAt: null,
      idempotencyKey: legacySeaKey,
    });
    // Rewrite stored rows & idempotency hashes to simulate genuine pre-v0.9.8 raw hash-shaped originSessionId
    engine.db.rawDb
      .prepare("UPDATE records SET origin_session_id = ? WHERE id = ?")
      .run(fakeHashRaw, lRec.id);
    engine.db.rawDb
      .prepare("UPDATE seabed_entries SET origin_session_id = ? WHERE id = ?")
      .run(fakeHashRaw, lSea.id);
    const oldRecHash = computePayloadHash({
      targetTable: "records",
      targetRealmId: legacyRoot.id,
      thingId: null,
      kind: "finding",
      extKind: null,
      title: "Pre-v0.9.8 hash-shaped rec",
      payload: { body: "legacy rec body" },
      refs: [],
      supersedesId: null,
      occurredAt: null,
      originSessionId: fakeHashRaw,
      sensitivity: "internal",
      occurredAtExplicitNull: true,
    });
    const oldSeaHash = computePayloadHash({
      targetTable: "seabed_entries",
      targetRealmId: legacyRoot.id,
      kind: "message",
      topicId: null,
      text: "legacy sea text",
      blobSha256: null,
      sourceRef: null,
      metadata: {},
      occurredAt: null,
      originSessionId: fakeHashRaw,
      sensitivity: "internal",
      occurredAtExplicitNull: true,
    });
    engine.db.rawDb
      .prepare("UPDATE idempotency_keys SET payload_hash = ? WHERE org_id = ? AND key = ?")
      .run(oldRecHash, legacyOrg.id, legacyRecKey);
    engine.db.rawDb
      .prepare("UPDATE idempotency_keys SET payload_hash = ? WHERE org_id = ? AND key = ?")
      .run(oldSeaHash, legacyOrg.id, legacySeaKey);

    // No HMAC key exists in legacyOrg -> reads MUST NOT echo fakeHashRaw!
    expect(engine.db.getMeta(originSessionHmacMetaKey(legacyOrg.id))).toBeNull();
    const shownLRec = await engine.sea.show({
      actor: human,
      viewerRealmId: legacyRoot.id,
      ref: lRec.id,
    });
    const shownLSea = await engine.sea.show({
      actor: human,
      viewerRealmId: legacyRoot.id,
      ref: lSea.id,
    });
    if (shownLRec.refType === "entry" && shownLRec.entry.kind === "record") {
      expect(shownLRec.entry.record.originSessionId).toBeNull();
      expect(shownLRec.entry.record.originSessionHash).toBeUndefined();
    }
    if (shownLSea.refType === "entry" && shownLSea.entry.kind === "seabed") {
      expect(shownLSea.entry.seabed.originSessionId).toBeNull();
      expect(shownLSea.entry.seabed.originSessionHash).toBeUndefined();
    }
    // Replays MUST succeed under legacy fallback without creating an HMAC key!
    const replayedLRec = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: legacyRoot.id,
      targetRealmId: legacyRoot.id,
      kind: "finding",
      title: "Pre-v0.9.8 hash-shaped rec",
      payload: { body: "legacy rec body" },
      occurredAt: null,
      idempotencyKey: legacyRecKey,
      originSessionId: "new-retry-session",
    });
    const replayedLSea = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: legacyRoot.id,
      targetRealmId: legacyRoot.id,
      kind: "message",
      text: "legacy sea text",
      occurredAt: null,
      idempotencyKey: legacySeaKey,
      originSessionId: "new-retry-session",
    });
    expect(replayedLRec.id).toBe(lRec.id);
    expect(replayedLSea.id).toBe(lSea.id);
    expect(engine.db.getMeta(originSessionHmacMetaKey(legacyOrg.id))).toBeNull();

    // 8e (P6). history.nodes & context.supersedeChain surface originSessionHash cleanly
    const p6Base = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "P6 base",
      payload: { body: "P6 base body" },
      originSessionId: "qa.p6.session",
    });
    const p6Head = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "P6 head",
      payload: { body: "P6 head body" },
      supersedesIds: [p6Base.id],
      originSessionId: "qa.p6.session",
    });
    const p6Show = await engine.sea.show({
      actor: human,
      viewerRealmId: rootRealm.id,
      ref: p6Head.id,
      history: true,
      context: 2,
    });
    expect(p6Show.refType).toBe("entry");
    if (p6Show.refType === "entry") {
      expect(p6Show.history?.nodes.find((n) => n.id === p6Head.id)?.originSessionHash).toBe(
        p6Head.originSessionHash,
      );
      expect(
        p6Show.context?.supersedeChain.find((n) => n.id === p6Head.id)?.originSessionHash,
      ).toBe(p6Head.originSessionHash);
    }

    // 8f (T4 & T5). Native CODEX_THREAD_ID never dual-sent as X-Meru-Origin-Session-Id,
    // AND valid Unicode originSessionId round-trips over HTTP without ByteString crash!
    const unicodeSession = "qa-provenance-会话";
    expect(validateRawOriginSessionInput(unicodeSession)).toBe(unicodeSession);
    const encodedUnicode = encodeOriginSessionHeaderValue(unicodeSession);
    expect(encodedUnicode).toMatch(/^utf8b64:[A-Za-z0-9_-]+$/);
    expect(decodeOriginSessionHeaderValue(encodedUnicode)).toBe(unicodeSession);

    const srvHome = makeTempDir("meru-v098-r1-srv-");
    const srv = await startMindServer({
      homeDir: srvHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const tok = srv.createToken({ actorId: "r1-agent", actorKind: "agent" });

    // T4: CODEX_THREAD_ID alone sends public Pulse header ONLY (no X-Meru-Origin-Session-Id!)
    const savedEnvKeys = [
      ORIGIN_SESSION_ENV,
      "MERU_MIND_SESSION_ID",
      "ANTIGRAVITY_CONVERSATION_ID",
      "CLAUDE_SESSION_ID",
      "CODEX_THREAD_ID",
      "OPENCODE_SESSION_ID",
    ] as const;
    const savedEnv = Object.fromEntries(
      savedEnvKeys.map((k) => [k, process.env[k]]),
    ) as Record<string, string | undefined>;
    try {
      for (const k of savedEnvKeys) delete process.env[k];
      process.env.CODEX_THREAD_ID = "qa-codex-pulse-only";
      const capturedHeaders: Array<Record<string, string>> = [];
      const surfNoPriv = await RemoteMindSurface.connect({
        baseUrl: srv.url,
        token: tok.token,
        fetchImpl: async (url, init) => {
          capturedHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
          return fetch(url, init);
        },
      });
      const wNoPriv = await surfNoPriv.write({
        in: "/",
        kind: "finding",
        title: "Pulse-only codex write",
        body: "Should not send private origin header",
      });
      expect(wNoPriv.record.originSessionHash).toBeUndefined();
      const writeHdrs = capturedHeaders[capturedHeaders.length - 1] ?? {};
      expect(writeHdrs["x-meru-session-id"]).toBe("qa-codex-pulse-only");
      expect(writeHdrs["x-meru-origin-session-id"]).toBeUndefined();
      await surfNoPriv.close();
    } finally {
      for (const k of savedEnvKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }

    // T5: Valid Unicode originSessionId works cleanly over RemoteMindSurface HTTP & matches local HMAC hash!
    const surfUnicode = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tok.token,
      sessionId: "qa-unicode-pulse",
      originSessionId: unicodeSession,
    });
    const wUnicode = await surfUnicode.write({
      in: "/",
      kind: "finding",
      title: "Unicode provenance write",
      body: "Round-trips safely via utf8b64 HTTP header framing",
    });
    expect(wUnicode.record.originSessionId).toBeNull();
    expect(wUnicode.record.originSessionHash).toMatch(OPAQUE_ORIGIN_SESSION_HASH_RE);
    const srvOrgKey = srv.engine.db.getMeta(originSessionHmacMetaKey(srv.orgId));
    expect(srvOrgKey).toMatch(/^[0-9a-f]{64}$/);
    expect(wUnicode.record.originSessionHash).toBe(
      computeOriginSessionHash(srvOrgKey!, unicodeSession),
    );
    await surfUnicode.close();
  });

  it("9. R2 blind-QA regressions: per-row MAC legacy v1:sh_/empty replay & non-echo, disjoint utf8b64 HTTP bijection, neutral redact Markdown guidance, and eval harness R2 hardening", async () => {
    const homeDir = makeTempDir("meru-v098-r2-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org, rootRealm } = engine.ledger.createOrg({ name: "R2Org", policy: "tree" });

    // 9a (P1-2). Legacy v0.9.7 raw "v1:sh_<32hex>" AND raw "" MUST replay cleanly in both tables
    // AND never echo the raw sh_ suffix verbatim even after org HMAC key creation!
    const forgedV1Raw = "v1:sh_0123456789abcdef0123456789abcdef";
    const suffixHash = "sh_0123456789abcdef0123456789abcdef";
    for (const [tag, legacyRaw] of [
      ["forged-v1", forgedV1Raw],
      ["empty-str", ""],
    ] as const) {
      const recKey = `r2-legacy-rec-${tag}`;
      const seaKey = `r2-legacy-sea-${tag}`;
      const rec = await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: `R2 legacy rec ${tag}`,
        payload: { body: `legacy rec body ${tag}` },
        occurredAt: null,
        idempotencyKey: recKey,
      });
      const sea = await engine.ledger.captureSeabed({
        actor: human,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "message",
        text: `legacy sea text ${tag}`,
        occurredAt: null,
        idempotencyKey: seaKey,
      });
      engine.db.rawDb
        .prepare("UPDATE records SET origin_session_id = ? WHERE id = ?")
        .run(legacyRaw, rec.id);
      engine.db.rawDb
        .prepare("UPDATE seabed_entries SET origin_session_id = ? WHERE id = ?")
        .run(legacyRaw, sea.id);
      const oldRecHash = computePayloadHash({
        targetTable: "records",
        targetRealmId: rootRealm.id,
        thingId: null,
        kind: "finding",
        extKind: null,
        title: `R2 legacy rec ${tag}`,
        payload: { body: `legacy rec body ${tag}` },
        refs: [],
        supersedesId: null,
        occurredAt: null,
        originSessionId: legacyRaw,
        sensitivity: "internal",
        occurredAtExplicitNull: true,
      });
      const oldSeaHash = computePayloadHash({
        targetTable: "seabed_entries",
        targetRealmId: rootRealm.id,
        kind: "message",
        topicId: null,
        text: `legacy sea text ${tag}`,
        blobSha256: null,
        sourceRef: null,
        metadata: {},
        occurredAt: null,
        originSessionId: legacyRaw,
        sensitivity: "internal",
        occurredAtExplicitNull: true,
      });
      engine.db.rawDb
        .prepare("UPDATE idempotency_keys SET payload_hash = ? WHERE org_id = ? AND key = ?")
        .run(oldRecHash, org.id, recKey);
      engine.db.rawDb
        .prepare("UPDATE idempotency_keys SET payload_hash = ? WHERE org_id = ? AND key = ?")
        .run(oldSeaHash, org.id, seaKey);

      // Replay MUST succeed without creating an HMAC key!
      const replayRec = await engine.ledger.appendRecord({
        actor: human,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "finding",
        title: `R2 legacy rec ${tag}`,
        payload: { body: `legacy rec body ${tag}` },
        occurredAt: null,
        idempotencyKey: recKey,
        originSessionId: "r2-retry-session",
      });
      const replaySea = await engine.ledger.captureSeabed({
        actor: human,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "message",
        text: `legacy sea text ${tag}`,
        occurredAt: null,
        idempotencyKey: seaKey,
        originSessionId: "r2-retry-session",
      });
      expect(replayRec.id).toBe(rec.id);
      expect(replaySea.id).toBe(sea.id);
      expect(replayRec.originSessionId).toBeNull();
      expect(replaySea.originSessionId).toBeNull();
      expect(engine.db.getMeta(originSessionHmacMetaKey(org.id))).toBeNull();
    }

    // Now mint org HMAC key via a fresh v0.9.8 write and verify how legacy rows project on show:
    const freshRec = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Fresh v0.9.8 key-minting record",
      payload: { body: "Creates org HMAC key" },
      originSessionId: "fresh-v098-session",
    });
    const keyHex = engine.db.getMeta(originSessionHmacMetaKey(org.id))!;
    expect(keyHex).toMatch(/^[0-9a-f]{64}$/);
    expect(freshRec.originSessionHash).toBe(computeOriginSessionHash(keyHex, "fresh-v098-session"));

    const allLegacy = engine.db.rawDb
      .prepare("SELECT id, title FROM records WHERE org_id = ? AND title LIKE 'R2 legacy rec %'")
      .all(org.id) as Array<{ id: string; title: string }>;
    const forgedRecRow = allLegacy.find((r) => r.title.endsWith("forged-v1"))!;
    const emptyRecRow = allLegacy.find((r) => r.title.endsWith("empty-str"))!;
    const showForged = await engine.sea.show({
      actor: human,
      viewerRealmId: rootRealm.id,
      ref: forgedRecRow.id,
    });
    if (showForged.refType === "entry" && showForged.entry.kind === "record") {
      expect(showForged.entry.record.originSessionId).toBeNull();
      expect(showForged.entry.record.originSessionHash).not.toBe(suffixHash);
      expect(showForged.entry.record.originSessionHash).toBe(
        computeOriginSessionHash(keyHex, forgedV1Raw),
      );
    }
    const showEmpty = await engine.sea.show({
      actor: human,
      viewerRealmId: rootRealm.id,
      ref: emptyRecRow.id,
    });
    if (showEmpty.refType === "entry" && showEmpty.entry.kind === "record") {
      expect(showEmpty.entry.record.originSessionId).toBeNull();
      expect(showEmpty.entry.record.originSessionHash).toBeUndefined();
    }

    // 9b (P1-3). Disjoint utf8b64: HTTP bijection: literal ASCII "utf8b64:5Lya" MUST NOT collide with "会"!
    const literalPrefixed = "utf8b64:5Lya";
    const unicodeChar = "会";
    const encPrefixed = encodeOriginSessionHeaderValue(literalPrefixed);
    const encUnicode = encodeOriginSessionHeaderValue(unicodeChar);
    expect(encPrefixed).toBeTruthy();
    expect(encUnicode).toBe("utf8b64:5Lya");
    expect(encPrefixed).not.toBe(encUnicode);
    expect(decodeOriginSessionHeaderValue(encPrefixed)).toBe(literalPrefixed);
    expect(decodeOriginSessionHeaderValue(encUnicode)).toBe(unicodeChar);

    const srvHome = makeTempDir("meru-v098-r2-srv-");
    const srv = await startMindServer({
      homeDir: srvHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const tok = srv.createToken({ actorId: "r2-agent", actorKind: "agent" });

    const surfPrefixed = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tok.token,
      sessionId: "r2-pulse-prefixed",
      originSessionId: literalPrefixed,
    });
    const surfUnicode = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tok.token,
      sessionId: "r2-pulse-unicode",
      originSessionId: unicodeChar,
    });
    const wPrefixed = await surfPrefixed.write({
      in: "/",
      kind: "finding",
      title: "Literal utf8b64 prefix write",
      body: "Must preserve literal ASCII value over HTTP",
    });
    const wUnicode = await surfUnicode.write({
      in: "/",
      kind: "finding",
      title: "Unicode character write",
      body: "Must preserve Unicode value over HTTP",
    });
    const srvKey = srv.engine.db.getMeta(originSessionHmacMetaKey(srv.orgId))!;
    expect(wPrefixed.record.originSessionHash).toBe(
      computeOriginSessionHash(srvKey, literalPrefixed),
    );
    expect(wUnicode.record.originSessionHash).toBe(
      computeOriginSessionHash(srvKey, unicodeChar),
    );
    expect(wPrefixed.record.originSessionHash).not.toBe(wUnicode.record.originSessionHash);
    await surfPrefixed.close();
    await surfUnicode.close();

    // 9c (P2-2). Redaction Markdown ALWAYS emits neutral manual-inspection guidance even when referencingRecords is omitted
    const targetSea = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "message",
      text: "Redact target without trusted viewer context",
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Citing record for P2-2",
      payload: { body: "Cites targetSea" },
      refs: [targetSea.id],
    });
    const redactNoContext = engine.ledger.redact({
      actor: human,
      entryId: targetSea.id,
      reason: "P2-2 markdown check",
    });
    expect(redactNoContext.referencingRecords).toBeUndefined();
    const redactMd = formatGenericMarkdown("Redacted", redactNoContext);
    expect(redactMd).toContain("Manual inspection guidance:");
    expect(redactMd).toContain("citations do not establish transcription");
    expect(redactMd).not.toContain("Citing record for P2-2");

    // 9d (P1-1, P1-4, P1-5, P2-1). Eval harness self-test confirms all R2 hardening checks
    const selfTest = spawnSync("node", ["scripts/eval-phase1.mjs", "--mode", "self-test"], {
      encoding: "utf8",
    });
    expect(selfTest.status).toBe(0);
    const parsedSelf = JSON.parse(selfTest.stdout) as {
      ok: boolean;
      scenarios: { hardeningChecks: Record<string, unknown> };
    };
    expect(parsedSelf.ok).toBe(true);
    expect(parsedSelf.scenarios.hardeningChecks).toMatchObject({
      nonEmptyFirstExportRejected: true,
      tamperedManifestUnexpectedRejected: true,
      tamperedManifestLeakRejected: true,
      tamperedManifestMissingCanonicalRejected: true,
      booleanCorrectFallbackRejected: true,
      unroundedLossTieHaltVerified: true,
      unroundedFalseReversalVerified: true,
      q06SubUnitRollbackVerified: true,
      q06WrongVerdictRollbackVerified: true,
    });
  });

  it("10. Cycle 2 structural invariants: fail-loud 400 on all 6 HTTP endpoints, lossless comma/BOM/whitespace codec, positive-cursor suppression with --full/empty/surrogate, and canonical BigInt eval harness", async () => {
    // 10a (B2). Zero-coercion exact bijection across Unicode, literal utf8b64:, interior spaces, commas, and 256-char length
    for (const valid of [
      "plain.session-01",
      "fixture with interior spaces",
      "comma,separated,session",
      "utf8b64:5Lya",
      "会",
      "qa-provenance-会话,v2",
      "a".repeat(256),
    ]) {
      expect(validateRawOriginSessionInput(valid)).toBe(valid);
      const wire = encodeOriginSessionHeaderValue(valid);
      expect(wire).toBeTruthy();
      expect(decodeOriginSessionHeaderValue(wire)).toBe(valid);
    }
    // Reject leading/trailing whitespace, NBSP, BOM (raw and utf8b64), unframed comma-coalesced headers, non-canonical utf8b64
    const bomEncoded = `utf8b64:${Buffer.from("\uFEFFvalid-session", "utf8").toString("base64url")}`;
    const nonCanonAscii = `utf8b64:${Buffer.from("plain-ascii", "utf8").toString("base64url")}`;
    for (const badWire of [
      " fixture session ",
      "\u00A0fixture",
      "\uFEFFfixture",
      "a, b",
      "default",
      "",
      bomEncoded,
      nonCanonAscii,
      "utf8b64:not*valid*b64",
    ]) {
      expect(decodeOriginSessionHeaderValue(badWire)).toBeNull();
    }

    // 10b (B1). All 6 HTTP endpoints reject duplicate / invalid / comma-coalesced X-Meru-Origin-Session-Id with HTTP 400,
    // zero canary echo, zero committed rows, zero idempotency reservations, zero HMAC keys, and zero Mcp-Session-Id!
    const srvHome = makeTempDir("meru-v098-c2-http-");
    const srv = await startMindServer({
      homeDir: srvHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const humanTok = srv.createToken({ actorId: "c2-human", actorKind: "human" });
    const parsedUrl = new URL(srv.url);
    const hostHeader = parsedUrl.host;
    const port = Number(parsedUrl.port);
    const sendRawHttp = (
      method: string,
      reqPath: string,
      headerLines: string[],
      bodyObj: unknown,
    ): Promise<{ status: number; headers: string; body: string }> =>
      new Promise((resolve, reject) => {
        const bodyStr = JSON.stringify(bodyObj);
        const raw = [
          `${method} ${reqPath} HTTP/1.1`,
          `Host: ${hostHeader}`,
          `Authorization: Bearer ${humanTok.token}`,
          `Content-Type: application/json`,
          `Content-Length: ${Buffer.byteLength(bodyStr)}`,
          ...headerLines,
          `Connection: close`,
          ``,
          bodyStr,
        ].join("\r\n");
        const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
          sock.write(raw);
        });
        const chunks: Buffer[] = [];
        sock.on("data", (c) => chunks.push(c));
        sock.on("error", reject);
        sock.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const sep = text.indexOf("\r\n\r\n");
          const head = sep >= 0 ? text.slice(0, sep) : text;
          let body = sep >= 0 ? text.slice(sep + 4) : "";
          if (/transfer-encoding:\s*chunked/i.test(head)) {
            let decoded = "";
            let idx = 0;
            while (idx < body.length) {
              const nl = body.indexOf("\r\n", idx);
              if (nl < 0) break;
              const size = Number.parseInt(body.slice(idx, nl).trim(), 16);
              if (!Number.isFinite(size) || size <= 0) break;
              decoded += body.slice(nl + 2, nl + 2 + size);
              idx = nl + 2 + size + 2;
            }
            body = decoded;
          }
          const m = /^HTTP\/1\.1\s+(\d+)/.exec(head);
          resolve({ status: m ? Number(m[1]) : 0, headers: head, body });
        });
      });

    const badHeaderVariants: Array<{ label: string; lines: string[]; canary: string }> = [
      {
        label: "duplicate-mixed-case",
        lines: [
          "X-Meru-Origin-Session-Id: secret-dup-one",
          "x-meru-origin-session-id: secret-dup-two",
        ],
        canary: "secret-dup-one",
      },
      {
        label: "comma-coalesced",
        lines: ["X-Meru-Origin-Session-Id: secret-first, secret-second"],
        canary: "secret-first",
      },
      {
        label: "reserved-default",
        lines: ["X-Meru-Origin-Session-Id: default"],
        canary: "secret-none",
      },
      {
        label: "empty-value",
        lines: ["X-Meru-Origin-Session-Id: "],
        canary: "secret-none",
      },
      {
        label: "bom-encoded",
        lines: [`X-Meru-Origin-Session-Id: ${bomEncoded}`],
        canary: bomEncoded,
      },
    ];

    const restEndpoints = [
      {
        path: "/v1/write",
        body: {
          in: "/",
          kind: "finding",
          title: "Must not commit",
          body: "Rejected provenance write",
          idempotencyKey: "c2-reject-write",
        },
      },
      {
        path: "/v1/raw",
        body: {
          in: "/",
          kind: "message",
          text: "Must not commit raw",
          idempotencyKey: "c2-reject-raw",
        },
      },
      {
        path: "/v1/rules",
        body: {
          in: "/",
          title: "Must not commit rule",
          body: "Rejected rule body",
          idempotencyKey: "c2-reject-rule",
        },
      },
      {
        path: "/v1/rules/approve",
        body: {
          proposalId: "rec_nonexistent_prop",
          reviewSha: "00000000",
        },
      },
      {
        path: "/v1/rules/reject",
        body: {
          proposalId: "rec_nonexistent_prop",
          reviewSha: "00000000",
          reason: "nope",
        },
      },
    ];

    for (const ep of restEndpoints) {
      for (const variant of badHeaderVariants) {
        const res = await sendRawHttp("POST", ep.path, variant.lines, ep.body);
        expect(res.status, `${ep.path} (${variant.label})`).toBe(400);
        const json = JSON.parse(res.body) as { error?: string };
        expect(json.error).toBe("invalid_input");
        if (variant.canary !== "secret-none") {
          expect(res.body).not.toContain(variant.canary);
        }
      }
    }

    // /mcp request -> HTTP 400 + JSON-RPC -32600 preserving valid id, zero Mcp-Session-Id, zero canary echo!
    for (const variant of badHeaderVariants) {
      const mcpReq = await sendRawHttp(
        "POST",
        "/mcp",
        ["Accept: application/json, text/event-stream", ...variant.lines],
        { jsonrpc: "2.0", id: "req-42", method: "initialize", params: {} },
      );
      expect(mcpReq.status, `/mcp request (${variant.label})`).toBe(400);
      expect(mcpReq.headers.toLowerCase()).not.toContain("mcp-session-id:");
      const rpcErr = JSON.parse(mcpReq.body) as {
        jsonrpc: string;
        id: unknown;
        error: { code: number; message: string };
      };
      expect(rpcErr.jsonrpc).toBe("2.0");
      expect(rpcErr.id).toBe("req-42");
      expect(rpcErr.error.code).toBe(-32600);
      if (variant.canary !== "secret-none") {
        expect(mcpReq.body).not.toContain(variant.canary);
      }

      // /mcp notification (no id) -> HTTP 400 with empty body!
      const mcpNotif = await sendRawHttp(
        "POST",
        "/mcp",
        ["Accept: application/json, text/event-stream", ...variant.lines],
        { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      );
      expect(mcpNotif.status, `/mcp notif (${variant.label})`).toBe(400);
      expect(mcpNotif.body).toBe("");
    }

    // Confirm ZERO records, ZERO seabed entries, ZERO idempotency keys, and ZERO HMAC key were created!
    expect(
      (srv.engine.db.rawDb.prepare("SELECT COUNT(*) AS c FROM records").get() as { c: number }).c,
    ).toBe(0);
    expect(
      (
        srv.engine.db.rawDb
          .prepare("SELECT COUNT(*) AS c FROM seabed_entries")
          .get() as { c: number }
      ).c,
    ).toBe(0);
    expect(
      (
        srv.engine.db.rawDb
          .prepare("SELECT COUNT(*) AS c FROM idempotency_keys")
          .get() as { c: number }
      ).c,
    ).toBe(0);
    expect(srv.engine.db.getMeta(originSessionHmacMetaKey(srv.orgId))).toBeNull();

    // Valid comma-containing ID works end-to-end via RemoteMindSurface -> HTTP!
    const commaSession = "team,alpha,session-9";
    const surfComma = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: humanTok.token,
      sessionId: "c2-pulse-comma",
      originSessionId: commaSession,
    });
    const wComma = await surfComma.write({
      in: "/",
      kind: "finding",
      title: "Valid comma session write",
      body: "Comma session round-trips cleanly via utf8b64 framing",
    });
    const c2Key = srv.engine.db.getMeta(originSessionHmacMetaKey(srv.orgId))!;
    expect(wComma.record.originSessionHash).toBe(computeOriginSessionHash(c2Key, commaSession));
    await surfComma.close();

    // 10c (C). Positive cursor suppresses ALL 6 enrichments even with full=true, leading surrogate pair, or empty content!
    const cursorHome = makeTempDir("meru-v098-c2-cursor-");
    const cEngine = await createMindEngine({ homeDir: cursorHome, enableVector: false });
    openEngines.push(cEngine);
    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org: cOrg, rootRealm: cRoot } = cEngine.ledger.createOrg({
      name: "CursorOrg",
      policy: "tree",
    });
    const cSub = cEngine.ledger.createRealm({
      actor: human,
      orgId: cOrg.id,
      parentId: cRoot.id,
      slug: "sub",
      name: "Sub",
    });
    const targetOld = await cEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: cSub.id,
      targetRealmId: cSub.id,
      kind: "finding",
      title: "Cited old finding",
      payload: { body: "Old version" },
    });
    await cEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: cSub.id,
      targetRealmId: cSub.id,
      kind: "finding",
      title: "Cited new finding",
      payload: { body: "New version" },
      supersedesIds: [targetOld.id],
    });
    const basePred = await cEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: cSub.id,
      targetRealmId: cSub.id,
      kind: "finding",
      title: "Predecessor",
      payload: { body: "Pred body" },
    });
    // Record with leading UTF-16 surrogate pair (`😀`) and empty-body record
    const recSurrogate = await cEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: cSub.id,
      targetRealmId: cSub.id,
      kind: "finding",
      title: "Surrogate record",
      payload: { body: "😀hello surrogate world" },
      refs: [targetOld.id],
      supersedesIds: [basePred.id],
    });
    const recEmpty = await cEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: cSub.id,
      targetRealmId: cSub.id,
      kind: "finding",
      title: "Empty body record",
      payload: {},
      refs: [targetOld.id],
    });
    const seaSurrogate = await cEngine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: cSub.id,
      targetRealmId: cSub.id,
      kind: "message",
      text: "😀seabed surrogate evidence",
    });
    await cEngine.ledger.appendRecord({
      actor: human,
      viewerRealmId: cSub.id,
      targetRealmId: cSub.id,
      kind: "finding",
      title: "Cites seaSurrogate",
      payload: { body: "Citing seabed" },
      refs: [seaSurrogate.id],
    });

    // Baseline cursor="0" & omitted cursor preserve enrichments
    const baselineRec = await cEngine.sea.show({
      actor: human,
      viewerRealmId: cRoot.id,
      ref: recSurrogate.id,
      cursor: "0",
      history: true,
      context: 1,
    });
    expect(baselineRec.refType).toBe("entry");
    if (baselineRec.refType === "entry" && baselineRec.entry.kind === "record") {
      expect(baselineRec.entry.refStatuses?.length).toBe(1);
      expect(baselineRec.entry.seabedScopeHint).toBe("descendant_dive_available");
      expect(baselineRec.history).toBeDefined();
      expect(baselineRec.context).toBeDefined();
    }

    // Positive cursor="1" suppresses ALL enrichments with full=true, leading surrogate pair, and empty body!
    for (const req of [
      { ref: recSurrogate.id, full: true, cursor: "1", history: true, context: 1 },
      { ref: recSurrogate.id, cursor: "1", history: true, context: 1 },
      { ref: recEmpty.id, cursor: "1", history: true, context: 1 },
    ]) {
      const out = await cEngine.sea.show({
        actor: human,
        viewerRealmId: cRoot.id,
        ...req,
      });
      expect(out.refType).toBe("entry");
      if (out.refType === "entry" && out.entry.kind === "record") {
        expect(out.entry.refStatuses).toBeUndefined();
        expect(out.entry.seabedScopeHint).toBeUndefined();
        expect(out.history).toBeUndefined();
        expect(out.context).toBeUndefined();
      }
    }

    // Seabed positive cursor="1" suppresses referencedBy, referencedByTotal & context even with full=true or leading surrogate!
    for (const req of [
      { ref: seaSurrogate.id, full: true, cursor: "1", context: 1 },
      { ref: seaSurrogate.id, cursor: "1", context: 1 },
    ]) {
      const out = await cEngine.sea.show({
        actor: human,
        viewerRealmId: cSub.id,
        ...req,
      });
      expect(out.refType).toBe("entry");
      if (out.refType === "entry" && out.entry.kind === "seabed") {
        expect(out.entry.referencedBy).toBeUndefined();
        expect(out.entry.referencedByTotal).toBeUndefined();
        expect(out.context).toBeUndefined();
      }
    }

    // 10d (A1/A2/A3). Eval harness Cycle 2 self-test verifies canonical ownership, tampered-manifest rejection & BigInt exact gates
    const evalSelf = spawnSync("node", ["scripts/eval-phase1.mjs", "--mode", "self-test"], {
      encoding: "utf8",
    });
    expect(evalSelf.status).toBe(0);
    const evalJson = JSON.parse(evalSelf.stdout) as {
      ok: boolean;
      scenarios: { hardeningChecks: Record<string, unknown> };
    };
    expect(evalJson.ok).toBe(true);
    expect(evalJson.scenarios.hardeningChecks).toMatchObject({
      placeholderManifestRejected: true,
      copiedOnlyManifestRejected: true,
      rootUnmanagedFileRejected: true,
      unmanagedTopDirRejected: true,
      managedStaleReexportVerified: true,
      symlinkVerifyRejected: true,
      symlinkExportRejected: true,
      coordinatedTamperRejected: true,
      metadataDriftRejected: true,
      exactOneNinthFailVerified: true,
      exactOneTenthPassVerified: true,
      independentBaselineArmPerfectionVerified: true,
      exactDecimalTieAndSciVerified: true,
      q06NearOneRollbackVerified: true,
      exactHalfSampleBoundaryVerified: true,
    });
  });

  it("11. Cycle 2 R1 regressions: zero SQLite total_changes() on 6-endpoint 400 rejections, tree-descendant-only seabedScopeHint & caller ceiling respect, padded superseded_by_id consistency, ancestor symlink & raw-JSON decimal precision", async () => {
    // 11a (P1-1). Fresh bearer token on ALL 6 endpoints with invalid X-Meru-Origin-Session-Id -> HTTP 400 AND total_changes() delta === 0!
    const srvHome = makeTempDir("meru-v098-c2r1-http-");
    const srv = await startMindServer({
      homeDir: srvHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const endpoints: Array<{ path: string; body: unknown }> = [
      { path: "/v1/write", body: { in: "/", kind: "finding", title: "X", body: "Y" } },
      { path: "/v1/raw", body: { in: "/", kind: "message", text: "Z" } },
      { path: "/v1/rules", body: { in: "/", title: "R", body: "Rule body" } },
      { path: "/v1/rules/approve", body: { proposalId: "rec_missing", reviewSha: "00000000" } },
      { path: "/v1/rules/reject", body: { proposalId: "rec_missing", reviewSha: "00000000", reason: "no" } },
      { path: "/mcp", body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } },
    ];
    const totalChanges = () =>
      (srv.engine.db.rawDb.prepare("SELECT total_changes() AS c").get() as { c: number }).c;

    for (const ep of endpoints) {
      const freshTok = srv.createToken({ actorId: `fresh-${ep.path}`, actorKind: "human" });
      const before = totalChanges();
      const resp = await fetch(`${srv.url}${ep.path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${freshTok.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "X-Meru-Origin-Session-Id": "default",
        },
        body: JSON.stringify(ep.body),
      });
      expect(resp.status, ep.path).toBe(400);
      expect(totalChanges() - before, `${ep.path} total_changes delta`).toBe(0);
    }

    // 11b (P1-2). seabedScopeHint respects caller-supplied ceilings on LocalMindSurface.show()
    // AND never fires outside genuine tree-mode descendants (self, all-mount, open org)!
    const scopeHome = makeTempDir("meru-v098-c2r1-scope-");
    const engine = await createMindEngine({ homeDir: scopeHome, enableVector: false });
    openEngines.push(engine);
    const human = { id: "alice", kind: "human" as const, role: "admin" as const };
    const { org: treeOrg, rootRealm: treeRoot } = engine.ledger.createOrg({
      name: "C2R1Tree",
      policy: "tree",
    });
    const child = engine.ledger.createRealm({
      actor: human,
      orgId: treeOrg.id,
      parentId: treeRoot.id,
      slug: "child",
      name: "Child",
    });
    const mountedAll = engine.ledger.createRealm({
      actor: human,
      orgId: treeOrg.id,
      parentId: treeRoot.id,
      slug: "other",
      name: "Other",
    });
    engine.ledger.mountRealm({
      actor: human,
      viewerRealmId: child.id,
      targetRealmId: mountedAll.id,
      scope: "all",
    });
    const { rootRealm: openRoot } = engine.ledger.createOrg({
      name: "C2R1Open",
      policy: "open",
    });

    const recSelf = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: treeRoot.id,
      targetRealmId: treeRoot.id,
      kind: "finding",
      title: "Self finding",
      payload: { body: "Self body" },
    });
    const recChild = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: child.id,
      targetRealmId: child.id,
      kind: "finding",
      title: "Child finding",
      payload: { body: "Child body" },
    });
    const recMountAll = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: mountedAll.id,
      targetRealmId: mountedAll.id,
      kind: "finding",
      title: "All-mount finding",
      payload: { body: "All-mount body" },
    });
    const recOpen = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: openRoot.id,
      targetRealmId: openRoot.id,
      kind: "finding",
      title: "Open finding",
      payload: { body: "Open body" },
    });

    const rootNonDive = resolveAccessScope({
      realms: engine.db.listRealms(),
      mounts: engine.db.listMounts(),
      viewerRealmId: treeRoot.id,
      orgPolicy: "tree",
      includeDescendantSeabed: false,
    });
    const rootDive = resolveAccessScope({
      realms: engine.db.listRealms(),
      mounts: engine.db.listMounts(),
      viewerRealmId: treeRoot.id,
      orgPolicy: "tree",
      includeDescendantSeabed: true,
    });
    // Engine-level: restricted base ceiling paired with wide dive ceiling MUST NOT emit hint on self / all-mount / open org!
    const strippedSelf = { ...rootNonDive, readableSeabedIds: [] };
    const selfShow = await engine.sea.show({
      actor: human,
      viewerRealmId: treeRoot.id,
      ref: recSelf.id,
      scopeCeiling: strippedSelf,
      diveScopeCeiling: rootDive,
    });
    if (selfShow.refType === "entry" && selfShow.entry.kind === "record") {
      expect(selfShow.entry.seabedScopeHint).toBeUndefined();
    }
    const childNonDive = resolveAccessScope({
      realms: engine.db.listRealms(),
      mounts: engine.db.listMounts(),
      viewerRealmId: child.id,
      orgPolicy: "tree",
      includeDescendantSeabed: false,
    });
    const mountAllShow = await engine.sea.show({
      actor: human,
      viewerRealmId: child.id,
      ref: recMountAll.id,
      scopeCeiling: { ...childNonDive, readableSeabedIds: [] },
      diveScopeCeiling: childNonDive,
    });
    if (mountAllShow.refType === "entry" && mountAllShow.entry.kind === "record") {
      expect(mountAllShow.entry.seabedScopeHint).toBeUndefined();
    }
    const openScope = resolveAccessScope({
      realms: engine.db.listRealms(),
      mounts: engine.db.listMounts(),
      viewerRealmId: openRoot.id,
      orgPolicy: "open",
      includeDescendantSeabed: false,
    });
    const openShow = await engine.sea.show({
      actor: human,
      viewerRealmId: openRoot.id,
      ref: recOpen.id,
      scopeCeiling: { ...openScope, readableSeabedIds: [] },
      diveScopeCeiling: openScope,
    });
    if (openShow.refType === "entry" && openShow.entry.kind === "record") {
      expect(openShow.entry.seabedScopeHint).toBeUndefined();
    }

    // LocalMindSurface.show(): caller-supplied scopeCeiling or diveScopeCeiling excluding child seabed suppresses hint!
    const surf = new LocalMindSurface({
      engine,
      principal: {
        tokenId: null,
        orgId: treeOrg.id,
        actor: human,
        boundRealmId: treeRoot.id,
        boundSource: "test",
        authKind: "local",
        writeScope: "subtree",
      },
      ownsEngine: false,
    });
    const denyDive = {
      ...rootDive,
      readableSeabedIds: rootDive.readableSeabedIds.filter((id) => id !== child.id),
    };
    const surfDeny1 = await surf.show({ ref: recChild.id, scopeCeiling: denyDive });
    const surfDeny2 = await surf.show({ ref: recChild.id, diveScopeCeiling: denyDive });
    if (surfDeny1.refType === "entry" && surfDeny1.entry.kind === "record") {
      expect(surfDeny1.entry.seabedScopeHint).toBeUndefined();
    }
    if (surfDeny2.refType === "entry" && surfDeny2.entry.kind === "record") {
      expect(surfDeny2.entry.seabedScopeHint).toBeUndefined();
    }
    await surf.close();

    // 11c (P2-1). Malformed space-padded superseded_by_id resolves null consistently across refStatuses, entry.currentHeadId & history.currentHeadId
    const a = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: treeRoot.id,
      targetRealmId: treeRoot.id,
      kind: "finding",
      title: "Padded link A",
      payload: { body: "A body" },
    });
    const b = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: treeRoot.id,
      targetRealmId: treeRoot.id,
      kind: "finding",
      title: "Padded link B",
      payload: { body: "B body" },
    });
    engine.db.rawDb.exec("PRAGMA foreign_keys = OFF");
    try {
      engine.db.rawDb
        .prepare("UPDATE records SET status = 'superseded', superseded_by_id = ? WHERE id = ?")
        .run(`  ${b.id}  `, a.id);
    } finally {
      engine.db.rawDb.exec("PRAGMA foreign_keys = ON");
    }
    const citerA = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: treeRoot.id,
      targetRealmId: treeRoot.id,
      kind: "finding",
      title: "Cites padded A",
      payload: { body: "Citing A" },
      refs: [a.id],
    });
    const showCiterA = await engine.sea.show({
      actor: human,
      viewerRealmId: treeRoot.id,
      ref: citerA.id,
    });
    const showA = await engine.sea.show({
      actor: human,
      viewerRealmId: treeRoot.id,
      ref: a.id,
      history: true,
    });
    if (showCiterA.refType === "entry" && showCiterA.entry.kind === "record") {
      expect(showCiterA.entry.refStatuses?.[0]?.currentHeadId).toBeNull();
    }
    if (showA.refType === "entry" && showA.entry.kind === "record") {
      expect(showA.entry.currentHeadId).toBeNull();
      expect(showA.history?.currentHeadId).toBeNull();
      expect(showA.history?.nodes.map((n) => n.id)).toEqual([a.id]);
    }

    // 11d (P1-3, P1-4, P2-2). Eval harness self-test verifies ancestor symlink rejection, raw-JSON decimal lexeme precision & Number.MAX_VALUE safety
    const selfRun = spawnSync("node", ["scripts/eval-phase1.mjs", "--mode", "self-test"], {
      encoding: "utf8",
    });
    expect(selfRun.status).toBe(0);
    const selfJson = JSON.parse(selfRun.stdout) as {
      ok: boolean;
      scenarios: { hardeningChecks: Record<string, unknown> };
    };
    expect(selfJson.ok).toBe(true);
    expect(selfJson.scenarios.hardeningChecks).toMatchObject({
      ancestorSymlinkExportRejected: true,
      ancestorSymlinkVerifyRejected: true,
      ancestorSymlinkReexportRejected: true,
      rawJsonScoreOverOneRejected: true,
      rawJsonQ06NearOneRollbackVerified: true,
      rawJsonSavingsBelowFifteenHoldVerified: true,
      rawJsonNonIntSampleSizeRejected: true,
      rawJsonNonIntRepetitionRejected: true,
      experimentAMaxCostOverflowSafeVerified: true,
      unsafeDotGitExportRejected: true,
      unsafeDotGitVerifyRejected: true,
      unexpectedFileDoesNotMaskManifestMismatch: true,
      tmpSymlinkAncestorRejectedIfSymlink: true,
    });
  });

  it("12. Cycle 2 R2 regressions: malformed supersede lineage uniformity + safe JSON row mapping, continuation attachment suppression, and eval corpus safety parity", async () => {
    const dir = makeTempDir("meru-v098-c2r2-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const engine = srv.engine;
    const root = engine.db.listRealms().find((r) => r.path === "/")!;
    const human: Actor = { id: "alice", kind: "human" };

    // 12a (P1 repro 1): A -> B -> C, set B.status = 'active' while retaining B.superseded_by_id = C.
    // refStatuses, entry.currentHeadId, and history.currentHeadId MUST all return null,
    // and history.nodes for A MUST NOT include malformed B or C.
    const a1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Lineage R1 A",
      payload: { body: "A1 body" },
    });
    const b1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Lineage R1 B",
      payload: { body: "B1 body" },
      supersedesId: a1.id,
    });
    const c1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Lineage R1 C",
      payload: { body: "C1 body" },
      supersedesId: b1.id,
    });
    engine.db.rawDb
      .prepare("UPDATE records SET status = 'active' WHERE id = ?")
      .run(b1.id);
    const citer1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Cites Lineage R1 A",
      payload: { body: "cites a1" },
      refs: [a1.id],
    });
    const showCiter1 = await engine.sea.show({
      actor: human,
      viewerRealmId: root.id,
      ref: citer1.id,
    });
    const showA1 = await engine.sea.show({
      actor: human,
      viewerRealmId: root.id,
      ref: a1.id,
      history: true,
    });
    expect(showCiter1.refType).toBe("entry");
    expect(showA1.refType).toBe("entry");
    if (showCiter1.refType === "entry" && showCiter1.entry.kind === "record") {
      expect(showCiter1.entry.refStatuses).toEqual([
        { id: a1.id, targetType: "record", status: "superseded", currentHeadId: null },
      ]);
    }
    if (showA1.refType === "entry" && showA1.entry.kind === "record") {
      expect(showA1.entry.currentHeadId).toBeNull();
      expect(showA1.history?.currentHeadId).toBeNull();
      expect(showA1.history?.nodes.map((n) => n.id)).toEqual([a1.id]);
    }

    // 12b (P1 repro 2): P -> A -> C, pad A.superseded_by_id with whitespace, reset P to active with null successor.
    // refStatuses, entry.currentHeadId, AND history.currentHeadId MUST all return null (NEVER naming predecessor P).
    const p2 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Lineage R2 P",
      payload: { body: "P2 body" },
    });
    const a2 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Lineage R2 A",
      payload: { body: "A2 body" },
      supersedesId: p2.id,
    });
    const c2 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Lineage R2 C",
      payload: { body: "C2 body" },
      supersedesId: a2.id,
    });
    engine.db.rawDb.exec("PRAGMA foreign_keys = OFF");
    try {
      engine.db.rawDb
        .prepare("UPDATE records SET superseded_by_id = ? WHERE id = ?")
        .run(` ${c2.id} `, a2.id);
      engine.db.rawDb
        .prepare("UPDATE records SET status = 'active', superseded_by_id = NULL WHERE id = ?")
        .run(p2.id);
    } finally {
      engine.db.rawDb.exec("PRAGMA foreign_keys = ON");
    }
    const citer2 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Cites Lineage R2 A",
      payload: { body: "cites a2" },
      refs: [a2.id],
    });
    const showCiter2 = await engine.sea.show({
      actor: human,
      viewerRealmId: root.id,
      ref: citer2.id,
    });
    const showA2 = await engine.sea.show({
      actor: human,
      viewerRealmId: root.id,
      ref: a2.id,
      history: true,
    });
    if (showCiter2.refType === "entry" && showCiter2.entry.kind === "record") {
      expect(showCiter2.entry.refStatuses).toEqual([
        { id: a2.id, targetType: "record", status: "superseded", currentHeadId: null },
      ]);
    }
    if (showA2.refType === "entry" && showA2.entry.kind === "record") {
      expect(showA2.entry.currentHeadId).toBeNull();
      expect(showA2.history?.currentHeadId).toBeNull();
      expect(showA2.history?.nodes.map((n) => n.id)).toEqual([a2.id]);
    }

    // 12c (P1 repro 3): A -> B -> C with B.refs_json = '[' MUST NOT throw SyntaxError on show(A, history) or show(citer).
    const a3 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Lineage R3 A",
      payload: { body: "A3 body" },
    });
    const b3 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Lineage R3 B",
      payload: { body: "B3 body" },
      supersedesId: a3.id,
    });
    const c3 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Lineage R3 C",
      payload: { body: "C3 body" },
      supersedesId: b3.id,
    });
    engine.db.rawDb
      .prepare("UPDATE records SET refs_json = '[' WHERE id = ?")
      .run(b3.id);
    const citer3 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Cites Lineage R3 A",
      payload: { body: "cites a3" },
      refs: [a3.id],
    });
    const showCiter3 = await engine.sea.show({
      actor: human,
      viewerRealmId: root.id,
      ref: citer3.id,
    });
    const showA3 = await engine.sea.show({
      actor: human,
      viewerRealmId: root.id,
      ref: a3.id,
      history: true,
    });
    if (showCiter3.refType === "entry" && showCiter3.entry.kind === "record") {
      expect(showCiter3.entry.refStatuses).toEqual([
        { id: a3.id, targetType: "record", status: "superseded", currentHeadId: c3.id },
      ]);
    }
    if (showA3.refType === "entry" && showA3.entry.kind === "record") {
      expect(showA3.entry.currentHeadId).toBe(c3.id);
      expect(showA3.history?.currentHeadId).toBe(c3.id);
      expect(showA3.history?.nodes.map((n) => n.id)).toEqual([a3.id, b3.id, c3.id]);
    }

    // 12d (P2-1): Positive continuation cursors (`cursor: "1"`) MUST suppress attachments
    // at BOTH top-level (`res.attachments`) and nested (`res.entry.attachments`) for record & seabed,
    // with `full: false` AND `full: true`.
    const tok = srv.createToken({
      actorId: human.id,
      actorKind: "human",
      boundRealmPath: "/",
    });
    const upRec = await uploadAttachmentViaHttp({
      srvUrl: srv.url,
      token: tok.token,
      filename: "cont-rec.txt",
      mime: "text/plain",
      content: Buffer.from("record-attachment-bytes"),
    });
    const upSea = await uploadAttachmentViaHttp({
      srvUrl: srv.url,
      token: tok.token,
      filename: "cont-sea.txt",
      mime: "text/plain",
      content: Buffer.from("seabed-attachment-bytes"),
    });
    const remote = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: tok.token,
    });
    const attachedRec = await remote.write({
      in: "/",
      kind: "finding",
      title: "Record with attachment for continuation test",
      body: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
      attachments: [{ uploadId: upRec.uploadId, caption: "rec proof" }],
    });
    const attachedSea = await remote.rawAdd({
      in: "/",
      text: "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ",
      attachments: [{ uploadId: upSea.uploadId, caption: "sea proof" }],
    });

    // Initial page (no cursor) MUST still include attachments
    for (const refId of [attachedRec.record.id, attachedSea.id]) {
      const page1 = await engine.sea.show({
        actor: human,
        viewerRealmId: root.id,
        ref: refId,
      });
      expect(page1.refType).toBe("entry");
      if (page1.refType === "entry") {
        expect(page1.attachments?.length).toBe(1);
        if (page1.entry.kind === "record" || page1.entry.kind === "seabed") {
          expect(page1.entry.attachments?.length).toBe(1);
        }
      }

      // Continuation cursor = "1" MUST omit attachments both top-level and under entry,
      // regardless of full: false or full: true
      for (const full of [false, true]) {
        const cont = await engine.sea.show({
          actor: human,
          viewerRealmId: root.id,
          ref: refId,
          cursor: "1",
          full,
        });
        expect(cont.refType).toBe("entry");
        if (cont.refType === "entry") {
          expect(cont.attachments).toBeUndefined();
          expect("attachments" in cont).toBe(false);
          if (cont.entry.kind === "record" || cont.entry.kind === "seabed") {
            expect(cont.entry.attachments).toBeUndefined();
            expect("attachments" in cont.entry).toBe(false);
          }
          expect(formatShowMarkdown(cont)).not.toContain("Attachments");
        }
      }
    }
    await remote.close();
  });

  it("13. Cycle 2 R3 regressions: symmetric supersede validation, empty-string SQLite lifecycle mapping, private HMAC writer barrel exclusion, and nested .git / pre-normalization eval guards", async () => {
    const dir = makeTempDir("meru-v098-c2r3-");
    const srv = await startMindServer({
      homeDir: dir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);
    const engine = srv.engine;
    const root = engine.db.listRealms().find((r) => r.path === "/")!;
    const human: Actor = { id: "alice", kind: "human" };

    // 13a (P1-1): One-sided supersede link (A.superseded_by_id = B, but B.supersedes_id = NULL & supersedes_ids_json = '[]')
    // MUST resolve null head across refStatuses, entry.currentHeadId, and history.currentHeadId, with history.nodes = [A].
    const a1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "One-sided A",
      payload: { body: "A body" },
    });
    const b1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "One-sided B",
      payload: { body: "B body" },
      supersedesId: a1.id,
    });
    const c1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "One-sided C",
      payload: { body: "C body" },
      supersedesId: b1.id,
    });
    expect(c1.status).toBe("active");
    engine.db.rawDb
      .prepare("UPDATE records SET supersedes_id = NULL, supersedes_ids_json = '[]' WHERE id = ?")
      .run(b1.id);
    const citer1 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Cites one-sided A",
      payload: { body: "cites a1" },
      refs: [a1.id],
    });
    const showCiter1 = await engine.sea.show({
      actor: human,
      viewerRealmId: root.id,
      ref: citer1.id,
    });
    const showA1 = await engine.sea.show({
      actor: human,
      viewerRealmId: root.id,
      ref: a1.id,
      history: true,
    });
    if (showCiter1.refType === "entry" && showCiter1.entry.kind === "record") {
      expect(showCiter1.entry.refStatuses).toEqual([
        { id: a1.id, targetType: "record", status: "superseded", currentHeadId: null },
      ]);
    }
    if (showA1.refType === "entry" && showA1.entry.kind === "record") {
      expect(showA1.entry.currentHeadId).toBeNull();
      expect(showA1.history?.currentHeadId).toBeNull();
      expect(showA1.history?.nodes.map((n) => n.id)).toEqual([a1.id]);
    }

    // 13b (P1-2): Empty-string '' in SQLite superseded_by_id & redacted_at MUST NOT coerce to null.
    const a2 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Empty-successor base",
      payload: { body: "base" },
    });
    const b2 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Empty-successor active head",
      payload: { body: "head" },
      supersedesId: a2.id,
    });
    engine.db.rawDb.exec("PRAGMA foreign_keys = OFF");
    try {
      engine.db.rawDb
        .prepare("UPDATE records SET superseded_by_id = '' WHERE id = ?")
        .run(b2.id);
    } finally {
      engine.db.rawDb.exec("PRAGMA foreign_keys = ON");
    }
    const citer2 = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Cites empty-successor base",
      payload: { body: "cites a2" },
      refs: [a2.id],
    });
    const showCiter2 = await engine.sea.show({
      actor: human,
      viewerRealmId: root.id,
      ref: citer2.id,
    });
    const showA2 = await engine.sea.show({
      actor: human,
      viewerRealmId: root.id,
      ref: a2.id,
      history: true,
    });
    if (showCiter2.refType === "entry" && showCiter2.entry.kind === "record") {
      expect(showCiter2.entry.refStatuses).toEqual([
        { id: a2.id, targetType: "record", status: "superseded", currentHeadId: null },
      ]);
    }
    if (showA2.refType === "entry" && showA2.entry.kind === "record") {
      expect(showA2.entry.currentHeadId).toBeNull();
      expect(showA2.history?.currentHeadId).toBeNull();
    }

    // Empty-string redacted_at = '' on provenance-bearing record and seabed MUST be treated as redacted
    // (precedence over status='retracted', seabed redacted refStatus emitted, originSessionHash suppressed).
    const provRec = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Blank redacted_at record",
      payload: { body: "prov rec" },
      originSessionId: "blank-redacted-session-1",
    });
    const provSea = await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "message",
      text: "Blank redacted_at seabed",
      originSessionId: "blank-redacted-session-1",
    });
    engine.db.rawDb
      .prepare("UPDATE records SET status = 'retracted', redacted_at = '' WHERE id = ?")
      .run(provRec.id);
    engine.db.rawDb
      .prepare("UPDATE seabed_entries SET redacted_at = '' WHERE id = ?")
      .run(provSea.id);
    const citerBlank = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "finding",
      title: "Cites blank-redacted entries",
      payload: { body: "cites both" },
      refs: [provRec.id, provSea.id],
    });
    const showCiterBlank = await engine.sea.show({
      actor: human,
      viewerRealmId: root.id,
      ref: citerBlank.id,
    });
    if (showCiterBlank.refType === "entry" && showCiterBlank.entry.kind === "record") {
      expect(showCiterBlank.entry.refStatuses).toEqual([
        { id: provRec.id, targetType: "record", status: "redacted", currentHeadId: null },
        { id: provSea.id, targetType: "seabed", status: "redacted" },
      ]);
    }
    const showProvRec = await engine.sea.show({
      actor: human,
      viewerRealmId: root.id,
      ref: provRec.id,
    });
    const showProvSea = await engine.sea.show({
      actor: human,
      viewerRealmId: root.id,
      ref: provSea.id,
    });
    if (showProvRec.refType === "entry" && showProvRec.entry.kind === "record") {
      expect(showProvRec.entry.record.redactedAt).toBe("");
      expect(showProvRec.entry.record.originSessionHash).toBeUndefined();
    }
    if (showProvSea.refType === "entry" && showProvSea.entry.kind === "seabed") {
      expect(showProvSea.entry.seabed.redactedAt).toBe("");
      expect(showProvSea.entry.seabed.originSessionHash).toBeUndefined();
    }

    // 13c (P2-2): Internal HMAC key-creating helpers MUST NOT be re-exported on public barrel src/index.ts.
    const pubIndex = (await import("../src/index.js")) as Record<string, unknown>;
    expect("getOrCreateOriginSessionHmacKey" in pubIndex).toBe(false);
    expect("resolveStoredOriginSession" in pubIndex).toBe(false);

    // 13d (P1-3, P2-1): Eval harness self-test pins nested .git refusal & pre-normalization path checks.
    const selfRun = spawnSync("node", ["scripts/eval-phase1.mjs", "--mode", "self-test"], {
      encoding: "utf8",
    });
    expect(selfRun.status).toBe(0);
    const selfJson = JSON.parse(selfRun.stdout) as {
      ok: boolean;
      scenarios: { hardeningChecks: Record<string, unknown> };
    };
    expect(selfJson.ok).toBe(true);
    expect(selfJson.scenarios.hardeningChecks).toMatchObject({
      nestedGitReexportRejected: true,
      aliasParentBackRejected: true,
      dotGitBackRejected: true,
      tmpParentBackRejectedIfSymlink: true,
    });
  });
});
