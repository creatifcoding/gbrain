import { Effect } from "effect";
import { describe, expect, spyOn, test } from "bun:test";
import type { Subprocess } from "bun";
import { once } from "node:events";
import { createHash } from "node:crypto";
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
import { withEnv } from "./helpers/with-env.ts";

const testEffect = <A>(evaluate: () => A | Promise<A>): Effect.Effect<A, Error> =>
  Effect.tryPromise({
    try: async () => await evaluate(),
    catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)),
  });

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
  ) => Effect.Effect<void, Error>,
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

  const rawHandle = (await Effect.runPromise(runServeHttp(engine,
  createServeHttpOptions({
    port: 0,
    bind: "127.0.0.1",
    suppressBootstrapToken: true,
    hostedRuntimeFactory,
    registerHostedRoutes,
  }),))) as ServeHttpHandle | undefined;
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
  headers: Readonly<Record<string, string | undefined>> = {},
): Promise<Response> {
  const requestHeaders = new Headers({
    authorization: `Bearer ${host.accessToken}`,
    "content-type": "text/markdown",
    "x-gbrain-source-id": "default",
    "x-gbrain-source-uri": "https://ingest.example.test/runtime/42",
    "x-gbrain-slug": "meetings/runtime-ingest",
  });
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) requestHeaders.delete(name);
    else requestHeaders.set(name, value);
  }
  return fetch(`${host.baseUrl}/ingest`, {
    method: "POST",
    headers: requestHeaders,
    body: typeof body === "string" ? body : new Uint8Array(body),
  });
}

async function closeHost(host: RunningHost | undefined): Promise<void> {
  if (host) await Effect.runPromise(host.handle.close);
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
const MAX_HOSTED_IDEMPOTENCY_KEY_BYTES = 255;
const HOSTED_ACCEPTED_JOB_ID = "job-0123456789abcdef-fedcba9876543210";
const HOSTED_REJECTION_MESSAGE = "Hosted ingestion was rejected";
const HOSTED_IDEMPOTENCY_CONFLICT_MESSAGE =
  "Idempotency key conflicts with an existing ingestion";
const RUNTIME_REJECTION_CANARY_TOKENS = [
  "BODY_CANARY",
  "URL_CANARY",
  "CRED_CANARY",
  "PATH_CANARY",
  "PROMPT_CANARY",
  "PROVIDER_EX_CANARY",
  "NEWLINE_CANARY",
  "CONTROL_CANARY",
] as const;
const untrustedRuntimeRejectionText = [
  `body=${RUNTIME_REJECTION_CANARY_TOKENS[0]}`,
  `url=https://provider.invalid/${RUNTIME_REJECTION_CANARY_TOKENS[1]}`,
  `credential=Bearer ${RUNTIME_REJECTION_CANARY_TOKENS[2]}`,
  `path=/private/${RUNTIME_REJECTION_CANARY_TOKENS[3]}`,
  `prompt=${RUNTIME_REJECTION_CANARY_TOKENS[4]}`,
  `ProviderError: ${RUNTIME_REJECTION_CANARY_TOKENS[5]}`,
  `${RUNTIME_REJECTION_CANARY_TOKENS[6]}\nsecond-line`,
  `${RUNTIME_REJECTION_CANARY_TOKENS[7]}\u0000\u0001\u001f\u007f`,
].join("\n");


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
          let submitMode:
            | "accept"
            | "reject"
            | "idempotencyConflict"
            | "throw" = "accept";
          let submitCalls = 0;
          let runtimeCloseCalls = 0;

          const hostedRuntimeFactory: HostedRuntimeFactory = (context) =>
            Effect.sync(() => {
              factoryContext = context;
              return {
                submit: (request: HostedIngestionRequest) =>
                  testEffect((): HostedIngestionResult => {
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
                        code: `untrusted-code:${untrustedRuntimeRejectionText}`,
                        statusCode: 503,
                      };
                    }
                    if (submitMode === "idempotencyConflict") {
                      return {
                        status: "rejected",
                        code: "idempotency_conflict",
                        statusCode: 503,
                      };
                    }
                    return {
                      status: "accepted",
                      jobId: HOSTED_ACCEPTED_JOB_ID,
                      replayed: false,
                    };
                  }),
                close: () => Effect.sync(() => {
                  runtimeCloseCalls += 1;
                }),
              };
            });

          hostedHost = await startHost(
            hostedEngine,
            hostedRuntimeFactory,
            (context) =>
              Effect.sync(() => {
                routeContext = context;
                context.app.get("/hosted-owner-proof", (_request, response) => {
                  response.status(200).json({
                    sameEngine: context.engine === hostedEngine,
                    sameLiveQuery:
                      context.liveQuery === hostedEngine!.getLiveQueryEngine(),
                  });
                });
              }),
          );

          if (!factoryContext)
            throw new Error("hosted runtime factory was not called");
          if (!routeContext)
            throw new Error(
              "hosted route registrar was not called before the listener became ready",
            );
          const writePortSlug = "meetings/runtime-write-port-receipt";
          const writeReceipt = await Effect.runPromise(
            factoryContext.writePort.putPage({
              slug: writePortSlug,
              content:
                "---\ntype: meeting\ntitle: Runtime write-port receipt\n---\n\nThe runtime owns this admitted write.\n",
              sourceId: "default",
              sourceKind: "runtime-fixture",
              sourceUri: "https://ingest.example.test/runtime/write-port",
              ingestedVia: "hosted-runtime-fixture",
              ingestedAt: "2026-07-11T10:15:33.789Z",
            }),
          );
          const canonicalWritePath = path.join(
            writeThroughRoot,
            `${writePortSlug}.md`,
          );
          const canonicalWriteBytes = fs.readFileSync(canonicalWritePath);
          expect(writeReceipt).toEqual({
            canonicalRelativePath: `${writePortSlug}.md`,
            contentDigest: createHash("sha256")
              .update(canonicalWriteBytes)
              .digest("hex"),
          });
          expect(factoryContext.liveQuery).toBe(
            hostedEngine.getLiveQueryEngine(),
          );
          expect(routeContext.engine).toBe(hostedEngine);
          expect(routeContext.liveQuery).toBe(
            hostedEngine.getLiveQueryEngine(),
          );
          await expect(routeContext.verifyBearer(hostedHost.accessToken)).resolves.toEqual({
            clientId: expect.stringMatching(/^gbrain_cl_/),
            scopes: ["read", "write"],
          });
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
            jobId: HOSTED_ACCEPTED_JOB_ID,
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
          expect(await rejected.json()).toEqual({
            status: "rejected",
            code: "admission_rejected",
            message: HOSTED_REJECTION_MESSAGE,
          });
          expect(rejected.status).toBe(422);

          submitMode = "idempotencyConflict";
          const idempotencyConflict = await postIngest(
            hostedHost,
            "# idempotency conflict",
          );
          expect(await idempotencyConflict.json()).toEqual({
            status: "rejected",
            code: "idempotency_conflict",
            message: HOSTED_IDEMPOTENCY_CONFLICT_MESSAGE,
          });
          expect(idempotencyConflict.status).toBe(409);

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

          await Effect.runPromise(hostedHost.handle.close);
          expect(runtimeCloseCalls).toBe(1);
          expect(hostedHost.handle.server.listening).toBe(false);
          hostedHost = undefined;
          hostedEngine = undefined;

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
            await Effect.runPromise(legacyHost.handle.close);
            expect(legacyHost.handle.server.listening).toBe(false);
            legacyHost = undefined;
            legacyEngine = undefined;
          } finally {
            fs.rmSync(legacyRoot, { recursive: true, force: true });
          }
        },
      );
    } finally {
      if (hostedHost) {
        await closeHost(hostedHost);
      } else if (hostedEngine) {
        await hostedEngine.disconnect();
      }
      if (legacyHost) {
        await closeHost(legacyHost);
      } else if (legacyEngine) {
        await legacyEngine.disconnect();
      }
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(writeThroughRoot, { recursive: true, force: true });
    }
  }, 90_000);

  test("pins authenticated sources, omits absent slugs, and projects untrusted admission results safely", async () => {
    const home = fs.mkdtempSync(
      path.join(os.tmpdir(), "gbrain-hosted-admission-contracts-"),
    );
    let engine: PGLiteEngine | undefined;
    let host: RunningHost | undefined;

    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        let outcome: HostedIngestionResult = {
          status: "accepted",
          jobId: HOSTED_ACCEPTED_JOB_ID,
          replayed: true,
        };
        let submitCalls = 0;
        const submittedSources: Array<{
          readonly sourceId: string;
          readonly slug?: string;
        }> = [];

        engine = await createEngine(true);
        host = await startHost(
          engine,
          () =>
            Effect.succeed({
              submit: (request) =>
                Effect.sync((): HostedIngestionResult => {
                  submitCalls += 1;
                  submittedSources.push(
                    request.source.slug === undefined
                      ? { sourceId: request.source.sourceId }
                      : {
                          sourceId: request.source.sourceId,
                          slug: request.source.slug,
                        },
                  );
                  return outcome;
                }),
            }),
        );

        const mismatchedSource = await postIngest(
          host,
          "# source mismatch",
          { "x-gbrain-source-id": "other-source" },
        );
        expect(mismatchedSource.status).toBe(403);
        expect(await mismatchedSource.json()).toEqual({
          status: "rejected",
          code: "source_scope_denied",
          message: "Hosted ingestion source is not authorized",
        });
        expect(submitCalls).toBe(0);

        const omittedSlug = await postIngest(host, "# omitted slug", {
          "x-gbrain-slug": undefined,
        });
        expect(omittedSlug.status).toBe(202);
        expect(await omittedSlug.json()).toEqual({
          status: "accepted",
          jobId: HOSTED_ACCEPTED_JOB_ID,
          replayed: true,
        });

        const emptySlug = await postIngest(host, "# empty slug", {
          "x-gbrain-slug": "",
        });
        expect(emptySlug.status).toBe(202);
        expect(await emptySlug.json()).toEqual({
          status: "accepted",
          jobId: HOSTED_ACCEPTED_JOB_ID,
          replayed: true,
        });
        expect(submittedSources).toEqual([
          { sourceId: "default" },
          { sourceId: "default" },
        ]);

        for (const unsafeJobId of [
          "not-a-job-id-CANARY",
          "job-0123456789abcdef-JOB_ID_CANARY",
        ]) {
          outcome = {
            status: "accepted",
            jobId: unsafeJobId,
            replayed: true,
          };
          const unsafeAccepted = await postIngest(
            host,
            "# unsafe accepted job ID",
          );
          expect(unsafeAccepted.status).toBe(503);
          const unsafeAcceptedBody = await unsafeAccepted.text();
          expect(unsafeAcceptedBody).not.toContain(unsafeJobId);
          expect(JSON.parse(unsafeAcceptedBody)).toEqual({
            status: "rejected",
            code: "runtime_failure",
            message: "Hosted ingestion is unavailable",
          });
        }

        outcome = {
          status: "rejected",
          code: "pii_detected",
          statusCode: 503,
          policyId: "network_ingest",
          policyVersion: "v1",
          disposition: "deny",
          findings: [
            {
              category: "credential",
              count: 2,
              confidence: 0.95,
              target: "body",
            },
            {
              category: "personal_data",
              count: 1,
              confidence: 0.9,
              target: "metadata",
              metadataField: "client_name",
            },
          ],
          nextAction: "redact_and_retry",
        };
        const safeDetails = await postIngest(host, "# safe rejection details");
        expect(safeDetails.status).toBe(422);
        expect(await safeDetails.json()).toEqual({
          status: "rejected",
          code: "pii_detected",
          message: "Hosted ingestion contains restricted personal data",
          policyId: "network_ingest",
          policyVersion: "v1",
          disposition: "deny",
          findings: [
            {
              category: "credential",
              count: 2,
              confidence: 0.95,
              target: "body",
            },
            {
              category: "personal_data",
              count: 1,
              confidence: 0.9,
              target: "metadata",
              metadataField: "client_name",
            },
          ],
          nextAction: "redact_and_retry",
        });

        outcome = {
          status: "rejected",
          code: "pii_detected",
          statusCode: 503,
          policyId: `unsafe-${RUNTIME_REJECTION_CANARY_TOKENS[3]}/path`,
          policyVersion: `unsafe-${RUNTIME_REJECTION_CANARY_TOKENS[4]}/version`,
          disposition: "allow" as never,
          findings: [
            {
              category: `unsafe-${RUNTIME_REJECTION_CANARY_TOKENS[0]}`,
              count: -1,
              confidence: Number.NaN,
              target: "invalid" as never,
              metadataField: `unsafe-${RUNTIME_REJECTION_CANARY_TOKENS[5]}`,
            },
          ],
          nextAction: `unsafe-${RUNTIME_REJECTION_CANARY_TOKENS[6]}/action`,
        };
        const invalidDetails = await postIngest(host, "# invalid rejection details");
        const invalidDetailsBody = await invalidDetails.text();
        expect(invalidDetails.status).toBe(422);
        for (const canary of RUNTIME_REJECTION_CANARY_TOKENS) {
          expect(invalidDetailsBody).not.toContain(canary);
        }
        expect(JSON.parse(invalidDetailsBody)).toEqual({
          status: "rejected",
          code: "pii_detected",
          message: "Hosted ingestion contains restricted personal data",
        });

        for (const [code, message] of [
          ["runtime_failure", "Hosted ingestion is unavailable"],
          [
            "publish_inconsistent",
            "Hosted ingestion publication is unavailable",
          ],
        ] as const) {
          outcome = {
            status: "rejected",
            code,
            statusCode: 422,
          };
          const rejected = await postIngest(host, `# ${code}`);
          expect(rejected.status).toBe(503);
          const rejectedBody = await rejected.text();
          expect(rejectedBody).not.toContain(
            RUNTIME_REJECTION_CANARY_TOKENS[0],
          );
          expect(JSON.parse(rejectedBody)).toEqual({
            status: "rejected",
            code,
            message,
          });
        }
      });
    } finally {
      if (host) {
        await closeHost(host);
      } else if (engine) {
        await engine.disconnect();
      }
      fs.rmSync(home, { recursive: true, force: true });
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
import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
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
const handle = await Effect.runPromise(runServeHttp(
  engine,
  createServeHttpOptions({
    port: 0,
    bind: '127.0.0.1',
    suppressBootstrapToken: true,
    hostedRuntimeFactory: () => Effect.succeed({
      submit: () => Effect.succeed({ status: 'accepted' as const, jobId: 'job-0123456789abcdef-fedcba9876543210', replayed: false }),
      close: () => Effect.sync(() => { record('runtime-close'); }),
    }),
  }),
));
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
          submit: () =>
            testEffect(async (): Promise<HostedIngestionResult> => {
              events.push("submit-started");
              submitStarted.resolve();
              await releaseSubmit.promise;
              events.push("submit-finished");
              return {
                status: "accepted",
                jobId: HOSTED_ACCEPTED_JOB_ID,
                replayed: false,
              };
            }),
          close: () =>
            Effect.sync(() => {
              events.push("runtime-close");
            }),
        };
        host = await startHost(engine, () => Effect.succeed(runtime));
        host.handle.server.once("close", () => events.push("listener-stopped"));

        const response = postIngest(host, "# active hosted request");
        await submitStarted.promise;

        handleClose = Effect.runPromise(host.handle.close);
        // `close()` must not synchronously begin either owned-resource teardown
        // while the only active admission is still waiting for its decision.
        expect(events).toEqual(["submit-started"]);

        releaseSubmit.resolve();
        const completed = await response;
        expect(completed.status).toBe(202);
        expect(await completed.json()).toEqual({
          status: "accepted",
          jobId: HOSTED_ACCEPTED_JOB_ID,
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
        await Effect.runPromise(host.handle.close).catch(() => undefined);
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
import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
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
const handle = await Effect.runPromise(runServeHttp(
  engine,
  createServeHttpOptions({
    port: 0,
    bind: '127.0.0.1',
    suppressBootstrapToken: true,
    hostedRuntimeFactory: () => Effect.succeed({
      submit: () => Effect.succeed({ status: 'accepted' as const, jobId: 'job-0123456789abcdef-fedcba9876543210', replayed: false }),
      close: () => Effect.sync(() => { record('runtime-close'); }).pipe(
        Effect.andThen(Effect.fail(new Error(canary))),
      ),
    }),
  }),
));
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

  test("on SIGTERM retries a worker drain timeout close without a second signal, exits nonzero, and releases PGlite ownership", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "gbrain-hosted-sigterm-worker-drain-retry-"),
    );
    const databasePath = path.join(root, "brain.pglite");
    const eventsPath = path.join(root, "shutdown-events");
    const childPath = path.join(root, "host.ts");
    const canary = "worker-drain-timeout-canary-must-not-escape";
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
import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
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
let closeCalls = 0;
const handle = await Effect.runPromise(runServeHttp(
  engine,
  createServeHttpOptions({
    port: 0,
    bind: '127.0.0.1',
    suppressBootstrapToken: true,
    hostedRuntimeFactory: () => Effect.succeed({
      submit: () => Effect.succeed({ status: 'accepted' as const, jobId: 'job-0123456789abcdef-fedcba9876543210', replayed: false }),
      close: () => Effect.try({
        try: () => {
          closeCalls += 1;
          record('runtime-close-' + closeCalls);
          if (closeCalls === 1) {
            throw Object.assign(new Error(canary), {
              reasonCode: 'worker_drain_timeout',
            });
          }
        },
        catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)),
      }),
    }),
  }),
));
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

      expect(events).toEqual([
        "listener-stopped",
        "runtime-close-1",
        "runtime-close-2",
        "engine-disconnect",
        "lock-released",
      ]);
      expect(events.indexOf("listener-stopped")).toBeLessThan(
        events.indexOf("engine-disconnect"),
      );
      expect(events.indexOf("runtime-close-2")).toBeLessThan(
        events.indexOf("engine-disconnect"),
      );
      expect(stderrOutput).toContain("[serve-http] shutdown cleanup failed");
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

  test("forwards a byte-bounded preferred idempotency key unchanged, rejects oversized keys before admission, and never exposes them", async () => {
    const home = fs.mkdtempSync(
      path.join(os.tmpdir(), "gbrain-hosted-idempotency-home-"),
    );
    const preferredKey = `preferred-${"p".repeat(238)}-CANARY`;
    const fallbackKey = `fallback-${"f".repeat(239)}-CANARY`;
    const oversizedPreferredKey =
      `${preferredKey}-${"p".repeat(300)}-OVERLONG_CANARY`;
    const oversizedFallbackKey =
      `${fallbackKey}-${"f".repeat(300)}-OVERLONG_CANARY`;
    const suppliedKeys = [
      preferredKey,
      fallbackKey,
      oversizedPreferredKey,
      oversizedFallbackKey,
    ];
    const logSpies = [
      spyOn(console, "debug"),
      spyOn(console, "info"),
      spyOn(console, "log"),
      spyOn(console, "warn"),
      spyOn(console, "error"),
    ];
    let engine: PGLiteEngine | undefined;
    let host: RunningHost | undefined;

    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        expect(new TextEncoder().encode(preferredKey).byteLength).toBe(
          MAX_HOSTED_IDEMPOTENCY_KEY_BYTES,
        );
        expect(new TextEncoder().encode(fallbackKey).byteLength).toBe(
          MAX_HOSTED_IDEMPOTENCY_KEY_BYTES,
        );
        expect(
          new TextEncoder().encode(oversizedPreferredKey).byteLength,
        ).toBeGreaterThan(MAX_HOSTED_IDEMPOTENCY_KEY_BYTES);

        engine = await createEngine(true);
        const received: Array<{ readonly idempotencyKey?: string }> = [];
        host = await startHost(
          engine,
          () =>
            Effect.succeed({
              submit: (request) =>
                Effect.sync(() => {
                  received.push(
                    request.idempotencyKey === undefined
                      ? {}
                      : { idempotencyKey: request.idempotencyKey },
                  );
                  return {
                    status: "accepted" as const,
                    jobId: `job-0123456789abcdef-${received.length
                      .toString(16)
                      .padStart(16, "0")}`,
                    replayed: false,
                  };
                }),
            }),
        );

        const preferred = await postIngest(host, "# preferred", {
          "idempotency-key": preferredKey,
          "x-gbrain-idempotency-key": fallbackKey,
        });
        expect(preferred.status).toBe(202);
        const preferredBody = await preferred.text();
        expect(preferredBody).not.toContain(preferredKey);
        expect(preferredBody).not.toContain(fallbackKey);
        expect(received[0]).toEqual({
          idempotencyKey: preferredKey,
        });

        const fallback = await postIngest(host, "# fallback", {
          "x-gbrain-idempotency-key": fallbackKey,
        });
        expect(fallback.status).toBe(202);
        expect(await fallback.text()).not.toContain(fallbackKey);
        expect(received[1]).toEqual({
          idempotencyKey: fallbackKey,
        });

        const absent = await postIngest(host, "# no idempotency header");
        expect(absent.status).toBe(202);
        expect(received[2]).toEqual({});
        expect(await absent.text()).not.toContain("CANARY");

        const admittedRequests = received.length;
        const oversized = await postIngest(host, "# oversized idempotency", {
          "idempotency-key": oversizedPreferredKey,
          "x-gbrain-idempotency-key": oversizedFallbackKey,
        });
        expect(oversized.status).toBeGreaterThanOrEqual(400);
        expect(oversized.status).toBeLessThan(500);
        expect(received).toHaveLength(admittedRequests);
        const oversizedBody = await oversized.text();
        expect(oversizedBody).not.toContain(oversizedPreferredKey);
        expect(oversizedBody).not.toContain(oversizedFallbackKey);

        const emitted = logSpies
          .flatMap((spy) =>
            spy.mock.calls.map((args) => args.map(String).join(" ")),
          )
          .join("\n");
        for (const key of suppliedKeys) {
          expect(emitted).not.toContain(key);
        }

        await Effect.runPromise(host.handle.close);
        host = undefined;
        engine = undefined;
      });
    } finally {
      for (const spy of logSpies) spy.mockRestore();
      if (host) await Effect.runPromise(host.handle.close).catch(() => undefined);
      else if (engine) await engine.disconnect().catch(() => undefined);
      fs.rmSync(home, { recursive: true, force: true });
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
          submit: () =>
            Effect.succeed({
              status: "accepted",
              jobId: HOSTED_ACCEPTED_JOB_ID,
              replayed: false,
            }),
        };
        host = await startHost(engine, () => Effect.succeed(runtimeWithoutClose));

        closeAttempted = true;
        await expect(Effect.runPromise(host.handle.close)).resolves.toBeUndefined();
        expect(events).toEqual(["engine-disconnect"]);
        host = undefined;
        engine = undefined;
      });
    } finally {
      if (!closeAttempted && host) {
        await Effect.runPromise(host.handle.close).catch(() => undefined);
      } else if (!closeAttempted && engine) {
        await engine.disconnect().catch(() => undefined);
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);
});
