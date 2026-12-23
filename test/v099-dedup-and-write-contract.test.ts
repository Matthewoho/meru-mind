import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAuthToken,
  createMindEngine,
  startMindServer,
  type ApplicableGuidance,
  type MindEngine,
  type MindServerHandle,
} from "../src/index.js";
import {
  formatApplicableGuidanceFooter,
  formatWriteMarkdown,
} from "../src/format/markdown.js";
import {
  deduplicateMcpShowResult,
  OBJECT_CARD_SECTION_ORDER,
  REALM_UPPER_LEDGER_SECTION_ORDER,
} from "../src/format/mcp-dedup.js";
import {
  MCP_TOOL_DESCRIPTIONS,
  MIND_WRITE_KIND_DESCRIPTION,
} from "../src/format/mcp-meta.js";
import { createMindMcpServer } from "../src/mcp.js";
import { BASH_SHELL } from "./helpers/shells.js";

const CLI_PATH = path.resolve("dist/cli.js");
const BACKUP_SCRIPT_PATH = path.resolve("examples/ops/backup.sh");
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const DIGEST_A = `g1:${HASH_A}`;
const DIGEST_B = `g1:${HASH_B}`;

const tempDirs: string[] = [];
const openServers: MindServerHandle[] = [];
const openEngines: MindEngine[] = [];
const openClosers: Array<() => Promise<unknown> | unknown> = [];

function makeTempDir(prefix = "meru-v099-"): string {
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

function cleanCliEnv(
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("MERU_MIND_") || v === undefined) continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) {
      delete env[k];
    } else {
      env[k] = v;
    }
  }
  return env;
}

interface ExecResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runAsync(
  command: string,
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    timeoutMs?: number;
  } = {},
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: options.env,
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, options.timeoutMs)
        : undefined;
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status, signal) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        reject(
          new Error(
            `Command timed out after ${options.timeoutMs}ms: ${command} ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        );
        return;
      }
      resolve({ status, signal, stdout, stderr });
    });
  });
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function writeTokenFile(dir: string, name: string, token: string, mode = 0o600): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `${token}\n`, { mode: 0o600 });
  fs.chmodSync(filePath, mode);
  return filePath;
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function hasOwn(obj: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return value;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item, seen);
    }
  } else {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key], seen);
    }
  }
  return Object.freeze(value);
}

function isStrictThreeKeyStub(
  value: unknown,
): value is { id: string; title: string; kind: string } {
  if (!isPlainRecord(value)) return false;
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  const keys = Object.keys(value);
  if (keys.length !== 3) return false;
  return (
    hasOwn(value, "id") &&
    hasOwn(value, "title") &&
    hasOwn(value, "kind") &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.title === "string" &&
    typeof value.kind === "string"
  );
}

function cloneShallowOwn(record: Record<string, unknown>): Record<string, unknown> {
  const out = Object.create(Object.getPrototypeOf(record)) as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    setOwn(out, key, record[key]);
  }
  return out;
}

function expandSectionItems(
  section: unknown,
  seen: Map<string, Record<string, unknown>>,
): unknown {
  if (!isPlainRecord(section) || !hasOwn(section, "items") || !Array.isArray(section.items)) {
    return section;
  }
  const nextItems = section.items.map((item) => {
    if (
      !isPlainRecord(item) ||
      !hasOwn(item, "id") ||
      !hasOwn(item, "title") ||
      !hasOwn(item, "kind") ||
      typeof item.id !== "string" ||
      item.id.length === 0 ||
      typeof item.title !== "string" ||
      typeof item.kind !== "string"
    ) {
      return item;
    }
    const existing = seen.get(item.id);
    if (
      existing &&
      isStrictThreeKeyStub(item) &&
      existing.title === item.title &&
      existing.kind === item.kind
    ) {
      return existing;
    }
    if (!existing) {
      seen.set(item.id, item);
    }
    return item;
  });
  const out = cloneShallowOwn(section);
  setOwn(out, "items", nextItems);
  return out;
}

function expandDedupedShowResult(
  deduped: unknown,
  options: { restoreNestedGuidance?: boolean } = {},
): unknown {
  const restoreNestedGuidance = options.restoreNestedGuidance ?? true;
  if (!isPlainRecord(deduped) || !hasOwn(deduped, "refType")) return deduped;
  const topGuidance = hasOwn(deduped, "applicableGuidance")
    ? deduped.applicableGuidance
    : undefined;

  if (deduped.refType === "realm" && isPlainRecord(deduped.brief)) {
    const seen = new Map<string, Record<string, unknown>>();
    const brief = cloneShallowOwn(deduped.brief);
    if (isPlainRecord(brief.upperLedger)) {
      const upper = cloneShallowOwn(brief.upperLedger);
      for (const key of REALM_UPPER_LEDGER_SECTION_ORDER) {
        if (hasOwn(upper, key)) {
          setOwn(upper, key, expandSectionItems(upper[key], seen));
        }
      }
      setOwn(brief, "upperLedger", upper);
    }
    if (hasOwn(brief, "recentConclusions")) {
      setOwn(
        brief,
        "recentConclusions",
        expandSectionItems(brief.recentConclusions, seen),
      );
    }
    if (
      restoreNestedGuidance &&
      topGuidance !== undefined &&
      !hasOwn(brief, "applicableGuidance")
    ) {
      setOwn(brief, "applicableGuidance", topGuidance);
    }
    const out = cloneShallowOwn(deduped);
    setOwn(out, "brief", brief);
    return out;
  }

  if (deduped.refType === "object" && isPlainRecord(deduped.card)) {
    const seen = new Map<string, Record<string, unknown>>();
    const card = cloneShallowOwn(deduped.card);
    for (const key of OBJECT_CARD_SECTION_ORDER) {
      if (hasOwn(card, key)) {
        setOwn(card, key, expandSectionItems(card[key], seen));
      }
    }
    if (
      restoreNestedGuidance &&
      topGuidance !== undefined &&
      !hasOwn(card, "applicableGuidance")
    ) {
      setOwn(card, "applicableGuidance", topGuidance);
    }
    const out = cloneShallowOwn(deduped);
    setOwn(out, "card", card);
    return out;
  }

  return deduped;
}

function makeGuidance(
  status: ApplicableGuidance["status"],
  overrides: Partial<ApplicableGuidance> = {},
): ApplicableGuidance {
  if (status === "complete") {
    return {
      version: 1,
      status: "complete",
      digest: DIGEST_A,
      scopeLabel: "/ops",
      binding: [
        {
          id: "rec_rule_1",
          realmPath: "/ops",
          title: "Verify receipt before cutover",
          source: "realm",
          sourceRef: "/ops",
        },
      ],
      bindingCount: 1,
      methodologies: [],
      methodologyCount: 0,
      ...overrides,
    };
  }
  if (status === "partial") {
    return {
      version: 1,
      status: "partial",
      digest: DIGEST_A,
      scopeLabel: "/ops",
      binding: [
        {
          id: "rec_rule_1",
          realmPath: "/ops",
          title: "Verify receipt before cutover",
          source: "realm",
          sourceRef: "/ops",
        },
      ],
      bindingCount: 1,
      methodologies: [],
      methodologyCount: 0,
      omittedScopes: [
        {
          realm: "/sec",
          bindingCount: 2,
          try: "meru-mind show /sec",
        },
      ],
      ...overrides,
    };
  }
  if (status === "unavailable") {
    return {
      version: 1,
      status: "unavailable",
      digest: null,
      scopeLabel: "/ops",
      binding: [],
      bindingCount: 0,
      methodologies: [],
      methodologyCount: 0,
      retryRef: "/ops",
      ...overrides,
    };
  }
  return {
    version: 1,
    status: "withheld",
    digest: null,
    scopeLabel: "/ops",
    binding: [],
    bindingCount: 0,
    methodologies: [],
    methodologyCount: 0,
    ...overrides,
  };
}

function extractFencedJsonBlock(markdown: string): { raw: string; parsed: Record<string, unknown> } {
  const match = /```json\n([\s\S]*?)\n```/.exec(markdown);
  expect(match, `Expected fenced JSON block in:\n${markdown}`).not.toBeNull();
  const raw = match![1]!;
  return { raw, parsed: JSON.parse(raw) as Record<string, unknown> };
}

function parseKeyValueLines(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf(": ");
    if (idx <= 0) continue;
    out[line.slice(0, idx)] = line.slice(idx + 2);
  }
  return out;
}

function findExecutableOnPath(name: string): string | null {
  const rawPath = process.env.PATH ?? "";
  for (const dir of rawPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      const st = fs.statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0) {
        return candidate;
      }
    } catch {
      // keep searching
    }
  }
  return null;
}

function extractMcpText(result: {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}): string {
  expect(result.isError).not.toBe(true);
  const first = result.content?.[0];
  expect(first?.type).toBe("text");
  expect(typeof first?.text).toBe("string");
  return first!.text!;
}

function stripEphemeralShowFields(value: unknown): unknown {
  const cloned = JSON.parse(JSON.stringify(value)) as unknown;
  if (isPlainRecord(cloned)) {
    delete cloned.activePeers;
    delete cloned.generatedAt;
    if (isPlainRecord(cloned.brief)) {
      delete cloned.brief.activePeers;
      delete cloned.brief.generatedAt;
    }
    if (isPlainRecord(cloned.card)) {
      delete cloned.card.activePeers;
      delete cloned.card.generatedAt;
    }
  }
  return cloned;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

afterEach(async () => {
  while (openClosers.length > 0) {
    try {
      await openClosers.pop()!();
    } catch {
      // best-effort cleanup
    }
  }
  while (openServers.length > 0) {
    await openServers.pop()!.close().catch(() => {});
  }
  while (openEngines.length > 0) {
    try {
      await openEngines.pop()!.close();
    } catch {
      // best-effort cleanup
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Suite 1: Pure, Lossless deduplicateMcpShowResult", () => {
  it("1. Deduplicates realm mixed kinds, preserves non-equal duplicates, enforces canonical ordering, and leaves rule/extra fields intact", () => {
    const decision = {
      id: "rec_dec_1",
      title: "Adopt WAL mode",
      kind: "decision",
      snippet: "FULL_SNIPPET_DECISION_1",
      status: "active",
    };
    const finding = {
      id: "rec_find_1",
      title: "WAL check passed",
      kind: "finding",
      snippet: "FULL_SNIPPET_FINDING_1",
      status: "active",
    };
    const proposal = {
      id: "rec_prop_1",
      title: "Enable read replicas",
      kind: "proposal",
      snippet: "FULL_SNIPPET_PROPOSAL_1",
      status: "active",
    };
    const thing = {
      id: "rec_thing_1",
      title: "Primary SQLite file",
      kind: "thing",
      snippet: "FULL_SNIPPET_THING_1",
      status: "active",
    };
    const uniqueVerdict = {
      id: "rec_verd_only",
      title: "Replica plan deferred",
      kind: "verdict",
      snippet: "FULL_SNIPPET_VERDICT_ONLY",
    };
    const uniqueClaim = {
      id: "rec_claim_only",
      title: "Peak QPS stays below 200",
      kind: "claim",
      snippet: "FULL_SNIPPET_CLAIM_ONLY",
    };

    const diffExtraA = { id: "rec_diff_extra", title: "Extra", kind: "finding", snippet: "same" };
    const diffExtraB = {
      id: "rec_diff_extra",
      title: "Extra",
      kind: "finding",
      snippet: "same",
      extra: 1,
    };
    const diffUndefA = { id: "rec_diff_undef", title: "Undef", kind: "finding", snippet: "same" };
    const diffUndefB = {
      id: "rec_diff_undef",
      title: "Undef",
      kind: "finding",
      snippet: "same",
      extra: undefined,
    };
    const diffSnipA = { id: "rec_diff_snip", title: "Snip", kind: "finding", snippet: "alpha" };
    const diffSnipB = { id: "rec_diff_snip", title: "Snip", kind: "finding", snippet: "beta" };
    class CustomRecord {
      id = "rec_diff_proto";
      title = "Proto";
      kind = "finding";
      snippet = "same";
    }
    const diffProtoA = { id: "rec_diff_proto", title: "Proto", kind: "finding", snippet: "same" };
    const diffProtoClass = new CustomRecord();
    const diffProtoNull = Object.assign(Object.create(null) as Record<string, unknown>, {
      id: "rec_diff_proto",
      title: "Proto",
      kind: "finding",
      snippet: "same",
    });

    const ruleMirrorSameId = {
      id: "rec_dec_1",
      title: "Adopt WAL mode",
      kind: "decision",
      snippet: "FULL_SNIPPET_DECISION_1",
      status: "active",
    };
    const guidance = {
      version: 1,
      status: "complete",
      digest: DIGEST_A,
      scopeLabel: "/ops",
      binding: [
        {
          id: "rec_rule_shared",
          realmPath: "/",
          title: "Binding rule stays intact",
          source: "realm",
          sourceRef: "/",
          kind: "rule",
        },
        structuredClone(ruleMirrorSameId),
      ],
      bindingCount: 2,
      methodologies: [],
      methodologyCount: 0,
    };
    const ruleSeenInLedger = {
      id: "rec_rule_shared",
      realmPath: "/",
      title: "Binding rule stays intact",
      source: "realm",
      sourceRef: "/",
      kind: "rule",
    };

    const reversedUpperLedger: Record<string, unknown> = {
      inheritedDecisionsCount: 3,
      customUnknownScalar: "keep-me",
      activeThings: { items: [thing], totalCount: 1, omittedCount: 0 },
      pendingQuestions: {
        items: [structuredClone(proposal)],
        totalCount: 4,
        omittedCount: 1,
        olderCount: 2,
        windowDays: 14,
      },
      recentProposals: {
        items: [proposal],
        totalCount: 4,
        omittedCount: 1,
        olderCount: 2,
        windowDays: 14,
      },
      recentFindings: {
        items: [finding, diffExtraA, diffUndefA, diffSnipA, diffProtoA, ruleSeenInLedger],
        totalCount: 10,
        omittedCount: 4,
      },
      activeDecisions: { items: [decision], totalCount: 1, omittedCount: 0 },
    };

    const input = {
      refType: "realm" as const,
      ref: "/ops",
      activePeers: [{ actorId: "peer-1", focus: "/ops" }],
      resolvedFrom: "/legacy-ops",
      resolvedAs: "realm",
      extraTopLevel: { preserved: true },
      applicableGuidance: guidance,
      brief: {
        realm: { id: "realm_ops", path: "/ops" },
        // Deliberately placed BEFORE upperLedger in input order.
        recentConclusions: {
          items: [
            structuredClone(decision),
            structuredClone(finding),
            structuredClone(proposal),
            structuredClone(thing),
            uniqueVerdict,
            uniqueClaim,
            diffExtraB,
            diffUndefB,
            diffSnipB,
            diffProtoClass,
            diffProtoNull,
          ],
          totalCount: 20,
          omittedCount: 10,
        },
        middleMind: {
          rules: {
            items: [structuredClone(ruleSeenInLedger), structuredClone(ruleMirrorSameId)],
            totalCount: 2,
          },
        },
        realmRules: [structuredClone(ruleSeenInLedger)],
        scopedObjectRules: [structuredClone(ruleMirrorSameId)],
        upperLedger: reversedUpperLedger,
        applicableGuidance: structuredClone(guidance),
      },
    };

    const deduped = deduplicateMcpShowResult(input) as typeof input & {
      brief: Record<string, unknown>;
    };

    const briefKeys = Object.keys(deduped.brief);
    expect(briefKeys.indexOf("upperLedger")).toBeLessThan(
      briefKeys.indexOf("recentConclusions"),
    );

    const upper = deduped.brief.upperLedger as Record<string, unknown>;
    const upperKeys = Object.keys(upper);
    expect(upperKeys.slice(0, REALM_UPPER_LEDGER_SECTION_ORDER.length)).toEqual([
      ...REALM_UPPER_LEDGER_SECTION_ORDER,
    ]);
    expect(upper.inheritedDecisionsCount).toBe(3);
    expect(upper.customUnknownScalar).toBe("keep-me");

    const pendingQuestions = upper.pendingQuestions as {
      items: unknown[];
      totalCount: number;
      omittedCount: number;
      olderCount: number;
      windowDays: number;
    };
    expect(pendingQuestions.totalCount).toBe(4);
    expect(pendingQuestions.omittedCount).toBe(1);
    expect(pendingQuestions.olderCount).toBe(2);
    expect(pendingQuestions.windowDays).toBe(14);
    expect(pendingQuestions.items).toHaveLength(1);
    expect(isStrictThreeKeyStub(pendingQuestions.items[0])).toBe(true);
    expect(pendingQuestions.items[0]).toEqual({
      id: proposal.id,
      title: proposal.title,
      kind: proposal.kind,
    });

    const recentConclusions = deduped.brief.recentConclusions as {
      items: unknown[];
      totalCount: number;
      omittedCount: number;
    };
    expect(recentConclusions.totalCount).toBe(20);
    expect(recentConclusions.omittedCount).toBe(10);

    for (const [idx, orig] of [decision, finding, proposal, thing].entries()) {
      const item = recentConclusions.items[idx];
      expect(isStrictThreeKeyStub(item)).toBe(true);
      expect(Object.keys(item as object)).toEqual(["id", "title", "kind"]);
      expect(item).toEqual({ id: orig.id, title: orig.title, kind: orig.kind });
    }
    expect(recentConclusions.items[4]).toEqual(uniqueVerdict);
    expect(recentConclusions.items[5]).toEqual(uniqueClaim);
    expect(recentConclusions.items[6]).toBe(diffExtraB);
    expect(recentConclusions.items[7]).toBe(diffUndefB);
    expect(hasOwn(recentConclusions.items[7] as object, "extra")).toBe(true);
    expect(recentConclusions.items[8]).toBe(diffSnipB);
    expect(recentConclusions.items[9]).toBe(diffProtoClass);
    expect(recentConclusions.items[10]).toBe(diffProtoNull);

    const serialized = JSON.stringify(deduped);
    expect(serialized.indexOf('"upperLedger"')).toBeLessThan(
      serialized.indexOf('"recentConclusions"'),
    );
    for (const orig of [decision, finding, proposal, thing]) {
      const fullIdx = serialized.indexOf(orig.snippet);
      const stubStr = JSON.stringify({ id: orig.id, title: orig.title, kind: orig.kind });
      const stubIdx = serialized.indexOf(stubStr);
      expect(fullIdx).toBeGreaterThan(-1);
      expect(stubIdx).toBeGreaterThan(fullIdx);
    }

    const middleRules = (
      deduped.brief.middleMind as { rules: { items: unknown[] } }
    ).rules.items;
    expect(middleRules).toEqual(input.brief.middleMind.rules.items);
    expect(deduped.brief.realmRules).toEqual(input.brief.realmRules);
    expect(deduped.brief.scopedObjectRules).toEqual(input.brief.scopedObjectRules);
    expect(deduped.applicableGuidance.binding).toEqual(guidance.binding);
    expect(hasOwn(deduped.brief, "applicableGuidance")).toBe(false);

    expect(deduped.activePeers).toEqual(input.activePeers);
    expect(deduped.resolvedFrom).toBe("/legacy-ops");
    expect(deduped.resolvedAs).toBe("realm");
    expect(deduped.extraTopLevel).toEqual({ preserved: true });
  });

  it("2. Deduplicates object card canonical sections, never touches recentEntries/rules/methodologies/alerts, and clusters canonical keys in order", () => {
    const decision = {
      id: "rec_obj_dec",
      title: "Pin API timeout",
      kind: "decision",
      snippet: "OBJ_DEC_FULL",
    };
    const proposal = {
      id: "rec_obj_prop",
      title: "Add circuit breaker",
      kind: "proposal",
      snippet: "OBJ_PROP_FULL",
    };
    const richLsEntry = {
      id: "rec_obj_dec",
      title: "Pin API timeout",
      kind: "decision",
      refs: ["rec_prev"],
      objectRefs: ["service:api"],
      confirmedByHuman: true,
      supersedesIds: ["rec_old"],
      supersededById: null,
      inactive: false,
      originSessionHash: "osh_abc123",
      behaviorClass: "conclusion",
      sourceType: "record",
      sourceRef: "pr#42",
    };
    const identicalToProposal = structuredClone(proposal);
    const onlyInRecentEntries = {
      id: "rec_obj_find",
      title: "Latency dipped after tuning",
      kind: "finding",
      snippet: "OBJ_FIND_FULL",
    };
    const sameFindingInCanonical = structuredClone(onlyInRecentEntries);

    const card: Record<string, unknown> = {
      object: { id: "obj_api", kind: "service", name: "api" },
      // Placed BEFORE canonical sections to prove recentEntries is NEVER added to `seen`.
      recentEntries: [
        richLsEntry,
        identicalToProposal,
        onlyInRecentEntries,
        structuredClone(onlyInRecentEntries),
      ],
      pendingDecisions: { items: [structuredClone(proposal)], totalCount: 1, omittedCount: 0 },
      citedStatusAlerts: { rec_prev: { status: "superseded", currentHeadId: "rec_head" } },
      recentFindings: { items: [sameFindingInCanonical], totalCount: 1, omittedCount: 0 },
      rules: [{ id: "rec_obj_dec", title: "Pin API timeout", kind: "decision", snippet: "OBJ_DEC_FULL" }],
      activeDecisions: { items: [decision], totalCount: 1, omittedCount: 0 },
      methodologies: [{ id: "rec_obj_prop", title: "Add circuit breaker", kind: "proposal", snippet: "OBJ_PROP_FULL" }],
      recentProposals: { items: [proposal], totalCount: 1, omittedCount: 0 },
      applicableGuidance: makeGuidance("complete"),
      tailMarker: "after-all",
    };

    const input = {
      refType: "object" as const,
      ref: "service:api",
      applicableGuidance: makeGuidance("complete"),
      card,
    };

    const deduped = deduplicateMcpShowResult(input) as {
      card: Record<string, unknown>;
      applicableGuidance: ApplicableGuidance;
    };

    const cardKeys = Object.keys(deduped.card);
    const firstCanonicalIdx = cardKeys.indexOf(OBJECT_CARD_SECTION_ORDER[0]);
    expect(firstCanonicalIdx).toBe(2);
    expect(
      cardKeys.slice(firstCanonicalIdx, firstCanonicalIdx + OBJECT_CARD_SECTION_ORDER.length),
    ).toEqual([...OBJECT_CARD_SECTION_ORDER]);
    expect(cardKeys.slice(0, 2)).toEqual(["object", "recentEntries"]);
    expect(hasOwn(deduped.card, "applicableGuidance")).toBe(false);
    expect(cardKeys[cardKeys.length - 1]).toBe("tailMarker");

    const pending = deduped.card.pendingDecisions as { items: unknown[] };
    expect(isStrictThreeKeyStub(pending.items[0])).toBe(true);
    expect(pending.items[0]).toEqual({
      id: proposal.id,
      title: proposal.title,
      kind: proposal.kind,
    });

    // Because recentEntries is never added to `seen`, recentFindings retains the full entry.
    const findings = deduped.card.recentFindings as { items: unknown[] };
    expect(findings.items[0]).toEqual(sameFindingInCanonical);
    expect(isStrictThreeKeyStub(findings.items[0])).toBe(false);

    // Every item in recentEntries (rich or identical) remains untouched.
    const recentEntries = deduped.card.recentEntries as unknown[];
    expect(recentEntries).toHaveLength(4);
    expect(recentEntries[0]).toBe(richLsEntry);
    expect(recentEntries[1]).toBe(identicalToProposal);
    expect(recentEntries[2]).toBe(onlyInRecentEntries);
    expect(recentEntries[3]).toEqual(onlyInRecentEntries);
    expect(deduped.card.citedStatusAlerts).toBe(card.citedStatusAlerts);
    expect(deduped.card.rules).toBe(card.rules);
    expect(deduped.card.methodologies).toBe(card.methodologies);

    const serialized = JSON.stringify(deduped);
    expect(serialized.indexOf('"recentProposals"')).toBeLessThan(
      serialized.indexOf('"pendingDecisions"'),
    );
  });

  it("3. Handles applicableGuidance twin deduplication (equal, null, differing, missing/undefined)", () => {
    const g1 = makeGuidance("complete", { digest: DIGEST_A });
    const g2 = makeGuidance("complete", { digest: DIGEST_B });
    const gPartial = makeGuidance("partial", { digest: DIGEST_A });

    // Realm & object: equal -> dropped
    for (const [refType, container] of [
      ["realm", "brief"],
      ["object", "card"],
    ] as const) {
      const equalRes = deduplicateMcpShowResult({
        refType,
        applicableGuidance: structuredClone(g1),
        [container]: { applicableGuidance: structuredClone(g1) },
      }) as Record<string, Record<string, unknown>>;
      expect(hasOwn(equalRes[container]!, "applicableGuidance")).toBe(false);

      const nullRes = deduplicateMcpShowResult({
        refType,
        applicableGuidance: null,
        [container]: { applicableGuidance: null },
      }) as Record<string, Record<string, unknown>>;
      expect(hasOwn(nullRes[container]!, "applicableGuidance")).toBe(false);
      expect(nullRes.applicableGuidance).toBeNull();

      const diffDigest = deduplicateMcpShowResult({
        refType,
        applicableGuidance: structuredClone(g1),
        [container]: { applicableGuidance: structuredClone(g2) },
      }) as Record<string, Record<string, unknown>>;
      expect(diffDigest[container]!.applicableGuidance).toEqual(g2);

      const diffStatus = deduplicateMcpShowResult({
        refType,
        applicableGuidance: structuredClone(g1),
        [container]: { applicableGuidance: structuredClone(gPartial) },
      }) as Record<string, Record<string, unknown>>;
      expect(diffStatus[container]!.applicableGuidance).toEqual(gPartial);

      const missingTop = deduplicateMcpShowResult({
        refType,
        [container]: { applicableGuidance: structuredClone(g1) },
      }) as Record<string, Record<string, unknown>>;
      expect(missingTop[container]!.applicableGuidance).toEqual(g1);

      const undefTop = deduplicateMcpShowResult({
        refType,
        applicableGuidance: undefined,
        [container]: { applicableGuidance: structuredClone(g1) },
      }) as Record<string, Record<string, unknown>>;
      expect(undefTop[container]!.applicableGuidance).toEqual(g1);
    }
  });

  it("4. Preserves deep-frozen immutability, lossless round-trip, idempotence, cross-response isolation, special keys, malformed items, and fail-open", () => {
    const sharedProposal = {
      id: "rec_shared_prop",
      title: "Shared proposal",
      kind: "proposal",
      snippet: "SHARED_PROP_BODY",
      tags: ["ops"],
    };
    const literalThreeKey = {
      id: "rec_three_only",
      title: "Minimal item",
      kind: "finding",
    };
    const sharedGuidance = makeGuidance("complete");
    const protoItem = {
      id: "__proto__",
      title: "Proto id",
      kind: "finding",
      snippet: "PROTO_BODY",
    };
    const ctorItem = {
      id: "constructor",
      title: "Constructor id",
      kind: "finding",
      snippet: "CTOR_BODY",
    };
    const toStrItem = {
      id: "toString",
      title: "ToString id",
      kind: "finding",
      snippet: "TOSTR_BODY",
    };

    const briefWithOwnProto: Record<string, unknown> = {
      applicableGuidance: sharedGuidance,
      recentConclusions: {
        items: [
          sharedProposal,
          structuredClone(literalThreeKey),
          structuredClone(protoItem),
          structuredClone(ctorItem),
          structuredClone(toStrItem),
        ],
      },
      upperLedger: {
        recentFindings: {
          items: [literalThreeKey, protoItem, ctorItem, toStrItem],
        },
        recentProposals: { items: [sharedProposal] },
        pendingQuestions: { items: [sharedProposal] },
      },
    };
    const sectionWithOwnProto = briefWithOwnProto.recentConclusions as Record<string, unknown>;
    setOwn(briefWithOwnProto, "__proto__", { ownBriefProto: true });
    setOwn(sectionWithOwnProto, "__proto__", { ownSectionProto: true });

    const frozenRealm = deepFreeze({
      refType: "realm" as const,
      ref: "/ops",
      applicableGuidance: sharedGuidance,
      brief: briefWithOwnProto,
    });

    const onceRealm = deduplicateMcpShowResult(frozenRealm) as Record<string, unknown>;
    expect(onceRealm).not.toBe(frozenRealm);
    const outBrief = onceRealm.brief as Record<string, unknown>;
    const outRecent = outBrief.recentConclusions as { items: unknown[] };

    // Own "__proto__" stays an own enumerable property without altering prototype chain.
    expect(Object.getPrototypeOf(outBrief)).toBe(Object.prototype);
    expect(hasOwn(outBrief, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(outBrief, "__proto__")?.enumerable).toBe(true);
    expect(Object.getOwnPropertyDescriptor(outBrief, "__proto__")?.value).toEqual({
      ownBriefProto: true,
    });
    expect(Object.getPrototypeOf(outRecent)).toBe(Object.prototype);
    expect(hasOwn(outRecent, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(outRecent, "__proto__")?.value).toEqual({
      ownSectionProto: true,
    });

    // Prototype-named IDs collapse safely into plain 3-key stubs.
    for (const [idx, expectedId] of [
      [2, "__proto__"],
      [3, "constructor"],
      [4, "toString"],
    ] as const) {
      const stub = outRecent.items[idx] as Record<string, unknown>;
      expect(isStrictThreeKeyStub(stub)).toBe(true);
      expect(Object.getPrototypeOf(stub)).toBe(Object.prototype);
      expect(stub.id).toBe(expectedId);
    }

    // Original frozen shared references are untouched.
    expect(Object.isFrozen(sharedProposal)).toBe(true);
    expect(frozenRealm.brief.applicableGuidance).toBe(sharedGuidance);

    // Lossless round-trip (realm).
    expect(isDeepStrictEqual(expandDedupedShowResult(onceRealm), frozenRealm)).toBe(true);

    // Idempotence (realm).
    expect(isDeepStrictEqual(deduplicateMcpShowResult(onceRealm), onceRealm)).toBe(true);

    // Object round-trip & idempotence (including literal 3-key item).
    const frozenObj = deepFreeze({
      refType: "object" as const,
      ref: "service:api",
      applicableGuidance: sharedGuidance,
      card: {
        applicableGuidance: sharedGuidance,
        recentFindings: { items: [literalThreeKey, structuredClone(literalThreeKey)] },
        recentProposals: { items: [sharedProposal] },
        pendingDecisions: { items: [sharedProposal] },
        recentEntries: [{ id: "rec_shared_prop", title: "Shared proposal", kind: "proposal", refs: [] }],
      },
    });
    const onceObj = deduplicateMcpShowResult(frozenObj);
    expect(isDeepStrictEqual(expandDedupedShowResult(onceObj), frozenObj)).toBe(true);
    expect(isDeepStrictEqual(deduplicateMcpShowResult(onceObj), onceObj)).toBe(true);

    // Cross-response isolation.
    const respA = deduplicateMcpShowResult({
      refType: "realm",
      brief: {
        upperLedger: {
          recentFindings: {
            items: [{ id: "rec_shared", title: "Shared", kind: "finding", snippet: "BODY" }],
          },
        },
      },
    });
    const respB = deduplicateMcpShowResult({
      refType: "realm",
      brief: {
        upperLedger: {
          recentFindings: {
            items: [{ id: "rec_shared", title: "Shared", kind: "finding", snippet: "BODY" }],
          },
        },
      },
    }) as { brief: { upperLedger: { recentFindings: { items: unknown[] } } } };
    expect(respA).toBeDefined();
    expect(respB.brief.upperLedger.recentFindings.items[0]).toEqual({
      id: "rec_shared",
      title: "Shared",
      kind: "finding",
      snippet: "BODY",
    });

    // Malformed items & primitives inside `items` stay untouched.
    const malformedItems: unknown[] = [
      { title: "no-id", kind: "finding", extra: 1 },
      { title: "no-id", kind: "finding", extra: 1 },
      { id: 123, title: "num-id", kind: "finding", extra: 1 },
      { id: 123, title: "num-id", kind: "finding", extra: 1 },
      { id: "", title: "empty-id", kind: "finding", extra: 1 },
      { id: "", title: "empty-id", kind: "finding", extra: 1 },
      { id: "rec_bad_t", title: 99, kind: "finding", extra: 1 },
      { id: "rec_bad_t", title: 99, kind: "finding", extra: 1 },
      { id: "rec_bad_k", title: "bad-kind", kind: null, extra: 1 },
      { id: "rec_bad_k", title: "bad-kind", kind: null, extra: 1 },
      null,
      null,
      "raw-string",
      42,
      true,
      ["nested"],
    ];
    const malformedRes = deduplicateMcpShowResult({
      refType: "realm",
      brief: {
        upperLedger: { recentFindings: { items: malformedItems } },
        recentConclusions: { items: [...malformedItems] },
      },
    }) as {
      brief: {
        upperLedger: { recentFindings: { items: unknown[] } };
        recentConclusions: { items: unknown[] };
      };
    };
    expect(malformedRes.brief.upperLedger.recentFindings.items).toEqual(malformedItems);
    expect(malformedRes.brief.recentConclusions.items).toEqual(malformedItems);

    // Fail-open cases return exact original reference.
    const entryInput = { refType: "entry", ref: "rec_1", record: { id: "rec_1" } };
    const fileInput = { refType: "file", ref: "file:/ops/a.md", content: "hi" };
    const attInput = { refType: "attachment", ref: "att_1", attachment: { id: "att_1" } };
    const inheritedRefType = Object.create({
      refType: "realm",
      brief: { upperLedger: {}, recentConclusions: { items: [] } },
    });
    const missingBrief = { refType: "realm" };
    const nullBrief = { refType: "realm", brief: null };
    const missingCard = { refType: "object" };
    const nullCard = { refType: "object", card: null };
    const throwingBrief: Record<string, unknown> = { refType: "realm" };
    Object.defineProperty(throwingBrief, "brief", {
      enumerable: true,
      get() {
        throw new Error("getter exploded");
      },
    });
    const customProtoCard = Object.assign(Object.create({ inherited: true }), {
      recentProposals: { items: [sharedProposal] },
      pendingDecisions: { items: [sharedProposal] },
    });
    const customProtoCardInput = { refType: "object", ref: "service:api", card: customProtoCard };
    const customProtoBriefInput = {
      refType: "realm",
      ref: "/ops",
      brief: Object.assign(Object.create({ inherited: true }), { upperLedger: {} }),
    };
    const customProtoEnvelope = Object.assign(Object.create({ inherited: true }), {
      refType: "realm",
      ref: "/ops",
      brief: { upperLedger: {} },
    });
    const customProtoGuidance = Object.assign(Object.create({ inherited: true }), {
      status: "complete",
    });
    const customProtoGuidanceInput = {
      refType: "realm",
      ref: "/ops",
      applicableGuidance: customProtoGuidance,
      brief: { applicableGuidance: { status: "complete" }, upperLedger: {} },
    };
    const customGuidanceOut = deduplicateMcpShowResult(customProtoGuidanceInput) as {
      brief: { applicableGuidance?: unknown };
    };
    expect(customGuidanceOut.brief.applicableGuidance).toEqual({ status: "complete" });

    // Strict 3-key items are reserved as stubs and never collapsed into seen.
    const threeKeyDistinctFirst = { id: "rec_three_only_2", title: "T", kind: "finding" };
    const threeKeyDistinctSecond = { id: "rec_three_only_2", title: "T", kind: "finding" };
    const threeKeyOut = deduplicateMcpShowResult({
      refType: "realm",
      brief: {
        upperLedger: { recentFindings: { items: [threeKeyDistinctFirst, threeKeyDistinctSecond] } },
      },
    }) as { brief: { upperLedger: { recentFindings: { items: unknown[] } } } };
    expect(threeKeyOut.brief.upperLedger.recentFindings.items[0]).toBe(threeKeyDistinctFirst);
    expect(threeKeyOut.brief.upperLedger.recentFindings.items[1]).toBe(threeKeyDistinctSecond);

    // Non-enumerable title/id/kind fails open and is never promoted into an enumerable stub field.
    const nonEnumItem: Record<string, unknown> = { id: "rec_hidden_t", kind: "finding", a: 1, b: 2 };
    Object.defineProperty(nonEnumItem, "title", { value: "SECRET_HIDDEN", enumerable: false });
    const nonEnumOut = deduplicateMcpShowResult({
      refType: "realm",
      brief: {
        upperLedger: { recentFindings: { items: [nonEnumItem] } },
        recentConclusions: { items: [nonEnumItem] },
      },
    }) as { brief: { recentConclusions: { items: unknown[] } } };
    expect(nonEnumOut.brief.recentConclusions.items[0]).toBe(nonEnumItem);
    expect(JSON.stringify(nonEnumOut)).not.toContain("SECRET_HIDDEN");

    const arrInput = [1, 2, 3];

    for (const candidate of [
      entryInput,
      fileInput,
      attInput,
      inheritedRefType,
      missingBrief,
      nullBrief,
      missingCard,
      nullCard,
      throwingBrief,
      customProtoCardInput,
      customProtoBriefInput,
      customProtoEnvelope,
      arrInput,
      null,
      undefined,
      "plain-string",
    ]) {
      expect(deduplicateMcpShowResult(candidate)).toBe(candidate);
    }
  });
});

describe("Suite 2: Live stdio MCP & HTTP /mcp Parity + REST/CLI --json Unchanged", () => {
  it(
    "matches canonical MCP metadata, dedups realm/object/path-alias on stdio & HTTP, keeps entry verbatim, and leaves REST/CLI --json un-deduped",
    async () => {
      const homeDir = makeTempDir("meru-v099-parity-");
      const human = { id: "alice", kind: "human" as const };
      const agent = { id: "mcp-agent", kind: "agent" as const };

      const seed = await createMindEngine({ homeDir, enableVector: false });
      openEngines.push(seed);
      const { org, rootRealm } = seed.ledger.createOrg({
        name: "V099ParityOrg",
        policy: "tree",
      });
      const opsRealm = seed.ledger.createRealm({
        orgId: org.id,
        parentId: rootRealm.id,
        slug: "ops",
        name: "Operations",
        actor: human,
      });
      const apiObj = seed.objects.createObject({
        actor: human,
        viewerRealmId: opsRealm.id,
        targetRealmRef: "/ops",
        kind: "service",
        name: "api",
      });
      seed.objects.updateObjectAliases({
        actor: human,
        viewerRealmId: opsRealm.id,
        objectId: apiObj.id,
        add: ["/old-api"],
      });

      await seed.ledger.appendRecord({
        actor: human,
        viewerRealmId: rootRealm.id,
        targetRealmId: rootRealm.id,
        kind: "rule",
        title: "Always verify rollback path before deploy",
        payload: { body: "Every production change needs a documented rollback." },
      });
      const decisionRec = await seed.ledger.appendRecord({
        actor: human,
        viewerRealmId: opsRealm.id,
        targetRealmId: opsRealm.id,
        kind: "decision",
        appliesWhen: "When this policy applies",
        title: "Use strict 15s upstream timeout",
        payload: { body: "Bounded latency across gateway retries." },
        objectIds: [apiObj.id],
      });
      const findingRec = await seed.ledger.appendRecord({
        actor: agent,
        viewerRealmId: opsRealm.id,
        targetRealmId: opsRealm.id,
        kind: "finding",
        title: "Load test showed p99 at 120ms",
        payload: { body: "Measured with 500 concurrent clients." },
        objectIds: [apiObj.id],
        refs: [decisionRec.id],
      });
      const proposalRec = await seed.ledger.appendRecord({
        actor: agent,
        viewerRealmId: opsRealm.id,
        targetRealmId: opsRealm.id,
        kind: "proposal",
        title: "Roll out canary ring in eu-west",
        payload: { body: "Proposed 5% canary slice for 24 hours." },
        objectIds: [apiObj.id],
      });
      const thingRec = await seed.ledger.appendRecord({
        actor: agent,
        viewerRealmId: opsRealm.id,
        targetRealmId: opsRealm.id,
        kind: "thing",
        title: "Primary API load balancer",
        payload: { body: "Tracks active health-check pool." },
      });
      await seed.ledger.appendRecord({
        actor: agent,
        viewerRealmId: opsRealm.id,
        targetRealmId: opsRealm.id,
        kind: "verdict",
        title: "Canary rollout awaits latency sign-off",
        payload: { body: "Holding promotion pending review." },
      });
      await seed.ledger.appendRecord({
        actor: agent,
        viewerRealmId: opsRealm.id,
        targetRealmId: opsRealm.id,
        kind: "claim",
        title: "Retry budget covers two transient drops",
        payload: { body: "Based on synthetic chaos run." },
      });

      const agentTok = createAuthToken({
        db: seed.db,
        orgId: org.id,
        actorId: agent.id,
        actorKind: "agent",
        boundRealmId: opsRealm.id,
        writeScope: "self",
        createdBy: human.id,
        label: "v099-parity-agent",
      });

      const engineOps = JSON.parse(
        JSON.stringify(
          await seed.sea.show({
            actor: agent,
            viewerRealmId: opsRealm.id,
            ref: "/ops",
          }),
        ),
      ) as Record<string, unknown>;
      const engineApi = JSON.parse(
        JSON.stringify(
          await seed.sea.show({
            actor: agent,
            viewerRealmId: opsRealm.id,
            ref: "service:api",
          }),
        ),
      ) as Record<string, unknown>;
      const engineAlias = JSON.parse(
        JSON.stringify(
          await seed.sea.show({
            actor: agent,
            viewerRealmId: opsRealm.id,
            ref: "/old-api",
          }),
        ),
      ) as Record<string, unknown>;
      const engineEntry = JSON.parse(
        JSON.stringify(
          await seed.sea.show({
            actor: agent,
            viewerRealmId: opsRealm.id,
            ref: decisionRec.id,
          }),
        ),
      ) as Record<string, unknown>;
      await seed.close();
      openEngines.pop();

      const cliEnv = cleanCliEnv({
        MERU_MIND_HOME: homeDir,
        MERU_MIND_ORG_ID: org.id,
        MERU_MIND_VIEWER_REALM_ID: opsRealm.id,
      });
      const runCliShow = async (env: NodeJS.ProcessEnv, ref: string) => {
        const run = await runAsync(
          process.execPath,
          [CLI_PATH, "show", ref, "--json"],
          { env, timeoutMs: 15_000 },
        );
        expect(run.status, `cli show ${ref}: ${run.stderr}`).toBe(0);
        return JSON.parse(run.stdout) as Record<string, unknown>;
      };
      // Capture local CLI --json BEFORE starting the HTTP server (serve holds an exclusive store lock).
      const cliOps = await runCliShow(cliEnv, "/ops");
      const cliApi = await runCliShow(cliEnv, "service:api");
      const cliEntry = await runCliShow(cliEnv, decisionRec.id);

      const callMcpShow = async (client: Client, ref: string) => {
        const rawText = extractMcpText(
          (await client.callTool({ name: "mind_show", arguments: { ref } })) as {
            content?: Array<{ type: string; text?: string }>;
            isError?: boolean;
          },
        );
        return { rawText, parsed: JSON.parse(rawText) as Record<string, unknown> };
      };

      // Capture stdio MCP responses before starting the HTTP server.
      const stdioMcp = await createMindMcpServer({
        homeDir,
        orgId: org.id,
        viewerRealmId: opsRealm.id,
        actorId: agent.id,
      });
      const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
      await stdioMcp.server.connect(sTransport);
      const stdioClient = new Client({ name: "v099-parity-stdio", version: "1.0.0" });
      await stdioClient.connect(cTransport);
      type McpShowPayload = { rawText: string; parsed: Record<string, unknown> };
      let stdioTools: Awaited<ReturnType<Client["listTools"]>>;
      let stdioResults: {
        ops: McpShowPayload;
        api: McpShowPayload;
        alias: McpShowPayload;
        entry: McpShowPayload;
      };
      try {
        stdioTools = await stdioClient.listTools();
        stdioResults = {
          ops: await callMcpShow(stdioClient, "/ops"),
          api: await callMcpShow(stdioClient, "service:api"),
          alias: await callMcpShow(stdioClient, "/old-api"),
          entry: await callMcpShow(stdioClient, decisionRec.id),
        };
      } finally {
        await stdioClient.close().catch(() => {});
        await stdioMcp.server.close().catch(() => {});
        await stdioMcp.engine.close();
      }

      const srv = await startMindServer({
        homeDir,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
      });
      openServers.push(srv);
      const httpClient = new Client({ name: "v099-parity-http", version: "1.0.0" });
      const httpTransport = new StreamableHTTPClientTransport(
        new URL(`${srv.url}/mcp`),
        { requestInit: { headers: { Authorization: `Bearer ${agentTok.token}` } } },
      );
      await httpClient.connect(httpTransport);
      openClosers.push(() => httpClient.close());

      // Shared MCP metadata parity.
      const httpTools = await httpClient.listTools();
      expect(httpTools.tools).toEqual(stdioTools.tools);
      for (const [toolName, expectedDesc] of Object.entries(MCP_TOOL_DESCRIPTIONS)) {
        const tool = stdioTools.tools.find((t) => t.name === toolName);
        expect(tool?.description, `Mismatch for ${toolName}`).toBe(expectedDesc);
      }
      const mindWrite = stdioTools.tools.find((t) => t.name === "mind_write");
      const kindDesc = (
        mindWrite?.inputSchema as { properties?: { kind?: { description?: string } } }
      )?.properties?.kind?.description;
      expect(kindDesc).toBe(MIND_WRITE_KIND_DESCRIPTION);

      const httpResults = {
        ops: await callMcpShow(httpClient, "/ops"),
        api: await callMcpShow(httpClient, "service:api"),
        alias: await callMcpShow(httpClient, "/old-api"),
        entry: await callMcpShow(httpClient, decisionRec.id),
      };

      // REST /v1/show & remote CLI --json baselines.
      const fetchRest = async (ref: string) => {
        const res = await fetch(
          `${srv.url}/v1/show?ref=${encodeURIComponent(ref)}`,
          { headers: { Authorization: `Bearer ${agentTok.token}` } },
        );
        expect(res.status).toBe(200);
        return (await res.json()) as Record<string, unknown>;
      };
      const restOps = await fetchRest("/ops");
      const restApi = await fetchRest("service:api");
      const restEntry = await fetchRest(decisionRec.id);

      const remoteCliEnv = cleanCliEnv({
        MERU_MIND_URL: srv.url,
        MERU_MIND_TOKEN: agentTok.token,
      });
      const remoteCliOps = await runCliShow(remoteCliEnv, "/ops");
      const remoteCliApi = await runCliShow(remoteCliEnv, "service:api");

      // REST, local CLI & remote CLI --json remain UN-DEDUPED.
      for (const unDedupedOps of [restOps, cliOps, remoteCliOps]) {
        const brief = unDedupedOps.brief as Record<string, unknown>;
        expect(unDedupedOps.applicableGuidance).toBeDefined();
        expect(brief.applicableGuidance).toEqual(unDedupedOps.applicableGuidance);
        const recent = (brief.recentConclusions as { items: Array<Record<string, unknown>> }).items;
        const decItem = recent.find((i) => i.id === decisionRec.id);
        expect(decItem).toBeDefined();
        expect(isStrictThreeKeyStub(decItem)).toBe(false);
      }
      for (const unDedupedApi of [restApi, cliApi, remoteCliApi]) {
        const card = unDedupedApi.card as Record<string, unknown>;
        expect(unDedupedApi.applicableGuidance).toBeDefined();
        expect(card.applicableGuidance).toEqual(unDedupedApi.applicableGuidance);
        const pending = (card.pendingDecisions as { items: Array<Record<string, unknown>> }).items;
        const propItem = pending.find((i) => i.id === proposalRec.id);
        expect(propItem).toBeDefined();
        expect(isStrictThreeKeyStub(propItem)).toBe(false);
      }

      // Direct stdio === HTTP /mcp deduped parity (ignoring ephemeral activePeers/generatedAt).
      for (const key of ["ops", "api", "alias", "entry"] as const) {
        expect(
          stripEphemeralShowFields(stdioResults[key].parsed),
          `stdio === http (${key})`,
        ).toEqual(stripEphemeralShowFields(httpResults[key].parsed));
      }

      // Both stdio & HTTP /mcp on /ops.
      for (const [label, results] of [
        ["stdio", stdioResults],
        ["http", httpResults],
      ] as const) {
        const ops = results.ops;
        expect(ops.rawText.indexOf('"upperLedger"'), label).toBeGreaterThan(-1);
        expect(ops.rawText.indexOf('"upperLedger"'), label).toBeLessThan(
          ops.rawText.indexOf('"recentConclusions"'),
        );
        const brief = ops.parsed.brief as Record<string, unknown>;
        expect(ops.parsed.applicableGuidance, label).toBeDefined();
        expect(hasOwn(brief, "applicableGuidance"), label).toBe(false);

        const upper = brief.upperLedger as Record<string, { items: Array<Record<string, unknown>> }>;
        const pendingQ = upper.pendingQuestions?.items ?? [];
        const propInPending = pendingQ.find((i) => i.id === proposalRec.id);
        expect(propInPending, label).toBeDefined();
        expect(isStrictThreeKeyStub(propInPending), label).toBe(true);
        expect(propInPending).toEqual({
          id: proposalRec.id,
          title: proposalRec.title,
          kind: "proposal",
        });

        const recent = (brief.recentConclusions as { items: Array<Record<string, unknown>> }).items;
        const upperIds = new Set<string>();
        for (const key of ["activeDecisions", "recentFindings", "recentProposals", "activeThings"]) {
          for (const item of upper[key]?.items ?? []) {
            if (typeof item.id === "string") upperIds.add(item.id);
          }
        }
        expect(upperIds.has(decisionRec.id), label).toBe(true);
        expect(upperIds.has(findingRec.id), label).toBe(true);
        expect(upperIds.has(proposalRec.id), label).toBe(true);
        expect(upperIds.has(thingRec.id), label).toBe(true);
        let collapsedRecentCount = 0;
        for (const item of recent) {
          if (typeof item.id === "string" && upperIds.has(item.id)) {
            expect(isStrictThreeKeyStub(item), `${label}: ${item.id}`).toBe(true);
            collapsedRecentCount += 1;
          }
        }
        expect(collapsedRecentCount, label).toBeGreaterThanOrEqual(3);

        const expandedOps = stripEphemeralShowFields(expandDedupedShowResult(ops.parsed));
        expect(expandedOps, `${label} vs engine`).toEqual(stripEphemeralShowFields(engineOps));
        expect(expandedOps, `${label} vs rest`).toEqual(stripEphemeralShowFields(restOps));

        // Object card & /old-api path alias.
        for (const [objRef, objRes, expectedBaseline, expectAlias] of [
          ["service:api", results.api, engineApi, false],
          ["/old-api", results.alias, engineAlias, true],
        ] as const) {
          expect(objRes.parsed.refType, `${label} ${objRef}`).toBe("object");
          if (expectAlias) {
            expect(objRes.parsed.resolvedFrom, `${label} ${objRef}`).toBe("/old-api");
          }
          expect(objRes.parsed.applicableGuidance, `${label} ${objRef}`).toBeDefined();
          const card = objRes.parsed.card as Record<string, unknown>;
          expect(hasOwn(card, "applicableGuidance"), `${label} ${objRef}`).toBe(false);

          const pendingDec = (
            card.pendingDecisions as { items: Array<Record<string, unknown>> }
          ).items;
          const propStub = pendingDec.find((i) => i.id === proposalRec.id);
          expect(propStub, `${label} ${objRef}`).toBeDefined();
          expect(isStrictThreeKeyStub(propStub), `${label} ${objRef}`).toBe(true);
          expect(propStub).toEqual({
            id: proposalRec.id,
            title: proposalRec.title,
            kind: "proposal",
          });

          const recentEntries = card.recentEntries as Array<Record<string, unknown>>;
          expect(recentEntries.length, `${label} ${objRef}`).toBeGreaterThanOrEqual(3);
          const findEntry = recentEntries.find((e) => e.id === findingRec.id);
          expect(findEntry, `${label} ${objRef}`).toBeDefined();
          expect(isStrictThreeKeyStub(findEntry), `${label} ${objRef}`).toBe(false);
          expect(findEntry!.refs).toEqual([decisionRec.id]);
          expect(hasOwn(findEntry!, "confirmedByHuman")).toBe(true);
          expect(findEntry!.confirmedByHuman).toBe(false);
          expect(findEntry!.behaviorClass).toBe("conclusion");
          expect(findEntry!.sourceType).toBe("record");

          const decEntry = recentEntries.find((e) => e.id === decisionRec.id);
          expect(decEntry?.confirmedByHuman).toBe(true);

          const expandedObj = stripEphemeralShowFields(expandDedupedShowResult(objRes.parsed));
          expect(expandedObj, `${label} ${objRef} vs engine`).toEqual(
            stripEphemeralShowFields(expectedBaseline),
          );
          if (!expectAlias) {
            expect(expandedObj, `${label} ${objRef} vs rest`).toEqual(
              stripEphemeralShowFields(restApi),
            );
          }
        }

        // Entry ref returned verbatim.
        const entryRes = results.entry;
        expect(entryRes.parsed.refType, label).toBe("entry");
        expect(entryRes.parsed, `${label} entry vs engine`).toEqual(engineEntry);
        expect(entryRes.parsed, `${label} entry vs rest`).toEqual(restEntry);
        expect(entryRes.parsed, `${label} entry vs cli`).toEqual(cliEntry);
      }
    },
    30_000,
  );
});

describe("Suite 3: CLI Markdown write Dedup (formatWriteMarkdown + Local & Remote CLI)", () => {
  it("1. Covers all 5 ApplicableGuidance states plus undefined/null in formatWriteMarkdown and formatApplicableGuidanceFooter", () => {
    const boundRules = [{ id: "rec_rule_1", title: "Verify receipt before cutover" }];
    const relatedActive = [{ id: "rec_rel_1", title: "Prior latency note" }];
    const suggestedObjects = [{ ref: "service:api", matchedBy: "name", linkCommand: "meru-mind ..." }];

    const completeNonEmpty = makeGuidance("complete");
    const completeEmpty = makeGuidance("complete", {
      digest: DIGEST_B,
      binding: [],
      bindingCount: 0,
      methodologies: [],
      methodologyCount: 0,
    });
    const partial = makeGuidance("partial");
    const unavailable = makeGuidance("unavailable");
    const withheld = makeGuidance("withheld");

    // 5 states with present applicableGuidance: omit boundRules & applicableGuidance, preserve extras.
    for (const [label, guidance] of [
      ["complete non-empty", completeNonEmpty],
      ["complete empty", completeEmpty],
      ["partial", partial],
      ["unavailable", unavailable],
      ["withheld", withheld],
    ] as const) {
      const frozenData = deepFreeze({
        id: "rec_1",
        title: "Check done",
        kind: "finding",
        boundRules,
        applicableGuidance: guidance,
        guidanceDigest: guidance.digest,
        relatedActive,
        suggestedObjects,
      });
      const md = formatWriteMarkdown("Written [finding]", frozenData, guidance);
      const { raw, parsed } = extractFencedJsonBlock(md);
      expect(raw, label).not.toContain('"boundRules"');
      expect(raw, label).not.toContain('"applicableGuidance"');
      expect(hasOwn(parsed, "boundRules"), label).toBe(false);
      expect(hasOwn(parsed, "applicableGuidance"), label).toBe(false);
      expect(parsed.guidanceDigest, label).toBe(guidance.digest);
      expect(parsed.relatedActive, label).toEqual(relatedActive);
      expect(parsed.suggestedObjects, label).toEqual(suggestedObjects);
      expect(frozenData.boundRules).toBe(boundRules);
    }

    // Backfill guidanceDigest when missing or undefined; keep explicit null.
    const missingDigest = extractFencedJsonBlock(
      formatWriteMarkdown("W", deepFreeze({ id: "rec_2", boundRules }), completeNonEmpty),
    ).parsed;
    expect(missingDigest.guidanceDigest).toBe(DIGEST_A);
    expect(hasOwn(missingDigest, "boundRules")).toBe(false);

    const undefDigest = extractFencedJsonBlock(
      formatWriteMarkdown(
        "W",
        deepFreeze({ id: "rec_3", guidanceDigest: undefined, boundRules }),
        completeEmpty,
      ),
    ).parsed;
    expect(undefDigest.guidanceDigest).toBe(DIGEST_B);

    const explicitNullDigest = extractFencedJsonBlock(
      formatWriteMarkdown(
        "W",
        deepFreeze({ id: "rec_4", guidanceDigest: null, boundRules }),
        completeNonEmpty,
      ),
    ).parsed;
    expect(explicitNullDigest.guidanceDigest).toBeNull();

    // Unavailable/withheld with null digest does not fabricate a string digest when missing.
    const unavailMissing = extractFencedJsonBlock(
      formatWriteMarkdown("W", deepFreeze({ id: "rec_5", boundRules }), unavailable),
    ).parsed;
    expect(hasOwn(unavailMissing, "guidanceDigest")).toBe(false);
    expect(hasOwn(unavailMissing, "boundRules")).toBe(false);

    // Absent applicableGuidance (undefined / null) and custom-prototype class instances preserve boundRules untouched.
    class CustomGuidance {
      status = "complete";
      digest = "g1:custom";
    }
    for (const ignored of [
      undefined,
      null,
      new CustomGuidance() as unknown as ApplicableGuidance,
      Object.assign(Object.create({ inherited: true }), { status: "complete" }) as unknown as ApplicableGuidance,
    ]) {
      const md = formatWriteMarkdown(
        "W",
        deepFreeze({ id: "rec_6", boundRules, relatedActive }),
        ignored,
      );
      const { parsed } = extractFencedJsonBlock(md);
      expect(parsed.boundRules).toEqual(boundRules);
      expect(parsed.relatedActive).toEqual(relatedActive);
    }

    // formatApplicableGuidanceFooter across all 5 states.
    const footerNonEmpty = formatApplicableGuidanceFooter(completeNonEmpty);
    expect(footerNonEmpty).not.toBeNull();
    expect(footerNonEmpty).toContain("> 规矩");
    expect(countOccurrences(footerNonEmpty!, "Verify receipt before cutover")).toBe(1);

    expect(formatApplicableGuidanceFooter(completeEmpty)).toBeNull();

    const footerPartial = formatApplicableGuidanceFooter(partial);
    expect(footerPartial).not.toBeNull();
    expect(footerPartial).toContain("[partial]");
    expect(footerPartial).toContain("/sec");
    expect(footerPartial).toContain("meru-mind show /sec");

    const footerUnavailable = formatApplicableGuidanceFooter(unavailable);
    expect(footerUnavailable).not.toBeNull();
    expect(footerUnavailable).toContain("status=unavailable");
    expect(footerUnavailable).toContain("meru-mind show /ops");

    const footerWithheld = formatApplicableGuidanceFooter(withheld);
    expect(footerWithheld).not.toBeNull();
    expect(footerWithheld).toContain("status=withheld");
  });

  it(
    "2. Local & remote CLI write suppress duplicate boundRules/applicableGuidance in markdown, preserve them in --json, and print updated write --help examples",
    async () => {
      const ruleTitle = "UNIQUE_RULE_ZEBRA_9941_AUDIT_GATE";
      const homeDir = makeTempDir("meru-v099-write-cli-");
      const human = { id: "alice", kind: "human" as const };

      const seed = await createMindEngine({ homeDir, enableVector: false });
      openEngines.push(seed);
      const { org, rootRealm } = seed.ledger.createOrg({
        name: "V099WriteOrg",
        policy: "tree",
      });
      const opsRealm = seed.ledger.createRealm({
        orgId: org.id,
        parentId: rootRealm.id,
        slug: "ops",
        name: "Operations",
        actor: human,
      });
      await seed.ledger.appendRecord({
        actor: human,
        viewerRealmId: opsRealm.id,
        targetRealmId: opsRealm.id,
        kind: "rule",
        title: ruleTitle,
        payload: { body: "Must leave an audit receipt after every change." },
      });
      const agentTok = createAuthToken({
        db: seed.db,
        orgId: org.id,
        actorId: "cli-agent",
        actorKind: "agent",
        boundRealmId: opsRealm.id,
        writeScope: "self",
        createdBy: human.id,
        label: "v099-write-agent",
      });
      await seed.close();
      openEngines.pop();

      const assertMarkdownAndJson = async (
        label: string,
        env: NodeJS.ProcessEnv,
      ) => {
        const mdRun = await runAsync(
          process.execPath,
          [
            CLI_PATH,
            "write",
            "--in",
            "/ops",
            "--kind",
            "finding",
            "--title",
            `Disk check ok (${label} md)`,
            "--body",
            "Verified free space on primary disk.",
            "--idempotency-key",
            `idem-${label}-md`,
          ],
          { env, timeoutMs: 15_000 },
        );
        expect(mdRun.status, `${label} md stderr: ${mdRun.stderr}`).toBe(0);
        const { raw, parsed } = extractFencedJsonBlock(mdRun.stdout);
        expect(raw, `${label} md json`).not.toContain('"boundRules"');
        expect(raw, `${label} md json`).not.toContain('"applicableGuidance"');
        expect(typeof parsed.guidanceDigest, `${label} md digest`).toBe("string");
        expect(mdRun.stdout, `${label} md footer`).toContain("> 规矩");
        expect(countOccurrences(mdRun.stdout, ruleTitle), `${label} md rule once`).toBe(1);
        const footerStart = mdRun.stdout.indexOf("> 规矩");
        expect(mdRun.stdout.indexOf(ruleTitle), `${label} rule in footer`).toBeGreaterThan(
          footerStart,
        );

        const jsonRun = await runAsync(
          process.execPath,
          [
            CLI_PATH,
            "write",
            "--in",
            "/ops",
            "--kind",
            "finding",
            "--title",
            `Disk check ok (${label} json)`,
            "--body",
            "Verified free space on primary disk.",
            "--idempotency-key",
            `idem-${label}-json`,
            "--json",
          ],
          { env, timeoutMs: 15_000 },
        );
        expect(jsonRun.status, `${label} json stderr: ${jsonRun.stderr}`).toBe(0);
        const jsonOut = JSON.parse(jsonRun.stdout) as Record<string, unknown>;
        expect(Array.isArray(jsonOut.boundRules), `${label} json boundRules`).toBe(true);
        expect(jsonOut.applicableGuidance, `${label} json applicableGuidance`).toBeDefined();
        expect(typeof jsonOut.guidanceDigest, `${label} json guidanceDigest`).toBe("string");
      };

      // Local CLI.
      await assertMarkdownAndJson(
        "local",
        cleanCliEnv({
          MERU_MIND_HOME: homeDir,
          MERU_MIND_ORG_ID: org.id,
          MERU_MIND_VIEWER_REALM_ID: opsRealm.id,
        }),
      );

      // Remote HTTP CLI.
      const srv = await startMindServer({
        homeDir,
        host: "127.0.0.1",
        port: 0,
        enableVector: false,
      });
      openServers.push(srv);
      await assertMarkdownAndJson(
        "remote",
        cleanCliEnv({
          MERU_MIND_URL: srv.url,
          MERU_MIND_TOKEN: agentTok.token,
        }),
      );

      // write --help examples.
      const helpRun = spawnSync(process.execPath, [CLI_PATH, "write", "--help"], {
        encoding: "utf8",
        env: cleanCliEnv(),
      });
      expect(helpRun.status, helpRun.stderr).toBe(0);
      expect(helpRun.stdout).toContain("Adopt SQLite WAL");
      expect(helpRun.stdout).toContain("--kind decision");
      expect(helpRun.stdout).toContain("WAL enabled and verified");
      expect(helpRun.stdout).toContain("--kind finding");
      expect(helpRun.stdout).toContain("--because rec_PLAN");
      expect(helpRun.stdout).toContain("--attach");
      expect(helpRun.stdout).not.toContain("Enabled SQLite WAL.");
    },
    30_000,
  );
});

describe("Suite 4: examples/ops/backup.sh Real End-to-End Execution + Failure Paths", () => {
  async function setupBackupServer() {
    const workDir = makeTempDir("meru-v099-backup-");
    const homeDir = path.join(workDir, "home");
    const backupDir = path.join(workDir, "backups");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(backupDir, { recursive: true });

    const human = { id: "alice", kind: "human" as const };
    const seed = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(seed);
    const { org, rootRealm } = seed.ledger.createOrg({
      name: "V099BackupOrg",
      policy: "tree",
    });
    const opsRealm = seed.ledger.createRealm({
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "ops",
      name: "Operations",
      actor: human,
    });
    const entry = await seed.ledger.appendRecord({
      actor: human,
      viewerRealmId: opsRealm.id,
      targetRealmId: opsRealm.id,
      kind: "finding",
      title: "Backup sentinel entry",
      payload: { body: "Must survive online VACUUM INTO backup." },
    });
    const adminTok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: human.id,
      actorKind: "human",
      actorRole: "admin",
      boundRealmId: rootRealm.id,
      createdBy: human.id,
      label: "v099-backup-admin",
    });
    const agentTok = createAuthToken({
      db: seed.db,
      orgId: org.id,
      actorId: "bot",
      actorKind: "agent",
      boundRealmId: rootRealm.id,
      createdBy: human.id,
      label: "v099-backup-agent",
    });
    await seed.close();
    openEngines.pop();

    // Add a real attachment so active_attachment_count is non-zero.
    const attFile = path.join(workDir, "receipt.txt");
    fs.writeFileSync(attFile, "backup attachment payload\n", "utf8");
    const attachRun = await runAsync(
      process.execPath,
      [
        CLI_PATH,
        "write",
        "--in",
        "/ops",
        "--title",
        "Entry with attachment",
        "--body",
        "Verifies active attachment count in backup summary.",
        "--attach",
        attFile,
        "--attach-caption",
        "receipt text file",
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
    expect(attachRun.status, attachRun.stderr).toBe(0);

    const adminTokenFile = writeTokenFile(workDir, "admin.token", adminTok.token, 0o600);
    const agentTokenFile = writeTokenFile(workDir, "agent.token", agentTok.token, 0o600);

    const srv = await startMindServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      enableVector: false,
    });
    openServers.push(srv);

    return {
      workDir,
      homeDir,
      backupDir,
      entry,
      adminToken: adminTok.token,
      agentToken: agentTok.token,
      adminTokenFile,
      agentTokenFile,
      srv,
    };
  }

  function plantOldBackupFixtures(dir: string) {
    const oldDate = new Date("2020-01-01T00:00:00Z");
    const oldManaged = path.join(dir, "mind-auto-20200101T000000Z.sqlite");
    const manualFile = path.join(dir, "manual-2020.sqlite");
    const managedSymlink = path.join(dir, "mind-auto-20200102T000000Z.sqlite");
    fs.writeFileSync(oldManaged, "old-managed");
    fs.utimesSync(oldManaged, oldDate, oldDate);
    fs.writeFileSync(manualFile, "manual-keep");
    fs.utimesSync(manualFile, oldDate, oldDate);
    fs.symlinkSync(manualFile, managedSymlink);
    return { oldManaged, manualFile, managedSymlink };
  }

  function makePinnedDateBin(workDir: string, stamp: string): string {
    const binDir = path.join(workDir, `pinned-date-${stamp}`);
    fs.mkdirSync(binDir, { recursive: true });
    const fakeDate = path.join(binDir, "date");
    fs.writeFileSync(
      fakeDate,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(stamp)} + "\\n");\n`,
      { mode: 0o755 },
    );
    fs.chmodSync(fakeDate, 0o755);
    return binDir;
  }

  it(
    "1. Succeeds end-to-end, emits 4-surface coverage without leaking token, sets 0600, matches SHA-256, and opens read-only with written entry",
    async () => {
      const ctx = await setupBackupServer();
      const decoyToken = "decoy_env_token_must_be_unset_999";
      const res = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
        env: cleanCliEnv({
          MERU_MIND_URL: ctx.srv.url,
          MERU_MIND_HOME: ctx.homeDir,
          MERU_MIND_TOKEN_FILE: ctx.adminTokenFile,
          MERU_MIND_TOKEN: decoyToken,
          MERU_MIND_BACKUP_DIR: ctx.backupDir,
          MERU_MIND_CLI: CLI_PATH,
          NODE_BIN: process.execPath,
        }),
        timeoutMs: 25_000,
      });
      expect(res.status, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`).toBe(0);

      const combined = `${res.stdout}\n${res.stderr}`;
      expect(combined).not.toContain(ctx.adminToken);
      expect(combined).not.toContain(decoyToken);

      expect(res.stdout).toContain("backup.status: OK");
      expect(res.stdout).toContain("backup.quick_check: ok");
      expect(res.stdout).toContain("coverage.database: VERIFIED");
      expect(res.stdout).toContain("coverage.attachments: METADATA_ONLY (active_count=1)");
      expect(res.stdout).toContain("coverage.legacy_blobs: NOT_CAPTURED");
      expect(res.stdout).toContain("coverage.drive: NOT_CAPTURED");

      const kv = parseKeyValueLines(res.stdout);
      const outFile = kv["backup.file"]!;
      expect(path.dirname(outFile)).toBe(ctx.backupDir);
      expect(outFile.endsWith(".sqlite")).toBe(true);
      expect(fs.statSync(outFile).mode & 0o777).toBe(0o600);
      expect(sha256File(outFile)).toBe(kv["backup.sha256"]);

      const leftovers = fs.readdirSync(ctx.backupDir).filter((f) => f.includes(".tmp."));
      expect(leftovers).toEqual([]);

      const db = new DatabaseSync(outFile, { readOnly: true });
      try {
        const qc = db.prepare("PRAGMA quick_check;").get() as { quick_check: string };
        expect(qc.quick_check).toBe("ok");
        const row = db
          .prepare("SELECT id, title FROM records WHERE id = ?")
          .get(ctx.entry.id) as { id: string; title: string } | undefined;
        expect(row).toEqual({ id: ctx.entry.id, title: ctx.entry.title });
      } finally {
        db.close();
      }
    },
    30_000,
  );

  it(
    "2. Rotates only expired managed regular backups while preserving manual files, managed-named symlinks, and the new snapshot",
    async () => {
      const ctx = await setupBackupServer();
      const { oldManaged, manualFile, managedSymlink } = plantOldBackupFixtures(ctx.backupDir);

      const res = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
        env: cleanCliEnv({
          MERU_MIND_URL: ctx.srv.url,
          MERU_MIND_HOME: ctx.homeDir,
          MERU_MIND_TOKEN_FILE: ctx.adminTokenFile,
          MERU_MIND_BACKUP_DIR: ctx.backupDir,
          MERU_MIND_RETENTION_DAYS: "7",
          MERU_MIND_CLI: CLI_PATH,
          NODE_BIN: process.execPath,
        }),
        timeoutMs: 25_000,
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain("backup.rotated_count: 1");

      const kv = parseKeyValueLines(res.stdout);
      expect(fs.existsSync(oldManaged)).toBe(false);
      expect(fs.existsSync(manualFile)).toBe(true);
      expect(fs.lstatSync(managedSymlink).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(kv["backup.file"]!)).toBe(true);
    },
    30_000,
  );

  it(
    "3. Handles concurrent same-second runs with unique 12-hex suffixes and stages same-directory backups safely",
    async () => {
      const ctx = await setupBackupServer();
      const pinnedStamp = "20261217T120000Z";
      const pinnedBin = makePinnedDateBin(ctx.workDir, pinnedStamp);
      const pinnedPath = `${pinnedBin}${path.delimiter}${process.env.PATH ?? ""}`;
      const managedHexRe = new RegExp(`^mind-auto-${pinnedStamp}-[0-9a-f]{12}\\.sqlite$`);

      // Two concurrent runs at the exact same pinned second with cleanup=1 -> distinct files, both succeed.
      const envDistinct = cleanCliEnv({
        PATH: pinnedPath,
        MERU_MIND_URL: ctx.srv.url,
        MERU_MIND_HOME: ctx.homeDir,
        MERU_MIND_TOKEN_FILE: ctx.adminTokenFile,
        MERU_MIND_BACKUP_DIR: ctx.backupDir,
        MERU_MIND_CLEANUP_SERVER_COPY: "1",
        MERU_MIND_CLI: CLI_PATH,
        NODE_BIN: process.execPath,
      });
      const [run1, run2] = await Promise.all([
        runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], { env: envDistinct, timeoutMs: 25_000 }),
        runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], { env: envDistinct, timeoutMs: 25_000 }),
      ]);
      expect(run1.status, run1.stderr).toBe(0);
      expect(run2.status, run2.stderr).toBe(0);
      const file1 = parseKeyValueLines(run1.stdout)["backup.file"]!;
      const file2 = parseKeyValueLines(run2.stdout)["backup.file"]!;
      const name1 = path.basename(file1);
      const name2 = path.basename(file2);
      expect(name1).toMatch(managedHexRe);
      expect(name2).toMatch(managedHexRe);
      expect(name1).not.toBe(name2);
      expect(fs.existsSync(file1)).toBe(true);
      expect(fs.existsSync(file2)).toBe(true);
      expect(fs.existsSync(path.join(ctx.homeDir, "backups", name1))).toBe(false);
      expect(fs.existsSync(path.join(ctx.homeDir, "backups", name2))).toBe(false);

      // Same-directory backup stages via hidden .meru-staging-*.sqlite, cleans it up, and keeps final verified file.
      const serverBackupDir = path.join(ctx.homeDir, "backups");
      const sameDirStamp = "20261217T120001Z";
      const sameDirBin = makePinnedDateBin(ctx.workDir, sameDirStamp);
      const run3 = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
        env: cleanCliEnv({
          PATH: `${sameDirBin}${path.delimiter}${process.env.PATH ?? ""}`,
          MERU_MIND_URL: ctx.srv.url,
          MERU_MIND_HOME: ctx.homeDir,
          MERU_MIND_TOKEN_FILE: ctx.adminTokenFile,
          MERU_MIND_BACKUP_DIR: serverBackupDir,
          MERU_MIND_CLEANUP_SERVER_COPY: "1",
          MERU_MIND_CLI: CLI_PATH,
          NODE_BIN: process.execPath,
        }),
        timeoutMs: 25_000,
      });
      expect(run3.status, run3.stderr).toBe(0);
      const kv3 = parseKeyValueLines(run3.stdout);
      const file3 = kv3["backup.file"]!;
      expect(path.basename(file3)).toMatch(new RegExp(`^mind-auto-${sameDirStamp}-[0-9a-f]{12}\\.sqlite$`));
      expect(fs.existsSync(file3)).toBe(true);
      expect(sha256File(file3)).toBe(kv3["backup.sha256"]);
      expect(fs.statSync(file3).mode & 0o777).toBe(0o600);
      const stagingLeft = fs.readdirSync(serverBackupDir).filter((f) => f.startsWith(".meru-staging-"));
      expect(stagingLeft).toEqual([]);
    },
    30_000,
  );

  it(
    "4. Rejects unprivileged agent token without deleting old managed backup",
    async () => {
      const ctx = await setupBackupServer();
      const { oldManaged } = plantOldBackupFixtures(ctx.backupDir);

      const res = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
        env: cleanCliEnv({
          MERU_MIND_URL: ctx.srv.url,
          MERU_MIND_HOME: ctx.homeDir,
          MERU_MIND_TOKEN_FILE: ctx.agentTokenFile,
          MERU_MIND_BACKUP_DIR: ctx.backupDir,
          MERU_MIND_RETENTION_DAYS: "7",
          MERU_MIND_CLI: CLI_PATH,
          NODE_BIN: process.execPath,
        }),
        timeoutMs: 25_000,
      });
      expect(res.status).not.toBe(0);
      expect(res.stdout).not.toContain("backup.status: OK");
      expect(`${res.stdout}\n${res.stderr}`).not.toContain(ctx.agentToken);
      expect(fs.existsSync(oldManaged)).toBe(true);
    },
    30_000,
  );

  it("5. Rejects mode 0644 and symlink token files before invoking CLI/server and never leaks token", async () => {
    const workDir = makeTempDir("meru-v099-tokmode-");
    const homeDir = path.join(workDir, "home");
    const backupDir = path.join(workDir, "backups");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(backupDir, { recursive: true });

    const secret = "tok_secret_mode_check_987654";
    const badModeFile = writeTokenFile(workDir, "bad-mode.token", secret, 0o644);
    const goodModeFile = writeTokenFile(workDir, "good-mode.token", secret, 0o600);
    const symlinkFile = path.join(workDir, "link.token");
    fs.symlinkSync(goodModeFile, symlinkFile);

    const sentinelFile = path.join(workDir, "cli-was-called");
    const spyCli = path.join(workDir, "spy-cli.js");
    fs.writeFileSync(
      spyCli,
      `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(sentinelFile)}, "called");\n`,
      "utf8",
    );

    for (const [label, tokenFile] of [
      ["mode 0644", badModeFile],
      ["symlink", symlinkFile],
    ] as const) {
      const res = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
        env: cleanCliEnv({
          MERU_MIND_URL: "http://127.0.0.1:9",
          MERU_MIND_HOME: homeDir,
          MERU_MIND_TOKEN_FILE: tokenFile,
          MERU_MIND_BACKUP_DIR: backupDir,
          MERU_MIND_CLI: spyCli,
          NODE_BIN: process.execPath,
        }),
        timeoutMs: 15_000,
      });
      expect(res.status, label).not.toBe(0);
      expect(res.stdout, label).not.toContain("backup.status: OK");
      expect(`${res.stdout}\n${res.stderr}`, label).not.toContain(secret);
      expect(fs.existsSync(sentinelFile), `${label} must not invoke CLI`).toBe(false);
    }
  });

  it("6. Fails cleanly when sqlite3 is missing from PATH", async () => {
    const workDir = makeTempDir("meru-v099-nosqlite-");
    const homeDir = path.join(workDir, "home");
    const backupDir = path.join(workDir, "backups");
    const minBin = path.join(workDir, "min-bin");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(backupDir, { recursive: true });
    fs.mkdirSync(minBin, { recursive: true });

    const { oldManaged } = plantOldBackupFixtures(backupDir);
    const tokenFile = writeTokenFile(workDir, "admin.token", "tok_nosqlite_123", 0o600);

    fs.symlinkSync(BASH_SHELL, path.join(minBin, "bash"));
    fs.symlinkSync(process.execPath, path.join(minBin, "node"));
    for (const tool of [
      "shasum",
      "sha256sum",
      "stat",
      "mktemp",
      "cp",
      "mv",
      "chmod",
      "mkdir",
      "rm",
      "date",
      "uname",
      "tr",
      "env",
    ]) {
      const resolved = findExecutableOnPath(tool);
      if (resolved) {
        fs.symlinkSync(resolved, path.join(minBin, tool));
      }
    }
    expect(fs.existsSync(path.join(minBin, "sqlite3"))).toBe(false);

    const res = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
      env: cleanCliEnv({
        PATH: minBin,
        MERU_MIND_URL: "http://127.0.0.1:9",
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: tokenFile,
        MERU_MIND_BACKUP_DIR: backupDir,
        MERU_MIND_CLI: CLI_PATH,
        NODE_BIN: path.join(minBin, "node"),
      }),
      timeoutMs: 15_000,
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/sqlite3/i);
    expect(res.stdout).not.toContain("backup.status: OK");
    expect(fs.existsSync(oldManaged)).toBe(true);
  });

  it("7. Fails on tampered SHA-256, corrupt SQLite, and mismatched returned filename with zero .tmp. leftovers and no rotation", async () => {
    const workDir = makeTempDir("meru-v099-mockfail-");
    const token = "tok_mock_fail_secret_555";
    const tokenFile = writeTokenFile(workDir, "admin.token", token, 0o600);
    const mockCli = path.join(workDir, "mock-backup-cli.js");

    fs.writeFileSync(
      mockCli,
      `
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const args = process.argv.slice(2);
const nameIdx = args.indexOf("--name");
const requestedName = nameIdx >= 0 ? args[nameIdx + 1] : "";
const homeDir = process.env.MERU_MIND_HOME;
const mode = process.env.MOCK_BACKUP_MODE;
const serverBackups = path.join(homeDir, "backups");
fs.mkdirSync(serverBackups, { recursive: true });

function makeValidSqlite(filePath) {
  const db = new DatabaseSync(filePath);
  db.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'ok');");
  db.close();
}

function sha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

if (mode === "tampered_sha") {
  const target = path.join(serverBackups, requestedName);
  makeValidSqlite(target);
  const realHash = sha256(target);
  const badHash = (realHash[0] === "0" ? "1" : "0") + realHash.slice(1);
  process.stdout.write(JSON.stringify({
    backedUp: true,
    filename: requestedName,
    relativePath: "backups/" + requestedName,
    sizeBytes: fs.statSync(target).size,
    sha256: badHash,
    activeAttachmentCount: 0,
  }));
} else if (mode === "corrupt_sqlite") {
  const target = path.join(serverBackups, requestedName);
  fs.writeFileSync(target, "not-a-valid-sqlite-database-payload-0123456789", "utf8");
  process.stdout.write(JSON.stringify({
    backedUp: true,
    filename: requestedName,
    relativePath: "backups/" + requestedName,
    sizeBytes: fs.statSync(target).size,
    sha256: sha256(target),
    activeAttachmentCount: 0,
  }));
} else if (mode === "mismatched_name") {
  const wrongName = "mind-auto-19990101T000000Z.sqlite";
  const target = path.join(serverBackups, wrongName);
  makeValidSqlite(target);
  process.stdout.write(JSON.stringify({
    backedUp: true,
    filename: wrongName,
    relativePath: "backups/" + wrongName,
    sizeBytes: fs.statSync(target).size,
    sha256: sha256(target),
    activeAttachmentCount: 0,
  }));
} else {
  process.exit(9);
}
`,
      "utf8",
    );

    for (const [mode, expectedStderr] of [
      ["tampered_sha", /SHA-256 mismatch/i],
      ["corrupt_sqlite", /quick_check|sqlite3/i],
      ["mismatched_name", /filename does not match/i],
    ] as const) {
      const homeDir = path.join(workDir, `home-${mode}`);
      const backupDir = path.join(workDir, `backups-${mode}`);
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(backupDir, { recursive: true });
      const { oldManaged } = plantOldBackupFixtures(backupDir);

      const res = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
        env: cleanCliEnv({
          MERU_MIND_URL: "http://127.0.0.1:9",
          MERU_MIND_HOME: homeDir,
          MERU_MIND_TOKEN_FILE: tokenFile,
          MERU_MIND_BACKUP_DIR: backupDir,
          MERU_MIND_RETENTION_DAYS: "7",
          MERU_MIND_CLI: mockCli,
          NODE_BIN: process.execPath,
          MOCK_BACKUP_MODE: mode,
        }),
        timeoutMs: 15_000,
      });

      expect(res.status, mode).not.toBe(0);
      expect(res.stdout, mode).not.toContain("backup.status: OK");
      expect(res.stderr, mode).toMatch(expectedStderr);
      expect(`${res.stdout}\n${res.stderr}`, mode).not.toContain(token);
      expect(fs.existsSync(oldManaged), `${mode} must not rotate on failure`).toBe(true);
      const tmpFiles = fs.readdirSync(backupDir).filter((f) => f.includes(".tmp."));
      expect(tmpFiles, `${mode} must leave zero .tmp. files`).toEqual([]);
    }
  });

  it("8. Rejects multi-newline token, leading-dash prefix, missing activeAttachmentCount, leaves zero files on same-dir failure, and exits on SIGTERM", async () => {
    const workDir = makeTempDir("meru-v099-r1hard-");
    const homeDir = path.join(workDir, "home");
    const serverBackups = path.join(homeDir, "backups");
    fs.mkdirSync(serverBackups, { recursive: true });
    const validTok = path.join(workDir, "valid.token");
    fs.writeFileSync(validTok, "tok_r1_valid_123\n", { mode: 0o600 });
    const doubleNlTok = path.join(workDir, "double-nl.token");
    fs.writeFileSync(doubleNlTok, "tok_r1_bad\n\n", { mode: 0o600 });
    const nelTok = path.join(workDir, "nel.token");
    fs.writeFileSync(nelTok, "tok\u0085en\n", { mode: 0o600 });
    const bomTok = path.join(workDir, "bom.token");
    fs.writeFileSync(bomTok, Buffer.from("efbbbf746f6b5f626f6d0a", "hex"), { mode: 0o600 });

    const mockCli = path.join(workDir, "mock-r1.js");
    const reqLog = path.join(workDir, "req.log");
    fs.writeFileSync(
      mockCli,
      `
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const requestedName = args[args.indexOf("--name") + 1];
fs.appendFileSync(process.env.REQ_LOG, requestedName + "\\n");
const target = path.join(process.env.MERU_MIND_HOME, "backups", requestedName);
fs.writeFileSync(target, "corrupt-not-sqlite", "utf8");
const sha = crypto.createHash("sha256").update("corrupt-not-sqlite").digest("hex");
if (process.env.MODE === "missing_att") {
  process.stdout.write(JSON.stringify({ backedUp: true, filename: requestedName, relativePath: "backups/" + requestedName, sizeBytes: 18, sha256: sha }));
} else if (process.env.MODE === "hold_for_term") {
  fs.writeFileSync(process.env.READY_FILE, "ready");
  setTimeout(() => {
    const db = new (require("node:sqlite").DatabaseSync)(target + ".ok");
    db.exec("CREATE TABLE t(x);");
    db.close();
    fs.renameSync(target + ".ok", target);
    const okSha = crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex");
    process.stdout.write(JSON.stringify({ backedUp: true, filename: requestedName, relativePath: "backups/" + requestedName, sizeBytes: fs.statSync(target).size, sha256: okSha, activeAttachmentCount: 0 }));
  }, 4000);
} else {
  process.stdout.write(JSON.stringify({ backedUp: true, filename: requestedName, relativePath: "backups/" + requestedName, sizeBytes: 18, sha256: sha, activeAttachmentCount: 0 }));
}
`,
      "utf8",
    );

    // 1. Multi-newline, Unicode U+0085 (NEL), and leading UTF-8 BOM tokens rejected under LC_ALL=C.
    for (const badTok of [doubleNlTok, nelTok, bomTok]) {
      const rBad = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
        env: cleanCliEnv({
          LC_ALL: "C",
          MERU_MIND_HOME: homeDir,
          MERU_MIND_TOKEN_FILE: badTok,
          MERU_MIND_BACKUP_DIR: path.join(workDir, "b1"),
          MERU_MIND_CLI: mockCli,
          NODE_BIN: process.execPath,
          REQ_LOG: reqLog,
        }),
      });
      expect(rBad.status).not.toBe(0);
    }
    expect(fs.existsSync(reqLog)).toBe(false);

    // 1b. Symlink MERU_MIND_BACKUP_DIR (including trailing slash) rejected BEFORE chmod 700 touches target mode.
    const sharedDir = path.join(workDir, "shared-target");
    fs.mkdirSync(sharedDir, { mode: 0o755 });
    fs.chmodSync(sharedDir, 0o755);
    const symBackupDir = path.join(workDir, "sym-backups");
    fs.symlinkSync(sharedDir, symBackupDir);
    const rSym = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
      env: cleanCliEnv({
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: validTok,
        MERU_MIND_BACKUP_DIR: `${symBackupDir}/`,
        MERU_MIND_CLI: mockCli,
        NODE_BIN: process.execPath,
        REQ_LOG: reqLog,
      }),
    });
    expect(rSym.status).not.toBe(0);
    expect(rSym.stderr).toMatch(/symlink/i);
    expect(fs.statSync(sharedDir).mode & 0o777).toBe(0o755);

    // 2. Leading-dash prefix rejected cleanly before invoking CLI.
    const rDash = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
      env: cleanCliEnv({
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: validTok,
        MERU_MIND_BACKUP_DIR: path.join(workDir, "b2"),
        MERU_MIND_BACKUP_PREFIX: "-mind-auto",
        MERU_MIND_CLI: mockCli,
        NODE_BIN: process.execPath,
        REQ_LOG: reqLog,
      }),
    });
    expect(rDash.status).not.toBe(0);
    expect(rDash.stderr).toMatch(/MERU_MIND_BACKUP_PREFIX/);
    expect(fs.existsSync(reqLog)).toBe(false);

    // 3. Same-directory corrupt snapshot requests .meru-staging-* and exposes NEITHER final NOR staging file on failure.
    const rSameFail = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
      env: cleanCliEnv({
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: validTok,
        MERU_MIND_BACKUP_DIR: serverBackups,
        MERU_MIND_CLI: mockCli,
        NODE_BIN: process.execPath,
        REQ_LOG: reqLog,
        MODE: "corrupt",
      }),
    });
    expect(rSameFail.status).not.toBe(0);
    const seenReqs = fs.readFileSync(reqLog, "utf8").trim().split("\n");
    expect(seenReqs[0]).toMatch(/^\.meru-staging-\d{8}T\d{6}Z-[0-9a-f]{12}\.sqlite$/);
    {
      const entries = fs.readdirSync(serverBackups);
      expect(entries.filter((f) => f.startsWith("mind-auto-"))).toEqual([]);
      expect(
        entries.filter(
          (f) =>
            f.includes(".tmp.") ||
            f.includes(".qc.") ||
            f.includes(".resp.") ||
            f.includes(".verify."),
        ),
      ).toEqual([]);
      expect(
        entries.every((f) => /^\.meru-staging-\d{8}T\d{6}Z-[0-9a-f]{12}\.sqlite$/.test(f)),
      ).toBe(true);
    }

    // 4. Missing activeAttachmentCount rejected (and same-dir staging cleaned up).
    const rMissAtt = await runAsync(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
      env: cleanCliEnv({
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: validTok,
        MERU_MIND_BACKUP_DIR: serverBackups,
        MERU_MIND_CLI: mockCli,
        NODE_BIN: process.execPath,
        REQ_LOG: reqLog,
        MODE: "missing_att",
      }),
    });
    expect(rMissAtt.status).not.toBe(0);
    expect(rMissAtt.stderr).toMatch(/activeAttachmentCount/);
    {
      const entries = fs.readdirSync(serverBackups);
      expect(entries.filter((f) => f.startsWith("mind-auto-"))).toEqual([]);
      expect(
        entries.filter(
          (f) =>
            f.includes(".tmp.") ||
            f.includes(".qc.") ||
            f.includes(".resp.") ||
            f.includes(".verify."),
        ),
      ).toEqual([]);
      expect(
        entries.every((f) => /^\.meru-staging-\d{8}T\d{6}Z-[0-9a-f]{12}\.sqlite$/.test(f)),
      ).toBe(true);
    }

    // 5. bash -x (xtrace) never leaks the admin token to stdout or stderr.
    const xtraceSecret = "tok_xtrace_never_leak_999888";
    const xtraceTok = path.join(workDir, "xtrace.token");
    fs.writeFileSync(xtraceTok, `${xtraceSecret}\n`, { mode: 0o600 });
    const rTrace = await runAsync(BASH_SHELL, ["-x", BACKUP_SCRIPT_PATH], {
      env: cleanCliEnv({
        MERU_MIND_HOME: homeDir,
        MERU_MIND_TOKEN_FILE: xtraceTok,
        MERU_MIND_BACKUP_DIR: serverBackups,
        MERU_MIND_CLI: mockCli,
        NODE_BIN: process.execPath,
        REQ_LOG: reqLog,
        MODE: "corrupt",
      }),
    });
    expect(rTrace.status).not.toBe(0);
    expect(`${rTrace.stdout}\n${rTrace.stderr}`).not.toContain(xtraceSecret);
    {
      const entries = fs.readdirSync(serverBackups);
      expect(entries.filter((f) => f.startsWith("mind-auto-"))).toEqual([]);
      expect(
        entries.filter(
          (f) =>
            f.includes(".tmp.") ||
            f.includes(".qc.") ||
            f.includes(".resp.") ||
            f.includes(".verify."),
        ),
      ).toEqual([]);
      expect(
        entries.every((f) => /^\.meru-staging-\d{8}T\d{6}Z-[0-9a-f]{12}\.sqlite$/.test(f)),
      ).toBe(true);
    }

    // 6. Both SIGINT (130) and SIGTERM (143) abort a 4s-sleeping CLI subprocess promptly (< 2s) and clean staging files.
    const { spawn } = await import("node:child_process");
    for (const [sig, expectedCode] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const) {
      const readyFile = path.join(workDir, `ready-${sig}`);
      const startedAt = Date.now();
      let sentAt = 0;
      const sigRes = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string }>((resolve, reject) => {
        const child = spawn(BASH_SHELL, [BACKUP_SCRIPT_PATH], {
          env: cleanCliEnv({
            MERU_MIND_HOME: homeDir,
            MERU_MIND_TOKEN_FILE: validTok,
            MERU_MIND_BACKUP_DIR: serverBackups,
            MERU_MIND_CLI: mockCli,
            NODE_BIN: process.execPath,
            REQ_LOG: reqLog,
            READY_FILE: readyFile,
            MODE: "hold_for_term",
          }),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        child.stdout.on("data", (d) => { stdout += String(d); });
        const poll = setInterval(() => {
          if (fs.existsSync(readyFile)) {
            clearInterval(poll);
            sentAt = Date.now();
            child.kill(sig);
          }
        }, 20);
        const timer = setTimeout(() => {
          clearInterval(poll);
          child.kill("SIGKILL");
          reject(new Error(`backup.sh did not exit on ${sig} within 3s`));
        }, 3000);
        child.on("close", (code, signal) => {
          clearInterval(poll);
          clearTimeout(timer);
          resolve({ code, signal, stdout });
        });
      });
      const elapsedAfterSig = Date.now() - (sentAt || startedAt);
      expect(sigRes.code === expectedCode || sigRes.signal === sig, sig).toBe(true);
      expect(elapsedAfterSig, `${sig} waited too long (${elapsedAfterSig}ms)`).toBeLessThan(2000);
      expect(sigRes.stdout, sig).not.toContain("backup.status: OK");
      {
        const entries = fs.readdirSync(serverBackups);
        expect(entries.filter((f) => f.startsWith("mind-auto-")), `${sig} published final backup`).toEqual([]);
        expect(
          entries.filter(
            (f) =>
              f.includes(".tmp.") ||
              f.includes(".qc.") ||
              f.includes(".resp.") ||
              f.includes(".verify."),
          ),
          `${sig} left local scratch files`,
        ).toEqual([]);
        expect(
          entries.every((f) => /^\.meru-staging-\d{8}T\d{6}Z-[0-9a-f]{12}\.sqlite$/.test(f)),
          `${sig} left unexpected files: ${entries.join(", ")}`,
        ).toBe(true);
      }
    }
  });
});
