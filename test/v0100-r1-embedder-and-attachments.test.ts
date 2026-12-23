import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyHttpError,
  EmbeddingTransientError,
  isEmbeddingTransientError,
  normalizeAndValidateEmbedding,
  OpenAICompatibleEmbedder,
} from "../src/adapters/embedder.js";
import {
  classifyAndExtractAttachmentBodyText,
  extractIndexableAttachmentBodyText,
  readVerifiedAttachmentPrefix,
} from "../src/engine/attachments.js";

const openServers: http.Server[] = [];

async function startHttpServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  openServers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { server, url: `http://127.0.0.1:${port}` };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

describe("v0.10.0 R1 A1: Embedder SSRF/Transient/Norm Guards & Verified Attachment Streaming", () => {
  it("1. [A-P1-11] OpenAICompatibleEmbedder constructor enforces keyless loopback rule and blocks redirects off loopback", async () => {
    // Public constructor MUST reject keyless non-loopback URLs immediately
    for (const badUrl of [
      "https://api.openai.com/v1",
      "http://10.0.0.8:8080/v1/embeddings",
      "http://127.0.0.1.evil.example/v1/embeddings",
      "http://0.0.0.0:8080/v1",
      "",
    ]) {
      expect(
        () =>
          new OpenAICompatibleEmbedder({
            baseUrl: badUrl,
            model: "local",
            dimensions: 4,
          }),
      ).toThrow(/loopback/i);
    }

    // Keyed remote URL is allowed
    expect(
      () =>
        new OpenAICompatibleEmbedder({
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-test-key",
          model: "text-embedding-3-small",
          dimensions: 4,
        }),
    ).not.toThrow();

    // Keyless loopback redirect MUST be rejected (redirect: "error") so target receives 0 requests
    let targetHits = 0;
    const target = await startHttpServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] }));
    });

    let redirectHits = 0;
    const redirector = await startHttpServer((_req, res) => {
      redirectHits += 1;
      res.writeHead(307, { Location: `${target.url}/v1/embeddings` });
      res.end();
    });

    const embedder = new OpenAICompatibleEmbedder({
      baseUrl: `${redirector.url}/v1`,
      model: "local",
      dimensions: 4,
      circuitBreakerMs: 0,
    });

    // embed() fails open to null and never follows redirect
    const single = await embedder.embed("sensitive prompt", { purpose: "query" });
    expect(single).toBeNull();
    expect(targetHits).toBe(0);
    expect(redirectHits).toBe(1);

    // embedBatch() throws EmbeddingTransientError immediately after 1 request (no split, no redirect followed)
    await expect(
      embedder.embedBatch(["a", "b", "c", "d"], { purpose: "document" }),
    ).rejects.toSatisfy((err: unknown) => isEmbeddingTransientError(err));
    expect(targetHits).toBe(0);
    expect(redirectHits).toBe(2);
  });

  it("2. [A-P1-12] embedBatch throws EmbeddingTransientError without binary-split on transient/auth/5xx/timeout/circuit-breaker, and enforces shared batch deadline on 400 splits", async () => {
    for (const transientStatus of [401, 403, 408, 429, 500, 502, 503]) {
      let calls = 0;
      const srv = await startHttpServer((_req, res) => {
        calls += 1;
        res.writeHead(transientStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `upstream status ${transientStatus}` }));
      });
      const embedder = new OpenAICompatibleEmbedder({
        baseUrl: `${srv.url}/v1`,
        model: "local",
        dimensions: 2,
      });
      let caught: unknown = null;
      try {
        await embedder.embedBatch(
          ["i1", "i2", "i3", "i4", "i5", "i6", "i7", "i8"],
          { purpose: "document" },
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(EmbeddingTransientError);
      expect(isEmbeddingTransientError(caught)).toBe(true);
      expect((caught as EmbeddingTransientError).transient).toBe(true);
      expect((caught as EmbeddingTransientError).status).toBe(transientStatus);
      // MUST NOT binary-split into 15 calls!
      expect(calls).toBe(1);
    }

    // Timeout / AbortError -> single call, throws EmbeddingTransientError
    let hangCalls = 0;
    const hangingSrv = await startHttpServer((_req, _res) => {
      hangCalls += 1;
      // Intentionally never respond
    });
    const hangEmbedder = new OpenAICompatibleEmbedder({
      baseUrl: `${hangingSrv.url}/v1`,
      model: "local",
      dimensions: 2,
      timeoutMs: 80,
      batchTimeoutMs: 120,
    });
    await expect(
      hangEmbedder.embedBatch(["a", "b", "c", "d"], { purpose: "document" }),
    ).rejects.toSatisfy((err: unknown) => isEmbeddingTransientError(err));
    expect(hangCalls).toBe(1);

    // Open circuit breaker -> 0 HTTP calls, throws EmbeddingTransientError immediately
    let cbNow = 1_000;
    let cbCalls = 0;
    const cbSrv = await startHttpServer((_req, res) => {
      cbCalls += 1;
      res.writeHead(503);
      res.end();
    });
    const cbEmbedder = new OpenAICompatibleEmbedder({
      baseUrl: `${cbSrv.url}/v1`,
      model: "local",
      dimensions: 2,
      circuitBreakerMs: 30_000,
      nowMs: () => cbNow,
    });
    // Trigger circuit breaker via query failure
    expect(await cbEmbedder.embed("q", { purpose: "query" })).toBeNull();
    expect(cbEmbedder.isAvailable()).toBe(false);
    expect(cbCalls).toBe(1);
    await expect(
      cbEmbedder.embedBatch(["d1", "d2"], { purpose: "document" }),
    ).rejects.toSatisfy((err: unknown) => isEmbeddingTransientError(err));
    expect(cbCalls).toBe(1);

    // Input errors (400/413/422) still binary-split cleanly to isolate poison pills
    const splitSrv = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          input: string | string[];
        };
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        if (inputs.some((t) => t.includes("TOO_BIG"))) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "payload too large" }));
          return;
        }
        if (inputs.some((t) => t.includes("UNPROCESSABLE"))) {
          res.writeHead(422, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "input contains invalid utf-8 sequence" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: inputs.map((_, index) => ({ index, embedding: [3, 4] })),
          }),
        );
      });
    });
    const splitEmbedder = new OpenAICompatibleEmbedder({
      baseUrl: `${splitSrv.url}/v1`,
      model: "local",
      dimensions: 2,
    });
    const splitRes = await splitEmbedder.embedBatch(
      ["ok-1", "TOO_BIG", "UNPROCESSABLE", "ok-2"],
      { purpose: "document" },
    );
    expect(splitRes[0]).not.toBeNull();
    expect(splitRes[1]).toBeNull();
    expect(splitRes[2]).toBeNull();
    expect(splitRes[3]).not.toBeNull();

    // Shared batch deadline stops slow recursive 400 binary-splits within batchTimeoutMs
    let slowSplitCalls = 0;
    const slow400Srv = await startHttpServer((_req, res) => {
      slowSplitCalls += 1;
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "maximum context length exceeded" }));
        }
      }, 60);
    });
    const deadlineEmbedder = new OpenAICompatibleEmbedder({
      baseUrl: `${slow400Srv.url}/v1`,
      model: "local",
      dimensions: 2,
      timeoutMs: 200,
      batchTimeoutMs: 170,
    });
    const t0 = Date.now();
    await expect(
      deadlineEmbedder.embedBatch(
        Array.from({ length: 16 }, (_, i) => `item-${i}`),
        { purpose: "document" },
      ),
    ).rejects.toSatisfy((err: unknown) => isEmbeddingTransientError(err));
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(600);
    expect(slowSplitCalls).toBeLessThan(10);
  });

  it("3. [A-P2-1] normalizeAndValidateEmbedding handles extreme magnitudes in double precision before Float32 narrowing", () => {
    const invSqrt2 = Math.SQRT1_2;

    for (const vec of [
      [1e40, 1e40],
      [1e-50, 1e-50],
      [1e308, 1e308],
      [1e-308, 1e-308],
      [-1e40, 1e40],
    ]) {
      const out = normalizeAndValidateEmbedding(vec, 2);
      expect(out, `Failed for ${JSON.stringify(vec)}`).not.toBeNull();
      expect(Math.abs(out![0]!)).toBeCloseTo(invSqrt2, 5);
      expect(Math.abs(out![1]!)).toBeCloseTo(invSqrt2, 5);
      expect(Math.sign(out![0]!)).toBe(Math.sign(vec[0]!));
      expect(Math.sign(out![1]!)).toBe(Math.sign(vec[1]!));
      const norm = Math.hypot(out![0]!, out![1]!);
      expect(norm).toBeGreaterThanOrEqual(0.99);
      expect(norm).toBeLessThanOrEqual(1.01);
    }

    expect(normalizeAndValidateEmbedding([0, 0], 2)).toBeNull();
    expect(normalizeAndValidateEmbedding([Number.NaN, 1], 2)).toBeNull();
    expect(normalizeAndValidateEmbedding([Number.POSITIVE_INFINITY, 1], 2)).toBeNull();
    expect(normalizeAndValidateEmbedding([1, 2], 3)).toBeNull();
    expect(normalizeAndValidateEmbedding([1, 2], 0)).toBeNull();
  });

  it("4. [A-P1-6] readVerifiedAttachmentPrefix hashes full stream to EOF while bounding prefix buffer and detecting tail tampering", async () => {
    const fullText = `${"A".repeat(100)}你好世界${"B".repeat(200)}TAIL_SENTINEL`;
    const fullBuf = Buffer.from(fullText, "utf8");
    const fullSha = crypto.createHash("sha256").update(fullBuf).digest("hex");

    // 4a. Un-truncated matching file
    const exactRes = await readVerifiedAttachmentPrefix(
      Readable.from([fullBuf.subarray(0, 50), fullBuf.subarray(50)]),
      { bytes: fullBuf.length, sha256: fullSha },
      1024,
    );
    expect(exactRes.ok).toBe(true);
    if (exactRes.ok) {
      expect(exactRes.streamTruncated).toBe(false);
      expect(exactRes.actualBytes).toBe(fullBuf.length);
      expect(exactRes.actualSha256).toBe(fullSha);
      expect(exactRes.buffer.equals(fullBuf)).toBe(true);
    }

    // 4b. Truncated prefix cutting mid-UTF-8 char (100 ASCII bytes + 1 byte of 3-byte '你')
    const truncRes = await readVerifiedAttachmentPrefix(
      Readable.from([fullBuf.subarray(0, 64), fullBuf.subarray(64, 150), fullBuf.subarray(150)]),
      { bytes: fullBuf.length, sha256: fullSha },
      101,
    );
    expect(truncRes.ok).toBe(true);
    if (truncRes.ok) {
      expect(truncRes.streamTruncated).toBe(true);
      expect(truncRes.actualBytes).toBe(fullBuf.length);
      expect(truncRes.actualSha256).toBe(fullSha);
      // Trimmed back from 101 to 100 to avoid splitting '你'
      expect(truncRes.buffer.length).toBe(100);
      expect(truncRes.buffer.toString("utf8")).toBe("A".repeat(100));
    }

    // 4c. Tampering strictly AFTER maxPrefixBytes MUST fail integrity check!
    const tamperedBuf = Buffer.from(fullBuf);
    tamperedBuf[tamperedBuf.length - 1] = tamperedBuf[tamperedBuf.length - 1]! ^ 0xff;
    const tamperedRes = await readVerifiedAttachmentPrefix(
      Readable.from([tamperedBuf]),
      { bytes: fullBuf.length, sha256: fullSha },
      64,
    );
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) {
      expect(tamperedRes.reason).toBe("integrity_mismatch");
      expect(tamperedRes.actualBytes).toBe(tamperedBuf.length);
      expect(tamperedRes.actualSha256).not.toBe(fullSha);
    }

    // 4d. Wrong expected byte count fails integrity check
    const badLenRes = await readVerifiedAttachmentPrefix(
      Readable.from([fullBuf]),
      { bytes: fullBuf.length + 1, sha256: fullSha },
      64,
    );
    expect(badLenRes.ok).toBe(false);
  });

  it("5. [B-P2-3] classifyAndExtractAttachmentBodyText distinguishes empty/whitespace text files from binary/non-indexable files", () => {
    // Empty & whitespace-only text files -> empty_text (extractIndexableAttachmentBodyText remains null)
    for (const buf of [
      Buffer.alloc(0),
      Buffer.from("   \n\t\r\n  ", "utf8"),
      Buffer.from("\uFEFF   \n", "utf8"),
    ]) {
      expect(
        classifyAndExtractAttachmentBodyText({
          filename: "empty.md",
          mime: "text/markdown",
          buffer: buf,
        }),
      ).toEqual({ status: "empty_text" });
      expect(
        extractIndexableAttachmentBodyText({
          filename: "empty.md",
          mime: "text/markdown",
          buffer: buf,
        }),
      ).toBeNull();
    }

    // Binary NUL bytes, invalid UTF-8, or non-whitelisted extension/MIME -> non_indexable
    expect(
      classifyAndExtractAttachmentBodyText({
        filename: "fake.md",
        mime: "text/markdown",
        buffer: Buffer.from([0x61, 0x00, 0x62]),
      }),
    ).toEqual({ status: "non_indexable" });
    expect(
      classifyAndExtractAttachmentBodyText({
        filename: "bad-utf8.txt",
        mime: "text/plain",
        buffer: Buffer.from([0xff, 0xfe, 0xfd]),
      }),
    ).toEqual({ status: "non_indexable" });
    expect(
      classifyAndExtractAttachmentBodyText({
        filename: "page.html",
        mime: "text/html",
        buffer: Buffer.from("<h1>hello</h1>", "utf8"),
      }),
    ).toEqual({ status: "non_indexable" });
    expect(
      classifyAndExtractAttachmentBodyText({
        filename: "diagram.png",
        mime: "image/png",
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      }),
    ).toEqual({ status: "non_indexable" });

    // Valid markdown text -> extracted
    expect(
      classifyAndExtractAttachmentBodyText({
        filename: "notes.md",
        mime: "text/markdown",
        buffer: Buffer.from("\uFEFF  # Title\nBody text  ", "utf8"),
        streamTruncated: false,
      }),
    ).toEqual({
      status: "extracted",
      text: "# Title\nBody text",
      truncated: false,
    });
  });

  it("6. [R2-P1-10] OpenAICompatibleEmbedder treats generic/config HTTP 400/422 and HTTP 200 shape/dimension mismatches as EmbeddingTransientError without binary-split, while positively identified per-input errors still isolate poison pills", async () => {
    // 6a. Provider/config/generic HTTP 400 & 422 MUST throw EmbeddingTransientError with 1 call (zero binary-split)
    const nonInputCases: Array<{ label: string; status: number; body: unknown }> = [
      {
        label: "400 model_not_found",
        status: 400,
        body: { error: { code: "model_not_found", message: "The model `bad-model` does not exist" } },
      },
      {
        label: "400 invalid model",
        status: 400,
        body: { error: "invalid model specified" },
      },
      {
        label: "400 unsupported parameter",
        status: 400,
        body: { error: "unsupported parameter: dimensions" },
      },
      {
        label: "400 invalid api key",
        status: 400,
        body: { error: "invalid api key" },
      },
      {
        label: "400 quota message mentioning token limit",
        status: 400,
        body: { error: "quota exceeded: token limit reached for this billing account" },
      },
      {
        label: "400 generic bad request",
        status: 400,
        body: { error: "bad request" },
      },
      {
        label: "422 generic unprocessable entity",
        status: 422,
        body: { detail: "missing required field" },
      },
    ];

    for (const tc of nonInputCases) {
      let calls = 0;
      const srv = await startHttpServer((_req, res) => {
        calls += 1;
        res.writeHead(tc.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(tc.body));
      });
      const embedder = new OpenAICompatibleEmbedder({
        baseUrl: `${srv.url}/v1`,
        model: "bad-model",
        dimensions: 4,
      });

      let caught: unknown = null;
      try {
        await embedder.embedBatch(["a", "b", "c", "d"], { purpose: "document" });
      } catch (err) {
        caught = err;
      }
      expect(caught, tc.label).toBeInstanceOf(EmbeddingTransientError);
      expect(isEmbeddingTransientError(caught), tc.label).toBe(true);
      expect((caught as EmbeddingTransientError).status, tc.label).toBe(tc.status);
      expect(calls, `${tc.label} must NOT binary-split`).toBe(1);
    }

    // 6b. HTTP 200 wrong dimensions, wrong item count, non-array vector, duplicate/invalid index, or missing data
    // MUST throw EmbeddingTransientError (never silently return per-input null that burns terminal attempts!)
    const badShapeCases: Array<{ label: string; payload: unknown }> = [
      {
        label: "200 wrong vector dimensions (2 instead of 4)",
        payload: {
          data: [
            { index: 0, embedding: [3, 4] },
            { index: 1, embedding: [3, 4] },
          ],
        },
      },
      {
        label: "200 wrong vector dimensions (6 instead of 4)",
        payload: {
          data: [
            { index: 0, embedding: [1, 0, 0, 0, 0, 0] },
            { index: 1, embedding: [0, 1, 0, 0, 0, 0] },
          ],
        },
      },
      {
        label: "200 wrong item count (1 instead of 2)",
        payload: {
          data: [{ index: 0, embedding: [1, 0, 0, 0] }],
        },
      },
      {
        label: "200 empty data array",
        payload: { data: [] },
      },
      {
        label: "200 non-array embedding vector",
        payload: {
          data: [
            { index: 0, embedding: "base64-encoded-vector" },
            { index: 1, embedding: [0, 1, 0, 0] },
          ],
        },
      },
      {
        label: "200 duplicate index",
        payload: {
          data: [
            { index: 0, embedding: [1, 0, 0, 0] },
            { index: 0, embedding: [0, 1, 0, 0] },
          ],
        },
      },
      {
        label: "200 out-of-range index",
        payload: {
          data: [
            { index: 0, embedding: [1, 0, 0, 0] },
            { index: 5, embedding: [0, 1, 0, 0] },
          ],
        },
      },
      {
        label: "200 missing data array",
        payload: { vectors: [[1, 0, 0, 0]] },
      },
    ];

    for (const tc of badShapeCases) {
      let calls = 0;
      const srv = await startHttpServer((_req, res) => {
        calls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(tc.payload));
      });
      const embedder = new OpenAICompatibleEmbedder({
        baseUrl: `${srv.url}/v1`,
        model: "local",
        dimensions: 4,
      });

      let caught: unknown = null;
      try {
        await embedder.embedBatch(["doc-1", "doc-2"], { purpose: "document" });
      } catch (err) {
        caught = err;
      }
      expect(caught, tc.label).toBeInstanceOf(EmbeddingTransientError);
      expect(isEmbeddingTransientError(caught), tc.label).toBe(true);
      expect(calls, `${tc.label} must NOT binary-split`).toBe(1);
    }

    // 6c. Genuine HTTP 400 "maximum context length exceeded" STILL binary-splits and isolates ONLY the poison pill
    let genuineCalls = 0;
    const genuineSrv = await startHttpServer((req, res) => {
      genuineCalls += 1;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          input: string | string[];
        };
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        if (inputs.some((t) => t.includes("POISON_PILL"))) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message:
                  "This model's maximum context length is 8192 tokens, however you requested 14000 tokens.",
                type: "invalid_request_error",
              },
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: inputs.map((_, index) => ({ index, embedding: [3, 4, 0, 0] })),
          }),
        );
      });
    });

    const genuineEmbedder = new OpenAICompatibleEmbedder({
      baseUrl: `${genuineSrv.url}/v1`,
      model: "text-embedding-3-small",
      dimensions: 4,
    });
    const isolated = await genuineEmbedder.embedBatch(
      ["good-1", "POISON_PILL", "good-2", "good-3"],
      { purpose: "document" },
    );
    expect(genuineCalls).toBeGreaterThan(1);
    expect(isolated[0]).not.toBeNull();
    expect(isolated[1]).toBeNull();
    expect(isolated[2]).not.toBeNull();
    expect(isolated[3]).not.toBeNull();
    expect(isolated[0]![0]).toBeCloseTo(0.6, 5);
    expect(isolated[0]![1]).toBeCloseTo(0.8, 5);
  });

  it("7. [C2-Class4] Structured JSON code/param/message HTTP 400/422 classifier separates provider/param errors (transient) from positive per-input errors (input_error)", async () => {
    // Direct unit checks on exact Cycle 2 matrix
    expect(
      classifyHttpError(
        422,
        "The max_tokens parameter is not supported for the embeddings endpoint.",
      ),
    ).toBe("transient");
    expect(
      classifyHttpError(400, "dimensions exceeds the maximum limit of 1024"),
    ).toBe("transient");
    expect(
      classifyHttpError(
        400,
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: "This model's maximum context length is 8192 tokens",
          },
        }),
      ),
    ).toBe("input_error");
    expect(classifyHttpError(400, "context length exceeded")).toBe("input_error");
    expect(
      classifyHttpError(400, JSON.stringify({ error: "context length exceeded" })),
    ).toBe("input_error");
    expect(
      classifyHttpError(
        400,
        JSON.stringify({
          error: {
            code: "context_length_exceeded",
            param: "input",
            message: "too many tokens",
          },
        }),
      ),
    ).toBe("input_error");

    // Structured non-input `param` / `code` / `message` MUST classify as transient (1 HTTP call, zero binary-split)
    const transientCases: Array<{
      label: string;
      status: number;
      contentType: string;
      rawBody: string;
    }> = [
      {
        label: "422 raw text max_tokens parameter not supported",
        status: 422,
        contentType: "text/plain",
        rawBody: "The max_tokens parameter is not supported for the embeddings endpoint.",
      },
      {
        label: "422 JSON max_tokens parameter not supported",
        status: 422,
        contentType: "application/json",
        rawBody: JSON.stringify({
          error: {
            type: "invalid_request_error",
            param: "max_tokens",
            message: "The max_tokens parameter is not supported for the embeddings endpoint.",
          },
        }),
      },
      {
        label: "422 FastAPI extra_forbidden detail array",
        status: 422,
        contentType: "application/json",
        rawBody: JSON.stringify({
          detail: [
            {
              type: "extra_forbidden",
              loc: ["body", "max_tokens"],
              msg: "Extra inputs are not permitted",
            },
          ],
        }),
      },
      {
        label: "400 raw text dimensions exceeds maximum limit",
        status: 400,
        contentType: "text/plain",
        rawBody: "dimensions exceeds the maximum limit of 1024",
      },
      {
        label: "400 JSON dimensions exceeds maximum limit",
        status: 400,
        contentType: "application/json",
        rawBody: JSON.stringify({
          error: {
            type: "invalid_request_error",
            param: "dimensions",
            message: "dimensions exceeds the maximum limit of 1024",
          },
        }),
      },
      {
        label: "400 structured non-input param=model overrides message",
        status: 400,
        contentType: "application/json",
        rawBody: JSON.stringify({
          error: {
            param: "model",
            message: "context length exceeded for requested model",
          },
        }),
      },
      {
        label: "400 structured non-input code=insufficient_quota overrides message",
        status: 400,
        contentType: "application/json",
        rawBody: JSON.stringify({
          error: {
            code: "insufficient_quota",
            message: "token limit exceeded",
          },
        }),
      },
      {
        label: "400 ambiguous invalid_request_error defaults to transient",
        status: 400,
        contentType: "application/json",
        rawBody: JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: "request could not be processed",
          },
        }),
      },
    ];

    for (const tc of transientCases) {
      let calls = 0;
      const srv = await startHttpServer((_req, res) => {
        calls += 1;
        res.writeHead(tc.status, { "Content-Type": tc.contentType });
        res.end(tc.rawBody);
      });
      const embedder = new OpenAICompatibleEmbedder({
        baseUrl: `${srv.url}/v1`,
        model: "local",
        dimensions: 4,
      });

      let caught: unknown = null;
      try {
        await embedder.embedBatch(["doc-1", "doc-2", "doc-3", "doc-4"], {
          purpose: "document",
        });
      } catch (err) {
        caught = err;
      }
      expect(caught, tc.label).toBeInstanceOf(EmbeddingTransientError);
      expect(isEmbeddingTransientError(caught), tc.label).toBe(true);
      expect((caught as EmbeddingTransientError).status, tc.label).toBe(tc.status);
      expect(calls, `${tc.label} must NOT binary-split`).toBe(1);
    }

    // Genuine per-input HTTP 400 errors MUST classify as input_error and isolate ONLY the poison pill
    const positiveInputCases: Array<{
      label: string;
      contentType: string;
      rawBody: string;
    }> = [
      {
        label: "400 OpenAI invalid_request_error maximum context length",
        contentType: "application/json",
        rawBody: JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: "This model's maximum context length is 8192 tokens",
          },
        }),
      },
      {
        label: "400 raw text context length exceeded",
        contentType: "text/plain",
        rawBody: "context length exceeded",
      },
      {
        label: "400 structured code=context_length_exceeded param=input",
        contentType: "application/json",
        rawBody: JSON.stringify({
          error: {
            code: "context_length_exceeded",
            param: "input",
            message: "too many tokens",
          },
        }),
      },
    ];

    for (const tc of positiveInputCases) {
      let calls = 0;
      const srv = await startHttpServer((req, res) => {
        calls += 1;
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            input: string | string[];
          };
          const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
          if (inputs.some((t) => t.includes("POISON"))) {
            res.writeHead(400, { "Content-Type": tc.contentType });
            res.end(tc.rawBody);
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: inputs.map((_, index) => ({ index, embedding: [3, 4, 0, 0] })),
            }),
          );
        });
      });

      const embedder = new OpenAICompatibleEmbedder({
        baseUrl: `${srv.url}/v1`,
        model: "text-embedding-3-small",
        dimensions: 4,
      });
      const res = await embedder.embedBatch(
        ["ok-a", "POISON", "ok-b", "ok-c"],
        { purpose: "document" },
      );
      expect(calls, `${tc.label} must binary-split to isolate poison pill`).toBeGreaterThan(1);
      expect(res[0], tc.label).not.toBeNull();
      expect(res[1], tc.label).toBeNull();
      expect(res[2], tc.label).not.toBeNull();
      expect(res[3], tc.label).not.toBeNull();
    }
  });

  it("8. [C2-P1-3] Multi-error structured validation arrays enforce non-input precedence across ALL items and recognize Pydantic/FastAPI detail[].type input rejections", async () => {
    // 8a. Auditor A exact case 1: multi-error FastAPI detail[] with [input, dimensions] -> transient
    const mixedInputAndDimensions = JSON.stringify({
      detail: [
        { loc: ["body", "input", 0], msg: "too long" },
        { loc: ["body", "dimensions"], msg: "invalid" },
      ],
    });
    expect(classifyHttpError(422, mixedInputAndDimensions)).toBe("transient");

    // Non-input entry wins even when the first entry has a strong positive input type + message
    expect(
      classifyHttpError(
        422,
        JSON.stringify({
          detail: [
            {
              loc: ["body", "input", 0],
              type: "string_above_max_length",
              msg: "maximum context length exceeded",
            },
            {
              loc: ["body", "dimensions"],
              type: "less_than_equal",
              msg: "invalid",
            },
          ],
        }),
      ),
    ).toBe("transient");

    // Multi-item errors[] array with non-input encoding_format -> transient
    expect(
      classifyHttpError(
        422,
        JSON.stringify({
          errors: [
            { field: "input", code: "string_too_long", message: "too long" },
            { field: "encoding_format", code: "invalid_value", message: "unsupported" },
          ],
        }),
      ),
    ).toBe("transient");

    // Conflicting non-input field on string_too_long -> transient
    expect(
      classifyHttpError(
        422,
        JSON.stringify({
          detail: [
            {
              loc: ["body", "custom_tag"],
              type: "string_too_long",
              msg: "String should have at most 32 characters",
            },
          ],
        }),
      ),
    ).toBe("transient");

    // 8b. Auditor A exact case 2: single-input Pydantic detail[].type=string_above_max_length -> input_error
    const pydanticMaxLen = JSON.stringify({
      detail: [
        {
          loc: ["body", "input", 0],
          type: "string_above_max_length",
          msg: "String should have at most 512 characters",
        },
      ],
    });
    expect(classifyHttpError(422, pydanticMaxLen)).toBe("input_error");

    // Also recognize string_too_long and Pydantic v1 value_error.any_str.max_length on input
    expect(
      classifyHttpError(
        422,
        JSON.stringify({
          detail: [
            {
              loc: ["body", "input", 0],
              type: "string_too_long",
              msg: "String should have at most 512 characters",
            },
          ],
        }),
      ),
    ).toBe("input_error");
    expect(
      classifyHttpError(
        422,
        JSON.stringify({
          detail: [
            {
              loc: ["body", "input", 0],
              type: "value_error.any_str.max_length",
              msg: "ensure this value has at most 512 characters",
            },
          ],
        }),
      ),
    ).toBe("input_error");

    // 8c. End-to-end HTTP verification: mixed [input, dimensions] throws EmbeddingTransientError in 1 call (no split)
    let mixedCalls = 0;
    const mixedSrv = await startHttpServer((_req, res) => {
      mixedCalls += 1;
      res.writeHead(422, { "Content-Type": "application/json" });
      res.end(mixedInputAndDimensions);
    });
    const mixedEmbedder = new OpenAICompatibleEmbedder({
      baseUrl: `${mixedSrv.url}/v1`,
      model: "local",
      dimensions: 4,
    });
    await expect(
      mixedEmbedder.embedBatch(["a", "b", "c", "d"], { purpose: "document" }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isEmbeddingTransientError(err) &&
        (err as EmbeddingTransientError).status === 422,
    );
    expect(mixedCalls).toBe(1);

    // 8d. End-to-end HTTP verification: Pydantic string_above_max_length on input binary-splits to isolate poison pill
    let pydanticCalls = 0;
    const pydanticSrv = await startHttpServer((req, res) => {
      pydanticCalls += 1;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          input: string | string[];
        };
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        if (inputs.some((t) => t.includes("OVERSIZE_ITEM"))) {
          res.writeHead(422, { "Content-Type": "application/json" });
          res.end(pydanticMaxLen);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: inputs.map((_, index) => ({ index, embedding: [3, 4, 0, 0] })),
          }),
        );
      });
    });
    const pydanticEmbedder = new OpenAICompatibleEmbedder({
      baseUrl: `${pydanticSrv.url}/v1`,
      model: "local",
      dimensions: 4,
    });
    const isolated = await pydanticEmbedder.embedBatch(
      ["ok-1", "OVERSIZE_ITEM", "ok-2"],
      { purpose: "document" },
    );
    expect(pydanticCalls).toBeGreaterThan(1);
    expect(isolated[0]).not.toBeNull();
    expect(isolated[1]).toBeNull();
    expect(isolated[2]).not.toBeNull();
  });

  it("9. [C2-R2-P1-3] Strict non-input location precedence, location-scoped input types, complete bounded error body reading, and fail-safe on truncated/broken JSON", async () => {
    // 9a. Mixed 422 [input string_too_long, body.truncate extra_forbidden] -> transient
    expect(
      classifyHttpError(
        422,
        JSON.stringify({
          detail: [
            {
              loc: ["body", "input", 0],
              type: "string_too_long",
              msg: "String should have at most 512 characters",
            },
            {
              loc: ["body", "truncate"],
              type: "extra_forbidden",
              msg: "Extra inputs are not permitted",
            },
          ],
        }),
        { contentType: "application/json" },
      ),
    ).toBe("transient");

    // 9b. Mixed 422 [input string_too_long, body.task_type missing] -> transient
    expect(
      classifyHttpError(
        422,
        JSON.stringify({
          detail: [
            {
              loc: ["body", "input", 0],
              type: "string_too_long",
              msg: "String should have at most 512 characters",
            },
            {
              loc: ["body", "task_type"],
              type: "missing",
              msg: "Field required",
            },
          ],
        }),
        { contentType: "application/json" },
      ),
    ).toBe("transient");

    // Non-body locations (query/path/header) are NEVER embedding input -> transient
    expect(
      classifyHttpError(
        422,
        JSON.stringify({
          detail: [
            {
              loc: ["query", "input"],
              type: "string_too_long",
              msg: "String should have at most 64 characters",
            },
          ],
        }),
        { contentType: "application/json" },
      ),
    ).toBe("transient");

    // 9c. Generic 422 { type: "invalid_input", msg: "bad request" } -> transient
    expect(
      classifyHttpError(
        422,
        JSON.stringify({ type: "invalid_input", msg: "bad request" }),
        { contentType: "application/json" },
      ),
    ).toBe("transient");

    // Location-scoped type without explicit input loc/param -> transient
    expect(
      classifyHttpError(
        422,
        JSON.stringify({
          detail: [
            {
              type: "string_too_long",
              msg: "String should have at most 512 characters",
            },
          ],
        }),
        { contentType: "application/json" },
      ),
    ).toBe("transient");

    // 9d. Broken/incomplete JSON 422 body starting with input length message -> transient (no raw-text fallback!)
    const brokenJsonBody =
      '{"detail":[{"loc":["body","input",0],"msg":"maximum context length';
    expect(
      classifyHttpError(422, brokenJsonBody, {
        contentType: "application/json",
      }),
    ).toBe("transient");
    expect(classifyHttpError(422, brokenJsonBody)).toBe("transient");
    expect(
      classifyHttpError(413, brokenJsonBody, {
        contentType: "application/json",
      }),
    ).toBe("transient");

    // Truncated flag -> transient even on 413 or 422 with input error prefix
    expect(
      classifyHttpError(
        422,
        JSON.stringify({
          detail: [
            {
              loc: ["body", "input", 0],
              type: "string_too_long",
              msg: "maximum context length exceeded",
            },
          ],
        }),
        { truncated: true, contentType: "application/json" },
      ),
    ).toBe("transient");
    expect(classifyHttpError(413, "payload too large", { truncated: true })).toBe(
      "transient",
    );

    // 9e. 12 KB valid JSON 422 where detail[0] echoes 10 KB input and detail[1] has loc: ["body", "model"]
    //     MUST be parsed completely (not sliced at 8 KB!) -> transient, 1 call, no batch split, no null vectors!
    const largeEchoed422 = JSON.stringify({
      detail: [
        {
          loc: ["body", "input", 0],
          type: "string_too_long",
          msg: "String should have at most 8192 characters",
          input: "X".repeat(10_500),
        },
        {
          loc: ["body", "model"],
          type: "value_error",
          msg: "unsupported value",
        },
      ],
    });
    expect(Buffer.byteLength(largeEchoed422, "utf8")).toBeGreaterThan(10_500);
    expect(
      classifyHttpError(422, largeEchoed422, {
        contentType: "application/json",
      }),
    ).toBe("transient");

    let largeCalls = 0;
    const largeSrv = await startHttpServer((_req, res) => {
      largeCalls += 1;
      res.writeHead(422, { "Content-Type": "application/json" });
      res.end(largeEchoed422);
    });
    const largeEmbedder = new OpenAICompatibleEmbedder({
      baseUrl: `${largeSrv.url}/v1`,
      model: "bad-model",
      dimensions: 4,
    });
    await expect(
      largeEmbedder.embedBatch(["a", "b", "c", "d"], { purpose: "document" }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isEmbeddingTransientError(err) &&
        (err as EmbeddingTransientError).status === 422,
    );
    expect(largeCalls).toBe(1);

    // 9f. >256 KiB truncated 422 JSON body over live HTTP -> readResponseBodyBounded truncates -> transient (1 call, no split!)
    const oversized422 = JSON.stringify({
      detail: [
        {
          loc: ["body", "input", 0],
          type: "string_too_long",
          msg: "maximum context length exceeded",
          input: "Y".repeat(280_000),
        },
      ],
    });
    expect(Buffer.byteLength(oversized422, "utf8")).toBeGreaterThan(262_144);
    let oversizedCalls = 0;
    const oversizedSrv = await startHttpServer((_req, res) => {
      oversizedCalls += 1;
      res.writeHead(422, { "Content-Type": "application/json" });
      res.end(oversized422);
    });
    const oversizedEmbedder = new OpenAICompatibleEmbedder({
      baseUrl: `${oversizedSrv.url}/v1`,
      model: "local",
      dimensions: 4,
    });
    await expect(
      oversizedEmbedder.embedBatch(["a", "b", "c", "d"], {
        purpose: "document",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isEmbeddingTransientError(err) &&
        (err as EmbeddingTransientError).status === 422,
    );
    expect(oversizedCalls).toBe(1);

    // 9g. Broken/incomplete JSON 422 over live HTTP -> transient (1 call, no split!)
    let brokenCalls = 0;
    const brokenSrv = await startHttpServer((_req, res) => {
      brokenCalls += 1;
      res.writeHead(422, { "Content-Type": "application/json" });
      res.end(brokenJsonBody);
    });
    const brokenEmbedder = new OpenAICompatibleEmbedder({
      baseUrl: `${brokenSrv.url}/v1`,
      model: "local",
      dimensions: 4,
    });
    await expect(
      brokenEmbedder.embedBatch(["a", "b", "c", "d"], { purpose: "document" }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isEmbeddingTransientError(err) &&
        (err as EmbeddingTransientError).status === 422,
    );
    expect(brokenCalls).toBe(1);

    // 9h. Option A extra classifier invariants:
    // - Outer loc=["body","model"] shadowed by nested error.loc=["body","input",0] -> transient
    expect(
      classifyHttpError(
        422,
        JSON.stringify({
          loc: ["body", "model"],
          error: {
            loc: ["body", "input", 0],
            type: "string_too_long",
            message: "Input is too long",
          },
        }),
        { contentType: "application/json" },
      ),
    ).toBe("transient");
    // - Body-level HTTP 413 with loc=["body"] MUST still split ("input_error")
    expect(
      classifyHttpError(
        413,
        JSON.stringify({
          detail: [{ loc: ["body"], msg: "Payload too large" }],
        }),
        { contentType: "application/json" },
      ),
    ).toBe("input_error");
    // - Empty JSON body on 413 -> transient
    expect(
      classifyHttpError(413, "", { contentType: "application/json" }),
    ).toBe("transient");
    // - Unterminated JSON string starting with quote -> transient
    expect(classifyHttpError(422, '"input is too long')).toBe("transient");
    // - Unscoped string_too_long + "Input is too long" without explicit input loc -> transient
    expect(
      classifyHttpError(
        422,
        JSON.stringify({ type: "string_too_long", msg: "Input is too long" }),
        { contentType: "application/json" },
      ),
    ).toBe("transient");
  });
});
