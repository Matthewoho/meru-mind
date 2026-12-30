import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  sanitizePublicOriginSession,
  validateRawOriginSessionInput,
} from "../engine/session-provenance.js";
import { toSurfaceError } from "../format/errors.js";
import { deduplicateMcpShowResult } from "../format/mcp-dedup.js";
import {
  assertValidMindSearchArgs,
  createMindChangesSinceSchema,
  createMindWriteInputSchema,
  MCP_TOOL_DESCRIPTIONS,
  MIND_SEARCH_INPUT_SHAPE,
} from "../format/mcp-meta.js";
import type { MindSurface } from "../surface.js";
import { MERU_MIND_VERSION } from "../version.js";

export interface SurfaceMcpServerOptions {
  /** Optional private origin session identifier extracted strictly from HTTP header `X-Meru-Origin-Session-Id`. */
  originSessionId?: string | null;
  /** Optional per-request AbortSignal resolver (used by HTTP `/mcp` to bridge cross-POST `notifications/cancelled`). */
  getRequestSignal?: (
    requestId: string | number | undefined,
  ) => AbortSignal | undefined;
}

function combineAbortSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): { signal: AbortSignal | undefined; cleanup: () => void } {
  if (!a && !b) return { signal: undefined, cleanup: () => {} };
  if (!a) return { signal: b, cleanup: () => {} };
  if (!b || a === b) return { signal: a, cleanup: () => {} };
  if (a.aborted) return { signal: a, cleanup: () => {} };
  if (b.aborted) return { signal: b, cleanup: () => {} };
  const ac = new AbortController();
  const onAbortA = () => ac.abort(a.reason);
  const onAbortB = () => ac.abort(b.reason);
  a.addEventListener("abort", onAbortA, { once: true });
  b.addEventListener("abort", onAbortB, { once: true });
  return {
    signal: ac.signal,
    cleanup: () => {
      a.removeEventListener("abort", onAbortA);
      b.removeEventListener("abort", onAbortB);
    },
  };
}

function okResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}

function errResult(err: unknown) {
  const payload = toSurfaceError(err, { surface: "mcp" });
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
  };
}

/**
 * Registers strictly the 7 everyday MCP tools against any `MindSurface`.
 * Used by Streamable HTTP MCP (`/mcp` in `meru-mind serve`) so HTTP MCP and CLI/REST
 * share the exact same `MindSurface` + `Principal` choke point with zero behavior drift.
 */
export function createSurfaceMcpServer(
  surface: MindSurface,
  options?: SurfaceMcpServerOptions,
): McpServer {
  const server = new McpServer({
    name: "meru-mind",
    version: MERU_MIND_VERSION,
  });

  server.tool(
    "mind_whoami",
    MCP_TOOL_DESCRIPTIONS.mind_whoami,
    {},
    async () => {
      try {
        return okResult(await surface.whoami());
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "mind_tree",
    MCP_TOOL_DESCRIPTIONS.mind_tree,
    {
      ref: z.string().optional(),
      depth: z
        .union([z.number().int().nonnegative(), z.literal("all")])
        .optional(),
      objects: z.boolean().optional(),
      limit: z.number().int().positive().max(500).optional(),
    },
    async (args) => {
      try {
        return okResult(
          await surface.tree({
            ref: args.ref,
            depth: args.depth,
            includeObjects: args.objects,
            limit: args.limit,
          }),
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "mind_ls",
    MCP_TOOL_DESCRIPTIONS.mind_ls,
    {
      ref: z.string().optional(),
      only: z.enum(["realms", "objects", "entries", "files"]).optional(),
      mode: z.enum(["unfiled", "mentions"]).optional(),
      kind: z.string().optional(),
      about: z.string().optional(),
      since: z.string().optional(),
      until: z.string().optional(),
      history: z.boolean().optional(),
      include_descendant_seabed: z.boolean().optional(),
      limit: z.number().int().positive().max(200).optional(),
      cursor: z.string().optional(),
    },
    async (args) => {
      try {
        return okResult(
          await surface.ls({
            ref: args.ref,
            only: args.only,
            mode: args.mode,
            kind: args.kind,
            about: args.about,
            since: args.since,
            until: args.until,
            history: args.history,
            includeDescendantSeabed: args.include_descendant_seabed,
            limit: args.limit,
            cursor: args.cursor,
          }),
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "mind_show",
    MCP_TOOL_DESCRIPTIONS.mind_show,
    {
      ref: z.string(),
      with: z.array(z.string()).optional(),
      around: z.string().optional(),
      cursor: z.string().optional(),
      chars: z.number().int().positive().max(200000).optional(),
      full: z.boolean().optional(),
      history: z.boolean().optional(),
      context: z.number().int().nonnegative().max(100).optional(),
      include_descendant_seabed: z.boolean().optional(),
    },
    async (args) => {
      try {
        return okResult(
          deduplicateMcpShowResult(
            await surface.show({
              ref: args.ref,
              with: args.with,
              around: args.around,
              cursor: args.cursor,
              chars: args.chars,
              full: args.full,
              history: args.history,
              context: args.context,
              includeDescendantSeabed: args.include_descendant_seabed,
            }),
          ),
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "mind_search",
    MCP_TOOL_DESCRIPTIONS.mind_search,
    MIND_SEARCH_INPUT_SHAPE,
    async (args, extra) => {
      try {
        assertValidMindSearchArgs(args);
        const externalSignal = options?.getRequestSignal?.(extra?.requestId);
        const { signal, cleanup } = combineAbortSignals(
          extra?.signal,
          externalSignal,
        );
        try {
          if (args.mode === "grep") {
            return okResult(
              await surface.grep({
                pattern: args.query,
                in: args.in,
                about: args.about,
                kind: args.kind,
                since: args.since,
                until: args.until,
                sort: args.sort,
                history: args.history,
                includeDescendantSeabed: args.include_descendant_seabed,
                caseSensitive: args.case_sensitive,
                caseSensitiveExplicit: args.case_sensitive !== undefined,
                literal: args.literal,
                context: args.context,
                limit: args.limit,
                cursor: args.cursor,
                signal,
              }),
            );
          }
          return okResult(
            await surface.search({
              query: args.query,
              in: args.in,
              about: args.about,
              kind: args.kind,
              since: args.since,
              until: args.until,
              sort: args.sort,
              history: args.history,
              includeDescendantSeabed: args.include_descendant_seabed,
              limit: args.limit,
              cursor: args.cursor,
              signal,
            }),
          );
        } finally {
          cleanup();
        }
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "mind_changes",
    MCP_TOOL_DESCRIPTIONS.mind_changes,
    {
      since: createMindChangesSinceSchema(),
      generation: z
        .number()
        .int()
        .nonnegative()
        .max(Number.MAX_SAFE_INTEGER)
        .optional(),
      in: z.string().optional(),
      about: z.string().optional(),
      limit: z.number().int().positive().max(500).optional(),
      include_descendant_seabed: z.boolean().optional(),
    },
    async (args) => {
      try {
        return okResult(
          await surface.changes({
            sinceSeq: args.since ?? 0,
            generation: args.generation,
            in: args.in,
            about: args.about,
            limit: args.limit ?? 50,
            includeDescendantSeabed: args.include_descendant_seabed,
          }),
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    "mind_write",
    {
      description: MCP_TOOL_DESCRIPTIONS.mind_write,
      inputSchema: createMindWriteInputSchema(),
    },
    async (args) => {
      try {
        const hasOriginOption =
          options !== undefined && "originSessionId" in options;
        const originSessionId = hasOriginOption
          ? validateRawOriginSessionInput(options.originSessionId)
          : undefined;
        const res = await surface.write({
          in: args.in,
          title: args.title,
          body: args.body,
          kind: args.kind,
          about: args.about,
          supersedes: args.supersedes,
          retires: args.retires,
          appliesWhen: args.applies_when,
          because: args.because,
          occurredAt: args.occurred_at,
          sensitivity: args.sensitivity,
          idempotencyKey: args.idempotency_key,
          ...(hasOriginOption ? { originSessionId } : {}),
        });
        const projectedRecord = sanitizePublicOriginSession(res.record);
        return okResult({
          ...projectedRecord,
          ...(res.realmPath ? { realmPath: res.realmPath } : {}),
          routedBy: res.routedBy,
          aboutSource: res.aboutSource,
          ...(res.ignoredDefaultAbout
            ? { ignoredDefaultAbout: res.ignoredDefaultAbout }
            : {}),
          ...(res.relatedActive ? { relatedActive: res.relatedActive } : {}),
          ...(res.proposalHint ? { proposalHint: res.proposalHint } : {}),
          ...(res.openProposalsOnObject
            ? { openProposalsOnObject: res.openProposalsOnObject }
            : {}),
          ...(res.retiredIds && res.retiredIds.length > 0
            ? { retiredIds: res.retiredIds }
            : {}),
          ...(res.boundRules ? { boundRules: res.boundRules } : {}),
          ...(res.applicableGuidance
            ? { applicableGuidance: res.applicableGuidance }
            : {}),
          ...(res.guidanceDigest !== undefined
            ? { guidanceDigest: res.guidanceDigest }
            : {}),
          ...(res.resolvedViaAlias
            ? { resolvedViaAlias: res.resolvedViaAlias }
            : {}),
          ...(res.collisionHints ? { collisionHints: res.collisionHints } : {}),
          ...(res.unfiled ? { unfiled: true } : {}),
          ...(res.suggestedObjects
            ? { suggestedObjects: res.suggestedObjects }
            : {}),
          ...(res.suggestionsSkipped ? { suggestionsSkipped: true } : {}),
          ...(res.createObjectHint
            ? { createObjectHint: res.createObjectHint }
            : {}),
          ...(res.unlinkedBodyMentions
            ? { unlinkedBodyMentions: res.unlinkedBodyMentions }
            : {}),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  return server;
}
