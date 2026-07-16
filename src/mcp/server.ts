import type { Server as NodeServer } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Effect, Schema } from 'effect';
import type { BrainEngine } from '../core/engine.ts';
import { operations } from '../core/operations.ts';
import { VERSION } from '../version.ts';
import { buildToolDefs } from './tool-defs.ts';
import { dispatchToolCall } from './dispatch.ts';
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


export class McpToolCallFailure extends Schema.TaggedErrorClass<McpToolCallFailure>(
  'gbrain/mcp/McpToolCallFailure',
)('McpToolCallFailure', {
  message: Schema.String,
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
  // gbrain operations return the legacy `{ content, isError? }` MCP result
  // shape. The SDK callback is a foreign Promise boundary.
  server.setRequestHandler(CallToolRequestSchema, async (request: unknown): Promise<unknown> => {
    if (
      request === null ||
      typeof request !== 'object' ||
      !('params' in request) ||
      request.params === null ||
      typeof request.params !== 'object' ||
      !('name' in request.params) ||
      typeof request.params.name !== 'string'
    ) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: 'invalid_request', message: 'MCP tool request is malformed' }) }],
        isError: true,
      };
    }
    const argumentsValue = 'arguments' in request.params ? request.params.arguments : undefined;
    const params = argumentsValue !== undefined &&
      argumentsValue !== null && typeof argumentsValue === 'object' &&
      !Array.isArray(argumentsValue)
      ? Object.fromEntries(Object.entries(argumentsValue))
      : undefined;
    // The MCP SDK invokes this callback outside Effect. This is the sole
    // Promise translation for the stdio transport.
    return Effect.runPromise(dispatchToolCall(engine, request.params.name, params, {
      remote: true,
      takesHoldersAllowList: ['world'],
      sourceId: process.env.GBRAIN_SOURCE || 'default',
      metaHook: getBrainHotMemoryMeta,
    }));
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

// Trusted local callers use the same Effect pipeline as remote MCP traffic;
// commands decide whether to run it at their executable boundary.
export const handleToolCall = Effect.fn('Mcp.handleToolCall')(
  function*(engine: BrainEngine, tool: string, params: Record<string, unknown>, opts?: { sourceId?: string }) {
    const result = yield* dispatchToolCall(engine, tool, params, {
      remote: false,
      logger: { info: console.log, warn: console.warn, error: console.error },
      ...(opts?.sourceId ? { sourceId: opts.sourceId } : {}),
    });
    if (result.isError) {
      const content = result.content[0]?.text ?? 'MCP operation failed';
      return yield* Effect.fail(new McpToolCallFailure({ message: content }));
    }
    return yield* Effect.try({
      try: () => JSON.parse(result.content[0]?.text ?? 'null') as unknown,
      catch: (cause) => new McpToolCallFailure({
        message: cause instanceof Error ? cause.message : String(cause),
      }),
    });
  },
);
