import { describe, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  createServeHttpOptions,
  runServeHttp,
  type HostedRouteRegistrarContext,
  type ServeHttpHandle,
} from "../src/commands/serve-http.ts";
import { PGLiteEngine } from "../src/core/pglite-engine.ts";
import { GBrainOAuthProvider } from "../src/core/oauth-provider.ts";
import { sqlQueryForEngine } from "../src/core/sql-query.ts";
import type {
  HostedIngestionRequest,
  HostedIngestionResult,
  HostedIngestionRuntime,
  HostedRuntimeFactory,
} from "../src/core/types.ts";
import { resetPgliteState } from "./helpers/reset-pglite.ts";
import { withEnv } from "./helpers/with-env.ts";

interface RunningHost {
  handle: ServeHttpHandle;
  baseUrl: string;
  accessToken: string;
}

async function createEngine(liveQueries: boolean): Promise<PGLiteEngine> {
  const engine = new PGLiteEngine();
  await engine.connect({ liveQueries });
  await engine.initSchema();
  return engine;
}

async function startHost(
  engine: PGLiteEngine,
  hostedRuntimeFactory: HostedRuntimeFactory | undefined,
  registerHostedRoutes?: (
    context: HostedRouteRegistrarContext,
  ) => void | Promise<void>,
): Promise<RunningHost> {
  const provider = new GBrainOAuthProvider({
    sql: sqlQueryForEngine(engine),
    tokenTtl: 600,
  });
  const client = await provider.registerClientManual(
    "hosted-runtime-test",
    ["client_credentials"],
    "read write",
  );
  if (!client.clientSecret)
    throw new Error("test OAuth client was unexpectedly public");

  const rawHandle = (await runServeHttp(
    engine,
    createServeHttpOptions({
      port: 0,
      bind: "127.0.0.1",
      suppressBootstrapToken: true,
      hostedRuntimeFactory,
      registerHostedRoutes,
    }),
  )) as ServeHttpHandle | undefined;
  if (!rawHandle) {
    throw new Error(
      "runServeHttp must return a closeable ServeHttpHandle after starting the listener",
    );
  }
  if (!rawHandle.server.listening) await once(rawHandle.server, "listening");
  const address = rawHandle.server.address();
  if (!address || typeof address === "string") {
    throw new Error("runServeHttp returned a listener without a TCP address");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const tokenResponse = await fetch(`${baseUrl}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: client.clientId,
      client_secret: client.clientSecret,
      scope: "read write",
    }),
  });
  expect(tokenResponse.status).toBe(200);
  const tokenBody = (await tokenResponse.json()) as { access_token?: string };
  if (!tokenBody.access_token)
    throw new Error(
      "token endpoint did not issue the test client an access token",
    );

  return { handle: rawHandle, baseUrl, accessToken: tokenBody.access_token };
}

async function postIngest(
  host: RunningHost,
  body: Uint8Array | string,
): Promise<Response> {
  return fetch(`${host.baseUrl}/ingest`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${host.accessToken}`,
      "content-type": "text/markdown",
      "x-gbrain-source-id": "default",
      "x-gbrain-source-uri": "https://ingest.example.test/runtime/42",
      "x-gbrain-slug": "meetings/runtime-ingest",
    },
    body: typeof body === "string" ? body : new Uint8Array(body),
  });
}

async function closeHost(host: RunningHost | undefined): Promise<void> {
  if (host) await host.handle.close();
}

function watchChildStdout(child: Subprocess): {
  ready: Promise<number>;
  complete: Promise<string>;
} {
  const stdout = child.stdout;
  if (typeof stdout === "number") {
    throw new Error("hosted SIGTERM child stdout was not piped");
  }
  if (!stdout) throw new Error("hosted SIGTERM child did not expose stdout");

  const ready = Promise.withResolvers<number>();
  const complete = Promise.withResolvers<string>();

  void (async () => {
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let output = "";
    let port: number | undefined;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        output += decoder.decode(value, { stream: true });
        if (port === undefined) {
          const match = output.match(/GBRAIN_READY:(\d+)/);
          if (match?.[1]) {
            port = Number(match[1]);
            ready.resolve(port);
          }
        }
      }
      output += decoder.decode();
      if (port === undefined) {
        ready.reject(
          new Error(`hosted SIGTERM child exited before readiness: ${output}`),
        );
      }
      complete.resolve(output);
    } catch (error) {
      if (port === undefined) ready.reject(error);
      complete.reject(error);
    } finally {
      reader.releaseLock();
    }
  })();

  return { ready: ready.promise, complete: complete.promise };
}

describe("hosted ingestion runtime host seam", () => {
  test("branches authenticated bounded bytes to hosted admission, keeps legacy ingest when omitted, maps safe results, and closes owned resources", async () => {
    const home = fs.mkdtempSync(
      path.join(os.tmpdir(), "gbrain-hosted-runtime-home-"),
    );
    const writeThroughRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "gbrain-hosted-runtime-write-through-"),
    );
    let hostedEngine: PGLiteEngine | undefined;
    let legacyEngine: PGLiteEngine | undefined;
    let hostedHost: RunningHost | undefined;
    let legacyHost: RunningHost | undefined;

    try {
      await withEnv(
        { GBRAIN_HOME: home, GBRAIN_INGEST_MAX_BYTES: "64" },
        async () => {
          hostedEngine = await createEngine(true);
          await hostedEngine.setConfig("sync.repo_path", writeThroughRoot);

          let factoryContext: Parameters<HostedRuntimeFactory>[0] | undefined;
          let routeContext: HostedRouteRegistrarContext | undefined;
          let submitted:
            | {
                body: Uint8Array;
                contentType: string;
                clientId: string;
                sourceId: string;
                sourceUri: string;
                slug?: string;
              }
            | undefined;
          let submitMode: "accept" | "reject" | "throw" = "accept";
          let submitCalls = 0;
          let runtimeCloseCalls = 0;

          const hostedRuntimeFactory: HostedRuntimeFactory = async (
            context,
          ) => {
            factoryContext = context;
            return {
              submit: async (
                request: HostedIngestionRequest,
              ): Promise<HostedIngestionResult> => {
                submitCalls += 1;
                submitted = {
                  body: Uint8Array.from(request.body),
                  contentType: request.contentType,
                  clientId: request.client.clientId,
                  sourceId: request.source.sourceId,
                  sourceUri: request.source.sourceUri,
                  slug: request.source.slug,
                };
                if (submitMode === "throw") {
                  throw new Error(
                    "raw hosted admission exception must not cross HTTP",
                  );
                }
                if (submitMode === "reject") {
                  return {
                    status: "rejected",
                    code: "policy violation\u0000!",
                    message: "payload\u0000 denied\nby policy",
                    statusCode: 422,
                  };
                }
                return {
                  status: "accepted",
                  jobId: "hosted-job-42",
                  replayed: false,
                };
              },
              close: async () => {
                runtimeCloseCalls += 1;
              },
            };
          };

          hostedHost = await startHost(
            hostedEngine,
            hostedRuntimeFactory,
            (context) => {
              routeContext = context;
              context.app.get("/hosted-owner-proof", (_request, response) => {
                response.status(200).json({
                  sameEngine: context.engine === hostedEngine,
                  sameLiveQuery:
                    context.liveQuery === hostedEngine!.getLiveQueryEngine(),
                });
              });
            },
          );

          if (!factoryContext)
            throw new Error("hosted runtime factory was not called");
          if (!routeContext)
            throw new Error(
              "hosted route registrar was not called before the listener became ready",
            );
          expect(typeof factoryContext.writePort.putPage).toBe("function");
          expect(factoryContext.liveQuery).toBe(
            hostedEngine.getLiveQueryEngine(),
          );
          expect(routeContext.engine).toBe(hostedEngine);
          expect(routeContext.liveQuery).toBe(
            hostedEngine.getLiveQueryEngine(),
          );
          expect(hostedHost.handle.hosted?.runtime).toBeDefined();
          expect(hostedHost.handle.hosted?.liveQuery).toBe(
            hostedEngine.getLiveQueryEngine(),
          );

          const ownerRoute = await fetch(
            `${hostedHost.baseUrl}/hosted-owner-proof`,
          );
          expect(ownerRoute.status).toBe(200);
          expect(await ownerRoute.json()).toEqual({
            sameEngine: true,
            sameLiveQuery: true,
          });

          const sourceBytes = new TextEncoder().encode(
            "# hosted boundary\nprivate payload",
          );
          expect(sourceBytes.byteLength).toBeLessThanOrEqual(64);
          const accepted = await postIngest(hostedHost, sourceBytes);
          expect(accepted.status).toBe(202);
          expect(await accepted.json()).toEqual({
            status: "accepted",
            jobId: "hosted-job-42",
            replayed: false,
          });
          expect(submitted).toEqual({
            body: sourceBytes,
            contentType: "text/markdown",
            clientId: expect.stringMatching(/^gbrain_cl_/),
            sourceId: "default",
            sourceUri: "https://ingest.example.test/runtime/42",
            slug: "meetings/runtime-ingest",
          });

          // A hosted admission response proves the legacy event was not used only
          // when the content-bearing Minion record is also absent.
          const legacyJobsAfterHostedAdmission = await hostedEngine.executeRaw<{
            n: number;
          }>(
            `SELECT count(*)::int AS n FROM minion_jobs WHERE name = 'ingest_capture'`,
          );
          expect(Number(legacyJobsAfterHostedAdmission[0]!.n)).toBe(0);

          submitMode = "reject";
          const rejected = await postIngest(hostedHost, "# rejected");
          expect(rejected.status).toBe(422);
          expect(await rejected.json()).toEqual({
            status: "rejected",
            code: "policy_violation__",
            message: "payload  denied by policy",
          });

          submitMode = "throw";
          const failedRuntime = await postIngest(
            hostedHost,
            "# runtime failure",
          );
          expect(failedRuntime.status).toBe(503);
          expect(await failedRuntime.json()).toEqual({
            status: "rejected",
            code: "runtime_failure",
            message: "Hosted ingestion is unavailable",
          });

          const deliveredCount = submitCalls;
          const oversized = await postIngest(hostedHost, new Uint8Array(65));
          expect(oversized.status).toBe(413);
          // The parser's bound is a privacy boundary: an oversized body must not
          // reach hosted admission, regardless of its byte contents.
          expect(submitCalls).toBe(deliveredCount);

          await hostedHost.handle.close();
          expect(runtimeCloseCalls).toBe(1);
          expect(hostedHost.handle.server.listening).toBe(false);
          hostedHost = undefined;

          // KTD1: omitting the additive runtime retains the legacy content-bearing
          // webhook route and its legacy response shape.
          legacyEngine = await createEngine(false);
          const legacyRoot = fs.mkdtempSync(
            path.join(os.tmpdir(), "gbrain-legacy-runtime-write-through-"),
          );
          try {
            await legacyEngine.setConfig("sync.repo_path", legacyRoot);
            legacyHost = await startHost(legacyEngine, undefined);
            const legacyAccepted = await postIngest(
              legacyHost,
              "# legacy route still queues",
            );
            expect(legacyAccepted.status).toBe(202);
            const legacyBody = (await legacyAccepted.json()) as {
              job_id?: number | string;
              content_hash?: string;
              source_id?: string;
            };
            expect(legacyBody.job_id).toBeDefined();
            expect(legacyBody.content_hash).toMatch(/^[a-f0-9]{64}$/);
            expect(legacyBody.source_id).toBe("default");
            const legacyJobs = await legacyEngine.executeRaw<{ n: number }>(
              `SELECT count(*)::int AS n FROM minion_jobs WHERE name = 'ingest_capture'`,
            );
            expect(Number(legacyJobs[0]!.n)).toBe(1);
            await legacyHost.handle.close();
            expect(legacyHost.handle.server.listening).toBe(false);
            legacyHost = undefined;
          } finally {
            fs.rmSync(legacyRoot, { recursive: true, force: true });
          }
        },
      );
    } finally {
      await closeHost(hostedHost);
      await closeHost(legacyHost);
      await hostedEngine?.disconnect();
      await legacyEngine?.disconnect();
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(writeThroughRoot, { recursive: true, force: true });
    }
  }, 90_000);
  test("on SIGTERM stops hosted HTTP, closes runtime before PGlite, releases its lock, and permits a fresh owner", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "gbrain-hosted-sigterm-"),
    );
    const databasePath = path.join(root, "brain.pglite");
    const eventsPath = path.join(root, "shutdown-events");
    const childPath = path.join(root, "host.ts");
    let child: Subprocess | undefined;
    let childExited = false;
    let reopened: PGLiteEngine | undefined;

    try {
      fs.writeFileSync(eventsPath, "", "utf8");
      fs.writeFileSync(
        childPath,
        `
import { once } from 'node:events';
import * as fs from 'node:fs';
import { PGLiteEngine } from ${JSON.stringify(new URL("../src/core/pglite-engine.ts", import.meta.url).href)};
import { createServeHttpOptions, runServeHttp } from ${JSON.stringify(new URL("../src/commands/serve-http.ts", import.meta.url).href)};

const [databasePath, eventsPath] = process.argv.slice(2);
if (!databasePath || !eventsPath) throw new Error('expected database and event paths');
const record = (event: string): void => fs.appendFileSync(eventsPath, event + '\\n');

class RecordingEngine extends PGLiteEngine {
  override async disconnect(): Promise<void> {
    record('engine-disconnect');
    await super.disconnect();
    record('lock-released');
  }
}

const engine = new RecordingEngine();
await engine.connect({ database_path: databasePath, liveQueries: true });
await engine.initSchema();
const handle = await runServeHttp(
  engine,
  createServeHttpOptions({
    port: 0,
    bind: '127.0.0.1',
    suppressBootstrapToken: true,
    hostedRuntimeFactory: async () => ({
      submit: async () => ({ status: 'accepted' as const, jobId: 'unused', replayed: false }),
      close: async () => { record('runtime-close'); },
    }),
  }),
);
handle.server.once('close', () => record('listener-stopped'));
if (!handle.server.listening) await once(handle.server, 'listening');
const address = handle.server.address();
if (!address || typeof address === 'string') throw new Error('host listener did not expose a TCP address');
console.log('GBRAIN_READY:' + address.port);
`,
        "utf8",
      );

      child = Bun.spawn(
        [process.execPath, childPath, databasePath, eventsPath],
        {
          cwd: new URL("..", import.meta.url).pathname,
          env: {
            ...process.env,
            HOME: root,
            GBRAIN_HOME: root,
            GBRAIN_PGLITE_SNAPSHOT: "",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      const childStdout = watchChildStdout(child);
      const port = await childStdout.ready;
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      expect(health.status).toBe(200);

      child.kill("SIGTERM");
      const exitCode = await child.exited;
      childExited = true;

      await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();

      const events = fs
        .readFileSync(eventsPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
      expect(events).toEqual(
        expect.arrayContaining([
          "listener-stopped",
          "runtime-close",
          "engine-disconnect",
          "lock-released",
        ]),
      );
      expect(events.indexOf("listener-stopped")).toBeLessThan(
        events.indexOf("engine-disconnect"),
      );
      expect(events.indexOf("runtime-close")).toBeLessThan(
        events.indexOf("engine-disconnect"),
      );
      expect(events.indexOf("engine-disconnect")).toBeLessThan(
        events.indexOf("lock-released"),
      );
      expect(exitCode).toBe(0);
      expect(fs.existsSync(path.join(databasePath, ".gbrain-lock"))).toBe(
        false,
      );

      reopened = new PGLiteEngine();
      await reopened.connect({ database_path: databasePath });
      await reopened.initSchema();
    } finally {
      if (child && !childExited) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* child already exited */
        }
        await child.exited;
      }
      await reopened?.disconnect();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);
  test("finishes an active hosted admission response before listener, runtime, and engine teardown", async () => {
    const home = fs.mkdtempSync(
      path.join(os.tmpdir(), "gbrain-hosted-active-close-"),
    );
    const events: string[] = [];
    const submitStarted = Promise.withResolvers<void>();
    const releaseSubmit = Promise.withResolvers<void>();
    let host: RunningHost | undefined;
    let engine: PGLiteEngine | undefined;
    let handleClose: Promise<void> | undefined;

    class RecordingEngine extends PGLiteEngine {
      override async disconnect(): Promise<void> {
        events.push("engine-disconnect");
        await super.disconnect();
      }
    }

    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        engine = new RecordingEngine();
        await engine.connect({ liveQueries: true });
        await engine.initSchema();

        const runtime: HostedIngestionRuntime = {
          submit: async (): Promise<HostedIngestionResult> => {
            events.push("submit-started");
            submitStarted.resolve();
            await releaseSubmit.promise;
            events.push("submit-finished");
            return {
              status: "accepted",
              jobId: "active-close-job",
              replayed: false,
            };
          },
          close: async (): Promise<void> => {
            events.push("runtime-close");
          },
        };
        host = await startHost(engine, async () => runtime);
        host.handle.server.once("close", () => events.push("listener-stopped"));

        const response = postIngest(host, "# active hosted request");
        await submitStarted.promise;

        handleClose = host.handle.close();
        // `close()` must not synchronously begin either owned-resource teardown
        // while the only active admission is still waiting for its decision.
        expect(events).toEqual(["submit-started"]);

        releaseSubmit.resolve();
        const completed = await response;
        expect(completed.status).toBe(202);
        expect(await completed.json()).toEqual({
          status: "accepted",
          jobId: "active-close-job",
          replayed: false,
        });

        await handleClose;
        expect(events).toEqual([
          "submit-started",
          "submit-finished",
          "listener-stopped",
          "runtime-close",
          "engine-disconnect",
        ]);
        host = undefined;
        engine = undefined;
      });
    } finally {
      releaseSubmit.resolve();
      if (handleClose) {
        await handleClose.catch(() => undefined);
      } else if (host) {
        await host.handle.close().catch(() => undefined);
      } else if (engine) {
        await engine.disconnect().catch(() => undefined);
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);

  test("on SIGTERM exposes a failed hosted close safely, exits nonzero, and still releases PGlite ownership", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "gbrain-hosted-sigterm-failure-"),
    );
    const databasePath = path.join(root, "brain.pglite");
    const eventsPath = path.join(root, "shutdown-events");
    const childPath = path.join(root, "host.ts");
    const canary = "hosted-close-canary-must-not-escape";
    let child: Subprocess | undefined;
    let childExited = false;
    let reopened: PGLiteEngine | undefined;

    try {
      fs.writeFileSync(eventsPath, "", "utf8");
      fs.writeFileSync(
        childPath,
        `
import { once } from 'node:events';
import * as fs from 'node:fs';
import { PGLiteEngine } from ${JSON.stringify(new URL("../src/core/pglite-engine.ts", import.meta.url).href)};
import { createServeHttpOptions, runServeHttp } from ${JSON.stringify(new URL("../src/commands/serve-http.ts", import.meta.url).href)};

const [databasePath, eventsPath, canary] = process.argv.slice(2);
if (!databasePath || !eventsPath || !canary) throw new Error('expected database, event, and canary paths');
const record = (event: string): void => fs.appendFileSync(eventsPath, event + '\\n');

class RecordingEngine extends PGLiteEngine {
  override async disconnect(): Promise<void> {
    record('engine-disconnect');
    await super.disconnect();
    record('lock-released');
  }
}

const engine = new RecordingEngine();
await engine.connect({ database_path: databasePath, liveQueries: true });
await engine.initSchema();
const handle = await runServeHttp(
  engine,
  createServeHttpOptions({
    port: 0,
    bind: '127.0.0.1',
    suppressBootstrapToken: true,
    hostedRuntimeFactory: async () => ({
      submit: async () => ({ status: 'accepted' as const, jobId: 'unused', replayed: false }),
      close: async () => {
        record('runtime-close');
        throw new Error(canary);
      },
    }),
  }),
);
handle.server.once('close', () => record('listener-stopped'));
if (!handle.server.listening) await once(handle.server, 'listening');
const address = handle.server.address();
if (!address || typeof address === 'string') throw new Error('host listener did not expose a TCP address');
console.log('GBRAIN_READY:' + address.port);
`,
        "utf8",
      );

      child = Bun.spawn(
        [process.execPath, childPath, databasePath, eventsPath, canary],
        {
          cwd: new URL("..", import.meta.url).pathname,
          env: {
            ...process.env,
            HOME: root,
            GBRAIN_HOME: root,
            GBRAIN_PGLITE_SNAPSHOT: "",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const childStdout = watchChildStdout(child);
      const stderr = child.stderr;
      if (typeof stderr === "number" || !stderr) {
        throw new Error("hosted SIGTERM child did not expose stderr");
      }
      const childStderr = new Response(stderr).text();

      const port = await childStdout.ready;
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      expect(health.status).toBe(200);

      child.kill("SIGTERM");
      const exitCode = await child.exited;
      childExited = true;
      const [stdout, stderrOutput] = await Promise.all([
        childStdout.complete,
        childStderr,
      ]);
      const events = fs
        .readFileSync(eventsPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);

      expect(events).toEqual(
        expect.arrayContaining([
          "listener-stopped",
          "runtime-close",
          "engine-disconnect",
          "lock-released",
        ]),
      );
      expect(events.indexOf("listener-stopped")).toBeLessThan(
        events.indexOf("runtime-close"),
      );
      expect(events.indexOf("runtime-close")).toBeLessThan(
        events.indexOf("engine-disconnect"),
      );
      expect(events.indexOf("engine-disconnect")).toBeLessThan(
        events.indexOf("lock-released"),
      );
      expect(`${stdout}\n${stderrOutput}\n${events.join("\n")}`).not.toContain(
        canary,
      );
      expect(fs.existsSync(path.join(databasePath, ".gbrain-lock"))).toBe(
        false,
      );

      reopened = new PGLiteEngine();
      await reopened.connect({ database_path: databasePath });
      await reopened.initSchema();

      expect(exitCode).not.toBe(0);
    } finally {
      if (child && !childExited) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* child already exited */
        }
        await child.exited;
      }
      await reopened?.disconnect();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);

  test("closes normally and disconnects the engine when a valid hosted runtime omits optional close", async () => {
    const home = fs.mkdtempSync(
      path.join(os.tmpdir(), "gbrain-hosted-optional-close-"),
    );
    const events: string[] = [];
    let host: RunningHost | undefined;
    let engine: PGLiteEngine | undefined;
    let closeAttempted = false;

    class RecordingEngine extends PGLiteEngine {
      override async disconnect(): Promise<void> {
        events.push("engine-disconnect");
        await super.disconnect();
      }
    }

    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        engine = new RecordingEngine();
        await engine.connect({ liveQueries: true });
        await engine.initSchema();

        const runtimeWithoutClose: HostedIngestionRuntime = {
          submit: async (): Promise<HostedIngestionResult> => ({
            status: "accepted",
            jobId: "optional-close-job",
            replayed: false,
          }),
        };
        host = await startHost(engine, async () => runtimeWithoutClose);

        closeAttempted = true;
        await expect(host.handle.close()).resolves.toBeUndefined();
        expect(events).toEqual(["engine-disconnect"]);
        host = undefined;
        engine = undefined;
      });
    } finally {
      if (!closeAttempted && host) {
        await host.handle.close().catch(() => undefined);
      } else if (!closeAttempted && engine) {
        await engine.disconnect().catch(() => undefined);
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);
});
