import type { Server as NodeServer } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Effect, Schema } from 'effect';
import type { BrainEngine } from '../core/engine.ts';
import { operations } from '../core/operations.ts';
import { VERSION } from '../version.ts';
import { buildToolDefs } from './tool-defs.ts';
import { dispatchToolCall, validateParams, buildOperationContext } from './dispatch.ts';
import { operationServicesFor, runHandler } from '../core/effect/operation-runtime.ts';
import { getBrainHotMemoryMeta } from '../core/facts/meta-hook.ts';
import { loadConfig } from '../core/config.ts';
import {
  resolveSocketPath,
  startResolveIpcServer,
  cleanupStaleSocket,
} from '../core/context/resolve-ipc.ts';
import { resolveEntitiesToPointers, logDeliveredReflexPointers } from '../core/context/retrieval-reflex.ts';

export class McpServerFailure extends Schema.TaggedErrorClass<McpServerFailure>(
  'gbrain/mcp/McpServerFailure',
)('McpServerFailure', {
  operation: Schema.Literals(['connect', 'resolve_ipc']),
}) {}

export interface McpServerHandle {
  readonly close: Effect.Effect<void, never>;
  readonly onClose: (listener: () => void) => void;
}

interface McpTransportClosePort {
  onclose?: () => void;
}

/**
 * The MCP SDK is a foreign callback transport. This adapter owns only its
 * transport-local IPC resource; process signals and the BrainEngine lifetime
 * belong to commands/serve.ts' single runtime owner.
 */
export const startMcpServer = Effect.fn('McpServer.start')(
  function*(engine: BrainEngine) {
    const server = new Server(
      { name: 'gbrain', version: VERSION },
      { capabilities: { tools: {} } },
    );

  // Generate tool definitions from operations. Extracted to buildToolDefs so
  // the subagent tool registry (v0.15+) can call the same mapper against a
  // filtered OPERATIONS subset instead of duplicating this shape.
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: buildToolDefs(operations),
  }));

  // Dispatch tool calls via shared dispatch.ts (parity with HTTP transport).
  // MCP stdio callers are remote/untrusted; dispatch defaults remote=true.
  // The MCP SDK's response type widened in 1.29 to allow a managed-task wrapper;
  // gbrain ops are synchronous, so we return the legacy `{ content, isError? }`
  // shape and cast through `any` (the SDK accepts it via the ServerResult union).
  server.setRequestHandler(CallToolRequestSchema, async (request: any): Promise<any> => {
    const { name, arguments: params } = request.params;
    // v0.28: stdio MCP has no per-token auth (local pipe). Default the
    // takes-holder allow-list to ['world'] so agent-facing callers don't
    // see private hunches via takes_list / takes_search / query. Operators
    // who want stdio to see everything should call ops directly via
    // `gbrain call <op>` (sets remote=false in src/cli.ts).
    return dispatchToolCall(engine, name, params, {
      remote: true,
      takesHoldersAllowList: ['world'],
      // v0.31: source defaults to 'default' for stdio (no per-token scope).
      // Operators who want a different source on stdio MCP should set
      // GBRAIN_SOURCE in the env or use --source via `gbrain call`.
      sourceId: process.env.GBRAIN_SOURCE || 'default',
      // v0.31 (eD3): _meta.brain_hot_memory injection so Claude Desktop /
      // Code see the brain's relevant hot memory automatically alongside
      // every tool-call response. Best-effort; absorbs errors.
      metaHook: getBrainHotMemoryMeta,
    });
  });

    const transport = new StdioServerTransport();
    yield* Effect.tryPromise({
      try: () => server.connect(transport),
      catch: () => new McpServerFailure({ operation: 'connect' }),
    });

    // Retrieval Reflex (#1981, D9=C): on a PGLite brain, serve owns the single
    // connection, so the context engine resolves salient entities THROUGH us over
    // a local unix socket rather than opening a second (impossible) connection.
    // Best-effort; failure to bind never blocks the MCP server.
    let resolveServer: NodeServer | null = null;
    let resolveSocket: string | null = null;
    yield* Effect.try({
      try: loadConfig,
      catch: () => new McpServerFailure({ operation: 'resolve_ipc' }),
    }).pipe(
      Effect.flatMap((cfg) => {
        if (cfg?.engine !== 'pglite' || !cfg.database_path) return Effect.void;

        const socket = resolveSocketPath(cfg.database_path);
        resolveSocket = socket;
        const defaultSource = process.env.GBRAIN_SOURCE || 'default';
        return Effect.tryPromise({
          try: () =>
            startResolveIpcServer(
              socket,
              (req) =>
                resolveEntitiesToPointers(
                  engine,
                  req.sourceId || defaultSource,
                  req.candidates ?? [],
                  {
                    priorContextText: req.priorContextText,
                    maxPointers: req.maxPointers,
                    suppression: req.suppression,
                  },
                ),
              (block) => logDeliveredReflexPointers(engine, block.pointers),
            ),
          catch: () => new McpServerFailure({ operation: 'resolve_ipc' }),
        }).pipe(
          Effect.tap((ipcServer) => Effect.sync(() => {
            resolveServer = ipcServer;
          })),
          Effect.asVoid,
        );
      }),
      Effect.catch(() => Effect.void),
    );

    return {
      close: Effect.sync(() => {
        try {
          resolveServer?.close();
        } catch {
          // The foreign Node server can already be closed by its transport.
        }
        if (resolveSocket) cleanupStaleSocket(resolveSocket);
      }),
      onClose: (listener) => {
        // The SDK owns the transport type but exposes this callback at runtime.
        // Keep the unchecked adaptation named and contained at that boundary.
        const closePort = transport as unknown as McpTransportClosePort;
        closePort.onclose = listener;
      },
    } satisfies McpServerHandle;
  },
) as unknown as (
  engine: BrainEngine,
) => Effect.Effect<McpServerHandle, McpServerFailure>;

// Backward compat: used by `gbrain call` command (trusted local path).
// v0.31.8 (D22): accept opts.sourceId so `gbrain call --source X <op> <json>`
// can scope the op handler to that source. resolveSourceId() in call.ts is
// the upstream resolver; this layer just passes the resolved id through.
export async function handleToolCall(
  engine: BrainEngine,
  tool: string,
  params: Record<string, unknown>,
  opts?: { sourceId?: string },
): Promise<unknown> {
  const op = operations.find(o => o.name === tool);
  if (!op) throw new Error(`Unknown tool: ${tool}`);

  const validationError = validateParams(op, params);
  if (validationError) throw new Error(validationError);

  const ctx = buildOperationContext(engine, params, {
    remote: false,
    logger: { info: console.log, warn: console.warn, error: console.error },
    ...(opts?.sourceId ? { sourceId: opts.sourceId } : {}),
  });

  return runHandler(operationServicesFor(engine), op, ctx, params);
}
