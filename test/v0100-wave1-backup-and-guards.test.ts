import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureDirDurable, fsyncTreeBottomUp } from "../src/engine/backup-bundle.js";
import { ensureDirDurable as ensureDirDurableSqlite } from "../src/adapters/sqlite-db.js";
import {
  createAuthToken,
  createBackupBundle,
  createMindEngine,
  CURRENT_SCHEMA_VERSION,
  LocalSignedAttachmentAdapter,
  MERU_MIND_VERSION,
  restoreBackupBundle,
  SqliteDb,
  startMindServer,
  verifyBackupBundle,
  type BackupBundleManifest,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";
import { BASH_SHELL } from "./helpers/shells.js";

const CLI_PATH = path.resolve("dist/cli.js");
const BACKUP_SCRIPT_PATH = path.resolve("examples/ops/backup.sh");

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];
const openServers: MindServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const base = (() => {
    try {
      return fs.realpathSync(os.tmpdir());
    } catch {
      return os.tmpdir();
    }
  })();
  const dir = fs.mkdtempSync(path.join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256File(filePath: string): string {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex");
}

function cleanCliEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("MERU_MIND_")) {
      delete env[key];
    }
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function runAsync(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    const timer = options.timeoutMs
      ? setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`Command timed out after ${options.timeoutMs}ms: ${command}`));
        }, options.timeoutMs)
      : null;
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      if (timer) clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function httpGetNoRedirect(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        body += c;
      });
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
      });
    });
    req.on("error", reject);
  });
}

function parseKeyValueLines(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (openEngines.length > 0) {
    await openEngines.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    // Ensure chmod doesn't block rmSync if a test set a directory read-only
    try {
      fs.chmodSync(dir, 0o700);
      for (const entry of fs.readdirSync(dir)) {
        try {
          fs.chmodSync(path.join(dir, entry), 0o700);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.10.0 Wave 1: Access Log ISO Timestamp, SQLite Safety Guards, 4-Surface Atomic Backup Bundle & Restore", () => {
  it("1. Access log writes ISO-8601 UTC timestamp to real stderr and leaks zero query/header/body", async () => {
    const homeDir = makeTempDir("meru-w1-accesslog-");
    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      // Intentionally omit `accessLog` to exercise default stderr formatter!
    });
    openServers.push(srv);
    const humanTok = srv.createToken({ actorId: "alice", actorKind: "human" });

    const captured: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      captured.push(
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
      );
      return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;

    try {
      const secretQuery = "SECRET_QUERY_TOKEN_981234";
      const secretHeader = "SECRET_HEADER_VALUE_774411";
      const secretBody = "SECRET_BODY_PAYLOAD_552299";

      const res1 = await fetch(
        `${srv.url}/v1/search?query=${encodeURIComponent(secretQuery)}&secret=1`,
        {
          headers: {
            Authorization: `Bearer ${humanTok.token}`,
            "X-Custom-Secret": secretHeader,
          },
        },
      );
      expect(res1.status).toBe(200);
      await res1.text();

      const res2 = await fetch(`${srv.url}/v1/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${humanTok.token}`,
          "Content-Type": "application/json",
          "X-Custom-Secret": secretHeader,
        },
        body: JSON.stringify({
          in: "/",
          kind: "finding",
          title: "Access log test",
          body: secretBody,
        }),
      });
      expect(res2.status).toBe(200);
      await res2.text();

      // Allow finish handlers to flush
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      process.stderr.write = origWrite;
    }

    const lines = captured
      .join("")
      .split("\n")
      .filter((line) => line.includes("[meru-mind serve]"));
    expect(lines.length).toBeGreaterThanOrEqual(2);

    const isoPrefixRe =
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[meru-mind serve\] (GET|POST) \/v1\/(search|write) 200 \d+ms actor=alice auth=bearer$/;
    for (const line of lines) {
      expect(line).toMatch(isoPrefixRe);
      expect(line).not.toContain("?");
      expect(line).not.toContain("SECRET_QUERY_TOKEN_981234");
      expect(line).not.toContain("SECRET_HEADER_VALUE_774411");
      expect(line).not.toContain("SECRET_BODY_PAYLOAD_552299");
      expect(line).not.toContain(humanTok.token);
    }
  });

  it("2. Forward-incompatible schema guard rejects opening a DB with schema_migrations.version = 999", async () => {
    const homeDir = makeTempDir("meru-w1-fwdschema-");
    const dbPath = path.join(homeDir, "mind.sqlite");

    // Seed a valid current-schema DB, then plant a future migration v999
    const seed = await createMindEngine({ homeDir, enableVector: false });
    await seed.close();

    const raw = new DatabaseSync(dbPath);
    try {
      raw
        .prepare(
          `INSERT INTO schema_migrations (version, name, applied_at) VALUES (999, 'v999_future', ?)`,
        )
        .run(new Date().toISOString());
    } finally {
      raw.close();
    }

    expect(() => new SqliteDb({ dbPath, enableVector: false })).toThrow(
      new RegExp(
        `Database schema version v999 is newer than this meru-mind binary supports \\(max v${CURRENT_SCHEMA_VERSION}\\)\\. Upgrade meru-mind or restore a compatible backup\\.`,
      ),
    );

    // Ensure no pre-migration backup was created when rejecting future schema
    expect(fs.existsSync(path.join(homeDir, "backups"))).toBe(false);
  });

  it("3. Pre-migration backup fails closed when backup target path is blocked/unwritable instead of silently migrating", async () => {
    const homeDir = makeTempDir("meru-w1-premig-fail-");
    const dbPath = path.join(homeDir, "mind.sqlite");

    // Seed a current DB and downgrade schema_migrations max version to trigger migration path
    const seed = await createMindEngine({ homeDir, enableVector: false });
    await seed.close();

    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`DELETE FROM schema_migrations WHERE version = ${CURRENT_SCHEMA_VERSION};`);
    } finally {
      raw.close();
    }

    // Block `<homeDir>/backups` by placing a regular file at that exact path (works even under root)
    const blockerPath = path.join(homeDir, "backups");
    fs.writeFileSync(blockerPath, "not-a-directory", "utf8");

    expect(() => new SqliteDb({ dbPath, enableVector: false })).toThrow(
      new RegExp(
        `Pre-migration backup failed before migrating v${CURRENT_SCHEMA_VERSION - 1} -> v${CURRENT_SCHEMA_VERSION}:`,
      ),
    );

    // Verify DB was NOT silently migrated (max version is still CURRENT_SCHEMA_VERSION - 1)
    const verifyRaw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = verifyRaw
        .prepare(`SELECT MAX(version) AS v FROM schema_migrations`)
        .get() as { v: number };
      expect(row.v).toBe(CURRENT_SCHEMA_VERSION - 1);
    } finally {
      verifyRaw.close();
    }

    // Unblock backups/ and verify migration + pre-migration backup now succeed cleanly
    fs.unlinkSync(blockerPath);
    const migrated = new SqliteDb({ dbPath, enableVector: false });
    try {
      const versions = migrated.listSchemaMigrations().map((m) => m.version);
      expect(Math.max(...versions)).toBe(CURRENT_SCHEMA_VERSION);
      const backups = fs
        .readdirSync(path.join(homeDir, "backups"))
        .filter((f) =>
          f.startsWith(`pre-v${CURRENT_SCHEMA_VERSION}-from-v${CURRENT_SCHEMA_VERSION - 1}-`) &&
          f.endsWith(".sqlite"),
        );
      expect(backups).toHaveLength(1);
    } finally {
      migrated.close();
    }
  });

  it("4. Full 4-surface createBackupBundle + verifyBackupBundle + restoreBackupBundle round-trip with binary & markdown attachments, legacy blobs, drive files, stale pending_uploads cleanup & meta tracking", async () => {
    const workDir = makeTempDir("meru-w1-bundle-rt-");
    const homeDir = path.join(workDir, "home");
    const bundleDir = path.join(workDir, "snap-01.mmb");
    const restoreDir = path.join(workDir, "restored-home");

    const human = { id: "alice", kind: "human" as const };
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({
      name: "BundleOrg",
      policy: "tree",
    });
    const opsRealm = engine.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      actor: human,
    });

    // Surface 1: ledger record
    const rec = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: opsRealm.id,
      targetRealmId: opsRealm.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Bundle round-trip sentinel decision",
      payload: { body: "Every single surface must survive atomic bundle backup & restore." },
    });

    // Surface 3 + 4: legacy seabed blob + tracked drive file
    await engine.ledger.captureSeabed({
      actor: human,
      viewerRealmId: opsRealm.id,
      targetRealmId: opsRealm.id,
      kind: "evidence",
      text: "Seabed legacy artifact",
      blobContent: "legacy-seabed-blob-payload-12345",
    });
    await engine.ledger.writeDriveFile({
      actor: human,
      viewerRealmId: opsRealm.id,
      targetRealmId: opsRealm.id,
      relPath: "runbooks/restore.md",
      content: "# Restore Runbook\nStep 1: run restore-verify.\n",
      message: "Initial runbook",
    });

    // Close engine temporarily so CLI write can add real binary (PNG) + markdown attachments
    await engine.close();
    openEngines.pop();

    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
      0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
      0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
      0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
      0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
      0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    const pngFile = path.join(workDir, "diagram.png");
    const mdFile = path.join(workDir, "report.md");
    fs.writeFileSync(pngFile, pngBytes);
    fs.writeFileSync(mdFile, "# Architecture Report\n\nVerified binary + markdown.\n", "utf8");

    const writeRes = await runAsync(
      process.execPath,
      [
        CLI_PATH,
        "write",
        "--in",
        "/ops",
        "--title",
        "Report with binary + markdown attachments",
        "--body",
        "Verifies both binary and markdown attachments survive bundle backup.",
        "--attach",
        pngFile,
        "--attach-caption",
        "1x1 architecture diagram PNG",
        "--attach",
        mdFile,
        "--attach-caption",
        "architecture markdown report",
        "--json",
      ],
      {
        env: cleanCliEnv({
          MERU_MIND_HOME: homeDir,
          MERU_MIND_ORG_ID: org.id,
          MERU_MIND_VIEWER_REALM_ID: opsRealm.id,
        }),
        timeoutMs: 15_000,
      },
    );
    expect(writeRes.status, writeRes.stderr).toBe(0);

    // Plant a stale pending_uploads row to confirm restore clears stale pending_uploads
    const rawSeed = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    try {
      rawSeed
        .prepare(
          `INSERT INTO pending_uploads
           (upload_id, org_id, actor_id, bound_realm_id, tmp_key, storage_key, filename, mime, expected_bytes, declared_sha256, created_at, expires_at)
           VALUES ('up_stale_1', ?, 'alice', ?, 'tmp_stale_1', 'sk_stale_1', 'stale.txt', 'text/plain', 5, ?, ?, ?)`,
        )
        .run(
          org.id,
          opsRealm.id,
          "a".repeat(64),
          new Date().toISOString(),
          new Date(Date.now() + 60_000).toISOString(),
        );
    } finally {
      rawSeed.close();
    }

    // Reopen engine and run createBackupBundle
    const engine2 = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine2);
    const attachmentsDir =
      engine2.attachmentStorage instanceof LocalSignedAttachmentAdapter
        ? engine2.attachmentStorage.getBlobsDir()
        : path.join(homeDir, "attachments", "blobs");

    const created = createBackupBundle({
      db: engine2.db,
      homeDir,
      destDir: bundleDir,
      attachmentsDir,
    });

    expect(created.format).toBe("bundle-v1");
    expect(created.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(created.appVersion).toBe(MERU_MIND_VERSION);
    expect(created.activeAttachmentCount).toBe(2);
    expect(created.legacyBlobCount).toBeGreaterThanOrEqual(2);
    expect(created.driveFileCount).toBe(1);
    expect(created.coverage).toEqual({
      database: "complete",
      attachments: "complete",
      legacyBlobs: "complete",
      drive: "complete",
    });

    // Verify COMPLETE marker & manifest.json on disk
    expect(fs.readFileSync(path.join(bundleDir, "COMPLETE"), "utf8")).toBe("ok\n");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8"),
    ) as BackupBundleManifest;
    expect(manifest.format).toBe("bundle-v1");
    expect(manifest.attachments).toHaveLength(2);
    const attShas = manifest.attachments.map((a) => a.sha256).sort();
    expect(attShas).toEqual([sha256File(pngFile), sha256File(mdFile)].sort());
    for (const att of manifest.attachments) {
      // Random storage_key is distinct from raw filename and sha256
      expect(att.storageKey).toMatch(/^[A-Za-z0-9._-]+$/);
      const bundledAtt = path.join(bundleDir, "attachments", "blobs", att.storageKey);
      expect(sha256File(bundledAtt)).toBe(att.sha256);
      expect(fs.statSync(bundledAtt).size).toBe(att.bytes);
    }

    // Verify meta.last_backup_at & meta.last_backup_format recorded on live DB
    expect(engine2.db.getMeta("last_backup_at")).toBe(created.createdAt);
    expect(engine2.db.getMeta("last_backup_format")).toBe("bundle-v1");

    // Duplicate destDir must fail closed with CONFLICT (never overwrite)
    expect(() =>
      createBackupBundle({
        db: engine2.db,
        homeDir,
        destDir: bundleDir,
        attachmentsDir,
      }),
    ).toThrow(/already exists/i);

    // Run verifyBackupBundle with recordMetaDb -> verifies end-to-end, returns verified bundleId + bundleSha256,
    // and records monotonic restore-verification metadata via recordRestoreVerification
    const verified = verifyBackupBundle({
      bundleDir,
      recordMetaDb: engine2.db,
    });
    expect(verified.verified).toBe(true);
    expect(verified.format).toBe("bundle-v1");
    expect(verified.bundleId).toBe(path.basename(bundleDir));
    expect(verified.bundleSha256).toBe(created.database.sha256);
    expect(verified.activeAttachmentCount).toBe(2);
    expect(verified.recordCount).toBe(2);
    expect(verified.clearedPendingUploads).toBe(1);
    expect(engine2.db.getMeta("last_restore_verified_at")).toBe(verified.verifiedAt);
    expect(engine2.db.getMeta("last_restore_verified_bundle_sha256")).toBe(
      created.database.sha256,
    );
    expect(engine2.db.getMetaJson("last_restore_verified")).toEqual({
      verifiedAt: verified.verifiedAt,
      bundleId: path.basename(bundleDir),
      bundleSha256: created.database.sha256,
    });

    // Run restoreBackupBundle into brand-new directory and open restored store with createMindEngine
    const restored = restoreBackupBundle({
      bundleDir,
      intoDir: restoreDir,
    });
    expect(restored.restored).toBe(true);
    expect(restored.recordCount).toBe(2);
    expect(restored.activeAttachmentCount).toBe(2);
    expect(restored.driveFileCount).toBe(1);
    expect(restored.clearedPendingUploads).toBe(1);

    const restoredEngine = await createMindEngine({
      homeDir: restoreDir,
      enableVector: false,
    });
    openEngines.push(restoredEngine);
    expect(restoredEngine.db.getRecord(rec.id)?.title).toBe(rec.title);
    const restoredDriveFile = await restoredEngine.drive.readFile(
      opsRealm.id,
      "runbooks/restore.md",
    );
    expect(restoredDriveFile?.content).toBe("# Restore Runbook\nStep 1: run restore-verify.\n");
    expect(restoredDriveFile?.version).toBe(1);
    for (const att of manifest.attachments) {
      const restoredAttPath = path.join(restoreDir, "attachments", "blobs", att.storageKey);
      expect(sha256File(restoredAttPath)).toBe(att.sha256);
    }

    // Confirm stale unconsumed pending_uploads were cleared in restored DB while consumed rows remain intact
    const roRestored = new DatabaseSync(path.join(restoreDir, "mind.sqlite"), {
      readOnly: true,
    });
    try {
      const unconsumedCount = (
        roRestored
          .prepare(`SELECT COUNT(*) AS c FROM pending_uploads WHERE consumed_at IS NULL`)
          .get() as { c: number }
      ).c;
      const consumedCount = (
        roRestored
          .prepare(`SELECT COUNT(*) AS c FROM pending_uploads WHERE consumed_at IS NOT NULL`)
          .get() as { c: number }
      ).c;
      expect(unconsumedCount).toBe(0);
      expect(consumedCount).toBe(2);
    } finally {
      roRestored.close();
    }
  });

  it("5. Tampered or missing attachment blob causes createBackupBundle AND verifyBackupBundle to fail closed with zero partial bundle published", async () => {
    const workDir = makeTempDir("meru-w1-tamper-");
    const homeDir = path.join(workDir, "home");

    const human = { id: "alice", kind: "human" as const };
    const seed = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(seed);
    const { org, rootRealm } = seed.ledger.createOrg({ name: "TamperOrg", policy: "open" });
    await seed.close();
    openEngines.pop();

    const attFile = path.join(workDir, "evidence.txt");
    fs.writeFileSync(attFile, "original-immutable-payload", "utf8");
    const w = await runAsync(
      process.execPath,
      [
        CLI_PATH,
        "write",
        "--in",
        "/",
        "--title",
        "Tamper detection sentinel",
        "--body",
        "Tests fail-closed tampering checks.",
        "--attach",
        attFile,
        "--attach-caption",
        "evidence payload",
      ],
      {
        env: cleanCliEnv({
          MERU_MIND_HOME: homeDir,
          MERU_MIND_ORG_ID: org.id,
          MERU_MIND_VIEWER_REALM_ID: rootRealm.id,
        }),
        timeoutMs: 15_000,
      },
    );
    expect(w.status, w.stderr).toBe(0);

    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    // First create a clean valid bundle
    const goodBundle = path.join(workDir, "good.mmb");
    const created = createBackupBundle({
      db: engine.db,
      homeDir,
      destDir: goodBundle,
    });
    expect(created.activeAttachmentCount).toBe(1);
    const storageKey = created.manifest.attachments[0]!.storageKey;

    // 5a. Tamper with archived attachment inside goodBundle -> verifyBackupBundle MUST fail closed
    const bundledBlob = path.join(goodBundle, "attachments", "blobs", storageKey);
    fs.chmodSync(bundledBlob, 0o600);
    fs.writeFileSync(bundledBlob, "TAMPERED-immutable-payload", "utf8");
    expect(() => verifyBackupBundle({ bundleDir: goodBundle })).toThrow(
      /failed integrity check/i,
    );

    // 5b. Delete archived attachment inside goodBundle -> verifyBackupBundle MUST fail closed
    fs.unlinkSync(bundledBlob);
    expect(() => verifyBackupBundle({ bundleDir: goodBundle })).toThrow(/missing/i);

    // 5c. Tamper with live homeDir attachment -> createBackupBundle MUST abort and leave zero partial bundle or staging dir
    const liveBlob = path.join(homeDir, "attachments", "blobs", storageKey);
    const backupOutDir = path.join(workDir, "tamper-out");
    fs.mkdirSync(backupOutDir, { recursive: true });
    const badBundle1 = path.join(backupOutDir, "should-not-exist-1.mmb");

    fs.writeFileSync(liveBlob, "CORRUPTED-live-bytes-12345", "utf8");
    expect(() =>
      createBackupBundle({ db: engine.db, homeDir, destDir: badBundle1 }),
    ).toThrow(/integrity mismatch/i);
    expect(fs.existsSync(badBundle1)).toBe(false);
    expect(fs.readdirSync(backupOutDir)).toEqual([]);

    // 5d. Delete live homeDir attachment -> createBackupBundle MUST abort and leave zero partial bundle or staging dir
    fs.unlinkSync(liveBlob);
    const badBundle2 = path.join(backupOutDir, "should-not-exist-2.mmb");
    expect(() =>
      createBackupBundle({ db: engine.db, homeDir, destDir: badBundle2 }),
    ).toThrow(/missing/i);
    expect(fs.existsSync(badBundle2)).toBe(false);
    expect(fs.readdirSync(backupOutDir)).toEqual([]);
  });

  it("6. POST /v1/admin/backup with format='bundle-v1' over real HTTP allows human admin Bearer, rejects agent & cookie, and creates verifiable bundle", async () => {
    const workDir = makeTempDir("meru-w1-http-bundle-");
    const homeDir = path.join(workDir, "home");

    const seed = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(seed);
    const { org, rootRealm } = seed.ledger.createOrg({ name: "HttpBundleOrg", policy: "open" });
    await seed.close();
    openEngines.pop();

    const attFile = path.join(workDir, "http-att.md");
    fs.writeFileSync(attFile, "# HTTP Bundle Attachment\n", "utf8");
    const w = await runAsync(
      process.execPath,
      [
        CLI_PATH,
        "write",
        "--in",
        "/",
        "--title",
        "HTTP bundle entry",
        "--body",
        "Entry with attachment for HTTP bundle-v1 test.",
        "--attach",
        attFile,
        "--attach-caption",
        "http attachment",
      ],
      {
        env: cleanCliEnv({
          MERU_MIND_HOME: homeDir,
          MERU_MIND_ORG_ID: org.id,
          MERU_MIND_VIEWER_REALM_ID: rootRealm.id,
        }),
        timeoutMs: 15_000,
      },
    );
    expect(w.status, w.stderr).toBe(0);

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const humanTok = srv.createToken({ actorId: "admin-alice", actorKind: "human" });
    const agentTok = srv.createToken({ actorId: "worker-bot", actorKind: "agent" });

    // Agent Bearer -> 403
    const agentResp = await fetch(`${srv.url}/v1/admin/backup`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${agentTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "agent-bundle", format: "bundle-v1" }),
    });
    expect(agentResp.status).toBe(403);

    // Cookie session -> 403
    const mintResp = await fetch(`${srv.url}/v1/ui/login-code`, {
      method: "POST",
      headers: { Authorization: `Bearer ${humanTok.token}` },
    });
    expect(mintResp.status).toBe(200);
    const { path: authPath } = (await mintResp.json()) as { path: string };
    const authRes = await httpGetNoRedirect(`${srv.url}${authPath}`, {
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Dest": "document",
    });
    expect(authRes.status).toBe(302);
    const rawSetCookie = authRes.headers["set-cookie"];
    const cookieHeader = (Array.isArray(rawSetCookie) ? rawSetCookie[0] : rawSetCookie ?? "").split(";")[0]!;
    const cookieResp = await fetch(`${srv.url}/v1/admin/backup`, {
      method: "POST",
      headers: {
        Cookie: cookieHeader,
        Origin: srv.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "cookie-bundle", format: "bundle-v1" }),
    });
    expect(cookieResp.status).toBe(403);

    // Invalid format -> 400
    const badFmt = await fetch(`${srv.url}/v1/admin/backup`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "bad-fmt", format: "tar-gz" }),
    });
    expect(badFmt.status).toBe(400);

    // Human admin Bearer -> 200 with verified bundle-v1
    const okResp = await fetch(`${srv.url}/v1/admin/backup`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${humanTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "daily-http-snap", format: "bundle-v1" }),
    });
    expect(okResp.status).toBe(200);
    const body = (await okResp.json()) as {
      backedUp: boolean;
      format: string;
      bundleName: string;
      relativePath: string;
      createdAt: string;
      database: { bytes: number; sha256: string };
      activeAttachmentCount: number;
      coverage: { database: string; attachments: string; legacyBlobs: string; drive: string };
    };
    expect(body.backedUp).toBe(true);
    expect(body.format).toBe("bundle-v1");
    expect(body.bundleName).toBe("daily-http-snap.mmb");
    expect(body.relativePath).toBe("backups/daily-http-snap.mmb");
    expect(body.activeAttachmentCount).toBe(1);
    expect(body.database.bytes).toBeGreaterThan(0);
    expect(body.database.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(body.coverage.database).toBe("complete");
    expect(body.coverage.attachments).toBe("complete");

    // Verify standalone CLI `admin restore-verify` works WHILE server holds live writer lock!
    const createdBundlePath = path.join(homeDir, "backups", "daily-http-snap.mmb");
    const verifyCli = spawnSync(
      process.execPath,
      [CLI_PATH, "admin", "restore-verify", "--bundle", createdBundlePath, "--json"],
      {
        encoding: "utf8",
        env: cleanCliEnv({
          MERU_MIND_HOME: homeDir,
          MERU_MIND_URL: srv.url,
          MERU_MIND_TOKEN: humanTok.token,
        }),
      },
    );
    expect(verifyCli.status, verifyCli.stderr).toBe(0);
    const verifyJson = JSON.parse(verifyCli.stdout) as {
      verified: boolean;
      format: string;
      activeAttachmentCount: number;
    };
    expect(verifyJson.verified).toBe(true);
    expect(verifyJson.format).toBe("bundle-v1");
    expect(verifyJson.activeAttachmentCount).toBe(1);

    // Also test remote CLI `admin backup --bundle` end-to-end
    const remoteBackupCli = await runAsync(
      process.execPath,
      [CLI_PATH, "admin", "backup", "--bundle", "--name", "remote-cli-snap", "--json"],
      {
        env: cleanCliEnv({
          MERU_MIND_URL: srv.url,
          MERU_MIND_TOKEN: humanTok.token,
        }),
        timeoutMs: 15_000,
      },
    );
    expect(remoteBackupCli.status, remoteBackupCli.stderr).toBe(0);
    const remoteJson = JSON.parse(remoteBackupCli.stdout) as {
      backedUp: boolean;
      format: string;
      bundleName: string;
    };
    expect(remoteJson.backedUp).toBe(true);
    expect(remoteJson.format).toBe("bundle-v1");
    expect(remoteJson.bundleName).toBe("remote-cli-snap.mmb");
  });

  it("7. restoreBackupBundle and CLI admin restore reject non-empty --into directory without modifying existing contents", async () => {
    const workDir = makeTempDir("meru-w1-nonempty-into-");
    const homeDir = path.join(workDir, "home");
    const bundleDir = path.join(workDir, "snap.mmb");
    const nonEmptyInto = path.join(workDir, "occupied");
    fs.mkdirSync(nonEmptyInto, { recursive: true });
    const sentinel = path.join(nonEmptyInto, "keep-me.txt");
    fs.writeFileSync(sentinel, "do-not-touch", "utf8");

    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    engine.ledger.createOrg({ name: "NonEmptyOrg", policy: "open" });
    createBackupBundle({ db: engine.db, homeDir, destDir: bundleDir });

    expect(() =>
      restoreBackupBundle({ bundleDir, intoDir: nonEmptyInto }),
    ).toThrow(/not empty/i);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("do-not-touch");
    expect(fs.readdirSync(nonEmptyInto)).toEqual(["keep-me.txt"]);

    // Also verify CLI `admin restore` fails closed on non-empty --into and succeeds on empty --into
    const cliFail = spawnSync(
      process.execPath,
      [CLI_PATH, "admin", "restore", "--bundle", bundleDir, "--into", nonEmptyInto, "--json"],
      { encoding: "utf8", env: cleanCliEnv() },
    );
    expect(cliFail.status).not.toBe(0);
    expect(fs.readdirSync(nonEmptyInto)).toEqual(["keep-me.txt"]);

    const emptyInto = path.join(workDir, "empty-existing");
    fs.mkdirSync(emptyInto, { recursive: true });
    const cliOk = spawnSync(
      process.execPath,
      [CLI_PATH, "admin", "restore", "--bundle", bundleDir, "--into", emptyInto, "--json"],
      { encoding: "utf8", env: cleanCliEnv() },
    );
    expect(cliOk.status, cliOk.stderr).toBe(0);
    const cliJson = JSON.parse(cliOk.stdout) as { restored: boolean; format: string };
    expect(cliJson.restored).toBe(true);
    expect(cliJson.format).toBe("bundle-v1");
  });

  it("8. examples/ops/backup.sh supports MERU_MIND_BACKUP_FORMAT=bundle-v1 with restore-verify, *.mmb rotation, and verified offsite sync", async () => {
    const workDir = makeTempDir("meru-w1-backupsh-bundle-");
    const homeDir = path.join(workDir, "home");
    const backupDir = path.join(workDir, "backups");
    const offsiteDir = path.join(workDir, "offsite");
    const offsiteCmdLog = path.join(workDir, "offsite-cmd.log");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(backupDir, { recursive: true });

    const human = { id: "alice", kind: "human" as const };
    const seed = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(seed);
    const { org, rootRealm } = seed.ledger.createOrg({ name: "BackupShBundleOrg", policy: "tree" });
    const ops = seed.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Ops",
      actor: human,
    });
    const adminTok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: human.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      createdBy: human.id,
      label: "w1-backupsh-admin",
    });
    await seed.close();
    openEngines.pop();

    const attFile = path.join(workDir, "artifact.md");
    fs.writeFileSync(attFile, "# Artifact for backup.sh bundle-v1\n", "utf8");
    const w = await runAsync(
      process.execPath,
      [
        CLI_PATH,
        "write",
        "--in",
        "/ops",
        "--title",
        "Bundle script sentinel",
        "--body",
        "Verifies backup.sh bundle-v1 end-to-end.",
        "--attach",
        attFile,
        "--attach-caption",
        "artifact markdown",
      ],
      {
        env: cleanCliEnv({
          MERU_MIND_HOME: homeDir,
          MERU_MIND_ORG_ID: org.id,
          MERU_MIND_VIEWER_REALM_ID: ops.id,
        }),
        timeoutMs: 15_000,
      },
    );
    expect(w.status, w.stderr).toBe(0);

    const tokenFile = path.join(workDir, "admin.token");
    fs.writeFileSync(tokenFile, `${adminTok.token}\n`, { mode: 0o600 });
    fs.chmodSync(tokenFile, 0o600);

    // Plant one expired managed .mmb directory + one manual .mmb directory
    const oldDate = new Date("2020-01-01T00:00:00Z");
    const oldManagedBundle = path.join(backupDir, "mind-auto-20200101T000000Z.mmb");
    const manualBundle = path.join(backupDir, "manual-keep.mmb");
    fs.mkdirSync(oldManagedBundle, { recursive: true });
    fs.utimesSync(oldManagedBundle, oldDate, oldDate);
    fs.mkdirSync(manualBundle, { recursive: true });
    fs.utimesSync(manualBundle, oldDate, oldDate);

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const res = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
      env: cleanCliEnv({
        MERU_MIND_URL: srv.url,
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: tokenFile,
        MERU_MIND_BACKUP_DIR: backupDir,
        MERU_MIND_BACKUP_FORMAT: "bundle-v1",
        MERU_MIND_RETENTION_DAYS: "7",
        MERU_MIND_CLEANUP_SERVER_COPY: "1",
        MERU_MIND_OFFSITE_DIR: offsiteDir,
        MERU_MIND_OFFSITE_CMD: `printf '%s|%s|%s\\n' "$MERU_MIND_BACKUP_FORMAT" "$MERU_MIND_PUBLISHED_BACKUP" "\${MERU_MIND_TOKEN:-UNSET}" >> ${JSON.stringify(offsiteCmdLog)}`,
        MERU_MIND_CLI: CLI_PATH,
        NODE_BIN: process.execPath,
      }),
      timeoutMs: 30_000,
    });
    expect(res.status, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`).toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).not.toContain(adminTok.token);

    expect(res.stdout).toContain("backup.status: OK");
    expect(res.stdout).toContain("backup.format: bundle-v1");
    expect(res.stdout).toContain("backup.restore_verify: ok");
    expect(res.stdout).toContain("backup.rotated_count: 1");
    expect(res.stdout).toContain("coverage.database: VERIFIED");
    expect(res.stdout).toContain("coverage.attachments: VERIFIED (active_count=1)");
    expect(res.stdout).toContain("backup.offsite_status: VERIFIED");
    expect(res.stdout).toContain("backup.offsite_cmd_status: OK");

    const kv = parseKeyValueLines(res.stdout);
    const publishedBundle = kv["backup.bundle"]!;
    const offsiteBundle = kv["backup.offsite_dir"]!;
    expect(fs.existsSync(path.join(publishedBundle, "COMPLETE"))).toBe(true);
    expect(fs.existsSync(path.join(offsiteBundle, "COMPLETE"))).toBe(true);
    expect(fs.existsSync(oldManagedBundle)).toBe(false);
    expect(fs.existsSync(manualBundle)).toBe(true);

    // Offsite command received bundle path with MERU_MIND_TOKEN strictly unset
    expect(fs.readFileSync(offsiteCmdLog, "utf8").trim()).toBe(
      `bundle-v1|${publishedBundle}|UNSET`,
    );
  }, 35_000);

  it("9. Local CLI admin backup (--out sqlite & --bundle) and offline admin restore-verify record meta timestamps accurately", async () => {
    const workDir = makeTempDir("meru-w1-local-cli-");
    const homeDir = path.join(workDir, "home");

    const seed = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(seed);
    seed.ledger.createOrg({ name: "LocalCliOrg", policy: "open" });
    await seed.close();
    openEngines.pop();

    // 9a. Regular SQLite backup records last_backup_at + last_backup_format = "sqlite"
    const sqliteOut = path.join(workDir, "local.sqlite");
    const sqlRes = spawnSync(
      process.execPath,
      [CLI_PATH, "--home", homeDir, "admin", "backup", "--out", sqliteOut, "--json"],
      { encoding: "utf8", env: cleanCliEnv() },
    );
    expect(sqlRes.status, sqlRes.stderr).toBe(0);
    const sqlJson = JSON.parse(sqlRes.stdout) as { backedUp: boolean; createdAt: string };
    expect(sqlJson.backedUp).toBe(true);
    expect(fs.existsSync(sqliteOut)).toBe(true);

    let db = new SqliteDb({ dbPath: path.join(homeDir, "mind.sqlite"), enableVector: false });
    try {
      expect(db.getMeta("last_backup_format")).toBe("sqlite");
      expect(db.getMeta("last_backup_at")).toBe(sqlJson.createdAt);
    } finally {
      db.close();
    }

    // 9b. Local CLI bundle backup records last_backup_format = "bundle-v1"
    const bundleOut = path.join(workDir, "local.mmb");
    const bunRes = spawnSync(
      process.execPath,
      [CLI_PATH, "--home", homeDir, "admin", "backup", "--out", bundleOut, "--bundle", "--json"],
      { encoding: "utf8", env: cleanCliEnv() },
    );
    expect(bunRes.status, bunRes.stderr).toBe(0);
    const bunJson = JSON.parse(bunRes.stdout) as {
      backedUp: boolean;
      format: string;
      createdAt: string;
    };
    expect(bunJson.backedUp).toBe(true);
    expect(bunJson.format).toBe("bundle-v1");

    // 9c. Offline CLI admin restore-verify with --home records last_restore_verified_at
    const verRes = spawnSync(
      process.execPath,
      [CLI_PATH, "--home", homeDir, "admin", "restore-verify", "--bundle", bundleOut, "--json"],
      { encoding: "utf8", env: cleanCliEnv() },
    );
    expect(verRes.status, verRes.stderr).toBe(0);
    const verJson = JSON.parse(verRes.stdout) as { verified: boolean; verifiedAt: string };
    expect(verJson.verified).toBe(true);

    db = new SqliteDb({ dbPath: path.join(homeDir, "mind.sqlite"), enableVector: false });
    try {
      expect(db.getMeta("last_backup_format")).toBe("bundle-v1");
      expect(db.getMeta("last_backup_at")).toBe(bunJson.createdAt);
      expect(db.getMeta("last_restore_verified_at")).toBe(verJson.verifiedAt);
    } finally {
      db.close();
    }
  });

  it("10. [A-P0-2/B-P0-3/R2-P1-1] restoreBackupBundle publishes via single-syscall renameSync without rmdirSync and NEVER deletes concurrently populated files in targetDir", async () => {
    const workDir = makeTempDir("meru-w1-restore-race-");
    const homeDir = path.join(workDir, "home");
    const bundleDir = path.join(workDir, "snap.mmb");
    const targetDir = path.join(workDir, "target-home");
    fs.mkdirSync(targetDir, { recursive: true });

    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    engine.ledger.createOrg({ name: "RaceOrg", policy: "open" });
    createBackupBundle({ db: engine.db, homeDir, destDir: bundleDir });

    // Simulate a concurrent process populating `targetDir` AFTER the empty-dir check
    // and right before the single atomic `fs.renameSync(stagingDir, targetDir)` syscall.
    const origRenameSync = fs.renameSync.bind(fs);
    const concurrentFile = path.join(targetDir, "concurrent-live.sqlite");
    let injected = false;
    const rmdirSpy = vi.spyOn(fs, "rmdirSync");
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
      if (!injected && path.resolve(String(newPath)) === path.resolve(targetDir)) {
        injected = true;
        fs.writeFileSync(concurrentFile, "CONCURRENT_DB_MUST_SURVIVE", "utf8");
      }
      return origRenameSync(oldPath, newPath);
    });

    try {
      expect(() => restoreBackupBundle({ bundleDir, intoDir: targetDir })).toThrow(
        /not empty/i,
      );
      expect(injected).toBe(true);
      // On Linux Node 22+, fs.rmSync(stagingDir, { recursive: true }) during error cleanup
      // invokes fs.rmdirSync on the temporary `.meru-restore-staging-*` directory; the
      // safety invariant is that `rmdirSync` is NEVER called on `targetDir` itself.
      const targetRmdirCalls = rmdirSpy.mock.calls.filter(
        ([p]) => path.resolve(String(p)) === path.resolve(targetDir),
      );
      expect(targetRmdirCalls).toEqual([]);
    } finally {
      renameSpy.mockRestore();
      rmdirSpy.mockRestore();
    }

    // Concurrent file in targetDir MUST survive untouched, and NO staging dir may remain in workDir
    expect(fs.existsSync(concurrentFile)).toBe(true);
    expect(fs.readFileSync(concurrentFile, "utf8")).toBe("CONCURRENT_DB_MUST_SURVIVE");
    const leftovers = fs
      .readdirSync(workDir)
      .filter((name) => name.startsWith(".meru-restore-staging-"));
    expect(leftovers).toEqual([]);

    // Now verify restoring into an existing EMPTY directory succeeds in a single renameSync with zero rmdirSync calls on targetDir
    const emptyExistingDir = path.join(workDir, "empty-existing-atomic");
    fs.mkdirSync(emptyExistingDir, { recursive: true });
    const rmdirSpy2 = vi.spyOn(fs, "rmdirSync");
    try {
      const ok = restoreBackupBundle({ bundleDir, intoDir: emptyExistingDir });
      expect(ok.restored).toBe(true);
      const emptyTargetRmdirCalls = rmdirSpy2.mock.calls.filter(
        ([p]) => path.resolve(String(p)) === path.resolve(emptyExistingDir),
      );
      expect(emptyTargetRmdirCalls).toEqual([]);
      expect(fs.existsSync(path.join(emptyExistingDir, "mind.sqlite"))).toBe(true);
    } finally {
      rmdirSpy2.mockRestore();
    }
  });

  it("11. [A-P0-3] fsyncTreeBottomUp syncs files and nested directories bottom-up and treats fsync failure as fatal", () => {
    const workDir = makeTempDir("meru-w1-fsync-tree-");
    const treeRoot = path.join(workDir, "tree");
    const nestedDir = path.join(treeRoot, "a", "b");
    fs.mkdirSync(nestedDir, { recursive: true });
    const leafFile = path.join(nestedDir, "leaf.bin");
    fs.writeFileSync(leafFile, "hello-durability", "utf8");

    const openedByFd = new Map<number, string>();
    const syncedPaths: string[] = [];
    const origOpen = fs.openSync.bind(fs);
    const origFsync = fs.fsyncSync.bind(fs);
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
      const fd = origOpen(p, flags as fs.OpenMode, mode as fs.Mode);
      openedByFd.set(fd, path.resolve(String(p)));
      return fd;
    });
    const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      const p = openedByFd.get(fd);
      if (p) syncedPaths.push(p);
      return origFsync(fd);
    });

    try {
      fsyncTreeBottomUp(treeRoot);
    } finally {
      openSpy.mockRestore();
      fsyncSpy.mockRestore();
    }

    const idxLeaf = syncedPaths.indexOf(path.resolve(leafFile));
    const idxB = syncedPaths.indexOf(path.resolve(nestedDir));
    const idxA = syncedPaths.indexOf(path.resolve(path.join(treeRoot, "a")));
    const idxRoot = syncedPaths.indexOf(path.resolve(treeRoot));
    expect(idxLeaf).toBeGreaterThanOrEqual(0);
    expect(idxB).toBeGreaterThan(idxLeaf);
    expect(idxA).toBeGreaterThan(idxB);
    expect(idxRoot).toBeGreaterThan(idxA);

    // Fatal on fsync error (never swallowed)
    const failSpy = vi.spyOn(fs, "fsyncSync").mockImplementation(() => {
      const err = new Error("EIO: simulated disk fsync failure") as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    });
    try {
      expect(() => fsyncTreeBottomUp(treeRoot)).toThrow(/Failed to fsync/i);
    } finally {
      failSpy.mockRestore();
    }
  });

  it("12. [A-P1-2] restoreBackupBundle and verifyBackupBundle reject bundles with schemaVersion > CURRENT_SCHEMA_VERSION", async () => {
    const workDir = makeTempDir("meru-w1-fwd-bundle-");
    const homeDir = path.join(workDir, "home");
    const bundleDir = path.join(workDir, "future.mmb");
    const restoreInto = path.join(workDir, "should-not-exist");

    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    engine.ledger.createOrg({ name: "FwdBundleOrg", policy: "open" });
    createBackupBundle({ db: engine.db, homeDir, destDir: bundleDir });

    // Mutate bundled mind.sqlite to schema_migrations version 999 and update manifest hash + schemaVersion
    const bundleDbPath = path.join(bundleDir, "mind.sqlite");
    fs.chmodSync(bundleDbPath, 0o600);
    const raw = new DatabaseSync(bundleDbPath);
    try {
      raw
        .prepare(
          `INSERT INTO schema_migrations (version, name, applied_at) VALUES (999, 'v999_future', ?)`,
        )
        .run(new Date().toISOString());
    } finally {
      raw.close();
    }

    const manifestPath = path.join(bundleDir, "manifest.json");
    fs.chmodSync(manifestPath, 0o600);
    const manifest = JSON.parse(
      fs.readFileSync(manifestPath, "utf8"),
    ) as BackupBundleManifest;
    manifest.database.bytes = fs.statSync(bundleDbPath).size;
    manifest.database.sha256 = sha256File(bundleDbPath);

    // Case A: manifest declares schemaVersion = 999
    manifest.schemaVersion = 999;
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const fwdRe = new RegExp(
      `Database schema version v999 is newer than this meru-mind binary supports \\(max v${CURRENT_SCHEMA_VERSION}\\)`,
    );
    expect(() => verifyBackupBundle({ bundleDir })).toThrow(fwdRe);
    expect(() => restoreBackupBundle({ bundleDir, intoDir: restoreInto })).toThrow(fwdRe);
    expect(fs.existsSync(restoreInto)).toBe(false);

    // Case B: manifest lies and claims CURRENT_SCHEMA_VERSION while SQLite has v999
    manifest.schemaVersion = CURRENT_SCHEMA_VERSION;
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    expect(() => verifyBackupBundle({ bundleDir })).toThrow(fwdRe);
    expect(() => restoreBackupBundle({ bundleDir, intoDir: restoreInto })).toThrow(fwdRe);
    expect(fs.existsSync(restoreInto)).toBe(false);
  });

  it("13. [A-P2-4] examples/ops/backup.sh reports POST /v1/admin/backup/verify-complete after bundle-v1 publish+fsync without leaking token", async () => {
    const workDir = makeTempDir("meru-w1-verify-report-");
    const homeDir = path.join(workDir, "home");
    const backupDir = path.join(workDir, "backups");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(backupDir, { recursive: true });

    const human = { id: "alice", kind: "human" as const };
    const seed = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(seed);
    const { org, rootRealm } = seed.ledger.createOrg({ name: "VerifyReportOrg", policy: "open" });
    const adminTok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: human.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      createdBy: human.id,
      label: "w1-verify-report-admin",
    });
    await seed.close();
    openEngines.pop();

    const tokenFile = path.join(workDir, "admin.token");
    fs.writeFileSync(tokenFile, `${adminTok.token}\n`, { mode: 0o600 });
    fs.chmodSync(tokenFile, 0o600);

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    // Intercept HTTP traffic in front of srv to capture POST /v1/admin/backup/verify-complete
    const capturedVerifyPosts: Array<{
      auth: string | undefined;
      body: { bundleId?: string; bundleSha256?: string; verifiedAt?: string };
    }> = [];
    let verifyStatusToReturn = 200;
    const proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks);
        if (req.method === "POST" && req.url === "/v1/admin/backup/verify-complete") {
          capturedVerifyPosts.push({
            auth: req.headers.authorization,
            body: JSON.parse(rawBody.toString("utf8")) as {
              bundleId?: string;
              bundleSha256?: string;
              verifiedAt?: string;
            },
          });
          res.writeHead(verifyStatusToReturn, { "Content-Type": "application/json" });
          res.end(
            verifyStatusToReturn === 200
              ? JSON.stringify({ recorded: true })
              : JSON.stringify({ error: "not_found" }),
          );
          return;
        }
        const upstream = http.request(
          `${srv.url}${req.url ?? "/"}`,
          { method: req.method, headers: req.headers },
          (upRes) => {
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
            upRes.pipe(res);
          },
        );
        upstream.on("error", () => {
          res.writeHead(502);
          res.end();
        });
        upstream.end(rawBody);
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
    const proxyAddr = proxy.address();
    const proxyPort = typeof proxyAddr === "object" && proxyAddr ? proxyAddr.port : 0;
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;

    try {
      // Run 1: server returns 200 for /v1/admin/backup/verify-complete
      const res1 = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
        env: cleanCliEnv({
          MERU_MIND_URL: proxyUrl,
          MERU_MIND_HOME: homeDir,
          MERU_MIND_TOKEN_FILE: tokenFile,
          MERU_MIND_BACKUP_DIR: backupDir,
          MERU_MIND_BACKUP_FORMAT: "bundle-v1",
          MERU_MIND_CLI: CLI_PATH,
          NODE_BIN: process.execPath,
        }),
        timeoutMs: 30_000,
      });
      expect(res1.status, `stderr:\n${res1.stderr}\nstdout:\n${res1.stdout}`).toBe(0);
      expect(`${res1.stdout}\n${res1.stderr}`).not.toContain(adminTok.token);
      expect(capturedVerifyPosts).toHaveLength(1);
      const kv1 = parseKeyValueLines(res1.stdout);
      expect(capturedVerifyPosts[0]!.auth).toBe(`Bearer ${adminTok.token}`);
      expect(capturedVerifyPosts[0]!.body.bundleId).toBe(path.basename(kv1["backup.bundle"]!));
      expect(capturedVerifyPosts[0]!.body.bundleSha256).toBe(kv1["backup.sha256"]);
      expect(capturedVerifyPosts[0]!.body.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      // Run 2: older server returns 404 -> backup still succeeds non-destructively with warning on stderr
      verifyStatusToReturn = 404;
      const res2 = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
        env: cleanCliEnv({
          MERU_MIND_URL: proxyUrl,
          MERU_MIND_HOME: homeDir,
          MERU_MIND_TOKEN_FILE: tokenFile,
          MERU_MIND_BACKUP_DIR: backupDir,
          MERU_MIND_BACKUP_FORMAT: "bundle-v1",
          MERU_MIND_CLI: CLI_PATH,
          NODE_BIN: process.execPath,
        }),
        timeoutMs: 30_000,
      });
      expect(res2.status, `stderr:\n${res2.stderr}\nstdout:\n${res2.stdout}`).toBe(0);
      expect(`${res2.stdout}\n${res2.stderr}`).not.toContain(adminTok.token);
      expect(res2.stderr).toContain("HTTP 404");
      expect(capturedVerifyPosts).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }, 40_000);

  it("14. [R2-P0-1] ensureDirDurable, createBackupBundle, and restoreBackupBundle durably fsync newly created ancestor chains through nearest pre-existing ancestor", async () => {
    const workDir = makeTempDir("meru-w1-ancestor-fsync-");
    const homeDir = path.join(workDir, "home");

    // 14a. Direct unit verification of ensureDirDurable on a brand-new 3-level nested path
    const lvl1 = path.join(workDir, "lvl1");
    const lvl2 = path.join(lvl1, "lvl2");
    const lvl3 = path.join(lvl2, "lvl3");

    const captureFsyncs = <T>(fn: () => T): { result: T; syncedPaths: string[] } => {
      const openedByFd = new Map<number, string>();
      const syncedPaths: string[] = [];
      const origOpen = fs.openSync.bind(fs);
      const origFsync = fs.fsyncSync.bind(fs);
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
        const fd = origOpen(p, flags as fs.OpenMode, mode as fs.Mode);
        openedByFd.set(fd, path.resolve(String(p)));
        return fd;
      });
      const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        const p = openedByFd.get(fd);
        if (p) syncedPaths.push(p);
        return origFsync(fd);
      });
      try {
        const result = fn();
        return { result, syncedPaths };
      } finally {
        openSpy.mockRestore();
        fsyncSpy.mockRestore();
      }
    };

    const ensured = captureFsyncs(() => ensureDirDurable(lvl3));
    expect(ensured.result).toEqual([path.resolve(lvl1), path.resolve(lvl2), path.resolve(lvl3)]);
    const i3 = ensured.syncedPaths.indexOf(path.resolve(lvl3));
    const i2 = ensured.syncedPaths.indexOf(path.resolve(lvl2));
    const i1 = ensured.syncedPaths.indexOf(path.resolve(lvl1));
    const iRoot = ensured.syncedPaths.indexOf(path.resolve(workDir));
    expect(i3).toBeGreaterThanOrEqual(0);
    expect(i2).toBeGreaterThan(i3);
    expect(i1).toBeGreaterThan(i2);
    expect(iRoot).toBeGreaterThan(i1);

    // Calling ensureDirDurable on an already-existing dir returns []
    expect(ensureDirDurable(lvl3)).toEqual([]);

    // 14b. createBackupBundle into a brand-new nested directory chain fsyncs ancestors on creation AND after renameSync
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    engine.ledger.createOrg({ name: "AncestorOrg", policy: "open" });

    const bundleA = path.join(workDir, "bundle-a");
    const bundleB = path.join(bundleA, "bundle-b");
    const bundleDest = path.join(bundleB, "snap.mmb");
    const createEvents: string[] = [];
    {
      const openedByFd = new Map<number, string>();
      const origOpen = fs.openSync.bind(fs);
      const origFsync = fs.fsyncSync.bind(fs);
      const origRename = fs.renameSync.bind(fs);
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
        const fd = origOpen(p, flags as fs.OpenMode, mode as fs.Mode);
        openedByFd.set(fd, path.resolve(String(p)));
        return fd;
      });
      const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        const p = openedByFd.get(fd);
        if (p) createEvents.push(`fsync:${p}`);
        return origFsync(fd);
      });
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
        createEvents.push(`rename:${path.resolve(String(newP))}`);
        return origRename(oldP, newP);
      });
      try {
        createBackupBundle({ db: engine.db, homeDir, destDir: bundleDest });
      } finally {
        openSpy.mockRestore();
        fsyncSpy.mockRestore();
        renameSpy.mockRestore();
      }
    }
    const createRenameIdx = createEvents.indexOf(`rename:${path.resolve(bundleDest)}`);
    expect(createRenameIdx).toBeGreaterThan(0);
    const beforeCreateRename = createEvents.slice(0, createRenameIdx);
    const afterCreateRename = createEvents.slice(createRenameIdx + 1);
    for (const phase of [beforeCreateRename, afterCreateRename]) {
      const idxB = phase.indexOf(`fsync:${path.resolve(bundleB)}`);
      const idxA = phase.indexOf(`fsync:${path.resolve(bundleA)}`);
      const idxW = phase.indexOf(`fsync:${path.resolve(workDir)}`);
      expect(idxB).toBeGreaterThanOrEqual(0);
      expect(idxA).toBeGreaterThan(idxB);
      expect(idxW).toBeGreaterThan(idxA);
    }

    // 14c. restoreBackupBundle into a brand-new nested directory chain fsyncs ancestors on creation AND after renameSync
    const restoreA = path.join(workDir, "restore-a");
    const restoreB = path.join(restoreA, "restore-b");
    const restoreDest = path.join(restoreB, "restored-home");
    const restoreEvents: string[] = [];
    {
      const openedByFd = new Map<number, string>();
      const origOpen = fs.openSync.bind(fs);
      const origFsync = fs.fsyncSync.bind(fs);
      const origRename = fs.renameSync.bind(fs);
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
        const fd = origOpen(p, flags as fs.OpenMode, mode as fs.Mode);
        openedByFd.set(fd, path.resolve(String(p)));
        return fd;
      });
      const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        const p = openedByFd.get(fd);
        if (p) restoreEvents.push(`fsync:${p}`);
        return origFsync(fd);
      });
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
        restoreEvents.push(`rename:${path.resolve(String(newP))}`);
        return origRename(oldP, newP);
      });
      try {
        const restored = restoreBackupBundle({ bundleDir: bundleDest, intoDir: restoreDest });
        expect(restored.restored).toBe(true);
      } finally {
        openSpy.mockRestore();
        fsyncSpy.mockRestore();
        renameSpy.mockRestore();
      }
    }
    const restoreRenameIdx = restoreEvents.indexOf(`rename:${path.resolve(restoreDest)}`);
    expect(restoreRenameIdx).toBeGreaterThan(0);
    const beforeRestoreRename = restoreEvents.slice(0, restoreRenameIdx);
    const afterRestoreRename = restoreEvents.slice(restoreRenameIdx + 1);
    for (const phase of [beforeRestoreRename, afterRestoreRename]) {
      const idxB = phase.indexOf(`fsync:${path.resolve(restoreB)}`);
      const idxA = phase.indexOf(`fsync:${path.resolve(restoreA)}`);
      const idxW = phase.indexOf(`fsync:${path.resolve(workDir)}`);
      expect(idxB).toBeGreaterThanOrEqual(0);
      expect(idxA).toBeGreaterThan(idxB);
      expect(idxW).toBeGreaterThan(idxA);
    }
  });

  it("15. [R2-P0-1] examples/ops/backup.sh fsyncs newly created nested ancestors and preserves verified server copy when publish/fsync fails in same-directory mode", async () => {
    const workDir = makeTempDir("meru-w1-backupsh-r2p01-");
    const homeDir = path.join(workDir, "home");
    fs.mkdirSync(homeDir, { recursive: true });

    const human = { id: "alice", kind: "human" as const };
    const seed = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(seed);
    const { org, rootRealm } = seed.ledger.createOrg({ name: "BackupShR2Org", policy: "open" });
    const adminTok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: human.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      createdBy: human.id,
      label: "w1-backupsh-r2-admin",
    });
    await seed.close();
    openEngines.pop();

    const tokenFile = path.join(workDir, "admin.token");
    fs.writeFileSync(tokenFile, `${adminTok.token}\n`, { mode: 0o600 });
    fs.chmodSync(tokenFile, 0o600);

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    // 15a. Brand-new nested MERU_MIND_BACKUP_DIR & MERU_MIND_OFFSITE_DIR fsync every created ancestor through nearest pre-existing ancestor
    const nestedBackupDir = path.join(workDir, "new-a", "new-b", "backups");
    const nestedOffsiteDir = path.join(workDir, "off-a", "off-b", "offsite");
    const traceLog = path.join(workDir, "fsync-trace.log");
    const tracePreload = path.join(workDir, "trace-fsync.cjs");
    fs.writeFileSync(
      tracePreload,
      `
const fs = require("node:fs");
const path = require("node:path");
const logPath = process.env.FSYNC_TRACE_LOG;
const fdMap = new Map();
const origOpen = fs.openSync;
const origFsync = fs.fsyncSync;
fs.openSync = function(p, ...rest) {
  const fd = origOpen.call(fs, p, ...rest);
  try { fdMap.set(fd, path.resolve(String(p))); } catch {}
  return fd;
};
fs.fsyncSync = function(fd) {
  const p = fdMap.get(fd);
  if (p && logPath) {
    try { fs.appendFileSync(logPath, p + "\\n"); } catch {}
  }
  return origFsync.call(fs, fd);
};
`,
      "utf8",
    );

    const resNested = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
      env: cleanCliEnv({
        MERU_MIND_URL: srv.url,
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: tokenFile,
        MERU_MIND_BACKUP_DIR: nestedBackupDir,
        MERU_MIND_OFFSITE_DIR: nestedOffsiteDir,
        MERU_MIND_BACKUP_FORMAT: "bundle-v1",
        MERU_MIND_CLI: CLI_PATH,
        NODE_BIN: process.execPath,
        NODE_OPTIONS: `--require ${tracePreload}`,
        FSYNC_TRACE_LOG: traceLog,
      }),
      timeoutMs: 30_000,
    });
    expect(resNested.status, `stderr:\n${resNested.stderr}\nstdout:\n${resNested.stdout}`).toBe(0);
    const traced = fs.readFileSync(traceLog, "utf8").trim().split("\n");

    const expectBottomUpCount = (chain: string[], minOccurrences: number) => {
      let count = 0;
      for (let i = 0; i <= traced.length - chain.length; i += 1) {
        if (chain.every((p, off) => traced[i + off] === path.resolve(p))) {
          count += 1;
        }
      }
      expect(
        count,
        `Expected bottom-up chain ${JSON.stringify(chain)} at least ${minOccurrences} times in:\n${traced.join("\n")}`,
      ).toBeGreaterThanOrEqual(minOccurrences);
    };
    // Both on directory creation AND after atomic publish
    expectBottomUpCount(
      [nestedBackupDir, path.join(workDir, "new-a", "new-b"), path.join(workDir, "new-a"), workDir],
      2,
    );
    expectBottomUpCount(
      [nestedOffsiteDir, path.join(workDir, "off-a", "off-b"), path.join(workDir, "off-a"), workDir],
      2,
    );

    // 15b. Same-directory mode (bundle-v1 AND sqlite): when parent directory fsync fails AFTER publish,
    // PUBLISHED_DURABLY stays 0 and the EXIT trap MUST NOT delete the server's verified backup copy!
    const serverBackups = path.join(homeDir, "backups");
    fs.mkdirSync(serverBackups, { recursive: true });
    // Clear any prior files in serverBackups so assertions are exact
    for (const entry of fs.readdirSync(serverBackups)) {
      fs.rmSync(path.join(serverBackups, entry), { recursive: true, force: true });
    }

    const failFsyncPreload = path.join(workDir, "fail-parent-fsync.cjs");
    fs.writeFileSync(
      failFsyncPreload,
      `
const fs = require("node:fs");
const path = require("node:path");
const targetDir = path.resolve(process.env.FAIL_FSYNC_DIR);
const triggerPrefix = process.env.FAIL_FSYNC_TRIGGER_PREFIX;
const fdMap = new Map();
const origOpen = fs.openSync;
const origFsync = fs.fsyncSync;
fs.openSync = function(p, ...rest) {
  const fd = origOpen.call(fs, p, ...rest);
  try { fdMap.set(fd, path.resolve(String(p))); } catch {}
  return fd;
};
fs.fsyncSync = function(fd) {
  const p = fdMap.get(fd);
  if (p === targetDir) {
    const entries = fs.readdirSync(targetDir);
    if (entries.some((name) => name.startsWith(triggerPrefix))) {
      const err = new Error("EIO: simulated parent dir fsync failure");
      err.code = "EIO";
      throw err;
    }
  }
  return origFsync.call(fs, fd);
};
`,
      "utf8",
    );

    // Bundle-v1 same-directory parent fsync failure
    const resBundleFail = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
      env: cleanCliEnv({
        MERU_MIND_URL: srv.url,
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: tokenFile,
        MERU_MIND_BACKUP_DIR: serverBackups,
        MERU_MIND_BACKUP_FORMAT: "bundle-v1",
        MERU_MIND_BACKUP_PREFIX: "r2gate-bundle",
        MERU_MIND_CLI: CLI_PATH,
        NODE_BIN: process.execPath,
        NODE_OPTIONS: `--require ${failFsyncPreload}`,
        FAIL_FSYNC_DIR: serverBackups,
        FAIL_FSYNC_TRIGGER_PREFIX: "r2gate-bundle-",
      }),
      timeoutMs: 30_000,
    });
    expect(resBundleFail.status).not.toBe(0);
    expect(resBundleFail.stdout).not.toContain("backup.status: OK");
    expect(resBundleFail.stderr).toMatch(/Parent directory fsync failed/i);
    const bundleEntries = fs.readdirSync(serverBackups);
    const survivingBundleStaging = bundleEntries.filter(
      (name) => name.startsWith(".meru-staging-") && name.endsWith(".mmb"),
    );
    expect(
      survivingBundleStaging,
      `Verified server bundle copy MUST survive when parent fsync fails (saw: ${JSON.stringify(bundleEntries)})`,
    ).toHaveLength(1);
    const preservedBundlePath = path.join(serverBackups, survivingBundleStaging[0]!);
    expect(fs.existsSync(path.join(preservedBundlePath, "COMPLETE"))).toBe(true);
    expect(fs.existsSync(path.join(preservedBundlePath, "manifest.json"))).toBe(true);
    expect(verifyBackupBundle({ bundleDir: preservedBundlePath }).verified).toBe(true);
    // Private temp artifacts must still be cleaned up
    expect(bundleEntries.filter((n) => n.includes(".tmp.") || n.includes(".verify."))).toEqual([]);

    // SQLite same-directory parent fsync failure
    const resSqliteFail = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
      env: cleanCliEnv({
        MERU_MIND_URL: srv.url,
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: tokenFile,
        MERU_MIND_BACKUP_DIR: serverBackups,
        MERU_MIND_BACKUP_FORMAT: "sqlite",
        MERU_MIND_BACKUP_PREFIX: "r2gate-sql",
        MERU_MIND_CLI: CLI_PATH,
        NODE_BIN: process.execPath,
        NODE_OPTIONS: `--require ${failFsyncPreload}`,
        FAIL_FSYNC_DIR: serverBackups,
        FAIL_FSYNC_TRIGGER_PREFIX: "r2gate-sql-",
      }),
      timeoutMs: 30_000,
    });
    expect(resSqliteFail.status).not.toBe(0);
    expect(resSqliteFail.stdout).not.toContain("backup.status: OK");
    expect(resSqliteFail.stderr).toMatch(/Parent directory fsync failed/i);
    const sqliteEntries = fs.readdirSync(serverBackups);
    const survivingSqliteStaging = sqliteEntries.filter(
      (name) => name.startsWith(".meru-staging-") && name.endsWith(".sqlite"),
    );
    expect(
      survivingSqliteStaging,
      `Verified server sqlite copy MUST survive when parent fsync fails (saw: ${JSON.stringify(sqliteEntries)})`,
    ).toHaveLength(1);
    const preservedSqlDb = new DatabaseSync(
      path.join(serverBackups, survivingSqliteStaging[0]!),
      { readOnly: true },
    );
    try {
      const qc = preservedSqlDb.prepare("PRAGMA quick_check;").get() as { quick_check: string };
      expect(qc.quick_check).toBe("ok");
    } finally {
      preservedSqlDb.close();
    }
    expect(sqliteEntries.filter((n) => n.includes(".tmp.") || n.includes(".qc."))).toEqual([]);
  }, 45_000);

  it("16. [C2-Class1] ensureDirDurable retry still fsyncs parent and durableRoot chain even when targetDir already exists, and createBackupBundle syncs homeDir on pre-existing backups/", async () => {
    const workDir = makeTempDir("meru-w1-c2-retry-fsync-");
    const homeDir = path.join(workDir, "home");
    fs.mkdirSync(homeDir, { recursive: true });
    const backupsDir = path.join(homeDir, "backups");

    // 16a. First call creates <home>/backups, fsyncs <home>/backups, then fails BEFORE fsyncing <home>.
    {
      const openedByFd = new Map<number, string>();
      const origOpen = fs.openSync.bind(fs);
      const origFsync = fs.fsyncSync.bind(fs);
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
        const fd = origOpen(p, flags as fs.OpenMode, mode as fs.Mode);
        openedByFd.set(fd, path.resolve(String(p)));
        return fd;
      });
      const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        if (openedByFd.get(fd) === path.resolve(homeDir)) {
          const err = new Error("EIO: simulated homeDir fsync failure on first try") as NodeJS.ErrnoException;
          err.code = "EIO";
          throw err;
        }
        return origFsync(fd);
      });
      try {
        expect(() => ensureDirDurable(backupsDir, 0o700, homeDir)).toThrow(/Failed to fsync directory/i);
      } finally {
        openSpy.mockRestore();
        fsyncSpy.mockRestore();
      }
    }
    expect(fs.existsSync(backupsDir)).toBe(true);

    // Retry when <home>/backups ALREADY EXISTS MUST STILL fsync <home>/backups AND <home> bottom-up!
    const captureFsyncs = <T>(fn: () => T): { result: T; syncedPaths: string[] } => {
      const openedByFd = new Map<number, string>();
      const syncedPaths: string[] = [];
      const origOpen = fs.openSync.bind(fs);
      const origFsync = fs.fsyncSync.bind(fs);
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
        const fd = origOpen(p, flags as fs.OpenMode, mode as fs.Mode);
        openedByFd.set(fd, path.resolve(String(p)));
        return fd;
      });
      const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        const p = openedByFd.get(fd);
        if (p) syncedPaths.push(p);
        return origFsync(fd);
      });
      try {
        const result = fn();
        return { result, syncedPaths };
      } finally {
        openSpy.mockRestore();
        fsyncSpy.mockRestore();
      }
    };

    const retryWithRoot = captureFsyncs(() => ensureDirDurable(backupsDir, 0o700, homeDir));
    expect(retryWithRoot.result).toEqual([]);
    const idxBackups = retryWithRoot.syncedPaths.indexOf(path.resolve(backupsDir));
    const idxHome = retryWithRoot.syncedPaths.indexOf(path.resolve(homeDir));
    expect(idxBackups).toBeGreaterThanOrEqual(0);
    expect(idxHome).toBeGreaterThan(idxBackups);

    // Even WITHOUT durableRoot, retry on an already-existing dir MUST sync targetDir AND path.dirname(targetDir)
    const retryWithoutRoot = captureFsyncs(() => ensureDirDurable(backupsDir));
    expect(retryWithoutRoot.result).toEqual([]);
    expect(retryWithoutRoot.syncedPaths.indexOf(path.resolve(backupsDir))).toBeGreaterThanOrEqual(0);
    expect(retryWithoutRoot.syncedPaths.indexOf(path.resolve(homeDir))).toBeGreaterThan(
      retryWithoutRoot.syncedPaths.indexOf(path.resolve(backupsDir)),
    );

    // Multi-level pre-existing dir with durableRoot MUST sync every ancestor up through durableRoot bottom-up
    const nestedExisting = path.join(homeDir, "backups", "tier1", "tier2");
    fs.mkdirSync(nestedExisting, { recursive: true });
    const retryMulti = captureFsyncs(() => ensureDirDurable(nestedExisting, 0o700, homeDir));
    expect(retryMulti.result).toEqual([]);
    const iT2 = retryMulti.syncedPaths.indexOf(path.resolve(nestedExisting));
    const iT1 = retryMulti.syncedPaths.indexOf(path.resolve(path.join(homeDir, "backups", "tier1")));
    const iBk = retryMulti.syncedPaths.indexOf(path.resolve(backupsDir));
    const iHm = retryMulti.syncedPaths.indexOf(path.resolve(homeDir));
    expect(iT2).toBeGreaterThanOrEqual(0);
    expect(iT1).toBeGreaterThan(iT2);
    expect(iBk).toBeGreaterThan(iT1);
    expect(iHm).toBeGreaterThan(iBk);

    // 16b. createBackupBundle into pre-existing <home>/backups/ MUST still fsync <home>/backups -> <home>
    // both during ensureDirDurable AND after renameSync publication
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    engine.ledger.createOrg({ name: "RetryDurabilityOrg", policy: "open" });

    const bundleDest = path.join(backupsDir, "preexisting-parent.mmb");
    const events: string[] = [];
    {
      const openedByFd = new Map<number, string>();
      const origOpen = fs.openSync.bind(fs);
      const origFsync = fs.fsyncSync.bind(fs);
      const origRename = fs.renameSync.bind(fs);
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
        const fd = origOpen(p, flags as fs.OpenMode, mode as fs.Mode);
        openedByFd.set(fd, path.resolve(String(p)));
        return fd;
      });
      const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        const p = openedByFd.get(fd);
        if (p) events.push(`fsync:${p}`);
        return origFsync(fd);
      });
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
        events.push(`rename:${path.resolve(String(newP))}`);
        return origRename(oldP, newP);
      });
      try {
        createBackupBundle({ db: engine.db, homeDir, destDir: bundleDest });
      } finally {
        openSpy.mockRestore();
        fsyncSpy.mockRestore();
        renameSpy.mockRestore();
      }
    }
    const renameIdx = events.indexOf(`rename:${path.resolve(bundleDest)}`);
    expect(renameIdx).toBeGreaterThan(0);
    for (const phase of [events.slice(0, renameIdx), events.slice(renameIdx + 1)]) {
      const bIdx = phase.indexOf(`fsync:${path.resolve(backupsDir)}`);
      const hIdx = phase.indexOf(`fsync:${path.resolve(homeDir)}`);
      expect(bIdx).toBeGreaterThanOrEqual(0);
      expect(hIdx).toBeGreaterThan(bIdx);
    }
  });

  it("17. [C2-Class1] verifyBackupBundle returns verified bundleId + bundleSha256 and routes recordMetaDb exclusively through monotonic recordRestoreVerification", async () => {
    const workDir = makeTempDir("meru-w1-c2-verify-writer-");
    const homeDir = path.join(workDir, "home");
    const human = { id: "alice", kind: "human" as const };

    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);
    const { org, rootRealm } = engine.ledger.createOrg({ name: "VerifyWriterOrg", policy: "open" });

    // Bundle A
    const bundleADir = path.join(workDir, "bundle-a.mmb");
    const createdA = createBackupBundle({ db: engine.db, homeDir, destDir: bundleADir });

    // Mutate DB so Bundle B has a strictly different mind.sqlite SHA-256
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      targetRealmId: rootRealm.id,
      kind: "finding",
      title: "Delta between bundle A and bundle B",
      payload: { body: "Ensures bundleA.database.sha256 !== bundleB.database.sha256" },
    });
    const bundleBDir = path.join(workDir, "bundle-b.mmb");
    const createdB = createBackupBundle({ db: engine.db, homeDir, destDir: bundleBDir });
    expect(createdB.database.sha256).not.toBe(createdA.database.sha256);

    // 17a. Verify Bundle A -> returns verified bundleId & bundleSha256 and records all meta keys atomically
    const verA = verifyBackupBundle({ bundleDir: bundleADir, recordMetaDb: engine.db });
    expect(verA.bundleId).toBe("bundle-a.mmb");
    expect(verA.bundleSha256).toBe(createdA.database.sha256);
    expect(engine.db.getMeta("last_restore_verified_at")).toBe(verA.verifiedAt);
    expect(engine.db.getMeta("last_restore_verified_bundle_sha256")).toBe(createdA.database.sha256);
    expect(engine.db.getMetaJson("last_restore_verified")).toEqual({
      verifiedAt: verA.verifiedAt,
      bundleId: "bundle-a.mmb",
      bundleSha256: createdA.database.sha256,
    });

    // 17b. Verify Bundle B -> must call recordRestoreVerification (never raw setMeta) and update digest atomically
    await new Promise((r) => setTimeout(r, 10));
    const recSpy = vi.spyOn(engine.db, "recordRestoreVerification");
    const setMetaSpy = vi.spyOn(engine.db, "setMeta");
    let verB;
    try {
      verB = verifyBackupBundle({ bundleDir: bundleBDir, recordMetaDb: engine.db });
      expect(recSpy).toHaveBeenCalledTimes(1);
      expect(recSpy).toHaveBeenCalledWith({
        verifiedAt: verB.verifiedAt,
        bundleId: "bundle-b.mmb",
        bundleSha256: createdB.database.sha256,
      });
      expect(setMetaSpy).not.toHaveBeenCalled();
    } finally {
      recSpy.mockRestore();
      setMetaSpy.mockRestore();
    }
    expect(verB.bundleId).toBe("bundle-b.mmb");
    expect(verB.bundleSha256).toBe(createdB.database.sha256);
    expect(engine.db.getMeta("last_restore_verified_at")).toBe(verB.verifiedAt);
    expect(engine.db.getMeta("last_restore_verified_bundle_sha256")).toBe(createdB.database.sha256);
    expect(engine.db.getMetaJson("last_restore_verified")).toEqual({
      verifiedAt: verB.verifiedAt,
      bundleId: "bundle-b.mmb",
      bundleSha256: createdB.database.sha256,
    });

    // 17c. Monotonicity guard: if a newer verification is already recorded, verifying an older bundle
    // must NOT overwrite timestamp OR leave a mismatched digest behind!
    const futureTs = "2099-01-01T00:00:00.000Z";
    const futureSha = "f".repeat(64);
    engine.db.recordRestoreVerification({
      verifiedAt: futureTs,
      bundleId: "future-bundle.mmb",
      bundleSha256: futureSha,
    });
    const verStale = verifyBackupBundle({ bundleDir: bundleADir, recordMetaDb: engine.db });
    expect(verStale.bundleId).toBe("bundle-a.mmb");
    expect(verStale.bundleSha256).toBe(createdA.database.sha256);
    expect(engine.db.getMeta("last_restore_verified_at")).toBe(futureTs);
    expect(engine.db.getMeta("last_restore_verified_bundle_sha256")).toBe(futureSha);
    expect(engine.db.getMetaJson("last_restore_verified")).toEqual({
      verifiedAt: futureTs,
      bundleId: "future-bundle.mmb",
      bundleSha256: futureSha,
    });
  });

  it("18. [C2-Class1] examples/ops/backup.sh tracks single SERVER_BACKUP_PATH, never unlinks server copy on SIGTERM before PUBLISHED_DURABLY=1, fsyncs parent on retry, and honors MERU_MIND_CLEANUP_SERVER_COPY=1 after durable publish", async () => {
    const scriptText = fs.readFileSync(BACKUP_SCRIPT_PATH, "utf8");
    expect(scriptText).toContain('SERVER_BACKUP_PATH=""');
    expect(scriptText).not.toContain("server_staging_unverified");
    expect(scriptText).not.toContain("SERVER_COPY_TO_CLEAN");

    const workDir = makeTempDir("meru-w1-c2-backupsh-");
    const homeDir = path.join(workDir, "home");
    fs.mkdirSync(homeDir, { recursive: true });

    const human = { id: "alice", kind: "human" as const };
    const seed = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(seed);
    const { org, rootRealm } = seed.ledger.createOrg({ name: "BackupShC2Org", policy: "open" });
    const adminTok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: human.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      createdBy: human.id,
      label: "w1-c2-backupsh-admin",
    });
    await seed.close();
    openEngines.pop();

    const tokenFile = path.join(workDir, "admin.token");
    fs.writeFileSync(tokenFile, `${adminTok.token}\n`, { mode: 0o600 });
    fs.chmodSync(tokenFile, 0o600);

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    // Wrapper CLI that delegates real `admin backup` to dist/cli.js, and pauses on `admin restore-verify`
    // so the test can deliver SIGTERM cleanly right after POST /v1/admin/backup returns SERVER_BACKUP_PATH
    // (before verification completes and before PUBLISHED_DURABLY=1).
    const pauseVerifyCli = path.join(workDir, "pause-verify-cli.js");
    fs.writeFileSync(
      pauseVerifyCli,
      `
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "admin" && args[1] === "restore-verify" && process.env.HOLD_READY_FILE) {
  fs.writeFileSync(process.env.HOLD_READY_FILE, "ready");
  const timer = setTimeout(() => process.exit(0), 10000);
  process.on("SIGTERM", () => { clearTimeout(timer); process.exit(143); });
  process.on("SIGINT", () => { clearTimeout(timer); process.exit(130); });
} else {
  const res = spawnSync(process.execPath, [${JSON.stringify(CLI_PATH)}, ...args], { stdio: "inherit" });
  process.exit(res.status === null ? 1 : res.status);
}
`,
      "utf8",
    );

    const runWithSigtermOnReady = async (
      env: NodeJS.ProcessEnv,
      readyFile: string,
    ): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> => {
      return new Promise((resolve, reject) => {
        const child = spawn(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => {
          stdout += String(d);
        });
        child.stderr.on("data", (d) => {
          stderr += String(d);
        });
        let sent = false;
        const poll = setInterval(() => {
          if (!sent && fs.existsSync(readyFile)) {
            sent = true;
            clearInterval(poll);
            child.kill("SIGTERM");
          }
        }, 20);
        const timer = setTimeout(() => {
          clearInterval(poll);
          child.kill("SIGKILL");
          reject(new Error(`Timed out waiting for backup.sh SIGTERM (ready=${sent})\nstderr:\n${stderr}`));
        }, 15_000);
        child.on("close", (code, signal) => {
          clearInterval(poll);
          clearTimeout(timer);
          resolve({ code, signal, stdout, stderr });
        });
      });
    };

    // 18a. Same-dir mode: SIGTERM during restore-verify (before PUBLISHED_DURABLY=1) MUST preserve SERVER_BACKUP_PATH
    // and clean local private scratch (.tmp.*, .verify.*)!
    const serverBackups = path.join(homeDir, "backups");
    fs.mkdirSync(serverBackups, { recursive: true });
    const readySame = path.join(workDir, "ready-same");
    const sigSame = await runWithSigtermOnReady(
      cleanCliEnv({
        MERU_MIND_URL: srv.url,
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: tokenFile,
        MERU_MIND_BACKUP_DIR: serverBackups,
        MERU_MIND_BACKUP_FORMAT: "bundle-v1",
        MERU_MIND_CLI: pauseVerifyCli,
        NODE_BIN: process.execPath,
        HOLD_READY_FILE: readySame,
      }),
      readySame,
    );
    expect(sigSame.code === 143 || sigSame.signal === "SIGTERM").toBe(true);
    expect(sigSame.stdout).not.toContain("backup.status: OK");
    const sameEntries = fs.readdirSync(serverBackups);
    const sameServerCopies = sameEntries.filter(
      (name) => name.startsWith(".meru-staging-") && name.endsWith(".mmb"),
    );
    expect(
      sameServerCopies,
      `SERVER_BACKUP_PATH must survive SIGTERM before PUBLISHED_DURABLY=1 (saw: ${JSON.stringify(sameEntries)})`,
    ).toHaveLength(1);
    expect(verifyBackupBundle({ bundleDir: path.join(serverBackups, sameServerCopies[0]!) }).verified).toBe(true);
    expect(sameEntries.filter((n) => n.includes(".tmp.") || n.includes(".verify.") || n.includes(".resp."))).toEqual([]);

    // Clear serverBackups for next sub-test
    for (const entry of fs.readdirSync(serverBackups)) {
      fs.rmSync(path.join(serverBackups, entry), { recursive: true, force: true });
    }

    // 18b. Distinct-dir mode with MERU_MIND_CLEANUP_SERVER_COPY=1: SIGTERM during restore-verify MUST STILL
    // preserve SERVER_BACKUP_PATH (never deleted before PUBLISHED_DURABLY=1)!
    const distinctBackupDir = path.join(workDir, "distinct-backups");
    fs.mkdirSync(distinctBackupDir, { recursive: true });
    const readyDistinct = path.join(workDir, "ready-distinct");
    const sigDistinct = await runWithSigtermOnReady(
      cleanCliEnv({
        MERU_MIND_URL: srv.url,
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: tokenFile,
        MERU_MIND_BACKUP_DIR: distinctBackupDir,
        MERU_MIND_BACKUP_FORMAT: "bundle-v1",
        MERU_MIND_CLEANUP_SERVER_COPY: "1",
        MERU_MIND_CLI: pauseVerifyCli,
        NODE_BIN: process.execPath,
        HOLD_READY_FILE: readyDistinct,
      }),
      readyDistinct,
    );
    expect(sigDistinct.code === 143 || sigDistinct.signal === "SIGTERM").toBe(true);
    expect(sigDistinct.stdout).not.toContain("backup.status: OK");
    const distinctServerCopies = fs.readdirSync(serverBackups).filter((n) => n.endsWith(".mmb"));
    expect(distinctServerCopies).toHaveLength(1);
    expect(verifyBackupBundle({ bundleDir: path.join(serverBackups, distinctServerCopies[0]!) }).verified).toBe(true);
    // Local private scratch in distinctBackupDir must be cleaned up
    expect(fs.readdirSync(distinctBackupDir)).toEqual([]);

    // Clear serverBackups for 18c
    for (const entry of fs.readdirSync(serverBackups)) {
      fs.rmSync(path.join(serverBackups, entry), { recursive: true, force: true });
    }

    // 18c. Successful run with MERU_MIND_CLEANUP_SERVER_COPY=1 into an ALREADY-EXISTING backupDir:
    // - removes SERVER_BACKUP_PATH AFTER PUBLISHED_DURABLY=1
    // - fsyncs BOTH distinctBackupDir AND its immediate parent (workDir) on retry/existing dir!
    const traceLog = path.join(workDir, "retry-fsync-trace.log");
    const tracePreload = path.join(workDir, "trace-retry-fsync.cjs");
    fs.writeFileSync(
      tracePreload,
      `
const fs = require("node:fs");
const path = require("node:path");
const logPath = process.env.FSYNC_TRACE_LOG;
const fdMap = new Map();
const origOpen = fs.openSync;
const origFsync = fs.fsyncSync;
fs.openSync = function(p, ...rest) {
  const fd = origOpen.call(fs, p, ...rest);
  try { fdMap.set(fd, path.resolve(String(p))); } catch {}
  return fd;
};
fs.fsyncSync = function(fd) {
  const p = fdMap.get(fd);
  if (p && logPath) {
    try { fs.appendFileSync(logPath, p + "\\n"); } catch {}
  }
  return origFsync.call(fs, fd);
};
`,
      "utf8",
    );

    const resCleanupOn = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
      env: cleanCliEnv({
        MERU_MIND_URL: srv.url,
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: tokenFile,
        MERU_MIND_BACKUP_DIR: distinctBackupDir,
        MERU_MIND_BACKUP_FORMAT: "bundle-v1",
        MERU_MIND_CLEANUP_SERVER_COPY: "1",
        MERU_MIND_CLI: CLI_PATH,
        NODE_BIN: process.execPath,
        NODE_OPTIONS: `--require ${tracePreload}`,
        FSYNC_TRACE_LOG: traceLog,
      }),
      timeoutMs: 30_000,
    });
    expect(resCleanupOn.status, `stderr:\n${resCleanupOn.stderr}\nstdout:\n${resCleanupOn.stdout}`).toBe(0);
    expect(resCleanupOn.stdout).toContain("backup.status: OK");
    // Server copy MUST be removed after durable publish when MERU_MIND_CLEANUP_SERVER_COPY=1
    expect(fs.readdirSync(serverBackups)).toEqual([]);
    const published1 = parseKeyValueLines(resCleanupOn.stdout)["backup.bundle"]!;
    expect(verifyBackupBundle({ bundleDir: published1 }).verified).toBe(true);

    // Even though distinctBackupDir ALREADY existed, both ensure_dir_durable and fsync_published_dir_chain
    // MUST have fsynced [distinctBackupDir, workDir] bottom-up (at least 2 occurrences)!
    const traced = fs.readFileSync(traceLog, "utf8").trim().split("\n");
    let parentPairCount = 0;
    for (let i = 0; i < traced.length - 1; i += 1) {
      if (
        traced[i] === path.resolve(distinctBackupDir) &&
        traced[i + 1] === path.resolve(workDir)
      ) {
        parentPairCount += 1;
      }
    }
    expect(
      parentPairCount,
      `Expected [distinctBackupDir, workDir] bottom-up fsync at least twice on existing dir, got ${parentPairCount} in:\n${traced.join("\n")}`,
    ).toBeGreaterThanOrEqual(2);

    // 18d. With MERU_MIND_CLEANUP_SERVER_COPY=0 (default), SERVER_BACKUP_PATH MUST remain intact after publish
    const resCleanupOff = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
      env: cleanCliEnv({
        MERU_MIND_URL: srv.url,
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: tokenFile,
        MERU_MIND_BACKUP_DIR: distinctBackupDir,
        MERU_MIND_BACKUP_FORMAT: "bundle-v1",
        MERU_MIND_CLEANUP_SERVER_COPY: "0",
        MERU_MIND_CLI: CLI_PATH,
        NODE_BIN: process.execPath,
      }),
      timeoutMs: 30_000,
    });
    expect(resCleanupOff.status, `stderr:\n${resCleanupOff.stderr}\nstdout:\n${resCleanupOff.stdout}`).toBe(0);
    expect(fs.readdirSync(serverBackups).filter((n) => n.endsWith(".mmb"))).toHaveLength(1);
  }, 45_000);

  it("19. [C2-P1-1] Full same-device ancestor durability chain on retry (ensureDirDurable & examples/ops/backup.sh) syncs a/b/c + ancestor vol after mid-chain fsync failure", async () => {
    const workDir = makeTempDir("meru-w1-c2-p1-1-");
    const volDir = path.join(workDir, "vol");
    fs.mkdirSync(volDir, { recursive: true });
    const dirA = path.join(volDir, "a");
    const dirB = path.join(dirA, "b");
    const dirC = path.join(dirB, "c");

    // 19a. Attempt 1 creates /vol/a/b/c and fails fsync(/vol/a) with EIO -> throws fatally while dirs remain on disk
    {
      const openedByFd = new Map<number, string>();
      const origOpen = fs.openSync.bind(fs);
      const origFsync = fs.fsyncSync.bind(fs);
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
        const fd = origOpen(p, flags as fs.OpenMode, mode as fs.Mode);
        openedByFd.set(fd, path.resolve(String(p)));
        return fd;
      });
      const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        if (openedByFd.get(fd) === path.resolve(dirA)) {
          const err = new Error("EIO: injected fsync failure on /vol/a") as NodeJS.ErrnoException;
          err.code = "EIO";
          throw err;
        }
        return origFsync(fd);
      });
      try {
        expect(() => ensureDirDurable(dirC)).toThrow(/Failed to fsync directory/i);
      } finally {
        openSpy.mockRestore();
        fsyncSpy.mockRestore();
      }
    }
    expect(fs.existsSync(dirC)).toBe(true);

    // 19b. Retry with EIO still on /vol/a MUST STILL throw fatally (never swallow EIO on pre-existing ancestor!)
    {
      const openedByFd = new Map<number, string>();
      const origOpen = fs.openSync.bind(fs);
      const origFsync = fs.fsyncSync.bind(fs);
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
        const fd = origOpen(p, flags as fs.OpenMode, mode as fs.Mode);
        openedByFd.set(fd, path.resolve(String(p)));
        return fd;
      });
      const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        if (openedByFd.get(fd) === path.resolve(dirA)) {
          const err = new Error("EIO: persistent fsync failure on /vol/a") as NodeJS.ErrnoException;
          err.code = "EIO";
          throw err;
        }
        return origFsync(fd);
      });
      try {
        expect(() => ensureDirDurable(dirC)).toThrow(/Failed to fsync directory/i);
      } finally {
        openSpy.mockRestore();
        fsyncSpy.mockRestore();
      }
    }

    // 19c. Clean retry WITHOUT durableRoot MUST STILL fsync c -> b -> a -> vol bottom-up!
    const syncedOnRetry: string[] = [];
    {
      const openedByFd = new Map<number, string>();
      const origOpen = fs.openSync.bind(fs);
      const origFsync = fs.fsyncSync.bind(fs);
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
        const fd = origOpen(p, flags as fs.OpenMode, mode as fs.Mode);
        openedByFd.set(fd, path.resolve(String(p)));
        return fd;
      });
      const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        const p = openedByFd.get(fd);
        if (p) syncedOnRetry.push(p);
        return origFsync(fd);
      });
      try {
        expect(ensureDirDurable(dirC)).toEqual([]);
      } finally {
        openSpy.mockRestore();
        fsyncSpy.mockRestore();
      }
    }
    const idxC = syncedOnRetry.indexOf(path.resolve(dirC));
    const idxB = syncedOnRetry.indexOf(path.resolve(dirB));
    const idxA = syncedOnRetry.indexOf(path.resolve(dirA));
    const idxVol = syncedOnRetry.indexOf(path.resolve(volDir));
    expect(idxC).toBeGreaterThanOrEqual(0);
    expect(idxB).toBeGreaterThan(idxC);
    expect(idxA).toBeGreaterThan(idxB);
    expect(idxVol).toBeGreaterThan(idxA);

    // 19d. Permission boundary: EACCES strictly ABOVE durableRoot stops cleanly AFTER syncing through durableRoot,
    // while EACCES AT OR BELOW durableRoot throws fatally!
    {
      const syncedUntilPerm: string[] = [];
      const openedByFd = new Map<number, string>();
      const origOpen = fs.openSync.bind(fs);
      const origFsync = fs.fsyncSync.bind(fs);
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
        if (path.resolve(String(p)) === path.resolve(workDir)) {
          const err = new Error("EACCES: simulated restricted system parent") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        }
        const fd = origOpen(p, flags as fs.OpenMode, mode as fs.Mode);
        openedByFd.set(fd, path.resolve(String(p)));
        return fd;
      });
      const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        const p = openedByFd.get(fd);
        if (p) syncedUntilPerm.push(p);
        return origFsync(fd);
      });
      try {
        expect(ensureDirDurable(dirC, 0o700, volDir)).toEqual([]);
      } finally {
        openSpy.mockRestore();
        fsyncSpy.mockRestore();
      }
      expect(syncedUntilPerm).toEqual([
        path.resolve(dirC),
        path.resolve(dirB),
        path.resolve(dirA),
        path.resolve(volDir),
      ]);
    }
    {
      const origOpen = fs.openSync.bind(fs);
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
        if (path.resolve(String(p)) === path.resolve(dirA)) {
          const err = new Error("EACCES: below durableRoot must fail") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        }
        return origOpen(p, flags as fs.OpenMode, mode as fs.Mode);
      });
      try {
        expect(() => ensureDirDurable(dirC, 0o700, volDir)).toThrow(/Failed to fsync directory/i);
      } finally {
        openSpy.mockRestore();
      }
    }

    // 19e. examples/ops/backup.sh retry targeting pre-existing /vol/a/b/c fsyncs c -> b -> a -> vol
    // both during ensure_dir_durable AND during fsync_published_dir_chain before PUBLISHED_DURABLY=1!
    const homeDir = path.join(workDir, "home");
    fs.mkdirSync(homeDir, { recursive: true });
    const human = { id: "alice", kind: "human" as const };
    const seed = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(seed);
    const { org, rootRealm } = seed.ledger.createOrg({ name: "BackupShC2P11Org", policy: "open" });
    const adminTok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: human.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      createdBy: human.id,
      label: "w1-c2-p1-1-admin",
    });
    await seed.close();
    openEngines.pop();

    const tokenFile = path.join(workDir, "admin.token");
    fs.writeFileSync(tokenFile, `${adminTok.token}\n`, { mode: 0o600 });
    fs.chmodSync(tokenFile, 0o600);

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const traceLog = path.join(workDir, "backupsh-chain-trace.log");
    const tracePreload = path.join(workDir, "trace-chain-preload.cjs");
    fs.writeFileSync(
      tracePreload,
      `
const fs = require("node:fs");
const path = require("node:path");
const logPath = process.env.FSYNC_TRACE_LOG;
const fdMap = new Map();
const origOpen = fs.openSync;
const origFsync = fs.fsyncSync;
fs.openSync = function(p, ...rest) {
  const fd = origOpen.call(fs, p, ...rest);
  try { fdMap.set(fd, path.resolve(String(p))); } catch {}
  return fd;
};
fs.fsyncSync = function(fd) {
  const p = fdMap.get(fd);
  if (p && logPath) {
    try { fs.appendFileSync(logPath, p + "\\n"); } catch {}
  }
  return origFsync.call(fs, fd);
};
`,
      "utf8",
    );

    const res = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
      env: cleanCliEnv({
        MERU_MIND_URL: srv.url,
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: tokenFile,
        MERU_MIND_BACKUP_DIR: dirC,
        MERU_MIND_BACKUP_FORMAT: "bundle-v1",
        MERU_MIND_CLI: CLI_PATH,
        NODE_BIN: process.execPath,
        NODE_OPTIONS: `--require ${tracePreload}`,
        FSYNC_TRACE_LOG: traceLog,
      }),
      timeoutMs: 30_000,
    });
    expect(res.status, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`).toBe(0);
    expect(res.stdout).toContain("backup.status: OK");

    const traced = fs.readFileSync(traceLog, "utf8").trim().split("\n");
    const expectedQuad = [
      path.resolve(dirC),
      path.resolve(dirB),
      path.resolve(dirA),
      path.resolve(volDir),
    ];
    let quadMatches = 0;
    for (let i = 0; i <= traced.length - 4; i += 1) {
      if (
        traced[i] === expectedQuad[0] &&
        traced[i + 1] === expectedQuad[1] &&
        traced[i + 2] === expectedQuad[2] &&
        traced[i + 3] === expectedQuad[3]
      ) {
        quadMatches += 1;
      }
    }
    expect(
      quadMatches,
      `Expected [c, b, a, vol] bottom-up fsync chain at least twice in backup.sh, got ${quadMatches} in:\n${traced.join("\n")}`,
    ).toBeGreaterThanOrEqual(2);
  }, 45_000);

  it("20. [C2R2-P1-1] Symlinked parent (/config/link -> /disk/site/data) fsyncs physical /disk/site/data/backups, /disk/site/data, and /disk/site across backup-bundle, sqlite-db, and backup.sh, and never crosses a device boundary even for required ancestors", async () => {
    const workDir = makeTempDir("meru-w1-c2r2-symlink-anc-");
    const diskSite = path.join(workDir, "disk", "site");
    const diskData = path.join(diskSite, "data");
    const configDir = path.join(workDir, "config");
    fs.mkdirSync(diskData, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    const configLink = path.join(configDir, "link");
    fs.symlinkSync(diskData, configLink);

    const symlinkTargetBundle = path.join(configLink, "backups-bundle");
    const physicalTargetBundle = path.join(diskData, "backups-bundle");
    const symlinkTargetSqlite = path.join(configLink, "backups-sqlite");
    const physicalTargetSqlite = path.join(diskData, "backups-sqlite");
    const symlinkTargetScript = path.join(configLink, "backups-script");
    const physicalTargetScript = path.join(diskData, "backups-script");

    const captureFsyncs = <T>(fn: () => T): { result: T; syncedPaths: string[] } => {
      const openedByFd = new Map<number, string>();
      const syncedPaths: string[] = [];
      const origOpen = fs.openSync.bind(fs);
      const origFsync = fs.fsyncSync.bind(fs);
      const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
        const fd = origOpen(p, flags as fs.OpenMode, mode as fs.Mode);
        openedByFd.set(fd, path.resolve(String(p)));
        return fd;
      });
      const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        const p = openedByFd.get(fd);
        if (p) syncedPaths.push(p);
        return origFsync(fd);
      });
      try {
        const result = fn();
        return { result, syncedPaths };
      } finally {
        openSpy.mockRestore();
        fsyncSpy.mockRestore();
      }
    };

    // 20a. backup-bundle.ts ensureDirDurable resolves symlinked parent to physical chain
    const bundleRun = captureFsyncs(() => ensureDirDurable(symlinkTargetBundle, 0o700));
    expect(bundleRun.result).toEqual([physicalTargetBundle]);
    expect(bundleRun.syncedPaths.slice(0, 3)).toEqual([
      physicalTargetBundle,
      diskData,
      diskSite,
    ]);
    // Lexical symlink parent `/config` MUST NOT appear instead of physical `/disk/site`!
    expect(bundleRun.syncedPaths).not.toContain(configDir);

    // 20b. sqlite-db.ts ensureDirDurable resolves symlinked parent to physical chain
    const sqliteRun = captureFsyncs(() => ensureDirDurableSqlite(symlinkTargetSqlite, 0o700));
    expect(sqliteRun.result.slice(0, 3)).toEqual([
      physicalTargetSqlite,
      diskData,
      diskSite,
    ]);
    expect(sqliteRun.syncedPaths.slice(0, 3)).toEqual([
      physicalTargetSqlite,
      diskData,
      diskSite,
    ]);
    expect(sqliteRun.syncedPaths).not.toContain(configDir);

    // 20c. Device-boundary stop on REQUIRED ancestors (index 1 AND durableRoot) MUST NOT cross mount boundary!
    for (const [label, fn] of [
      ["backup-bundle", () => ensureDirDurable(symlinkTargetBundle, 0o700, diskSite)],
      ["sqlite-db", () => ensureDirDurableSqlite(symlinkTargetSqlite, 0o700, diskSite)],
    ] as const) {
      const targetPhys = label === "backup-bundle" ? physicalTargetBundle : physicalTargetSqlite;
      const origStat = fs.statSync.bind(fs);
      const statSpy = vi.spyOn(fs, "statSync").mockImplementation((p, opts) => {
        const real = origStat(p, opts as fs.StatSyncOptions) as fs.Stats;
        if (path.resolve(String(p)) === diskData) {
          // Simulate mount boundary right at immediate physical parent (different st.dev!)
          return new Proxy(real, {
            get(target, prop, receiver) {
              if (prop === "dev") {
                return typeof target.dev === "bigint" ? target.dev + 999n : target.dev + 999;
              }
              const val = Reflect.get(target, prop, receiver);
              return typeof val === "function" ? val.bind(target) : val;
            },
          });
        }
        return real;
      });
      try {
        const res = captureFsyncs(fn);
        expect(res.syncedPaths, `${label} must stop at device boundary`).toEqual([targetPhys]);
      } finally {
        statSpy.mockRestore();
      }
    }

    // 20d. examples/ops/backup.sh targeting /config/link/backups-script fsyncs physical
    //      /disk/site/data/backups-script -> /disk/site/data -> /disk/site BOTH on creation and after publish!
    const homeDir = path.join(workDir, "home");
    fs.mkdirSync(homeDir, { recursive: true });
    const human = { id: "alice", kind: "human" as const };
    const seed = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(seed);
    const { org, rootRealm } = seed.ledger.createOrg({ name: "BackupShSymlinkOrg", policy: "open" });
    const adminTok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: human.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      createdBy: human.id,
      label: "w1-c2r2-symlink-admin",
    });
    await seed.close();
    openEngines.pop();

    const tokenFile = path.join(workDir, "admin.token");
    fs.writeFileSync(tokenFile, `${adminTok.token}\n`, { mode: 0o600 });
    fs.chmodSync(tokenFile, 0o600);

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
      accessLog: false,
    });
    openServers.push(srv);

    const traceLog = path.join(workDir, "backupsh-symlink-trace.log");
    const tracePreload = path.join(workDir, "trace-symlink-preload.cjs");
    fs.writeFileSync(
      tracePreload,
      `
const fs = require("node:fs");
const path = require("node:path");
const logPath = process.env.FSYNC_TRACE_LOG;
const fdMap = new Map();
const origOpen = fs.openSync;
const origFsync = fs.fsyncSync;
fs.openSync = function(p, ...rest) {
  const fd = origOpen.call(fs, p, ...rest);
  try { fdMap.set(fd, path.resolve(String(p))); } catch {}
  return fd;
};
fs.fsyncSync = function(fd) {
  const p = fdMap.get(fd);
  if (p && logPath) {
    try { fs.appendFileSync(logPath, p + "\\n"); } catch {}
  }
  return origFsync.call(fs, fd);
};
`,
      "utf8",
    );

    const scriptRes = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
      env: cleanCliEnv({
        MERU_MIND_URL: srv.url,
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: tokenFile,
        MERU_MIND_BACKUP_DIR: symlinkTargetScript,
        MERU_MIND_BACKUP_FORMAT: "bundle-v1",
        MERU_MIND_CLI: CLI_PATH,
        NODE_BIN: process.execPath,
        NODE_OPTIONS: `--require ${tracePreload}`,
        FSYNC_TRACE_LOG: traceLog,
      }),
      timeoutMs: 30_000,
    });
    expect(scriptRes.status, `stderr:\n${scriptRes.stderr}\nstdout:\n${scriptRes.stdout}`).toBe(0);
    expect(scriptRes.stdout).toContain("backup.status: OK");

    const traced = fs.readFileSync(traceLog, "utf8").trim().split("\n");
    const expectedTriple = [physicalTargetScript, diskData, diskSite];
    let tripleMatches = 0;
    for (let i = 0; i <= traced.length - 3; i += 1) {
      if (
        traced[i] === expectedTriple[0] &&
        traced[i + 1] === expectedTriple[1] &&
        traced[i + 2] === expectedTriple[2]
      ) {
        tripleMatches += 1;
      }
    }
    expect(
      tripleMatches,
      `Expected physical [${expectedTriple.join(", ")}] fsync chain at least twice in backup.sh, got ${tripleMatches} in:\n${traced.join("\n")}`,
    ).toBeGreaterThanOrEqual(2);
    expect(traced).not.toContain(configDir);
  }, 45_000);
});
