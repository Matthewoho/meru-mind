import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalMindSurface,
  MindError,
  NoopEmbedder,
  OpenAICompatibleEmbedder,
  RemoteMindSurface,
  createEmbedderFromEnv,
  createMindEngine,
  extractIndexableAttachmentBodyText,
  formatSearchMarkdown,
  formatWhoamiMarkdown,
  isIndexableAttachmentCandidate,
  isLoopbackEmbedUrl,
  normalizeAndValidateEmbedding,
  parseSearchQuery,
  startMindServer,
  type Actor,
  type EmbedderPort,
  type MindEngine,
  type MindServerHandle,
  type Principal,
} from "../src/index.js";

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];
const openMockServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const humanAdmin: Actor = {
  id: "alice",
  kind: "human",
  role: "admin",
};

const agentBot: Actor = {
  id: "bot-wave3",
  kind: "agent",
  role: "member",
};

async function uploadAttachmentViaHttp(params: {
  srvUrl: string;
  token: string;
  filename: string;
  mime: string;
  content: Buffer | string;
}): Promise<string> {
  const bytes = Buffer.isBuffer(params.content)
    ? params.content
    : Buffer.from(params.content, "utf8");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const initRes = await fetch(`${params.srvUrl}/v1/uploads`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      filename: params.filename,
      mime: params.mime,
      bytes: bytes.length,
      sha256,
    }),
  });
  if (!initRes.ok) {
    const errText = await initRes.text();
    throw new Error(`uploads ticket failed (${initRes.status}): ${errText}`);
  }
  const ticket = (await initRes.json()) as {
    uploadId: string;
    uploadUrl: string;
    headers?: Record<string, string>;
  };
  const resolvedUrl = new URL(ticket.uploadUrl, `${params.srvUrl}/`).toString();
  const putRes = await fetch(resolvedUrl, {
    method: "PUT",
    headers: {
      ...(ticket.headers ?? {}),
      "Content-Type": params.mime,
    },
    body: bytes,
  });
  if (!putRes.ok) {
    const errText = await putRes.text();
    throw new Error(`PUT upload failed (${putRes.status}): ${errText}`);
  }
  return ticket.uploadId;
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await srv.close().catch(() => {});
  }
  while (openEngines.length > 0) {
    const eng = openEngines.pop()!;
    await eng.close().catch(() => {});
  }
  while (openMockServers.length > 0) {
    const s = openMockServers.pop()!;
    await new Promise<void>((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections?.();
    });
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("v0.10.0 Wave 3 — Attachment Body Indexing, Active Descendant Seabed, Visible IDF, Honest Weak/Fallback & Local Loopback Vectors", () => {
  it("1. Indexes .md/.txt attachment bodies (matchedIn='body'), skips .html noise, blocks secrets before commit, backfills safely on rebuild, and clears on redact", async () => {
    // Unit-level whitelist & UTF-8/NUL checks
    expect(isIndexableAttachmentCandidate("report.md", "text/markdown")).toBe(true);
    expect(isIndexableAttachmentCandidate("notes.txt", "text/plain")).toBe(true);
    expect(
      isIndexableAttachmentCandidate("readme.markdown", "application/octet-stream"),
    ).toBe(true);
    expect(isIndexableAttachmentCandidate("page.html", "text/html")).toBe(false);
    expect(isIndexableAttachmentCandidate("vector.svg", "image/svg+xml")).toBe(false);
    expect(isIndexableAttachmentCandidate("deck.pdf", "application/pdf")).toBe(false);
    expect(
      extractIndexableAttachmentBodyText({
        filename: "bad.md",
        mime: "text/markdown",
        buffer: Buffer.from([0x61, 0x00, 0x62]),
      }),
    ).toBeNull();
    expect(
      extractIndexableAttachmentBodyText({
        filename: "invalid-utf8.txt",
        mime: "text/plain",
        buffer: Buffer.from([0xff, 0xfe, 0xfd]),
      }),
    ).toBeNull();

    const homeDir = makeTempDir("meru-w3-att-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);

    const rootRealm = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    const humanTok = srv.createToken({
      actorId: humanAdmin.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
    });
    const surf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: humanTok.token,
    });

    // Upload .md, .txt, and .html attachments
    const mdUploadId = await uploadAttachmentViaHttp({
      srvUrl: srv.url,
      token: humanTok.token,
      filename: "architecture-notes.md",
      mime: "text/markdown",
      content: "# Architecture\n\nPrimary token: MERU_MD_BODY_NEEDLE_771.\n",
    });
    const txtUploadId = await uploadAttachmentViaHttp({
      srvUrl: srv.url,
      token: humanTok.token,
      filename: "runbook.txt",
      mime: "text/plain",
      content: "Operational token: MERU_TXT_BODY_NEEDLE_772.\n",
    });
    const htmlUploadId = await uploadAttachmentViaHttp({
      srvUrl: srv.url,
      token: humanTok.token,
      filename: "rendered-preview.html",
      mime: "text/html",
      content:
        "<html><style>.cls{color:red}</style><body>MERU_HTML_CSS_NOISE_773</body></html>",
    });

    const written = await surf.write({
      in: "/",
      kind: "finding",
      title: "Attachment body indexing verification",
      body: "Generic summary without attachment body tokens.",
      attachments: [
        { uploadId: mdUploadId, caption: "Architecture markdown doc" },
        { uploadId: txtUploadId, caption: "Plaintext runbook" },
        { uploadId: htmlUploadId, caption: "Rendered HTML copy" },
      ],
    });

    // Verify stored entry_blobs.body_text: populated for .md/.txt, NULL for .html
    const blobs = srv.engine.db.listEntryBlobsByEntryId(written.record.id);
    const mdBlob = blobs.find((b) => b.filename === "architecture-notes.md")!;
    const txtBlob = blobs.find((b) => b.filename === "runbook.txt")!;
    const htmlBlob = blobs.find((b) => b.filename === "rendered-preview.html")!;
    expect(mdBlob.bodyText).toContain("MERU_MD_BODY_NEEDLE_771");
    expect(txtBlob.bodyText).toContain("MERU_TXT_BODY_NEEDLE_772");
    expect(htmlBlob.bodyText ?? null).toBeNull();

    // .md body is searchable and reports matchedIn: "body"
    const mdHit = await surf.search({ query: "MERU_MD_BODY_NEEDLE_771" });
    expect("evidenceState" in mdHit).toBe(false);
    expect(mdHit.matchedTerms).toEqual([
      { term: "MERU_MD_BODY_NEEDLE_771", docCount: 1 },
    ]);
    expect(mdHit.absentTerms).toBeUndefined();
    expect(mdHit.items.map((i) => i.id)).toContain(written.record.id);
    const mdHitItem = mdHit.items.find((i) => i.id === written.record.id)!;
    expect(mdHitItem.matchedAttachments).toEqual([
      {
        id: mdBlob.id,
        filename: "architecture-notes.md",
        matchedIn: "body",
      },
    ]);

    // .txt body is searchable and reports matchedIn: "body"
    const txtHit = await surf.search({ query: "MERU_TXT_BODY_NEEDLE_772" });
    expect(txtHit.items.map((i) => i.id)).toContain(written.record.id);
    const txtHitItem = txtHit.items.find((i) => i.id === written.record.id)!;
    expect(txtHitItem.matchedAttachments).toEqual([
      {
        id: txtBlob.id,
        filename: "runbook.txt",
        matchedIn: "body",
      },
    ]);

    // .html body noise is NOT indexed and NOT searchable
    const htmlHit = await surf.search({ query: "MERU_HTML_CSS_NOISE_773" });
    expect(htmlHit.items).toHaveLength(0);

    // Pre-index secret guard: secret inside .md body MUST be blocked before commit/indexing
    const fakeGithubToken = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
    const secretBodyUpload = await uploadAttachmentViaHttp({
      srvUrl: srv.url,
      token: humanTok.token,
      filename: "leaked-config.md",
      mime: "text/markdown",
      content: `Leaked credential: ${fakeGithubToken}\n`,
    });
    const secretBodyResp = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "Attempt with secret in md attachment body",
        body: "Clean summary body.",
        attachments: [{ uploadId: secretBodyUpload, caption: "Config doc" }],
      }),
    });
    expect(secretBodyResp.status).toBe(400);
    const secretBodyErr = (await secretBodyResp.json()) as {
      error?: string;
      message?: string;
    };
    expect(secretBodyErr.error).toBe("invalid_input");
    expect(secretBodyErr.message ?? "").toMatch(/secret|GitHub|credential/i);

    // Pre-index secret guard: secret inside attachment filename MUST be blocked before commit
    const secretNameUpload = await uploadAttachmentViaHttp({
      srvUrl: srv.url,
      token: humanTok.token,
      filename: `${fakeGithubToken}.txt`,
      mime: "text/plain",
      content: "Harmless body text.",
    });
    const secretNameResp = await fetch(`${srv.url}/v1/write`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        in: "/",
        kind: "finding",
        title: "Attempt with secret in filename",
        body: "Clean summary body.",
        attachments: [{ uploadId: secretNameUpload, caption: "Notes" }],
      }),
    });
    expect(secretNameResp.status).toBe(400);
    const secretNameErr = (await secretNameResp.json()) as {
      error?: string;
      message?: string;
    };
    expect(secretNameErr.error).toBe("invalid_input");
    expect(secretNameErr.message ?? "").toMatch(/secret|GitHub|credential/i);

    // Verify neither blocked attempt leaked into search
    const leakSearch = await surf.search({ query: fakeGithubToken });
    expect(leakSearch.items).toHaveLength(0);

    // Backfill & rebuild: clear body_text on mdBlob AND inject a pre-existing legacy secret .md blob on disk
    srv.engine.db.updateEntryBlobBodyText(mdBlob.id, null);
    expect(
      srv.engine.db
        .listEntryBlobsByEntryId(written.record.id)
        .find((b) => b.id === mdBlob.id)!.bodyText ?? null,
    ).toBeNull();

    const legacyRec = await srv.engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Pre-existing legacy record with secret md blob",
      payload: { body: "Legacy entry before Wave 3 secret body scan" },
    });
    const legacySecretBytes = Buffer.from(
      `Legacy pre-v0.10.0 secret: ${fakeGithubToken}\nLEGACY_SECRET_NEEDLE_779\n`,
      "utf8",
    );
    const legacyKey = "blobs/legacy-secret-backfill-test.md";
    const legacyBlobPath = path.join(homeDir, "attachments", legacyKey);
    fs.mkdirSync(path.dirname(legacyBlobPath), { recursive: true });
    fs.writeFileSync(legacyBlobPath, legacySecretBytes);
    srv.engine.db.insertEntryBlob({
      id: "att_legacysecret01",
      orgId: srv.orgId,
      entryId: legacyRec.id,
      ordinal: 0,
      storageKey: legacyKey,
      filename: "legacy-secret.md",
      mime: "text/markdown",
      channel: "file",
      bytes: legacySecretBytes.length,
      sha256: "a".repeat(64),
      companionText: "Legacy artifact",
      bodyText: null,
      createdBy: humanAdmin.id,
      createdAt: new Date().toISOString(),
      redactedAt: null,
      purgedAt: null,
    });

    // Rebuild invokes backfillAttachmentBodyTexts: backfills clean .md and safely SKIPS secret .md without crashing!
    const rebuildRes = await srv.engine.sea.rebuild();
    expect(rebuildRes.ftsIndexed).toBeGreaterThan(0);
    expect(
      srv.engine.db
        .listEntryBlobsByEntryId(written.record.id)
        .find((b) => b.id === mdBlob.id)!.bodyText,
    ).toContain("MERU_MD_BODY_NEEDLE_771");
    expect(
      srv.engine.db
        .listEntryBlobsByEntryId(legacyRec.id)
        .find((b) => b.id === "att_legacysecret01")!.bodyText ?? null,
    ).toBeNull();
    expect(
      (await surf.search({ query: "MERU_MD_BODY_NEEDLE_771" })).items.map(
        (i) => i.id,
      ),
    ).toContain(written.record.id);
    expect(
      (await surf.search({ query: "LEGACY_SECRET_NEEDLE_779" })).items,
    ).toHaveLength(0);

    // redact() clears entry_blobs.body_text and removes attachment body from search
    await surf.redact({
      entryId: written.record.id,
      reason: "Test Wave 3 redaction clears body_text",
    });
    const afterRedactBlobs = srv.engine.db.listEntryBlobsByEntryId(
      written.record.id,
    );
    for (const b of afterRedactBlobs) {
      expect(b.redactedAt).not.toBeNull();
      expect(b.bodyText ?? null).toBeNull();
    }
    expect(
      (await surf.search({ query: "MERU_MD_BODY_NEEDLE_771" })).items,
    ).toHaveLength(0);
    expect(
      (await surf.search({ query: "MERU_TXT_BODY_NEEDLE_772" })).items,
    ).toHaveLength(0);
  });

  it("2. Default search discovers active non-archived authorized descendant seabed, excludes archived seabed by default, and enforces 100% sibling & mount isolation", async () => {
    const homeDir = makeTempDir("meru-w3-desc-seabed-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "TreeDescOrg",
      policy: "tree",
    });
    const alpha = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "alpha",
      name: "Alpha",
    });
    const alphaSub = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: alpha.id,
      slug: "sub",
      name: "Alpha Sub",
    });
    const beta = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "beta",
      name: "Beta Sibling",
    });
    const shared = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "shared",
      name: "Shared Ledger Only",
    });

    // Mount /shared onto /alpha with scope="ledger" ONLY (seabed must NOT become readable!)
    engine.ledger.mountRealm({
      actor: humanAdmin,
      orgId: org.id,
      viewerRealmId: alpha.id,
      targetRealmId: shared.id,
      scope: "ledger",
    });

    const activeSubSea = await engine.ledger.captureSeabed({
      actor: agentBot,
      viewerRealmId: alphaSub.id,
      kind: "evidence",
      text: "DESC_TOKEN_901 active descendant seabed note",
    });
    const archivedSubSea = await engine.ledger.captureSeabed({
      actor: agentBot,
      viewerRealmId: alphaSub.id,
      kind: "evidence",
      text: "DESC_TOKEN_901 archived descendant seabed note",
    });
    // Mark archivedSubSea as archived (simulating legacy archived seabed)
    engine.ledger.archiveSeabedEntries({
      actor: humanAdmin,
      orgId: org.id,
      ids: [archivedSubSea.id],
    });

    const siblingBetaSea = await engine.ledger.captureSeabed({
      actor: agentBot,
      viewerRealmId: beta.id,
      kind: "evidence",
      text: "DESC_TOKEN_901 hidden sibling beta seabed",
    });
    const sharedLedgerOnlySea = await engine.ledger.captureSeabed({
      actor: agentBot,
      viewerRealmId: shared.id,
      kind: "evidence",
      text: "DESC_TOKEN_901 mounted ledger-only seabed",
    });

    // Use LocalMindSurface bound to /alpha (exercises scopeCeiling + sea.search end-to-end)
    const alphaPrincipal: Principal = {
      tokenId: null,
      orgId: org.id,
      actor: agentBot,
      boundRealmId: alpha.id,
      boundSource: "test",
      authKind: "local",
    };
    const alphaSurface = new LocalMindSurface({
      engine,
      principal: alphaPrincipal,
      ownsEngine: false,
    });

    // Default search (NO --include-descendant-seabed): finds activeSubSea, excludes archived, sibling, and ledger-only mount!
    const defaultRes = await alphaSurface.search({ query: "DESC_TOKEN_901" });
    expect("evidenceState" in defaultRes).toBe(false);
    expect(defaultRes.matchedTerms).toEqual([
      { term: "DESC_TOKEN_901", docCount: 1 },
    ]);
    expect(defaultRes.items.map((i) => i.id)).toEqual([activeSubSea.id]);
    expect(defaultRes.items[0]!.layer).toBe("material");
    expect("strength" in defaultRes.items[0]!).toBe(false);

    // --history recovers archived descendant seabed, STILL excluding sibling & ledger-only mount!
    const histRes = await alphaSurface.search({
      query: "DESC_TOKEN_901",
      history: true,
    });
    expect(new Set(histRes.items.map((i) => i.id))).toEqual(
      new Set([activeSubSea.id, archivedSubSea.id]),
    );
    expect(histRes.items.map((i) => i.id)).not.toContain(siblingBetaSea.id);
    expect(histRes.items.map((i) => i.id)).not.toContain(sharedLedgerOnlySea.id);

    // Compatibility flag includeDescendantSeabed: true accepted cleanly
    const compatRes = await alphaSurface.search({
      query: "DESC_TOKEN_901",
      includeDescendantSeabed: true,
    });
    expect(compatRes.items.map((i) => i.id)).toEqual([activeSubSea.id]);

    // Non-search verbs (brief, ls) still exclude descendant seabed by default
    const briefRes = engine.sea.brief({
      actor: agentBot,
      viewerRealmId: alpha.id,
    });
    expect(
      briefRes.surface.recentMessages.items.some((m) => m.id === activeSubSea.id),
    ).toBe(false);
    const lsRes = await alphaSurface.ls({ ref: "/alpha" });
    expect((lsRes.items ?? []).some((e) => e.id === activeSubSea.id)).toBe(false);
  });

  it("3. Visible-scoped IDF, CJK modal stripping, bounded coh, 100% zero-oracle sibling isolation, & pre-truncation rare-term supplement", async () => {
    // Verify CJK modal stripping preserves standalone negations and strips unambiguous question modals
    const modalParsed = parseSearchQuery("streamapp.tv 的 CDN 能不能开海外加速");
    const cjkConcept = modalParsed.concepts.find((c) => c.isCjk)!;
    expect(cjkConcept.terms).toContain("海外");
    expect(cjkConcept.terms).toContain("加速");
    expect(cjkConcept.terms.join(",")).not.toContain("能开");
    expect(cjkConcept.terms.join(",")).not.toContain("不能");

    const negParsed = parseSearchQuery("不能使用旧接口");
    const negConcept = negParsed.concepts.find((c) => c.isCjk)!;
    expect(negConcept.terms).toContain("不能");

    const homeDir = makeTempDir("meru-w3-idf-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "IdfIsolationOrg",
      policy: "tree",
    });
    const team = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team",
      name: "Team",
    });
    const hiddenSibling = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "hidden-sib",
      name: "Hidden Sibling",
    });

    // Seed 30 unrelated ubiquitous docs containing "事件" + "时间线"
    for (let i = 0; i < 30; i += 1) {
      await engine.ledger.appendRecord({
        actor: humanAdmin,
        viewerRealmId: team.id,
        kind: "finding",
        title: `日常发布事件复盘 ${i}`,
        payload: { body: `常规发布事件时间线记录，编号 ${i}，无安全异常。` },
        occurredAt: `2026-12-${String((i % 20) + 1).padStart(2, "0")}T10:00:00.000Z`,
      });
    }
    const intrusionDoc = await engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: team.id,
      kind: "finding",
      title: "12-12 入侵补充核查",
      payload: { body: "12-12 入侵排查补充核查与时间线整理。" },
      occurredAt: "2026-12-12T10:00:00.000Z",
    });

    // Seed 20 noisy CDN docs + 1 compliance decision for "streamapp.tv 的 CDN 能不能开海外加速"
    for (let i = 0; i < 20; i += 1) {
      await engine.ledger.appendRecord({
        actor: humanAdmin,
        viewerRealmId: team.id,
        kind: "finding",
        title: `CDN 节点监控日报 ${i}`,
        payload: { body: `streamapp.tv CDN 带宽与命中率常规巡检报告 ${i}。` },
        occurredAt: `2026-12-${String((i % 20) + 1).padStart(2, "0")}T11:00:00.000Z`,
      });
    }
    const cdnDecision = await engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: team.id,
      kind: "decision",
      appliesWhen: "When evaluating streamapp.tv CDN overseas acceleration",
      title: "streamapp.tv CDN 海外加速合规结论",
      payload: {
        body: "合规评审结论：streamapp.tv 的 CDN 暂不开启海外加速，维持当前源站回源方案。",
      },
      occurredAt: "2026-12-10T09:00:00.000Z",
    });

    const intrusionBefore = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: team.id,
      query: "入侵事件 时间线",
      limit: 10,
    });
    expect(intrusionBefore.absentTerms).toBeUndefined();
    expect(intrusionBefore.matchedTerms?.length).toBeGreaterThan(0);
    expect(intrusionBefore.items[0]?.id).toBe(intrusionDoc.id);

    const cdnBefore = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: team.id,
      query: "streamapp.tv 的 CDN 能不能开海外加速",
      limit: 10,
    });
    expect(cdnBefore.absentTerms).toBeUndefined();
    expect(cdnBefore.items[0]?.id).toBe(cdnDecision.id);

    const absentBefore = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: team.id,
      query: "月球基地 事件",
      limit: 10,
    });
    expect(absentBefore.absentTerms).toEqual(["月球基地"]);
    expect(absentBefore.matchedTerms?.map((t) => t.term)).toEqual(["事件"]);

    // ZERO-ORACLE SIBLING ISOLATION: add 200 docs in hidden sibling realm containing every query term!
    for (let i = 0; i < 200; i += 1) {
      await engine.ledger.appendRecord({
        actor: humanAdmin,
        viewerRealmId: hiddenSibling.id,
        kind: "finding",
        title: `Sibling noise ${i} 入侵 月球基地 海外 加速 streamapp.tv`,
        payload: {
          body: `Hidden sibling doc ${i} with 入侵事件 时间线 月球基地 CDN 海外加速`,
        },
      });
    }

    const intrusionAfter = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: team.id,
      query: "入侵事件 时间线",
      limit: 10,
    });
    const cdnAfter = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: team.id,
      query: "streamapp.tv 的 CDN 能不能开海外加速",
      limit: 10,
    });
    const absentAfter = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: team.id,
      query: "月球基地 事件",
      limit: 10,
    });

    // Scores, order, matchedTerms, and absentTerms MUST be bit-for-bit identical!
    expect(
      intrusionAfter.items.map((x) => ({ id: x.id, score: x.score })),
    ).toEqual(intrusionBefore.items.map((x) => ({ id: x.id, score: x.score })));
    expect(intrusionAfter.matchedTerms).toEqual(intrusionBefore.matchedTerms);
    expect(intrusionAfter.absentTerms).toEqual(intrusionBefore.absentTerms);

    expect(cdnAfter.items.map((x) => ({ id: x.id, score: x.score }))).toEqual(
      cdnBefore.items.map((x) => ({ id: x.id, score: x.score })),
    );
    expect(cdnAfter.matchedTerms).toEqual(cdnBefore.matchedTerms);
    expect(absentAfter.matchedTerms).toEqual(absentBefore.matchedTerms);
    expect(absentAfter.absentTerms).toEqual(absentBefore.absentTerms);
    expect(
      absentAfter.items.map((x) => ({ id: x.id, score: x.score })),
    ).toEqual(absentBefore.items.map((x) => ({ id: x.id, score: x.score })));

    // Pre-truncation rare-term supplement + receipt bucket: 510 ubiquitous "事件" findings must NOT evict 1 rare "熔断" receipt
    const floodRealm = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "flood",
      name: "Flood",
    });
    for (let i = 0; i < 510; i += 1) {
      await engine.ledger.appendRecord({
        actor: humanAdmin,
        viewerRealmId: floodRealm.id,
        kind: "finding",
        title: `高频告警事件日志 ${i}`,
        payload: {
          body: `事件 事件 事件 事件 事件 常规巡检告警记录编号 ${i}`,
        },
      });
    }
    const rareReceipt = await engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: floodRealm.id,
      kind: "receipt",
      resourceTags: ["service:failover-drill"],
      title: "跨区熔断应急执行回执",
      payload: { body: "已完成跨区熔断切换与回读验证。" },
    });
    const floodRes = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: floodRealm.id,
      query: "熔断事件",
      limit: 10,
    });
    expect(floodRes.items[0]?.id).toBe(rareReceipt.id);
    expect(floodRes.items[0]?.layer).toBe("receipt");
  }, 25_000);

  it("4. Weak-match honesty (absentTerms, [weak] leads, auto historical/archived fallback, Markdown diagnostic banner) & layered per-page quotas", async () => {
    const homeDir = makeTempDir("meru-w3-weak-quota-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "HonestWeakOrg",
      policy: "tree",
    });
    const corp = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "corp",
      name: "Corp",
    });
    const hidden = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "hidden",
      name: "Hidden",
    });

    // Seed active docs with "采购" / "合同" and "不存在" (NO "月球基地", NO "zzqqxx")
    for (let i = 0; i < 8; i += 1) {
      await engine.ledger.appendRecord({
        actor: humanAdmin,
        viewerRealmId: corp.id,
        kind: "finding",
        title: `年度办公采购合同台账 ${i}`,
        payload: { body: `供应商采购合同归档与不存在异常项核对记录 ${i}。` },
      });
    }

    // Seed an archived seabed note mentioning 月球基地采购合同 in /corp AND one in hidden sibling /hidden
    const archivedCorpSea = await engine.ledger.captureSeabed({
      actor: agentBot,
      viewerRealmId: corp.id,
      kind: "evidence",
      text: "历史草稿：月球基地采购合同可行性讨论纪要",
    });
    engine.ledger.archiveSeabedEntries({
      actor: humanAdmin,
      orgId: org.id,
      ids: [archivedCorpSea.id],
    });

    const archivedHiddenSea = await engine.ledger.captureSeabed({
      actor: agentBot,
      viewerRealmId: hidden.id,
      kind: "evidence",
      text: "保密：月球基地采购合同隐藏域记录",
    });
    engine.ledger.archiveSeabedEntries({
      actor: humanAdmin,
      orgId: org.id,
      ids: [archivedHiddenSea.id],
    });

    // Query 1: "月球基地采购合同" -> factual matchedTerms + absentTerms: ["月球基地"] (never "地采"!) + archived fallback from /corp only
    const moonRes = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: corp.id,
      query: "月球基地采购合同",
      limit: 10,
    });
    expect("evidenceState" in moonRes).toBe(false);
    expect("strongCount" in moonRes).toBe(false);
    expect("weakCount" in moonRes).toBe(false);
    expect(moonRes.absentTerms).toEqual(["月球基地"]);
    expect(moonRes.matchedTerms?.length).toBeGreaterThan(0);
    expect(moonRes.fallbackHistoricalCount).toBe(1);
    expect(moonRes.items.every((i) => !("strength" in i))).toBe(true);
    expect(moonRes.items.some((i) => i.id === archivedCorpSea.id)).toBe(true);
    expect(
      moonRes.items.find((i) => i.id === archivedCorpSea.id)?.status,
    ).toBe("archived");
    // Hidden sibling archived entry MUST NEVER leak into fallback sweep!
    expect(moonRes.items.some((i) => i.id === archivedHiddenSea.id)).toBe(false);

    const moonMd = formatSearchMarkdown(moonRes);
    expect(moonMd).toContain("> Terms:");
    expect(moonMd).toContain("absent in indexed text: `月球基地`");
    expect(moonMd).toContain("> **Notice**:");
    expect(moonMd).not.toContain("[weak]");
    expect(moonMd).toContain("[archived]");
    expect(moonMd).not.toContain("⚠");

    // Query 2: "zzqqxx不存在的词" -> factual matchedTerms + absentTerms includes "zzqqxx"
    const zzRes = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: corp.id,
      query: "zzqqxx不存在的词",
      limit: 10,
    });
    expect("evidenceState" in zzRes).toBe(false);
    expect(zzRes.absentTerms).toEqual(["zzqqxx"]);
    const zzMd = formatSearchMarkdown(zzRes);
    expect(zzMd).toContain("> Terms:");
    expect(zzMd).toContain("absent in indexed text: `zzqqxx`");
    expect(zzMd).not.toContain("[weak]");

    // Layered per-page quotas on default relevance search (limit >= 10) across multi-layer strong results
    const quotaRealm = engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "quota",
      name: "Quota",
    });
    const allQuotaIds: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const r = await engine.ledger.appendRecord({
        actor: humanAdmin,
        viewerRealmId: quotaRealm.id,
        kind: "decision",
        appliesWhen: `When enforcing quota policy ${i}`,
        title: `QUOTA_LAYER_TOK decision ${i}`,
        occurredAt: `2026-12-${String(20 - i).padStart(2, "0")}T10:00:00.000Z`,
      });
      allQuotaIds.push(r.id);
    }
    for (let i = 0; i < 4; i += 1) {
      const r = await engine.ledger.appendRecord({
        actor: humanAdmin,
        viewerRealmId: quotaRealm.id,
        kind: "receipt",
        refs: [allQuotaIds[0]!],
        title: `QUOTA_LAYER_TOK receipt ${i}`,
        occurredAt: `2026-12-${String(10 - i).padStart(2, "0")}T10:00:00.000Z`,
      });
      allQuotaIds.push(r.id);
    }
    for (let i = 0; i < 2; i += 1) {
      const s = await engine.ledger.captureSeabed({
        actor: agentBot,
        viewerRealmId: quotaRealm.id,
        kind: "evidence",
        text: `QUOTA_LAYER_TOK raw material ${i}`,
        occurredAt: `2026-12-0${i + 1}T10:00:00.000Z`,
      });
      allQuotaIds.push(s.id);
    }

    const page1 = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: quotaRealm.id,
      query: "QUOTA_LAYER_TOK",
      limit: 10,
    });
    expect("evidenceState" in page1).toBe(false);
    expect("strongCount" in page1).toBe(false);
    expect(page1.totalMatched).toBe(14);
    expect(page1.matchedTerms).toEqual([
      { term: "QUOTA_LAYER_TOK", docCount: 14 },
    ]);
    expect(page1.absentTerms).toBeUndefined();
    expect(page1.items).toHaveLength(10);
    expect(page1.items.every((i) => !("strength" in i))).toBe(true);
    const layerCounts = {
      conclusion: page1.items.filter((i) => i.layer === "conclusion").length,
      receipt: page1.items.filter((i) => i.layer === "receipt").length,
      material: page1.items.filter((i) => i.layer === "material").length,
    };
    expect(layerCounts.conclusion).toBeGreaterThanOrEqual(5);
    expect(layerCounts.receipt).toBeGreaterThanOrEqual(3);
    expect(layerCounts.material).toBeGreaterThanOrEqual(1);
    expect(page1.nextCursor).toMatch(/^s2:10:lexical:[0-9a-f]{16}$/);

    // Paginate to page 2 -> exact remaining 4 items, zero duplicates or skips!
    const page2 = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: quotaRealm.id,
      query: "QUOTA_LAYER_TOK",
      limit: 10,
      cursor: page1.nextCursor!,
    });
    expect(page2.items).toHaveLength(4);
    expect(page2.nextCursor).toBeNull();
    const combinedIds = [
      ...page1.items.map((i) => i.id),
      ...page2.items.map((i) => i.id),
    ];
    expect(new Set(combinedIds)).toEqual(new Set(allQuotaIds));
  });

  it("5. Keyless loopback embedder, poison-pill binary split, L2 norm, 30s circuit breaker, write-echo lexical lock, background server drain, /v1/admin/sync-embeddings & caller-scoped whoami.retrieval", async () => {
    // URL loopback check & keyless remote refusal
    expect(isLoopbackEmbedUrl("http://127.0.0.1:8081/v1/embeddings")).toBe(true);
    expect(isLoopbackEmbedUrl("http://localhost:8081/v1/embeddings")).toBe(true);
    expect(isLoopbackEmbedUrl("http://[::1]:8081/v1/embeddings")).toBe(true);
    expect(isLoopbackEmbedUrl("https://api.openai.com/v1/embeddings")).toBe(false);

    const refusedRemote = createEmbedderFromEnv({
      MERU_MIND_EMBED_URL: "https://remote.example.com/v1/embeddings",
      MERU_MIND_EMBED_MODEL: "bge-m3",
    });
    expect(refusedRemote).toBeInstanceOf(NoopEmbedder);
    expect(refusedRemote.configured).toBe(false);

    // L2 normalization & validation unit checks
    const norm = normalizeAndValidateEmbedding([3, 4, 0, 0], 4)!;
    expect(norm).not.toBeNull();
    expect(norm[0]).toBeCloseTo(0.6, 5);
    expect(norm[1]).toBeCloseTo(0.8, 5);
    expect(normalizeAndValidateEmbedding([0, 0, 0, 0], 4)).toBeNull();
    expect(normalizeAndValidateEmbedding([NaN, 1, 0, 0], 4)).toBeNull();
    expect(normalizeAndValidateEmbedding([1, 0], 4)).toBeNull();

    // Start local mock llama-server /v1/embeddings HTTP server
    const receivedRequests: Array<{
      auth: string | undefined;
      body: { model?: string; input: string[]; dimensions?: number };
    }> = [];
    const mockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model?: string;
          input: string | string[];
          dimensions?: number;
        };
        const inputs = Array.isArray(parsed.input)
          ? parsed.input
          : [parsed.input];
        receivedRequests.push({
          auth: req.headers.authorization,
          body: {
            model: parsed.model,
            input: inputs,
            dimensions: parsed.dimensions,
          },
        });
        if (inputs.some((s) => s.includes("POISON_PILL_ITEM"))) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "context length exceeded" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: inputs.map((text, index) => ({
              index,
              // Return unnormalized [3, 4, 0, 0] (or [0, 3, 4, 0]) to verify L2 normalization
              embedding: text.includes("ALT_VEC")
                ? [0, 3, 4, 0]
                : [3, 4, 0, 0],
            })),
          }),
        );
      });
    });
    await new Promise<void>((resolve) =>
      mockServer.listen(0, "127.0.0.1", () => resolve()),
    );
    openMockServers.push(mockServer);
    const mockPort = (mockServer.address() as AddressInfo).port;
    const mockUrl = `http://127.0.0.1:${mockPort}/v1/embeddings`;

    const loopbackEmbedder = createEmbedderFromEnv({
      MERU_MIND_EMBED_URL: mockUrl,
      MERU_MIND_EMBED_MODEL: "bge-m3-local",
      MERU_MIND_EMBED_DIM: "4",
      MERU_MIND_EMBED_QUERY_PREFIX: "Represent this query: ",
    });
    expect(loopbackEmbedder).toBeInstanceOf(OpenAICompatibleEmbedder);
    expect(loopbackEmbedder.configured).toBe(true);
    expect(loopbackEmbedder.modelId).toBe("bge-m3-local");
    expect(loopbackEmbedder.isAvailable?.()).toBe(true);

    // Query call prepends queryPrefix, sends NO Authorization header, omits dimensions by default
    const qVec = await loopbackEmbedder.embed("latency spike", {
      purpose: "query",
    });
    expect(qVec).not.toBeNull();
    expect(qVec![0]).toBeCloseTo(0.6, 5);
    expect(qVec![1]).toBeCloseTo(0.8, 5);
    expect(receivedRequests[0]!.auth).toBeUndefined();
    expect(receivedRequests[0]!.body.dimensions).toBeUndefined();
    expect(receivedRequests[0]!.body.input).toEqual([
      "Represent this query: latency spike",
    ]);

    // Document batch does NOT prepend queryPrefix and binary-splits poison pills cleanly!
    const batchRes = await loopbackEmbedder.embedBatch!(
      ["good-doc-1", "POISON_PILL_ITEM", "good-doc-2 ALT_VEC", "good-doc-3"],
      { purpose: "document" },
    );
    expect(batchRes[0]).not.toBeNull();
    expect(batchRes[1]).toBeNull();
    expect(batchRes[2]).not.toBeNull();
    expect(batchRes[2]![1]).toBeCloseTo(0.6, 5);
    expect(batchRes[3]).not.toBeNull();
    expect(
      receivedRequests
        .slice(1)
        .every((r) =>
          r.body.input.every((s) => !s.startsWith("Represent this query: ")),
        ),
    ).toBe(true);

    // 30s circuit breaker on unreachable loopback server
    const deadServer = http.createServer();
    await new Promise<void>((resolve) =>
      deadServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const deadPort = (deadServer.address() as AddressInfo).port;
    await new Promise<void>((resolve) => deadServer.close(() => resolve()));

    const breakerEmbedder = new OpenAICompatibleEmbedder({
      baseUrl: `http://127.0.0.1:${deadPort}/v1/embeddings`,
      model: "offline-model",
      dimensions: 4,
      queryTimeoutMs: 250,
    });
    expect(breakerEmbedder.isAvailable()).toBe(true);
    const firstFail = await breakerEmbedder.embed("offline test", {
      purpose: "query",
    });
    expect(firstFail).toBeNull();
    expect(breakerEmbedder.isAvailable()).toBe(false);
    const t0 = Date.now();
    const secondFail = await breakerEmbedder.embed("offline test 2", {
      purpose: "query",
    });
    expect(secondFail).toBeNull();
    expect(Date.now() - t0).toBeLessThan(100);

    // Write-echo lexical lock: write() MUST NEVER call embedder.embed()!
    let echoEmbedCalls = 0;
    const spyEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      modelId: "spy-model",
      async embed(): Promise<Float32Array | null> {
        echoEmbedCalls += 1;
        return new Float32Array([1, 0, 0, 0]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        return texts.map(() => new Float32Array([1, 0, 0, 0]));
      },
      isAvailable: () => true,
    };
    const echoHome = makeTempDir("meru-w3-echo-");
    const echoEng = await createMindEngine({
      homeDir: echoHome,
      embedder: spyEmbedder,
      vectorDimensions: 4,
    });
    openEngines.push(echoEng);
    const { org: echoOrg, rootRealm: echoRoot } = echoEng.ledger.createOrg({
      name: "EchoLockOrg",
      policy: "open",
    });
    const echoSurface = new LocalMindSurface({
      engine: echoEng,
      principal: {
        tokenId: null,
        orgId: echoOrg.id,
        actor: humanAdmin,
        boundRealmId: echoRoot.id,
        boundSource: "test",
        authKind: "local",
      },
      ownsEngine: false,
    });
    await echoSurface.write({
      in: "/",
      kind: "decision",
      appliesWhen: "When sizing Redis worker connection pools",
      title: "Redis connection pool sizing",
      body: "Use pool size 64 for Redis workers.",
    });
    await echoSurface.write({
      in: "/",
      kind: "decision",
      appliesWhen: "When tuning Redis worker connection pools",
      title: "Redis connection pool tuning update",
      body: "Updated Redis pool tuning recommendations.",
    });
    expect(echoEmbedCalls).toBe(0);

    // Honest drilldownHint: FTS5+vector when enabled, FTS5 when disabled
    const vecBrief = echoEng.sea.brief({
      actor: humanAdmin,
      viewerRealmId: echoRoot.id,
    });
    expect(vecBrief.drilldownHint).toContain("FTS5+vector search");

    const lexOnlyHome = makeTempDir("meru-w3-lexhint-");
    const lexEng = await createMindEngine({
      homeDir: lexOnlyHome,
      enableVector: false,
    });
    openEngines.push(lexEng);
    const { rootRealm: lexRoot } = lexEng.ledger.createOrg({
      name: "LexOnlyOrg",
    });
    const lexBrief = lexEng.sea.brief({
      actor: humanAdmin,
      viewerRealmId: lexRoot.id,
    });
    expect(lexBrief.drilldownHint).toContain("FTS5 search");
    expect(lexBrief.drilldownHint).not.toContain("FTS5+vector");
    const lexWhoami = lexEng.sea.whoami({
      actor: humanAdmin,
      viewerRealmId: lexRoot.id,
      boundSource: "test",
      storePath: lexOnlyHome,
    });
    expect(lexWhoami.retrieval?.vector.state).toBe("disabled");
    expect(lexWhoami.retrieval?.vector.model).toBeNull();
    expect(formatWhoamiMarkdown(lexWhoami)).toContain("**Retrieval**");

    // Server background vec_pending worker + /v1/admin/sync-embeddings + caller-scoped whoami.retrieval
    const srvHome = makeTempDir("meru-w3-srv-vec-");
    const srv = await startMindServer({
      homeDir: srvHome,
      host: "127.0.0.1",
      port: 0,
      enableVector: true,
      embedder: loopbackEmbedder,
      accessLog: false,
      publicBaseUrl: null,
    });
    openServers.push(srv);

    const srvRoot = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
    srv.engine.ledger.setOrgPolicy({
      actor: humanAdmin,
      orgId: srv.orgId,
      policy: "tree",
    });
    const teamA = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: srv.orgId,
      parentId: srvRoot.id,
      slug: "team-a",
      name: "Team A",
    });
    const teamB = srv.engine.ledger.createRealm({
      actor: humanAdmin,
      orgId: srv.orgId,
      parentId: srvRoot.id,
      slug: "team-b",
      name: "Team B",
    });

    const adminTok = srv.createToken({
      actorId: humanAdmin.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: srvRoot.id,
    });
    const teamATok = srv.createToken({
      actorId: "agent-a",
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: teamA.id,
    });
    const teamBTok = srv.createToken({
      actorId: "agent-b",
      actorKind: "agent",
      actorRole: "member",
      boundRealmId: teamB.id,
    });

    const teamASurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: teamATok.token,
    });
    const teamBSurf = await RemoteMindSurface.connect({
      baseUrl: srv.url,
      token: teamBTok.token,
    });

    // Write 2 entries in /team-a and 3 entries in invisible sibling /team-b
    await teamASurf.write({
      in: "/team-a",
      kind: "finding",
      title: "Team A vector doc 1",
      body: "First vector indexed finding in team A.",
    });
    await teamASurf.write({
      in: "/team-a",
      kind: "finding",
      title: "Team A vector doc 2",
      body: "Second vector indexed finding in team A.",
    });
    for (let i = 0; i < 3; i += 1) {
      await teamBSurf.write({
        in: "/team-b",
        kind: "finding",
        title: `Team B private doc ${i}`,
        body: `Hidden sibling vector doc ${i}.`,
      });
    }

    // Background server worker should drain vec_pending automatically without manual sync!
    let teamAWhoami = await teamASurf.whoami();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (
        teamAWhoami.retrieval?.vector.state === "ready" &&
        teamAWhoami.retrieval.vector.indexed === 2
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
      teamAWhoami = await teamASurf.whoami();
    }
    expect(teamAWhoami.retrieval).toEqual({
      lexical: "fts5",
      vector: {
        state: "ready",
        model: "bge-m3-local",
        dimensions: 4,
        eligible: 2,
        indexed: 2,
        pending: 0,
      },
    });
    // Caller-scoped: Team A sees ONLY its 2 docs, NEVER Team B's 3 docs!
    const teamBWhoami = await teamBSurf.whoami();
    expect(teamBWhoami.retrieval?.vector.eligible).toBe(3);
    expect(teamBWhoami.retrieval?.vector.indexed).toBe(3);

    // POST /v1/admin/sync-embeddings: rejects non-admin agent (403), succeeds for human admin (200)
    const nonAdminSync = await fetch(`${srv.url}/v1/admin/sync-embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${teamATok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ batchSize: 8, maxItems: 16 }),
    });
    expect(nonAdminSync.status).toBe(403);

    const adminSync = await fetch(`${srv.url}/v1/admin/sync-embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ batchSize: 8, maxItems: 16 }),
    });
    expect(adminSync.status).toBe(200);
    const adminSyncPayload = (await adminSync.json()) as {
      remaining: number;
      failed: number;
    };
    expect(adminSyncPayload.remaining).toBe(0);
    expect(adminSyncPayload.failed).toBe(0);

    // Verify model_mismatch detection in whoami.retrieval when reopening with a different modelId
    await srv.close();
    openServers.pop();

    const mismatchEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      modelId: "different-model-v2",
      async embed(): Promise<Float32Array | null> {
        return new Float32Array([1, 0, 0, 0]);
      },
      isAvailable: () => true,
    };
    const reopened = await createMindEngine({
      homeDir: srvHome,
      enableVector: true,
      embedder: mismatchEmbedder,
      vectorDimensions: 4,
    });
    openEngines.push(reopened);
    const mismatchWhoami = reopened.sea.whoami({
      actor: agentBot,
      viewerRealmId: teamA.id,
      boundSource: "test",
      storePath: srvHome,
    });
    expect(mismatchWhoami.retrieval?.vector.state).toBe("model_mismatch");
    expect(mismatchWhoami.retrieval?.vector.model).toBe("different-model-v2");
    expect(mismatchWhoami.retrieval?.vector.indexed).toBe(0);
    expect(mismatchWhoami.retrieval?.vector.eligible).toBe(2);
  });

  it("6. Calibrated hybrid fusion fixes sea.ts:3541 band inversion, eliminates Tier 0 vector noise, enforces identifier guard on sem, and enforces s2: cursor mode/scope mismatch CONFLICT", async () => {
    // Deterministic 4-dim unit vectors with exact known cosines:
    // q = [1, 0, 0, 0]
    // highCos (cos = 0.90): [0.90, sqrt(1 - 0.81), 0, 0]
    // weakCos (cos = 0.45): [0.45, sqrt(1 - 0.2025), 0, 0] -> candidate(0.38) <= 0.45 < supported(0.52) => sem < 0.5!
    const vecOfCos = (cos: number): Float32Array =>
      new Float32Array([cos, Math.sqrt(Math.max(0, 1 - cos * cos)), 0, 0]);

    let embedderOnline = true;
    const controlledEmbedder: EmbedderPort = {
      dimensions: 4,
      configured: true,
      modelId: "calibrated-test-v1",
      isAvailable: () => embedderOnline,
      async embed(text: string): Promise<Float32Array | null> {
        if (!embedderOnline) return null;
        if (text.includes("HYB_DOC_HIGH_LEX")) return vecOfCos(0.9);
        if (text.includes("HYB_DOC_LOW_LEX")) return vecOfCos(0.9);
        if (text.includes("HYB_DOC_WEAK_NOISE")) return vecOfCos(0.45);
        if (text.includes("agent-worker-bridge")) return vecOfCos(0.95);
        if (text.includes("HYB_CURSOR_DOC")) return vecOfCos(0.88);
        return new Float32Array([1, 0, 0, 0]);
      },
      async embedBatch(texts: string[]): Promise<Array<Float32Array | null>> {
        return Promise.all(texts.map((t) => this.embed(t)));
      },
    };

    const homeDir = makeTempDir("meru-w3-hybrid-");
    const engine = await createMindEngine({
      homeDir,
      enableVector: true,
      embedder: controlledEmbedder,
      vectorDimensions: 4,
    });
    openEngines.push(engine);
    if (!engine.db.vecEnabled) {
      return;
    }

    const { rootRealm } = engine.ledger.createOrg({
      name: "HybridCalibrationOrg",
      policy: "open",
    });

    const docHighLex = await engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "HYB_DOC_HIGH_LEX alpha beta",
      payload: { body: "Matches alpha and beta strongly." },
      occurredAt: "2026-12-10T10:00:00.000Z",
    });
    const docLowLex = await engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "HYB_DOC_LOW_LEX alpha",
      payload: { body: "Matches only alpha." },
      occurredAt: "2026-12-15T10:00:00.000Z", // newer date to ensure score, not recency, decides!
    });
    const docWeakNoise = await engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "HYB_DOC_WEAK_NOISE unrelated essay",
      payload: { body: "Completely unrelated prose with mediocre cosine 0.45." },
    });
    const docBridgeCollision = await engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "Bridge service agent-worker-bridge notes",
      payload: { body: "Only mentions agent-worker-bridge, never standalone worker." },
    });
    await engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "HYB_CURSOR_DOC pagination item 1",
      payload: { body: "Cursor pagination target alpha beta." },
    });
    await engine.ledger.appendRecord({
      actor: humanAdmin,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      title: "HYB_CURSOR_DOC pagination item 2",
      payload: { body: "Cursor pagination target alpha beta second." },
    });

    await engine.sea.syncEmbeddings();

    // 1) Fixes sea.ts:3541 inversion: higher lexical coverage + cos 0.90 MUST strictly outrank lower lexical + cos 0.90
    const invRes = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "alpha beta gamma",
      limit: 10,
    });
    expect(invRes.vectorUsed).toBe(true);
    expect("evidenceState" in invRes).toBe(false);
    expect(invRes.absentTerms).toEqual(["gamma"]);
    expect(invRes.matchedTerms?.map((t) => t.term)).toEqual(
      expect.arrayContaining(["alpha", "beta"]),
    );
    const highItem = invRes.items.find((i) => i.id === docHighLex.id)!;
    const lowItem = invRes.items.find((i) => i.id === docLowLex.id)!;
    expect(highItem).toBeDefined();
    expect(lowItem).toBeDefined();
    expect(highItem.score).toBeGreaterThan(lowItem.score);
    expect(
      invRes.items.findIndex((i) => i.id === docHighLex.id),
    ).toBeLessThan(invRes.items.findIndex((i) => i.id === docLowLex.id));

    // 2) Eliminates Tier 0 vector noise on nonsense query ("zzqqxx") where cos=0.45 < supported(0.52)
    //    (Note: docs with cos=0.90 only exist because our mock assigns cos=0.90 to HYB_DOC_HIGH_LEX;
    //     specifically verify docWeakNoise with cos=0.45 is DROPPED cleanly!)
    const noiseRes = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "zzqqxx",
      limit: 20,
    });
    expect(noiseRes.items.some((i) => i.id === docWeakNoise.id)).toBe(false);

    // 3) Strict identifier guard zeroes sem on identifier lookalike (`agent-worker-bridge` for `agent-worker`)
    const identRes = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "agent-worker",
      limit: 10,
    });
    expect(identRes.items.some((i) => i.id === docBridgeCollision.id)).toBe(
      false,
    );

    // 4) Bound s2: cursor enforces mode & scope mismatch with CONFLICT
    const curPage1 = await engine.sea.search({
      actor: agentBot,
      viewerRealmId: rootRealm.id,
      query: "HYB_CURSOR_DOC",
      limit: 1,
    });
    expect(curPage1.nextCursor).toMatch(/^s2:1:hybrid:[0-9a-f]{16}$/);

    // Scope/query mismatch -> CONFLICT
    await expect(
      engine.sea.search({
        actor: agentBot,
        viewerRealmId: rootRealm.id,
        query: "DIFFERENT_QUERY",
        limit: 1,
        cursor: curPage1.nextCursor!,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MindError && err.code === "CONFLICT",
    );

    // Mode mismatch (embedder goes offline -> lexical mode) -> CONFLICT
    embedderOnline = false;
    await expect(
      engine.sea.search({
        actor: agentBot,
        viewerRealmId: rootRealm.id,
        query: "HYB_CURSOR_DOC",
        limit: 1,
        cursor: curPage1.nextCursor!,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MindError && err.code === "CONFLICT",
    );
  });
});
