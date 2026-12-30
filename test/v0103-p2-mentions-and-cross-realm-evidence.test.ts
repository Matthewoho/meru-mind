import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMindEngine,
  formatShowMarkdown,
  type Actor,
  type MindEngine,
} from "../src/index.js";

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];

const humanAlice: Actor = {
  id: "alice",
  kind: "human",
  role: "admin",
};

const agentOps: Actor = {
  id: "agent-ops",
  kind: "agent",
  family: "codex",
};

const agentInfra: Actor = {
  id: "agent-infra",
  kind: "agent",
  family: "codex",
};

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

afterEach(async () => {
  while (openEngines.length > 0) {
    await openEngines.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.10.3 Commit 3 (P2): Read-Time relatedMentions & Cross-Realm Live Evidence", () => {
  it("1. project:*-bound records mentioning service:canvas-service surface in relatedMentions with ZERO governance/rule/digest/entry_objects pollution", async () => {
    const homeDir = makeTempDir("meru-v0103-p2-t1-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P2CanvasOrg",
      policy: "tree",
    });
    const engRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "eng",
      name: "Engineering",
      actor: humanAlice,
    });

    const projectObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: engRealm.id,
      targetRealmRef: "/eng",
      kind: "project",
      name: "frontend-platform",
    });
    const canvasObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: engRealm.id,
      targetRealmRef: "/eng",
      kind: "service",
      name: "canvas-service",
    });

    // Attach an object-scoped binding rule specifically to service:canvas-service
    const canvasRule = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: engRealm.id,
      targetRealmId: engRealm.id,
      kind: "rule",
      title: "Canvas service requires canary before rollout",
      payload: { body: "Run 5% canary on canvas-service before 100% traffic." },
      objectIds: [canvasObj.id],
    });

    const showBefore = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: engRealm.id,
      ref: "service:canvas-service",
    });
    expect(showBefore.refType).toBe("object");
    const digestBefore =
      showBefore.refType === "object"
        ? showBefore.card.applicableGuidance?.digest
        : undefined;
    expect(digestBefore).toBeTruthy();

    // Write a finding AND a decision bound ONLY to project:frontend-platform that explicitly mention canvas-service
    const projFinding = await engine.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: engRealm.id,
      targetRealmId: engRealm.id,
      kind: "finding",
      title: "canvas-service WebGL memory spike under 4K export",
      payload: {
        body: "Observed 1.8 GB RSS spike in canvas-service during batch PNG export.",
      },
      objectIds: [projectObj.id],
    });
    const projDecision = await engine.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: engRealm.id,
      targetRealmId: engRealm.id,
      kind: "decision",
      appliesWhen: "When configuring export worker concurrency for frontend-platform",
      title: "Cap canvas-service batch export concurrency to 4",
      payload: {
        body: "Keeping canvas-service worker pool at 4 avoids OOM kills.",
      },
      objectIds: [projectObj.id],
    });

    const showAfter = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: engRealm.id,
      ref: "service:canvas-service",
    });
    expect(showAfter.refType).toBe("object");
    if (showAfter.refType !== "object") throw new Error("Expected object card");

    // 1a. Both project-bound records appear in relatedMentions (decision ranked before finding)
    expect(showAfter.card.relatedMentions).toBeDefined();
    expect(showAfter.card.relatedMentions!.totalCount).toBe(2);
    expect(showAfter.card.relatedMentions!.truncated).toBe(false);
    expect(showAfter.card.relatedMentions!.items.map((x) => x.id)).toEqual([
      projDecision.id,
      projFinding.id,
    ]);
    expect(showAfter.card.relatedMentions!.items[0]).toMatchObject({
      id: projDecision.id,
      kind: "decision",
      realmPath: "/eng",
      matchedForm: "canvas-service",
      boundObjectRefs: ["project:frontend-platform"],
    });

    // 1b. STRICT GOVERNANCE ISOLATION:
    // - NEVER written to entry_objects for canvasObj
    const linkedIds = engine.db.listEntryIdsForObjects(org.id, [canvasObj.id]);
    expect(linkedIds).not.toContain(projFinding.id);
    expect(linkedIds).not.toContain(projDecision.id);
    // - NEVER enters Active Decisions, Recent Findings, or formal bound counts
    expect(showAfter.card.activeDecisions.totalCount).toBe(0);
    expect(showAfter.card.recentFindings.totalCount).toBe(0);
    expect(showAfter.card.counts.viaObject).toBe(1); // Only canvasRule is formally bound
    expect(showAfter.card.counts.total).toBe(1);
    // - NEVER alters guidance digest or object-scoped rules
    expect(showAfter.card.applicableGuidance?.digest).toBe(digestBefore);
    expect(showAfter.card.rules.map((r) => r.id)).toEqual([canvasRule.id]);
    // - Opening the project-bound record does NOT pull in canvas-service's object-scoped rule!
    const showProjRec = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: engRealm.id,
      ref: projFinding.id,
    });
    expect(showProjRec.refType).toBe("entry");
    const recRuleIds = (showProjRec.applicableGuidance?.rules ?? []).map(
      (r) => r.id,
    );
    expect(recRuleIds).not.toContain(canvasRule.id);

    // Markdown clearly labels relatedMentions as non-binding
    const md = formatShowMarkdown(showAfter);
    expect(md).toContain("## 相关提及 (2/2，非绑定)");
    expect(md).toContain(projDecision.id);
    expect(md).toContain(projFinding.id);
  });

  it("2. --about none (aboutExplicitNone) records are excluded from relatedMentions while remaining searchable via FTS", async () => {
    const homeDir = makeTempDir("meru-v0103-p2-t2-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "P2ExplicitNoneOrg",
      policy: "open",
    });
    engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "canvas-service",
    });

    const optOutRec = await engine.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "General note mentioning canvas-service casually",
      payload: {
        body: "Unlike canvas-service, this note opted out via about none.",
      },
      aboutExplicitNone: true,
    });

    const showObj = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      ref: "service:canvas-service",
    });
    expect(showObj.refType).toBe("object");
    if (showObj.refType === "object") {
      expect(showObj.card.relatedMentions).toBeUndefined();
      expect(formatShowMarkdown(showObj)).not.toContain("## 相关提及");
    }

    // Still searchable via FTS search!
    const searchRes = await engine.sea.search({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      query: "canvas-service opted out",
      limit: 10,
    });
    expect(searchRes.items.map((x) => x.id)).toContain(optOutRec.id);
  });

  it("3. Late-created object and newly added alias immediately discover older records on read with ZERO backfill; ambiguous aliases are tracked in skippedAmbiguousAliases", async () => {
    const homeDir = makeTempDir("meru-v0103-p2-t3-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P2ZeroBackfillOrg",
      policy: "tree",
    });
    const realmA = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-a",
      name: "Team A",
      actor: humanAlice,
    });
    const realmB = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-b",
      name: "Team B",
      actor: humanAlice,
    });

    const catchAllProj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      targetRealmRef: "/team-a",
      kind: "project",
      name: "platform-ops",
    });

    // Write records BEFORE the target service object or alias even exists!
    const olderByName = await engine.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: realmA.id,
      targetRealmId: realmA.id,
      kind: "finding",
      title: "render-pipeline latency regression after upgrade",
      payload: { body: "render-pipeline p99 jumped from 120ms to 480ms." },
      objectIds: [catchAllProj.id],
    });
    const olderByAlias = await engine.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: realmA.id,
      targetRealmId: realmA.id,
      kind: "finding",
      title: "渲染管线队列堆积告警排查",
      payload: { body: "渲染管线消费线程死锁导致积压。" },
      objectIds: [catchAllProj.id],
    });
    const sharedTermRec = await engine.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: realmA.id,
      targetRealmId: realmA.id,
      kind: "finding",
      title: "Shared gateway-hub timeout note",
      payload: { body: "gateway-hub saw transient resets." },
      objectIds: [catchAllProj.id],
    });

    // Now create service:render-pipeline LATER — zero backfill!
    const lateObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      targetRealmRef: "/team-a",
      kind: "service",
      name: "render-pipeline",
    });

    const show1 = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: realmA.id,
      ref: "service:render-pipeline",
    });
    expect(show1.refType).toBe("object");
    if (show1.refType === "object") {
      expect(show1.card.relatedMentions?.items.map((x) => x.id)).toEqual([
        olderByName.id,
      ]);
      expect(show1.card.relatedMentions?.items[0]?.matchedForm).toBe(
        "render-pipeline",
      );
    }

    // Add explicit alias "渲染管线" later — immediately discovers olderByAlias on next read!
    engine.objects.updateObjectAliases({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      objectId: lateObj.id,
      add: ["渲染管线", "gateway-hub"],
    });

    // Another visible object in /team-a ALSO registers "gateway-hub" -> ambiguous!
    const peerObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: realmA.id,
      targetRealmRef: "/team-a",
      kind: "service",
      name: "edge-router",
      aliases: ["gateway-hub"],
    });
    expect(peerObj.id).toBeTruthy();

    // Hidden sibling /team-b object registers "渲染管线" — must NOT make /team-a reader treat it as ambiguous!
    engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: realmB.id,
      targetRealmRef: "/team-b",
      kind: "service",
      name: "shadow-renderer",
      aliases: ["渲染管线"],
    });

    const show2 = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: realmA.id,
      ref: "service:render-pipeline",
    });
    expect(show2.refType).toBe("object");
    if (show2.refType === "object") {
      const ids = show2.card.relatedMentions?.items.map((x) => x.id) ?? [];
      expect(ids).toContain(olderByName.id);
      expect(ids).toContain(olderByAlias.id);
      // Ambiguous visible alias "gateway-hub" must NOT match sharedTermRec, and MUST be explicitly tracked!
      expect(ids).not.toContain(sharedTermRec.id);
      expect(show2.card.skippedAmbiguousAliases).toContain("gateway-hub");
      expect(show2.card.relatedMentions?.skippedAmbiguousAliases).toContain(
        "gateway-hub",
      );
      // Hidden sibling alias collision must NOT leak into skippedAmbiguousAliases!
      expect(show2.card.skippedAmbiguousAliases).not.toContain("渲染管线");
    }
  });

  it("4. Generic single-word names (console, Max) do not pollute relatedMentions unless explicitly aliased or referenced as literal kind:name", async () => {
    const homeDir = makeTempDir("meru-v0103-p2-t4-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "P2GenericNamesOrg",
      policy: "open",
    });
    const proj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "project",
      name: "core-web",
    });
    const consoleObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "console",
    });
    engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "person",
      name: "Max",
    });

    // Casual single-word mentions should NOT match single-token canonical names
    await engine.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Browser console warning and Max retry limit",
      payload: {
        body: "Checked browser console logs; set Max retries to 3.",
      },
      objectIds: [proj.id],
    });

    const showConsole1 = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      ref: "service:console",
    });
    const showMax = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      ref: "person:Max",
    });
    expect(showConsole1.refType).toBe("object");
    expect(showMax.refType).toBe("object");
    if (showConsole1.refType === "object") {
      expect(showConsole1.card.relatedMentions).toBeUndefined();
    }
    if (showMax.refType === "object") {
      expect(showMax.card.relatedMentions).toBeUndefined();
    }

    // Explicit literal `service:console` reference DOES match cleanly!
    const exactRefRec = await engine.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Rollout checklist for service:console",
      payload: { body: "Verify service:console health endpoint after deploy." },
      objectIds: [proj.id],
    });

    const showConsole2 = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      ref: consoleObj.id,
    });
    expect(showConsole2.refType).toBe("object");
    if (showConsole2.refType === "object") {
      expect(showConsole2.card.relatedMentions?.items.map((x) => x.id)).toEqual(
        [exactRefRec.id],
      );
      expect(showConsole2.card.relatedMentions?.items[0]?.matchedForm).toBe(
        "service:console",
      );
    }
  });

  it("5. Cross-realm live evidence surfaces visible sibling realms for tree parent readers while hiding invisible sibling realms with zero oracle (and stays distinct from persisted card_object)", async () => {
    const homeDir = makeTempDir("meru-v0103-p2-t5-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P2CrossRealmOrg",
      policy: "tree",
    });
    const opsRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
      actor: humanAlice,
    });
    const infraRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: opsRealm.id,
      slug: "infra",
      name: "Infra",
      actor: humanAlice,
    });
    const slaRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: opsRealm.id,
      slug: "sla",
      name: "SLA",
      actor: humanAlice,
    });
    const devopsRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: opsRealm.id,
      slug: "devops",
      name: "DevOps",
      actor: humanAlice,
    });
    const secretSibRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "finance-private",
      name: "Finance Private",
      actor: humanAlice,
    });

    const billingObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: infraRealm.id,
      targetRealmRef: "/ops/infra",
      kind: "service",
      name: "billing-center",
    });

    // Owning realm (/ops/infra) finding + settled card_object
    const infraFinding = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: infraRealm.id,
      targetRealmId: infraRealm.id,
      kind: "finding",
      title: "billing-center runs on primary cluster",
      payload: { body: "Deployed on primary cluster in us-west." },
      objectIds: [billingObj.id],
    });
    await engine.sea.settle({
      actor: humanAlice,
      viewerRealmId: infraRealm.id,
      layer: "card_object",
      about: "/ops/infra/service:billing-center",
      narrativeMd: "Billing center infra summary from /ops/infra.",
    });

    // Cross-realm bound active conclusions in /ops/sla, /ops/devops, and hidden sibling /finance-private
    const slaFinding1 = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: opsRealm.id,
      targetRealmId: slaRealm.id,
      writeScope: "subtree",
      kind: "finding",
      title: "SLA incident: billing-center 502 burst",
      payload: { body: "Upstream pool exhaustion caused 502 errors." },
      objectIds: [billingObj.id],
      occurredAt: "2026-12-20T08:00:00Z",
    });
    const slaFinding2 = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: opsRealm.id,
      targetRealmId: slaRealm.id,
      writeScope: "subtree",
      kind: "finding",
      title: "SLA follow-up: billing-center retry tuning",
      payload: { body: "Added exponential backoff on webhook callbacks." },
      objectIds: [billingObj.id],
      occurredAt: "2026-12-24T08:00:00Z",
    });
    const devopsDecision = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: opsRealm.id,
      targetRealmId: devopsRealm.id,
      writeScope: "subtree",
      kind: "decision",
      appliesWhen: "When rolling out billing-center production images",
      title: "Use blue-green cutover for billing-center",
      payload: { body: "Zero-downtime traffic shift required." },
      objectIds: [billingObj.id],
      occurredAt: "2026-12-22T08:00:00Z",
    });
    const privateSibFinding = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: secretSibRealm.id,
      targetRealmId: secretSibRealm.id,
      kind: "finding",
      title: "CONFIDENTIAL-FINANCE-ORACLE billing-center margin audit",
      payload: { body: "Private sibling data that /ops readers must never see." },
      occurredAt: "2026-12-26T08:00:00Z",
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      entryId: privateSibFinding.id,
      objectId: billingObj.id,
      orgAdmin: true,
    });
    expect(slaFinding1.id).toBeTruthy();
    expect(privateSibFinding.id).toBeTruthy();

    // A. Tree reader bound to /ops sees /ops/sla (2) and /ops/devops (1), NEVER /finance-private!
    const opsShow = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: opsRealm.id,
      ref: "service:billing-center",
    });
    expect(opsShow.refType).toBe("object");
    if (opsShow.refType !== "object") throw new Error("Expected object card");

    expect(opsShow.card.crossRealmEvidence).toBeDefined();
    expect(opsShow.card.crossRealmEvidence!.map((x) => x.realmPath)).toEqual([
      "/ops/sla",
      "/ops/devops",
    ]);
    expect(opsShow.card.crossRealmEvidence![0]).toMatchObject({
      realmPath: "/ops/sla",
      boundCount: 2,
      latest: {
        id: slaFinding2.id,
        kind: "finding",
      },
    });
    expect(opsShow.card.crossRealmEvidence![1]).toMatchObject({
      realmPath: "/ops/devops",
      boundCount: 1,
      latest: {
        id: devopsDecision.id,
        kind: "decision",
      },
    });
    const opsMd = formatShowMarkdown(opsShow);
    expect(opsMd).toContain("## 跨识界证据 (2)");
    expect(opsMd).toContain("/ops/sla");
    expect(opsMd).toContain("/ops/devops");
    expect(opsMd).not.toContain("finance-private");
    expect(opsMd).not.toContain("CONFIDENTIAL-FINANCE-ORACLE");
    // Persisted card_object summary remains clearly bounded to /ops/infra & separate from live cross-realm evidence
    expect(opsMd).toContain("## 简介");
    expect(opsMd).toContain("realm `/ops/infra`");
    expect(opsMd.indexOf("## 跨识界证据")).toBeLessThan(opsMd.indexOf("## 简介"));

    // B. Tree reader bound ONLY to /ops/infra cannot see /ops/sla, /ops/devops, or /finance-private -> ZERO oracle!
    const infraShow = await engine.sea.show({
      actor: agentInfra,
      viewerRealmId: infraRealm.id,
      ref: "service:billing-center",
    });
    expect(infraShow.refType).toBe("object");
    if (infraShow.refType !== "object") throw new Error("Expected object card");
    expect(infraShow.card.crossRealmEvidence).toBeUndefined();
    const infraMd = formatShowMarkdown(infraShow);
    expect(infraMd).not.toContain("## 跨识界证据");
    expect(infraMd).not.toContain("/ops/sla");
    expect(infraMd).not.toContain("/ops/devops");
    expect(infraMd).not.toContain("finance-private");
  });

  it("6. ls <object> --mentions preserves existing unfiled-only governance semantics (excludes project:*-bound records)", async () => {
    const homeDir = makeTempDir("meru-v0103-p2-t6-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "P2LsMentionsParityOrg",
      policy: "open",
    });
    const proj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "project",
      name: "billing-suite",
    });
    engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      targetRealmRef: "/",
      kind: "service",
      name: "invoice-worker",
    });

    const unfiledMention = await engine.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Unfiled note mentioning invoice-worker",
      payload: { body: "invoice-worker retried 3 times." },
    });
    const projectBoundMention = await engine.ledger.appendRecord({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Project-bound note mentioning invoice-worker",
      payload: { body: "invoice-worker batch completed cleanly." },
      objectIds: [proj.id],
    });

    // ls --mentions stays strictly unfiled-only!
    const lsMentions = await engine.sea.ls({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      ref: "service:invoice-worker",
      mode: "mentions",
    });
    expect(lsMentions.items.map((x) => x.id)).toEqual([unfiledMention.id]);
    expect(lsMentions.items.map((x) => x.id)).not.toContain(
      projectBoundMention.id,
    );

    // Meanwhile show <object> surfaces BOTH in relatedMentions while keeping unfiledMentionsCount === 1!
    const showObj = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      ref: "service:invoice-worker",
    });
    expect(showObj.refType).toBe("object");
    if (showObj.refType === "object") {
      expect(showObj.card.unfiledMentionsCount).toBe(1);
      expect(showObj.card.relatedMentions?.totalCount).toBe(2);
      expect(showObj.card.relatedMentions?.items.map((x) => x.id)).toEqual(
        expect.arrayContaining([unfiledMention.id, projectBoundMention.id]),
      );
    }
  });

  it("7. Markdown output strictly honors concise char budgets (<= 500 relatedMentions, <= 400 crossRealmEvidence) and omits empty sections", async () => {
    const homeDir = makeTempDir("meru-v0103-p2-t7-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P2BudgetOrg",
      policy: "open",
    });
    const ownerRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "core-platform",
      name: "Core Platform",
      actor: humanAlice,
    });
    const svc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ownerRealm.id,
      targetRealmRef: "/core-platform",
      kind: "service",
      name: "telemetry-collector-service",
    });
    const catchAll = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ownerRealm.id,
      targetRealmRef: "/core-platform",
      kind: "project",
      name: "observability-umbrella-project",
    });

    // Empty case: both sections omitted completely
    const emptyShow = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      ref: "service:telemetry-collector-service",
    });
    expect(emptyShow.refType).toBe("object");
    const emptyMd = formatShowMarkdown(emptyShow);
    expect(emptyMd).not.toContain("## 相关提及");
    expect(emptyMd).not.toContain("## 跨识界证据");

    // Populate 6 other realms with long bound titles + 7 long unbound mentions
    for (let i = 1; i <= 6; i++) {
      const r = engine.ledger.createRealm({
        orgId: org.id,
        parentId: rootRealm.id,
        slug: `domain-team-number-${i}`,
        name: `Domain Team ${i}`,
        actor: humanAlice,
      });
      await engine.ledger.appendRecord({
        actor: humanAlice,
        viewerRealmId: r.id,
        targetRealmId: r.id,
        kind: "finding",
        title: `Very long cross-realm finding title number ${i} describing telemetry collector behavior in extensive detail across clusters`,
        payload: { body: `Details for realm ${i}.` },
        objectIds: [svc.id],
      });
    }
    for (let i = 1; i <= 7; i++) {
      await engine.ledger.appendRecord({
        actor: agentOps,
        viewerRealmId: ownerRealm.id,
        targetRealmId: ownerRealm.id,
        kind: i <= 2 ? "decision" : "finding",
        ...(i <= 2
          ? { appliesWhen: `When operating observability batch pipeline ${i}` }
          : {}),
        title: `Very long unbound mention title #${i} discussing telemetry-collector-service throughput tuning and batch flush cadence`,
        payload: {
          body: `Detailed analysis of telemetry-collector-service metric export ${i}.`,
        },
        objectIds: [catchAll.id],
      });
    }

    const fullShow = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      ref: "service:telemetry-collector-service",
    });
    expect(fullShow.refType).toBe("object");
    if (fullShow.refType !== "object") throw new Error("Expected object card");

    expect(fullShow.card.crossRealmEvidence).toHaveLength(5);
    expect(fullShow.card.relatedMentions?.items).toHaveLength(5);
    expect(fullShow.card.relatedMentions?.totalCount).toBe(7);
    expect(fullShow.card.relatedMentions?.truncated).toBe(true);

    const fullMd = formatShowMarkdown(fullShow);
    const extractSection = (headingPrefix: string): string => {
      const start = fullMd.indexOf(headingPrefix);
      expect(start, `Missing heading ${headingPrefix}`).toBeGreaterThanOrEqual(
        0,
      );
      const rest = fullMd.slice(start);
      const nextIdx = rest.indexOf("\n\n## ", 1);
      const endIdx = nextIdx === -1 ? rest.indexOf("\n\n---", 1) : nextIdx;
      return endIdx === -1 ? rest : rest.slice(0, endIdx);
    };

    const crossSec = extractSection("## 跨识界证据");
    const relatedSec = extractSection("## 相关提及");
    expect(crossSec.length).toBeLessThanOrEqual(400);
    expect(relatedSec.length).toBeLessThanOrEqual(500);
  });

  it("8. Large (>500) candidate pool uses FTS5-narrowed path cleanly, enforces >200 generic alias breaker, and strips hidden sibling objects from boundObjectRefs", async () => {
    const homeDir = makeTempDir("meru-v0103-p2-t8-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P2LargePoolOrg",
      policy: "tree",
    });
    const visRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "vis-branch",
      name: "Visible Branch",
      actor: humanAlice,
    });
    const hiddenRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "hid-branch",
      name: "Hidden Branch",
      actor: humanAlice,
    });

    const visProj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: visRealm.id,
      targetRealmRef: "/vis-branch",
      kind: "project",
      name: "vis-umbrella",
    });
    const hiddenObj = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: hiddenRealm.id,
      targetRealmRef: "/hid-branch",
      kind: "project",
      name: "secret-sibling-proj",
    });
    const targetSvc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: visRealm.id,
      targetRealmRef: "/vis-branch",
      kind: "service",
      name: "ledger-router",
      aliases: ["common-worker"],
    });

    // Insert a visible record linked to BOTH visProj and hiddenObj, mentioning ledger-router
    const mixedMention = await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: visRealm.id,
      targetRealmId: visRealm.id,
      kind: "finding",
      title: "ledger-router failover verified",
      payload: { body: "ledger-router recovered cleanly under load." },
      objectIds: [visProj.id],
    });
    engine.objects.linkEntryObject({
      actor: humanAlice,
      viewerRealmId: rootRealm.id,
      entryId: mixedMention.id,
      objectId: hiddenObj.id,
      orgAdmin: true,
    });

    // Seed 520 filler/generic records in visRealm to push candidate pool strictly > 500 (Step 4b FTS path),
    // with 210 mentioning "common-worker" (> 200 generic alias breaker!)
    const nowIso = new Date().toISOString();
    const rawDb = (engine.db as unknown as { db: { exec: (s: string) => void; prepare: (s: string) => { run: (...a: unknown[]) => { lastInsertRowid: number } } } }).db;
    rawDb.exec("BEGIN IMMEDIATE");
    const insRec = rawDb.prepare(
      `INSERT INTO records (id, org_id, realm_id, thing_id, kind, ext_kind, status, supersedes_id, superseded_by_id, applies_when, retired_by_id, author_id, author_kind, author_family, confirmed_by_human, about_explicit_none, title, payload_json, refs_json, external_ref, source_ref, occurred_at, origin_session_id, sensitivity, created_at)
       VALUES (?, ?, ?, NULL, 'finding', NULL, 'active', NULL, NULL, NULL, NULL, 'alice', 'human', NULL, 1, 0, ?, ?, '[]', NULL, NULL, ?, NULL, 'internal', ?)`,
    );
    const insFtsDoc = rawDb.prepare(
      `INSERT INTO fts_docs (item_id, org_id, source_type, realm_id, status, kind, occurred_at) VALUES (?, ?, 'record', ?, 'active', 'finding', ?)`,
    );
    const insFtsIdx = rawDb.prepare(
      `INSERT INTO fts_index (rowid, title, body) VALUES (?, ?, ?)`,
    );
    for (let i = 0; i < 520; i++) {
      const id = `rec_p2bulk_${String(i).padStart(4, "0")}`;
      const isGenericHit = i < 210;
      const title = isGenericHit
        ? `Bulk common-worker status ${i}`
        : `Unrelated telemetry log ${i}`;
      const body = isGenericHit
        ? `common-worker heartbeat ${i}`
        : `normal operation ${i}`;
      insRec.run(
        id,
        org.id,
        visRealm.id,
        title,
        JSON.stringify({ body }),
        nowIso,
        nowIso,
      );
      const doc = insFtsDoc.run(id, org.id, visRealm.id, nowIso);
      insFtsIdx.run(
        Number(doc.lastInsertRowid),
        title.toLowerCase().replace(/-/g, " "),
        body.toLowerCase().replace(/-/g, " "),
      );
    }
    rawDb.exec("COMMIT");

    const showVis = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: visRealm.id,
      ref: targetSvc.id,
    });
    expect(showVis.refType).toBe("object");
    if (showVis.refType !== "object") throw new Error("Expected object card");

    // Step 4b FTS path finds ledger-router hit, trips >200 breaker on common-worker,
    // and strips hidden sibling project from boundObjectRefs (zero hidden-object leak!)
    expect(showVis.card.relatedMentions).toBeDefined();
    expect(showVis.card.relatedMentions!.items.map((x) => x.id)).toEqual([
      mixedMention.id,
    ]);
    expect(showVis.card.relatedMentions!.items[0]?.boundObjectRefs).toEqual([
      "project:vis-umbrella",
    ]);
    expect(showVis.card.relatedMentions!.skippedGenericAliases).toEqual([
      "common-worker",
    ]);
  });

  it("9. R1 P2-1: valid 650-char nested realm paths strictly obey <= 400 crossRealmEvidence and <= 500 relatedMentions Markdown budgets", async () => {
    const homeDir = makeTempDir("meru-v0103-r1-p21-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "P2LongRealmBudgetOrg",
      policy: "open",
    });
    const ownerRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "owner-svc-realm",
      name: "Owner",
      actor: humanAlice,
    });

    // Build a valid > 650-char nested realm path (22 segments of ~30 chars each -> ~682 chars)
    let deepParentId = rootRealm.id;
    let deepRealm = ownerRealm;
    for (let i = 1; i <= 22; i += 1) {
      const seg = `segment-${String(i).padStart(2, "0")}-long-namespace-path`;
      deepRealm = engine.ledger.createRealm({
        orgId: org.id,
        parentId: deepParentId,
        slug: seg,
        name: `Deep ${i}`,
        actor: humanAlice,
      });
      deepParentId = deepRealm.id;
    }
    expect(deepRealm.path.length).toBeGreaterThanOrEqual(650);

    const targetSvc = engine.objects.createObject({
      actor: humanAlice,
      viewerRealmId: ownerRealm.id,
      targetRealmRef: ownerRealm.path,
      kind: "service",
      name: "budget-sentinel-service",
    });

    // Single cross-realm bound finding + single unbound mention inside the 650+ char realm
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: deepRealm.id,
      targetRealmId: deepRealm.id,
      kind: "finding",
      title: "Cross-realm bound finding inside deeply nested realm path",
      payload: { body: "Bound evidence in deep realm." },
      objectIds: [targetSvc.id],
    });
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: deepRealm.id,
      targetRealmId: deepRealm.id,
      kind: "finding",
      title: "Unbound mention of budget-sentinel-service in deeply nested realm",
      payload: { body: "Discussing budget-sentinel-service performance." },
    });

    const singleShow = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      ref: "service:budget-sentinel-service",
    });
    expect(singleShow.refType).toBe("object");
    const extractSection = (md: string, headingPrefix: string): string => {
      const start = md.indexOf(headingPrefix);
      expect(start, `Missing heading ${headingPrefix}`).toBeGreaterThanOrEqual(
        0,
      );
      const rest = md.slice(start);
      const nextIdx = rest.indexOf("\n\n## ", 1);
      const endIdx = nextIdx === -1 ? rest.indexOf("\n\n---", 1) : nextIdx;
      return endIdx === -1 ? rest : rest.slice(0, endIdx);
    };

    const singleMd = formatShowMarkdown(singleShow);
    const singleCross = extractSection(singleMd, "## 跨识界证据");
    const singleMentions = extractSection(singleMd, "## 相关提及");
    expect(singleCross.length).toBeLessThanOrEqual(400);
    expect(singleMentions.length).toBeLessThanOrEqual(500);
    expect(singleCross).toContain("…");
    expect(singleMentions).toContain("…");

    // Also verify multiple 650-char realm items STILL stay strictly within budgets
    const deepSibling = engine.ledger.createRealm({
      orgId: org.id,
      parentId: deepRealm.parentId!,
      slug: "segment-22b-second-long-namespace",
      name: "Deep Sibling",
      actor: humanAlice,
    });
    expect(deepSibling.path.length).toBeGreaterThanOrEqual(650);
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: deepSibling.id,
      targetRealmId: deepSibling.id,
      kind: "finding",
      title: "Second deeply nested cross-realm evidence record",
      payload: { body: "Second deep realm evidence." },
      objectIds: [targetSvc.id],
    });
    await engine.ledger.appendRecord({
      actor: humanAlice,
      viewerRealmId: deepSibling.id,
      targetRealmId: deepSibling.id,
      kind: "finding",
      title: "Second deeply nested mention of budget-sentinel-service",
      payload: { body: "Another budget-sentinel-service note." },
    });
    const multiShow = await engine.sea.show({
      actor: agentOps,
      viewerRealmId: rootRealm.id,
      ref: "service:budget-sentinel-service",
    });
    const multiMd = formatShowMarkdown(multiShow);
    expect(extractSection(multiMd, "## 跨识界证据").length).toBeLessThanOrEqual(
      400,
    );
    expect(extractSection(multiMd, "## 相关提及").length).toBeLessThanOrEqual(
      500,
    );
  });
});
