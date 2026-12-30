import v8 from "node:v8";
import { Worker } from "node:worker_threads";
import { MindError } from "../types.js";
import type { SerializableRegexPlan } from "./grep-regex.js";

/** Hard IPC upper bounds per Worker `postMessage` payload (measured via exact `v8.serialize`). */
export const GREP_WORKER_BATCH_MAX_BYTES = 512 * 1024;
/** Conservative soft target for multi-item batch packing (leaves > 44 KiB headroom for framing + plan). */
export const GREP_WORKER_BATCH_SOFT_BYTES = 480 * 1024;
export const GREP_WORKER_BATCH_MAX_LINES = 4096;
/** Conservative per-line and per-item V8 structured-clone framing estimates for fast batch accumulation. */
export const GREP_WORKER_LINE_FRAMING_BYTES = 64;
export const GREP_WORKER_ITEM_FRAMING_BYTES = 128;
/** Per-chunk upper bound for oversized single-line streaming transfer (<= 256 KiB UTF-8 & V8 clone). */
export const GREP_WORKER_LINE_CHUNK_MAX_BYTES = 256 * 1024;
/** Single lines larger than this IPC byte threshold use chunked single-line transfer. */
export const GREP_WORKER_DIRECT_LINE_MAX_BYTES = 480 * 1024;
/** Hard memory ceiling for reassembling a single chunked line inside the Worker (matches GREP_MAX_SCANNED_BYTES). */
export const GREP_WORKER_MAX_CHUNKED_LINE_BYTES = 80 * 1024 * 1024;

const NON_LATIN1_RE = /[^\x00-\xff]/;

/**
 * Canonical wire message shape posted to `grep-worker.mjs` for normal multi-item regex batches.
 * Shared by both `SeaEngine.grep()` batch sizing and `GrepRegexExecutor` dispatch validation so
 * serialized byte measurements have a single source of truth.
 */
export interface GrepWorkerBatchMessage {
  type: "batch";
  batchId: number;
  planKey: string;
  caseSensitive: boolean;
  branchPatterns: string[];
  items: readonly GrepWorkerBatchItem[];
  allHits: boolean;
  linesAlreadyNfkc: boolean;
}

export function buildGrepWorkerBatchMessage(params: {
  batchId: number;
  plan: SerializableRegexPlan;
  items: readonly GrepWorkerBatchItem[];
  allHits: boolean;
  linesAlreadyNfkc: boolean;
}): GrepWorkerBatchMessage {
  return {
    type: "batch",
    batchId: params.batchId,
    planKey: params.plan.planKey,
    caseSensitive: params.plan.caseSensitive,
    branchPatterns: params.plan.branchPatterns,
    items: params.items,
    allHits: params.allHits,
    linesAlreadyNfkc: params.linesAlreadyNfkc,
  };
}

/**
 * Exact structured-clone serialized byte length matching Node `worker_threads` `postMessage`.
 */
export function measureGrepWorkerMessageBytes(message: unknown): number {
  return v8.serialize(message).byteLength;
}

/**
 * Conservative IPC byte estimate covering BOTH UTF-8 byte length AND V8 structured-clone
 * TwoByteString representation when a string contains code units > 0xFF.
 */
export function measureWorkerLineIpcBytes(line: string): number {
  const utf8 = Buffer.byteLength(line, "utf8");
  return NON_LATIN1_RE.test(line) ? Math.max(utf8, line.length * 2) : utf8;
}

/**
 * Splits a single oversized line into surrogate-safe sequential chunks where EVERY chunk
 * stays strictly `<= maxChunkBytes` (default 256 KiB) in BOTH UTF-8 bytes AND V8 TwoByteString
 * bytes (even when an ASCII slice is backed by a parent V8 TwoByteString SlicedString).
 */
export function sliceLineIntoWorkerChunks(
  line: string,
  maxChunkBytes = GREP_WORKER_LINE_CHUNK_MAX_BYTES,
): string[] {
  const chunks: string[] = [];
  const maxTwoByteUnits = Math.max(1, Math.floor(maxChunkBytes / 2));
  let start = 0;
  let utf8Bytes = 0;

  for (let i = 0; i < line.length; ) {
    const cp = line.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const cpUtf8 =
      cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    const nextUnits = i - start + step;
    const nextUtf8 = utf8Bytes + cpUtf8;
    const exceeds =
      nextUtf8 > maxChunkBytes || nextUnits > maxTwoByteUnits;

    if (exceeds && i > start) {
      chunks.push(line.slice(start, i));
      start = i;
      utf8Bytes = 0;
      continue;
    }

    utf8Bytes = nextUtf8;
    i += step;
  }

  if (start < line.length) {
    chunks.push(line.slice(start));
  }
  return chunks;
}

export interface GrepWorkerBatchItem {
  entryIdx: number;
  blockIdx: number;
  /** Bitmask of branches that survived main-thread prefilter (default: all branches) */
  candidateBranchMask?: number;
  /** 0-based line offset inside the source block when a large block is split across batches */
  lineOffset?: number;
  lines: string[];
}

export interface GrepWorkerLineHit {
  lineIdx: number;
  branchMask: number;
  /** UTF-16 start offset in NFKC-normalized line */
  start: number;
  /** UTF-16 exclusive end offset in NFKC-normalized line */
  end: number;
}

export interface GrepWorkerBlockResult {
  entryIdx: number;
  blockIdx: number;
  matchedBranchMask: number;
  totalMatchLines: number;
  hits: GrepWorkerLineHit[];
}

export interface GrepWorkerRunOptions {
  /** Logical caller request ID for fair round-robin batch interleaving */
  requestId?: string;
  /** Optional cancellation signal */
  signal?: AbortSignal;
  /** Return spans for all matching lines instead of compact slot1/slot2 + per-branch hits */
  allHits?: boolean;
  /** Set true if caller already ran NFKC on every line; otherwise worker runs fast NFKC */
  linesAlreadyNfkc?: boolean;
}

export interface GrepWorkerExecutorStats {
  workerAlive: boolean;
  spawnCount: number;
  batchesCompleted: number;
  batchesFailed: number;
  inFlight: boolean;
  queuedBatches: number;
}

export interface GrepRegexExecutorOptions {
  /** Override worker module URL (primarily for isolated failure/lifecycle tests) */
  workerUrl?: URL;
}

interface PendingBatchBase {
  batchId: number;
  requestId: string;
  plan: SerializableRegexPlan;
  allHits: boolean;
  linesAlreadyNfkc: boolean;
  cancelled: boolean;
  settled: boolean;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (results: GrepWorkerBlockResult[]) => void;
  reject: (err: Error) => void;
}

interface PendingNormalBatch extends PendingBatchBase {
  kind: "batch";
  items: readonly GrepWorkerBatchItem[];
  wireMessage: GrepWorkerBatchMessage;
  totalLines: number;
  serializedBytes: number;
}

interface PendingChunkedLineBatch extends PendingBatchBase {
  kind: "chunked_line";
  entryIdx: number;
  blockIdx: number;
  lineIdx: number;
  candidateBranchMask?: number;
  chunks: string[];
  totalBytes: number;
  abortSent: boolean;
}

type PendingBatch = PendingNormalBatch | PendingChunkedLineBatch;

interface WorkerResponseMessage {
  type: "result" | "error" | "line_ack" | "line_aborted";
  batchId: number;
  results?: GrepWorkerBlockResult[];
  message?: string;
  nextChunkIndex?: number;
}

const DEFAULT_WORKER_URL = new URL("./grep-worker.mjs", import.meta.url);

/**
 * Single lazy `worker_threads` executor for restricted RE2JS regex batches:
 * - At most 1 Worker per executor instance, lazily spawned on the first non-empty regex batch.
 * - Hard dispatch cap: every normal `postMessage` batch stays strictly `<= 512 KiB` UTF-8 bytes
 *   AND `<= 4,096` lines; any single line exceeding `GREP_WORKER_DIRECT_LINE_MAX_BYTES` is streamed
 *   sequentially in `<= 256 KiB` chunks with cancellation checks between chunks and full intact
 *   single-line RE2JS matching inside Worker memory bounded by `GREP_WORKER_MAX_CHUNKED_LINE_BYTES`.
 * - Fair round-robin queue across concurrent `requestId`s (at most 1 job in flight at a time).
 * - `worker.ref()` while pending work > 0; `worker.unref()` immediately when idle so short-lived
 *   CLIs exit promptly without hanging.
 * - Fail-closed on worker crash/error/unexpected exit: rejects all pending batches with
 *   `MindError("UNAVAILABLE", ...)` (never returning fake-complete empty results) and allows
 *   subsequent requests to spawn a fresh worker cleanly.
 */
export class GrepRegexExecutor {
  private readonly workerUrl: URL;
  private worker: Worker | null = null;
  private workerIntentionalClose = false;

  private nextBatchId = 1;
  private nextAnonymousReqId = 1;

  private inFlight: PendingBatch | null = null;
  private lastDispatchedRequestId: string | null = null;
  private readonly queuesByRequest = new Map<string, PendingBatch[]>();
  private readonly activeRequestOrder: string[] = [];
  private queuedBatches = 0;

  private spawnCount = 0;
  private batchesCompleted = 0;
  private batchesFailed = 0;

  constructor(options?: GrepRegexExecutorOptions) {
    this.workerUrl = options?.workerUrl ?? DEFAULT_WORKER_URL;
  }

  isWorkerAlive(): boolean {
    return this.worker !== null;
  }

  getStats(): GrepWorkerExecutorStats {
    return {
      workerAlive: this.worker !== null,
      spawnCount: this.spawnCount,
      batchesCompleted: this.batchesCompleted,
      batchesFailed: this.batchesFailed,
      inFlight: this.inFlight !== null,
      queuedBatches: this.queuedBatches,
    };
  }

  runBatch(
    plan: SerializableRegexPlan,
    items: readonly GrepWorkerBatchItem[],
    opts?: GrepWorkerRunOptions,
  ): Promise<GrepWorkerBlockResult[]> {
    const signal = opts?.signal;
    if (signal?.aborted) {
      return Promise.reject(
        new MindError("UNAVAILABLE", "Grep regex execution was cancelled", {
          reason: "aborted",
        }),
      );
    }
    if (items.length === 0 || plan.branchPatterns.length === 0) {
      return Promise.resolve([]);
    }

    // Single oversized line -> chunked sequential transfer (<= 256 KiB per IPC message)
    if (items.length === 1 && items[0]!.lines.length === 1) {
      const singleItem = items[0]!;
      const singleLine = singleItem.lines[0] ?? "";
      const singleIpcBytes = measureWorkerLineIpcBytes(singleLine);
      const exceedsDirect =
        singleIpcBytes > GREP_WORKER_DIRECT_LINE_MAX_BYTES ||
        measureGrepWorkerMessageBytes(
          buildGrepWorkerBatchMessage({
            batchId: Number.MAX_SAFE_INTEGER,
            plan,
            items,
            allHits: Boolean(opts?.allHits),
            linesAlreadyNfkc: Boolean(opts?.linesAlreadyNfkc),
          }),
        ) > GREP_WORKER_BATCH_MAX_BYTES;
      if (exceedsDirect) {
        const totalBytes = Buffer.byteLength(singleLine, "utf8");
        if (totalBytes > GREP_WORKER_MAX_CHUNKED_LINE_BYTES) {
          return Promise.reject(
            new MindError(
              "UNAVAILABLE",
              `Single line (${totalBytes} bytes) exceeds maximum grep worker line limit (${GREP_WORKER_MAX_CHUNKED_LINE_BYTES} bytes)`,
              { reason: "worker_line_too_large" },
            ),
          );
        }
        const chunks = sliceLineIntoWorkerChunks(
          singleLine,
          GREP_WORKER_LINE_CHUNK_MAX_BYTES,
        );
        const requestId =
          opts?.requestId ?? `anon:${this.nextAnonymousReqId++}`;
        const batchId = this.nextBatchId++;
        return this.enqueueJob(
          {
            kind: "chunked_line",
            batchId,
            requestId,
            plan,
            entryIdx: singleItem.entryIdx,
            blockIdx: singleItem.blockIdx,
            lineIdx:
              Number.isInteger(singleItem.lineOffset) &&
              singleItem.lineOffset! > 0
                ? singleItem.lineOffset!
                : 0,
            candidateBranchMask: singleItem.candidateBranchMask,
            chunks,
            totalBytes,
            abortSent: false,
            allHits: Boolean(opts?.allHits),
            linesAlreadyNfkc: Boolean(opts?.linesAlreadyNfkc),
            cancelled: false,
            settled: false,
            signal,
          },
          signal,
        );
      }
    }

    // Hard dispatch limit check for normal batches: <= 4,096 lines AND <= 512 KiB true V8-serialized IPC bytes
    let totalLines = 0;
    let totalUtf8Bytes = 0;
    let totalIpcBytes = 0;
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i]!;
      totalLines += it.lines.length;
      if (totalLines > GREP_WORKER_BATCH_MAX_LINES) {
        return Promise.reject(
          new MindError(
            "UNAVAILABLE",
            `Grep worker batch line count (${totalLines}) exceeds hard limit of ${GREP_WORKER_BATCH_MAX_LINES}`,
            { reason: "worker_batch_limit_exceeded" },
          ),
        );
      }
      for (let j = 0; j < it.lines.length; j += 1) {
        const ln = it.lines[j] ?? "";
        const utf8 = Buffer.byteLength(ln, "utf8");
        totalUtf8Bytes += utf8;
        totalIpcBytes += measureWorkerLineIpcBytes(ln);
        if (
          totalUtf8Bytes > GREP_WORKER_BATCH_MAX_BYTES ||
          totalIpcBytes > GREP_WORKER_BATCH_MAX_BYTES
        ) {
          return Promise.reject(
            new MindError(
              "UNAVAILABLE",
              `Grep worker batch byte size (${Math.max(totalUtf8Bytes, totalIpcBytes)}) exceeds hard limit of ${GREP_WORKER_BATCH_MAX_BYTES}`,
              { reason: "worker_batch_limit_exceeded" },
            ),
          );
        }
      }
    }

    const requestId =
      opts?.requestId ?? `anon:${this.nextAnonymousReqId++}`;
    const batchId = this.nextBatchId++;
    const allHits = Boolean(opts?.allHits);
    const linesAlreadyNfkc = Boolean(opts?.linesAlreadyNfkc);
    const wireMessage = buildGrepWorkerBatchMessage({
      batchId,
      plan,
      items,
      allHits,
      linesAlreadyNfkc,
    });
    const serializedBytes = measureGrepWorkerMessageBytes(wireMessage);
    if (serializedBytes > GREP_WORKER_BATCH_MAX_BYTES) {
      return Promise.reject(
        new MindError(
          "UNAVAILABLE",
          `Grep worker batch serialized byte size (${serializedBytes}) exceeds hard limit of ${GREP_WORKER_BATCH_MAX_BYTES}`,
          { reason: "worker_batch_limit_exceeded" },
        ),
      );
    }

    return this.enqueueJob(
      {
        kind: "batch",
        batchId,
        requestId,
        plan,
        items,
        wireMessage,
        totalLines,
        serializedBytes,
        allHits,
        linesAlreadyNfkc,
        cancelled: false,
        settled: false,
        signal,
      },
      signal,
    );
  }

  private enqueueJob(
    spec:
      | Omit<PendingNormalBatch, "resolve" | "reject">
      | Omit<PendingChunkedLineBatch, "resolve" | "reject">,
    signal: AbortSignal | undefined,
  ): Promise<GrepWorkerBlockResult[]> {
    return new Promise<GrepWorkerBlockResult[]>((resolve, reject) => {
      const batch = {
        ...spec,
        resolve,
        reject,
      } as PendingBatch;

      if (signal) {
        const onAbort = () => {
          this.cancelBatch(batch);
        };
        batch.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      let queue = this.queuesByRequest.get(batch.requestId);
      if (!queue) {
        queue = [];
        this.queuesByRequest.set(batch.requestId, queue);
        this.activeRequestOrder.push(batch.requestId);
      }
      queue.push(batch);
      this.queuedBatches += 1;

      this.pump();
    });
  }

  async close(): Promise<void> {
    const w = this.worker;
    this.workerIntentionalClose = true;
    this.worker = null;

    this.rejectAllPending(
      new MindError("UNAVAILABLE", "Grep regex worker was shut down", {
        reason: "worker_closed",
      }),
    );

    if (w) {
      try {
        await w.terminate();
      } catch {
        // Ignore termination race if worker already exited
      }
    }
    this.workerIntentionalClose = false;
  }

  private cleanupBatchSignal(batch: PendingBatch): void {
    if (batch.signal && batch.onAbort) {
      batch.signal.removeEventListener("abort", batch.onAbort);
      batch.onAbort = undefined;
    }
  }

  private cancelBatch(batch: PendingBatch): void {
    if (batch.settled || batch.cancelled) return;
    batch.cancelled = true;
    batch.settled = true;
    this.cleanupBatchSignal(batch);

    // If still queued (not in flight), eagerly unlink from queue
    if (this.inFlight !== batch) {
      const queue = this.queuesByRequest.get(batch.requestId);
      if (queue) {
        const idx = queue.indexOf(batch);
        if (idx !== -1) {
          queue.splice(idx, 1);
          this.queuedBatches = Math.max(0, this.queuedBatches - 1);
          if (queue.length === 0) {
            this.queuesByRequest.delete(batch.requestId);
            const orderIdx = this.activeRequestOrder.indexOf(batch.requestId);
            if (orderIdx !== -1) this.activeRequestOrder.splice(orderIdx, 1);
          }
        }
      }
    } else if (
      batch.kind === "chunked_line" &&
      !batch.abortSent &&
      this.worker
    ) {
      batch.abortSent = true;
      batch.chunks.length = 0;
      try {
        this.worker.postMessage({
          type: "line_abort",
          batchId: batch.batchId,
        });
      } catch {
        // Worker error/exit listener handles failure cleanup
      }
    }

    batch.reject(
      new MindError("UNAVAILABLE", "Grep regex execution was cancelled", {
        reason: "aborted",
      }),
    );

    if (this.inFlight === null && this.queuedBatches === 0) {
      this.worker?.unref();
    }
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;

    this.workerIntentionalClose = false;
    // Pass `execArgv: []` so the pure-ESM worker does not inherit parent flags like
    // `--input-type=module`, `tsx` loaders, or inspector flags that fail or slow down Worker boot.
    const w = new Worker(this.workerUrl, { execArgv: [] });
    this.spawnCount += 1;
    this.worker = w;

    w.on("message", (msg: WorkerResponseMessage) => {
      if (this.worker !== w) return;
      this.handleWorkerMessage(msg);
    });

    w.on("error", (err: Error) => {
      if (this.worker !== w) return;
      this.handleWorkerFailure(
        `Grep regex worker encountered an error: ${err.message}`,
      );
    });

    w.on("exit", (code: number) => {
      if (this.worker !== w) return;
      if (this.workerIntentionalClose) return;
      this.handleWorkerFailure(
        `Grep regex worker exited unexpectedly (code ${code})`,
      );
    });

    return w;
  }

  private handleWorkerMessage(msg: WorkerResponseMessage): void {
    const active = this.inFlight;
    if (!active || msg.batchId !== active.batchId) {
      // Late result/abort ack from a previously cancelled or discarded job — ignore safely
      if (this.inFlight === null) this.pump();
      return;
    }

    if (msg.type === "line_ack") {
      if (active.kind !== "chunked_line") return;
      if (active.cancelled || active.signal?.aborted) {
        if (!active.abortSent && this.worker) {
          active.abortSent = true;
          active.chunks.length = 0;
          try {
            this.worker.postMessage({
              type: "line_abort",
              batchId: active.batchId,
            });
          } catch {
            // Worker failure handler will settle
          }
        }
        return;
      }
      const chunkIdx = msg.nextChunkIndex ?? -1;
      const chunk =
        chunkIdx >= 0 && chunkIdx < active.chunks.length
          ? active.chunks[chunkIdx]
          : undefined;
      if (chunk === undefined || !this.worker) {
        this.handleWorkerFailure(
          `Invalid chunked line index (${String(chunkIdx)}) during worker transfer`,
        );
        return;
      }
      const chunkBytes = Buffer.byteLength(chunk, "utf8");
      if (chunkBytes > GREP_WORKER_LINE_CHUNK_MAX_BYTES) {
        this.handleWorkerFailure(
          `Chunked line slice (${chunkBytes} bytes) exceeded ${GREP_WORKER_LINE_CHUNK_MAX_BYTES} byte limit`,
        );
        return;
      }
      const chunkMsg = {
        type: "line_chunk" as const,
        batchId: active.batchId,
        chunkIndex: chunkIdx,
        chunk,
      };
      const chunkSerializedBytes = measureGrepWorkerMessageBytes(chunkMsg);
      if (chunkSerializedBytes > GREP_WORKER_BATCH_MAX_BYTES) {
        this.handleWorkerFailure(
          `Chunked line IPC message (${chunkSerializedBytes} bytes) exceeded ${GREP_WORKER_BATCH_MAX_BYTES} byte limit`,
        );
        return;
      }
      try {
        // Release main-thread reference to chunk as soon as it is handed off
        active.chunks[chunkIdx] = "";
        this.worker.postMessage(chunkMsg);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.handleWorkerFailure(
          `Failed to send line chunk to grep regex worker: ${message}`,
        );
      }
      return;
    }

    if (msg.type === "line_aborted") {
      this.inFlight = null;
      this.cleanupBatchSignal(active);
      if (active.kind === "chunked_line") active.chunks.length = 0;
      this.pump();
      return;
    }

    this.inFlight = null;
    this.cleanupBatchSignal(active);
    if (active.kind === "chunked_line") active.chunks.length = 0;

    if (!active.cancelled && !active.settled) {
      active.settled = true;
      if (msg.type === "error") {
        this.batchesFailed += 1;
        active.reject(
          new MindError(
            "UNAVAILABLE",
            `Grep regex worker execution failed: ${msg.message ?? "unknown error"}`,
            { reason: "worker_error" },
          ),
        );
      } else {
        this.batchesCompleted += 1;
        active.resolve(msg.results ?? []);
      }
    }

    this.pump();
  }

  private handleWorkerFailure(message: string): void {
    const failedWorker = this.worker;
    this.worker = null;
    if (failedWorker) {
      failedWorker.removeAllListeners();
      void failedWorker.terminate().catch(() => {});
    }
    this.rejectAllPending(
      new MindError("UNAVAILABLE", message, { reason: "worker_failed" }),
    );
  }

  private rejectAllPending(err: MindError): void {
    const toReject: PendingBatch[] = [];
    if (this.inFlight) {
      toReject.push(this.inFlight);
      this.inFlight = null;
    }
    for (const queue of this.queuesByRequest.values()) {
      for (const batch of queue) {
        toReject.push(batch);
      }
    }
    this.queuesByRequest.clear();
    this.activeRequestOrder.length = 0;
    this.queuedBatches = 0;

    for (const batch of toReject) {
      this.cleanupBatchSignal(batch);
      if (batch.kind === "chunked_line") batch.chunks.length = 0;
      if (!batch.settled) {
        batch.settled = true;
        this.batchesFailed += 1;
        batch.reject(err);
      }
    }
  }

  private dequeueNextRoundRobin(): PendingBatch | null {
    if (
      this.activeRequestOrder.length > 1 &&
      this.lastDispatchedRequestId !== null &&
      this.activeRequestOrder[0] === this.lastDispatchedRequestId
    ) {
      this.activeRequestOrder.push(this.activeRequestOrder.shift()!);
    }

    while (this.activeRequestOrder.length > 0) {
      const reqId = this.activeRequestOrder.shift()!;
      const queue = this.queuesByRequest.get(reqId);
      if (!queue || queue.length === 0) {
        this.queuesByRequest.delete(reqId);
        continue;
      }

      let chosen: PendingBatch | null = null;
      while (queue.length > 0) {
        const candidate = queue.shift()!;
        this.queuedBatches = Math.max(0, this.queuedBatches - 1);
        if (!candidate.cancelled && !candidate.settled) {
          chosen = candidate;
          break;
        }
      }

      if (queue.length > 0) {
        this.activeRequestOrder.push(reqId);
      } else {
        this.queuesByRequest.delete(reqId);
      }

      if (chosen) {
        this.lastDispatchedRequestId = reqId;
        return chosen;
      }
    }
    return null;
  }

  private pump(): void {
    if (this.inFlight !== null) return;

    const next = this.dequeueNextRoundRobin();
    if (!next) {
      // Queue is empty and nothing in flight: unref worker so idle CLIs exit promptly
      this.worker?.unref();
      return;
    }

    // Defense-in-depth hard dispatch guard right before touching Worker postMessage
    const wirePayload =
      next.kind === "chunked_line"
        ? {
            type: "line_start" as const,
            batchId: next.batchId,
            planKey: next.plan.planKey,
            caseSensitive: next.plan.caseSensitive,
            branchPatterns: next.plan.branchPatterns,
            entryIdx: next.entryIdx,
            blockIdx: next.blockIdx,
            lineIdx: next.lineIdx,
            candidateBranchMask: next.candidateBranchMask,
            linesAlreadyNfkc: next.linesAlreadyNfkc,
            totalChunks: next.chunks.length,
            totalBytes: next.totalBytes,
          }
        : next.wireMessage;
    const actualSerializedBytes = measureGrepWorkerMessageBytes(wirePayload);
    if (
      actualSerializedBytes > GREP_WORKER_BATCH_MAX_BYTES ||
      (next.kind === "batch" && next.totalLines > GREP_WORKER_BATCH_MAX_LINES)
    ) {
      this.cleanupBatchSignal(next);
      next.settled = true;
      this.batchesFailed += 1;
      next.reject(
        new MindError(
          "UNAVAILABLE",
          `Grep worker batch exceeded dispatch limits (bytes=${actualSerializedBytes})`,
          { reason: "worker_batch_limit_exceeded" },
        ),
      );
      this.pump();
      return;
    }

    let w: Worker;
    try {
      w = this.ensureWorker();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.cleanupBatchSignal(next);
      next.settled = true;
      this.batchesFailed += 1;
      next.reject(
        new MindError(
          "UNAVAILABLE",
          `Failed to start grep regex worker: ${msg}`,
          { reason: "worker_spawn_failed" },
        ),
      );
      this.pump();
      return;
    }

    // Keep process alive while work is in flight
    w.ref();
    this.inFlight = next;
    try {
      w.postMessage(wirePayload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.handleWorkerFailure(
        `Failed to dispatch batch to grep regex worker: ${msg}`,
      );
    }
  }
}

let defaultExecutor: GrepRegexExecutor | null = null;

export function getDefaultGrepExecutor(): GrepRegexExecutor {
  if (!defaultExecutor) {
    defaultExecutor = new GrepRegexExecutor();
  }
  return defaultExecutor;
}

export function runGrepRegexBatch(
  plan: SerializableRegexPlan,
  items: readonly GrepWorkerBatchItem[],
  opts?: GrepWorkerRunOptions,
): Promise<GrepWorkerBlockResult[]> {
  return getDefaultGrepExecutor().runBatch(plan, items, opts);
}

export async function closeGrepWorker(): Promise<void> {
  if (!defaultExecutor) return;
  await defaultExecutor.close();
}
