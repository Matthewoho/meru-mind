import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import v8 from "node:v8";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MindError } from "../src/types.js";
import {
  anyBranchPassesPrefilter,
  compileGrepPlan,
  compileGrepRegexPlan,
} from "../src/engine/grep-regex.js";
import {
  GREP_WORKER_BATCH_MAX_BYTES,
  GREP_WORKER_BATCH_MAX_LINES,
  GREP_WORKER_LINE_CHUNK_MAX_BYTES,
  GrepRegexExecutor,
  buildGrepWorkerBatchMessage,
  closeGrepWorker,
  getDefaultGrepExecutor,
  measureGrepWorkerMessageBytes,
  runGrepRegexBatch,
} from "../src/engine/grep-executor.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

describe("v0.10.4 Track 1 — Single Lazy RE2JS Worker Executor", () => {
  afterEach(async () => {
    await closeGrepWorker();
  });

  it("1. Spawns lazily (0 workers for construction, empty batches, and pure-literal plans; 1 shared worker across regex batches)", async () => {
    const exec = new GrepRegexExecutor();
    try {
      expect(exec.isWorkerAlive()).toBe(false);
      expect(exec.getStats().spawnCount).toBe(0);

      // Fixed literal plan does not require worker execution
      const litPlan = compileGrepPlan("cc-connect", { literal: true });
      expect(litPlan.isAllPureLiteral).toBe(true);
      expect(exec.getStats().spawnCount).toBe(0);

      // Empty batch does NOT spawn worker
      const regexPlan = compileGrepRegexPlan("cc-connect.*(关掉|停用)|voice-service.*热修");
      const emptyRes = await exec.runBatch(regexPlan.workerPlan, []);
      expect(emptyRes).toEqual([]);
      expect(exec.isWorkerAlive()).toBe(false);
      expect(exec.getStats().spawnCount).toBe(0);

      // First non-empty regex batch spawns exactly 1 worker
      const res1 = await exec.runBatch(regexPlan.workerPlan, [
        {
          entryIdx: 0,
          blockIdx: 0,
          lines: [
            "unrelated line",
            "cc-connect 已停用",
            "voice-service 紧急热修完成",
          ],
        },
        {
          entryIdx: 1,
          blockIdx: 0,
          lines: ["no match here"],
        },
      ]);

      expect(exec.isWorkerAlive()).toBe(true);
      expect(exec.getStats().spawnCount).toBe(1);
      expect(res1).toHaveLength(1);
      expect(res1[0]!.entryIdx).toBe(0);
      expect(res1[0]!.blockIdx).toBe(0);
      expect(res1[0]!.matchedBranchMask).toBe(0b11);
      expect(res1[0]!.totalMatchLines).toBe(2);
      expect(res1[0]!.hits).toEqual([
        { lineIdx: 1, branchMask: 0b01, start: 0, end: 14 },
        { lineIdx: 2, branchMask: 0b10, start: 0, end: 18 },
      ]);

      // Subsequent batches reuse the SAME worker (spawnCount stays 1)
      const res2 = await exec.runBatch(regexPlan.workerPlan, [
        { entryIdx: 5, blockIdx: 1, lines: ["CC-CONNECT 关掉旧链路"] },
      ]);
      expect(res2).toHaveLength(1);
      expect(res2[0]!.matchedBranchMask).toBe(0b01);
      expect(exec.getStats().spawnCount).toBe(1);
      expect(exec.getStats().batchesCompleted).toBe(2);
    } finally {
      await exec.close();
      expect(exec.isWorkerAlive()).toBe(false);
    }
  });

  it("2. Compact hit mode preserves exact totalMatchLines, branchMask, slot1/slot2, and first line per distinct branch", async () => {
    const exec = new GrepRegexExecutor();
    try {
      const plan = compileGrepRegexPlan("alpha.*hit|beta.*hit");
      const lines: string[] = [];
      for (let i = 0; i < 50; i += 1) {
        lines.push(`alpha line ${i} hit`);
      }
      lines.push("beta special line 50 hit");
      for (let i = 51; i < 100; i += 1) {
        lines.push(`alpha line ${i} hit`);
      }

      const compact = await exec.runBatch(plan.workerPlan, [
        { entryIdx: 0, blockIdx: 0, lines },
      ]);
      expect(compact).toHaveLength(1);
      expect(compact[0]!.totalMatchLines).toBe(100);
      expect(compact[0]!.matchedBranchMask).toBe(0b11);
      // Compact hits: line 0 (slot1, branch 0), line 1 (slot2), line 50 (first hit for branch 1)
      expect(compact[0]!.hits.map((h) => h.lineIdx)).toEqual([0, 1, 50]);
      expect(compact[0]!.hits[2]!.branchMask).toBe(0b10);

      // allHits: true returns all 100 matching lines
      const full = await exec.runBatch(
        plan.workerPlan,
        [{ entryIdx: 0, blockIdx: 0, lines }],
        { allHits: true },
      );
      expect(full[0]!.hits).toHaveLength(100);
    } finally {
      await exec.close();
    }
  });

  it("3. Keeps main-thread 1ms timer jitter < 6ms during 16 KiB & 32 KiB slow regex execution (id.{0,64}id.{0,64}id.{0,64}timeout)", async () => {
    const plan = compileGrepRegexPlan("id.{0,64}id.{0,64}id.{0,64}timeout");
    expect(plan.totalProgramSize).toBeLessThanOrEqual(512);

    const buildSlowLine = (targetBytes: number): string => {
      const unit = "id=1 ";
      const tail = "id id id timeout";
      const repeats = Math.max(1, Math.floor((targetBytes - tail.length) / unit.length));
      return `${unit.repeat(repeats)}${tail}`;
    };

    const line16k = buildSlowLine(16 * 1024);
    const line32k = buildSlowLine(32 * 1024);
    expect(anyBranchPassesPrefilter(plan, [line16k])).toBe(true);
    expect(anyBranchPassesPrefilter(plan, [line32k])).toBe(true);

    const exec = new GrepRegexExecutor();
    try {
      // Warm up worker + RE2JS compilation once
      await exec.runBatch(plan.workerPlan, [
        { entryIdx: 0, blockIdx: 0, lines: ["id id id timeout"] },
      ]);

      // Sample 1ms timer callback deltas while worker chews through multiple 16 KiB & 32 KiB slow lines
      const deltas: number[] = [];
      let lastTick = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        deltas.push(now - lastTick);
        lastTick = now;
      }, 1);

      try {
        const res = await exec.runBatch(plan.workerPlan, [
          { entryIdx: 0, blockIdx: 0, lines: [line16k, line32k, line32k] },
        ]);
        expect(res).toHaveLength(1);
        expect(res[0]!.totalMatchLines).toBe(3);
        expect(res[0]!.matchedBranchMask).toBe(0b1);
      } finally {
        clearInterval(timer);
      }

      expect(deltas.length).toBeGreaterThanOrEqual(5);
      deltas.sort((a, b) => a - b);
      const p95Idx = Math.min(
        deltas.length - 1,
        Math.floor(deltas.length * 0.95),
      );
      const p95DeltaMs = deltas[p95Idx]!;
      // On main thread a single 32 KiB line stalls ~29ms; in worker P95 1ms timer stays well under 6ms
      expect(p95DeltaMs).toBeLessThan(6);
    } finally {
      await exec.close();
    }
  });

  it("4. Fair round-robin interleaving prevents a multi-batch scan from starving a concurrent request", async () => {
    const exec = new GrepRegexExecutor();
    try {
      const slowPlan = compileGrepRegexPlan("id.{0,64}id.{0,64}id.{0,64}timeout");
      const slowLine = `${"id=1 ".repeat(1200)}id id id timeout`;
      const fastPlan = compileGrepRegexPlan("alpha.*omega");

      // Warm up worker
      await exec.runBatch(fastPlan.workerPlan, [
        { entryIdx: 0, blockIdx: 0, lines: ["alpha omega"] },
      ]);

      const completionOrder: string[] = [];

      // Request A submits 4 heavy batches back-to-back, while Request B submits 2 fast batches
      const pA1 = exec
        .runBatch(slowPlan.workerPlan, [{ entryIdx: 0, blockIdx: 0, lines: [slowLine] }], {
          requestId: "req-A",
        })
        .then(() => completionOrder.push("A1"));
      const pA2 = exec
        .runBatch(slowPlan.workerPlan, [{ entryIdx: 1, blockIdx: 0, lines: [slowLine] }], {
          requestId: "req-A",
        })
        .then(() => completionOrder.push("A2"));
      const pA3 = exec
        .runBatch(slowPlan.workerPlan, [{ entryIdx: 2, blockIdx: 0, lines: [slowLine] }], {
          requestId: "req-A",
        })
        .then(() => completionOrder.push("A3"));
      const pA4 = exec
        .runBatch(slowPlan.workerPlan, [{ entryIdx: 3, blockIdx: 0, lines: [slowLine] }], {
          requestId: "req-A",
        })
        .then(() => completionOrder.push("A4"));

      const pB1 = exec
        .runBatch(fastPlan.workerPlan, [{ entryIdx: 0, blockIdx: 0, lines: ["alpha 1 omega"] }], {
          requestId: "req-B",
        })
        .then(() => completionOrder.push("B1"));
      const pB2 = exec
        .runBatch(fastPlan.workerPlan, [{ entryIdx: 1, blockIdx: 0, lines: ["alpha 2 omega"] }], {
          requestId: "req-B",
        })
        .then(() => completionOrder.push("B2"));

      await Promise.all([pA1, pA2, pA3, pA4, pB1, pB2]);

      // A1 was already dispatched first; B1 MUST interleave right after A1 (before A2/A3/A4)
      expect(completionOrder).toEqual(["A1", "B1", "A2", "B2", "A3", "A4"]);
    } finally {
      await exec.close();
    }
  });

  it("5. Cancellation drops queued batches immediately, rejects in-flight aborted batch, and lets subsequent requests succeed", async () => {
    const exec = new GrepRegexExecutor();
    try {
      const slowPlan = compileGrepRegexPlan("id.{0,64}id.{0,64}id.{0,64}timeout");
      const slowLine = `${"id=1 ".repeat(1500)}id id id timeout`;
      const fastPlan = compileGrepRegexPlan("target.*ok");

      // Pre-aborted signal rejects immediately without spawning
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        exec.runBatch(fastPlan.workerPlan, [{ entryIdx: 0, blockIdx: 0, lines: ["target ok"] }], {
          signal: preAborted.signal,
        }),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(exec.getStats().spawnCount).toBe(0);

      // Enqueue 2 batches for Request A under one AbortController and 1 healthy batch for Request B
      const acA = new AbortController();
      const pA1 = exec.runBatch(
        slowPlan.workerPlan,
        [{ entryIdx: 0, blockIdx: 0, lines: [slowLine] }],
        { requestId: "abort-A", signal: acA.signal },
      );
      const pA2 = exec.runBatch(
        slowPlan.workerPlan,
        [{ entryIdx: 1, blockIdx: 0, lines: [slowLine] }],
        { requestId: "abort-A", signal: acA.signal },
      );
      const pB = exec.runBatch(
        fastPlan.workerPlan,
        [{ entryIdx: 9, blockIdx: 0, lines: ["target is ok"] }],
        { requestId: "healthy-B" },
      );

      // Abort Request A immediately while A1 is in flight and A2 is queued
      acA.abort();

      await expect(pA1).rejects.toMatchObject({ code: "UNAVAILABLE" });
      await expect(pA2).rejects.toMatchObject({ code: "UNAVAILABLE" });

      const resB = await pB;
      expect(resB).toHaveLength(1);
      expect(resB[0]!.entryIdx).toBe(9);
      expect(resB[0]!.totalMatchLines).toBe(1);
    } finally {
      await exec.close();
    }
  });

  it("6. Fail-closed on unexpected worker crash: rejects all pending batches with UNAVAILABLE and recovers cleanly on next call", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "meru-grep-crash-"));
    const flagFile = path.join(tmpDir, "crashed-once");
    const flakyWorkerPath = path.join(tmpDir, "flaky-worker.mjs");
    const realWorkerUrl = new URL("../src/engine/grep-worker.mjs", import.meta.url).href;

    // Crash on first invocation, delegate to real grep-worker.mjs after marker exists
    fs.writeFileSync(
      flakyWorkerPath,
      [
        'import fs from "node:fs";',
        'import { parentPort } from "node:worker_threads";',
        `const flag = ${JSON.stringify(flagFile)};`,
        'if (!fs.existsSync(flag)) {',
        '  fs.writeFileSync(flag, "1");',
        '  parentPort?.on("message", () => { process.exit(42); });',
        '} else {',
        `  await import(${JSON.stringify(realWorkerUrl)});`,
        '}',
      ].join("\n"),
      "utf8",
    );

    const exec = new GrepRegexExecutor({
      workerUrl: pathToFileURL(flakyWorkerPath),
    });
    try {
      const plan = compileGrepRegexPlan("crash.*test");

      // Dispatch two concurrent batches against crashing worker: BOTH MUST reject with UNAVAILABLE (never empty [])
      const p1 = exec.runBatch(
        plan.workerPlan,
        [{ entryIdx: 0, blockIdx: 0, lines: ["crash 1 test"] }],
        { requestId: "c1" },
      );
      const p2 = exec.runBatch(
        plan.workerPlan,
        [{ entryIdx: 1, blockIdx: 0, lines: ["crash 2 test"] }],
        { requestId: "c2" },
      );

      const r1 = await p1.catch((e) => e);
      const r2 = await p2.catch((e) => e);
      expect(r1).toBeInstanceOf(MindError);
      expect((r1 as MindError).code).toBe("UNAVAILABLE");
      expect(r2).toBeInstanceOf(MindError);
      expect((r2 as MindError).code).toBe("UNAVAILABLE");
      expect(exec.isWorkerAlive()).toBe(false);

      // Next request spawns a fresh worker and succeeds cleanly!
      const recovered = await exec.runBatch(plan.workerPlan, [
        { entryIdx: 7, blockIdx: 0, lines: ["crash recovery test"] },
      ]);
      expect(recovered).toHaveLength(1);
      expect(recovered[0]!.entryIdx).toBe(7);
      expect(recovered[0]!.totalMatchLines).toBe(1);
      expect(exec.getStats().spawnCount).toBe(2);
    } finally {
      await exec.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("7. Default singleton helpers work and child Node process importing built dist/ exits promptly when idle (.unref() verified)", async () => {
    const plan = compileGrepRegexPlan("hello.*world");
    const singletonRes = await runGrepRegexBatch(plan.workerPlan, [
      { entryIdx: 0, blockIdx: 0, lines: ["hello beautiful world"] },
    ]);
    expect(singletonRes).toHaveLength(1);
    expect(getDefaultGrepExecutor().isWorkerAlive()).toBe(true);
    await closeGrepWorker();
    expect(getDefaultGrepExecutor().isWorkerAlive()).toBe(false);

    // Spawn a real child Node process against compiled dist/ artifacts, execute a regex batch,
    // intentionally DO NOT call closeGrepWorker(), and verify the process exits promptly on its own!
    const distExecutor = path.join(REPO_ROOT, "dist", "engine", "grep-executor.js");
    const distRegex = path.join(REPO_ROOT, "dist", "engine", "grep-regex.js");
    const distWorker = path.join(REPO_ROOT, "dist", "engine", "grep-worker.mjs");
    expect(fs.existsSync(distExecutor)).toBe(true);
    expect(fs.existsSync(distRegex)).toBe(true);
    expect(fs.existsSync(distWorker)).toBe(true);

    const script = [
      `import { compileGrepRegexPlan } from ${JSON.stringify(pathToFileURL(distRegex).href)};`,
      `import { runGrepRegexBatch, getDefaultGrepExecutor } from ${JSON.stringify(pathToFileURL(distExecutor).href)};`,
      'const plan = compileGrepRegexPlan("cc-connect.*(关掉|停用)");',
      'const res = await runGrepRegexBatch(plan.workerPlan, [{ entryIdx: 0, blockIdx: 0, lines: ["cc-connect 已停用"] }]);',
      'if (res.length !== 1 || res[0].totalMatchLines !== 1) process.exit(2);',
      'if (!getDefaultGrepExecutor().isWorkerAlive()) process.exit(3);',
      'process.stdout.write("IDLE_EXIT_OK");',
    ].join("\n");

    const t0 = performance.now();
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: REPO_ROOT, timeout: 5_000 },
    );
    const elapsedMs = performance.now() - t0;
    expect(stderr).toBe("");
    expect(stdout).toBe("IDLE_EXIT_OK");
    expect(elapsedMs).toBeLessThan(4_000);

    // Also test executing a plain .mjs script (typical CLI invocation) without --input-type
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "meru-grep-cli-exit-"));
    try {
      const cliScript = path.join(tmpDir, "run.mjs");
      fs.writeFileSync(cliScript, script, "utf8");
      const t1 = performance.now();
      const resCli = await execFileAsync(process.execPath, [cliScript], {
        cwd: REPO_ROOT,
        timeout: 5_000,
      });
      expect(resCli.stderr).toBe("");
      expect(resCli.stdout).toBe("IDLE_EXIT_OK");
      expect(performance.now() - t1).toBeLessThan(4_000);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("8. Sol R2 P1-1: Oversized single lines (> 512 KiB) stream in <= 256 KiB chunks preserving full-line regex semantics, enforce hard dispatch caps, and clean up on mid-transfer abort", async () => {
    const exec = new GrepRegexExecutor();
    const observedPayloads: Array<{
      type: string;
      v8Bytes: number;
      lineCount: number;
      chunkUtf8Bytes: number;
    }> = [];
    const origPostMessage = Worker.prototype.postMessage;
    const postSpy = vi
      .spyOn(Worker.prototype, "postMessage")
      .mockImplementation(function (this: Worker, value: unknown, transferList?: never) {
        const msg = value as {
          type?: string;
          items?: Array<{ lines: string[] }>;
          chunk?: string;
        };
        const lineCount = Array.isArray(msg.items)
          ? msg.items.reduce((sum, it) => sum + it.lines.length, 0)
          : 0;
        observedPayloads.push({
          type: String(msg.type ?? ""),
          v8Bytes: v8.serialize(value).byteLength,
          lineCount,
          chunkUtf8Bytes:
            typeof msg.chunk === "string"
              ? Buffer.byteLength(msg.chunk, "utf8")
              : 0,
        });
        return origPostMessage.call(this, value, transferList);
      });

    try {
      // (a) Sol R2 exact repro: 600,000 'x' + 'needle42' (600,008 bytes) with end-anchored `needle[0-9]{2}$`
      const hugeTailLine = `${"x".repeat(600_000)}needle42`;
      const tailPlan = compileGrepRegexPlan("needle[0-9]{2}$");
      const tailRes = await exec.runBatch(tailPlan.workerPlan, [
        { entryIdx: 3, blockIdx: 0, lineOffset: 10_001, lines: [hugeTailLine] },
      ]);
      expect(tailRes).toHaveLength(1);
      expect(tailRes[0]).toEqual({
        entryIdx: 3,
        blockIdx: 0,
        matchedBranchMask: 0b1,
        totalMatchLines: 1,
        hits: [
          {
            lineIdx: 10_001,
            branchMask: 0b1,
            start: 600_000,
            end: 600_008,
          },
        ],
      });

      // (b) Full-line anchor across chunk boundaries: `^start.*end$`
      const hugeAnchoredLine = `start${"y".repeat(600_000)}end`;
      const anchorPlan = compileGrepRegexPlan("^start.*end$");
      const anchorRes = await exec.runBatch(anchorPlan.workerPlan, [
        { entryIdx: 4, blockIdx: 1, lineOffset: 0, lines: [hugeAnchoredLine] },
      ]);
      expect(anchorRes).toHaveLength(1);
      expect(anchorRes[0]!.hits).toEqual([
        { lineIdx: 0, branchMask: 0b1, start: 0, end: 600_008 },
      ]);

      // Verify EVERY single postMessage obeyed BOTH <= 524,288 bytes AND <= 4,096 lines AND chunks <= 256 KiB
      const chunkMsgs = observedPayloads.filter((p) => p.type === "line_chunk");
      expect(chunkMsgs.length).toBeGreaterThanOrEqual(6);
      for (const p of observedPayloads) {
        expect(p.v8Bytes).toBeLessThanOrEqual(GREP_WORKER_BATCH_MAX_BYTES);
        expect(p.lineCount).toBeLessThanOrEqual(GREP_WORKER_BATCH_MAX_LINES);
        if (p.type === "line_chunk") {
          expect(p.chunkUtf8Bytes).toBeLessThanOrEqual(
            GREP_WORKER_LINE_CHUNK_MAX_BYTES,
          );
        }
      }

      // (c) Hard dispatch guard rejects oversized multi-line batches WITHOUT posting to Worker
      const postsBeforeGuard = observedPayloads.length;
      const tooManyLines = Array.from(
        { length: GREP_WORKER_BATCH_MAX_LINES + 1 },
        () => "a",
      );
      await expect(
        exec.runBatch(tailPlan.workerPlan, [
          { entryIdx: 0, blockIdx: 0, lines: tooManyLines },
        ]),
      ).rejects.toMatchObject({
        code: "UNAVAILABLE",
        details: { reason: "worker_batch_limit_exceeded" },
      });

      await expect(
        exec.runBatch(tailPlan.workerPlan, [
          {
            entryIdx: 0,
            blockIdx: 0,
            lines: ["z".repeat(300_000), "z".repeat(300_000)],
          },
        ]),
      ).rejects.toMatchObject({
        code: "UNAVAILABLE",
        details: { reason: "worker_batch_limit_exceeded" },
      });

      // (c2) Sol R3 P1-1 direct executor 2-line boundary: raw text = 524,200 <= 524,288,
      // but true V8-serialized wire message (with framing + plan) exceeds 524,288 bytes ->
      // MUST reject BEFORE postMessage!
      const boundaryItems = [
        {
          entryIdx: 0,
          blockIdx: 0,
          lines: ["a".repeat(262_100), "b".repeat(262_100)],
        },
      ];
      const boundarySerialized = measureGrepWorkerMessageBytes(
        buildGrepWorkerBatchMessage({
          batchId: 1,
          plan: tailPlan.workerPlan,
          items: boundaryItems,
          allHits: false,
          linesAlreadyNfkc: false,
        }),
      );
      expect(boundarySerialized).toBeGreaterThan(GREP_WORKER_BATCH_MAX_BYTES);
      await expect(
        exec.runBatch(tailPlan.workerPlan, boundaryItems),
      ).rejects.toMatchObject({
        code: "UNAVAILABLE",
        details: { reason: "worker_batch_limit_exceeded" },
      });
      expect(observedPayloads.length).toBe(postsBeforeGuard);

      // (d) Mid-transfer cancellation aborts cleanly and subsequent requests succeed on the same Worker
      const ac = new AbortController();
      const abortableLine = `${"m".repeat(1_200_000)}needle99`;
      const pendingAbort = exec.runBatch(
        tailPlan.workerPlan,
        [{ entryIdx: 8, blockIdx: 0, lines: [abortableLine] }],
        { requestId: "abort-chunked", signal: ac.signal },
      );
      ac.abort();
      await expect(pendingAbort).rejects.toMatchObject({
        code: "UNAVAILABLE",
        details: { reason: "aborted" },
      });

      const afterAbort = await exec.runBatch(
        tailPlan.workerPlan,
        [{ entryIdx: 9, blockIdx: 0, lines: ["ok needle77"] }],
        { requestId: "healthy-after-abort" },
      );
      expect(afterAbort).toHaveLength(1);
      expect(afterAbort[0]!.entryIdx).toBe(9);
    } finally {
      postSpy.mockRestore();
      await exec.close();
    }
  });
});
