import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import matter from "gray-matter";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PGLiteEngine } from "../src/core/pglite-engine.ts";
import { createHostedWritePort } from "../src/core/hosted-write-port.ts";
import {
  __setEmbedTransportForTests,
  configureGateway,
  resetGateway,
} from "../src/core/ai/gateway.ts";
import {
  __resetFactsQueueForTests,
  getFactsQueue,
} from "../src/core/facts/queue.ts";
import { runPostWriteLint } from "../src/core/output/post-write.ts";
import { dispatchToolCall } from "../src/mcp/dispatch.ts";
import { resolvePageFilePath } from "../src/core/markdown.ts";
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from "../src/core/facts-fence.ts";
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from "../src/core/takes-fence.ts";
import { resetPgliteState } from "./helpers/reset-pglite.ts";
import { withEnv } from "./helpers/with-env.ts";

let engine: PGLiteEngine;
let tmpRoot: string;
let brainDir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ liveQueries: true });
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
  resetGateway();
  __resetFactsQueueForTests();
}, 30_000);

beforeEach(async () => {
  await resetPgliteState(engine);
  resetGateway();
  __resetFactsQueueForTests();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gbrain-hosted-write-port-"));
  brainDir = path.join(tmpRoot, "brain");
  fs.mkdirSync(brainDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  __setEmbedTransportForTests(null);
  resetGateway();
  __resetFactsQueueForTests();
});

async function withIsolatedHome<T>(
  run: (home: string) => Promise<T>,
): Promise<T> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "gbrain-hosted-home-"));
  try {
    return await withEnv({ GBRAIN_HOME: home }, () => run(home));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const admittedMarkdown = `---
type: meeting
title: Hosted admission record
labels:
  - externally-admitted
  - ordinary-frontmatter
---

This externally admitted meeting record contains a deliberately uncited factual statement that is long enough to exercise the post-write validator.

It refers to [a related person](people/hosted-target).

## Timeline

- **2026-07-10** | Hosted admission received
`;



function fakeEmbeddingBatch(count: number) {
  return {
    embeddings: Array.from({ length: count }, () =>
      Array.from({ length: 1280 }, () => 0.1),
    ),
  };
}


describe("hosted admitted write port", () => {
  test("rejects a malformed timestamp before it can create a page row or canonical markdown", async () => {
    await withIsolatedHome(async () => {
      const slug = "meetings/hosted-invalid-timestamp";
      await engine.setConfig("sync.repo_path", brainDir);

      await expect(
        createHostedWritePort(engine).putPage({
          slug,
          content: admittedMarkdown,
          sourceId: "default",
          sourceKind: "webhook",
          ingestedAt: "2026-07-11T10:15:30+01:00",
        }),
      ).rejects.toMatchObject({ code: "invalid_params" });

      expect(
        await engine.getPage(slug, { sourceId: "default" }),
      ).toBeNull();
      expect(
        fs.existsSync(resolvePageFilePath(brainDir, slug, "default")),
      ).toBe(false);
    });
  });

  test.each([
    {
      field: "sourceKind",
      sourceKind: "",
      ingestedVia: "hosted-admission",
    },
    {
      field: "ingestedVia",
      sourceKind: "hosted-webhook",
      ingestedVia: "",
    },
  ])(
    "rejects an empty admitted $field before it can persist a row or canonical artifact",
    async ({ sourceKind, ingestedVia }) => {
      await withIsolatedHome(async () => {
        const slug = `meetings/empty-admitted-${sourceKind || "kind"}-${ingestedVia || "via"}`;
        await engine.setConfig("sync.repo_path", brainDir);

        await expect(
          createHostedWritePort(engine).putPage({
            slug,
            content: admittedMarkdown,
            sourceId: "default",
            sourceKind,
            ingestedVia,
            ingestedAt: "2026-07-11T10:15:30.123Z",
          }),
        ).rejects.toMatchObject({ code: "invalid_params" });

        expect(
          await engine.getPage(slug, { sourceId: "default" }),
        ).toBeNull();
        expect(
          fs.existsSync(resolvePageFilePath(brainDir, slug, "default")),
        ).toBe(false);
      });
    },
  );

  test("normalizes a present-empty sourceUri to absent provenance or rejects it before storage", async () => {
    await withIsolatedHome(async () => {
      const slug = "meetings/blank-optional-source-uri";
      await engine.setConfig("sync.repo_path", brainDir);

      let receipt: { canonicalRelativePath: string; contentDigest: string };
      try {
        receipt = await createHostedWritePort(engine).putPage({
          slug,
          content: admittedMarkdown,
          sourceId: "default",
          sourceKind: "hosted-webhook",
          sourceUri: " \t ",
          ingestedVia: "hosted-admission",
          ingestedAt: "2026-07-11T10:15:30.123Z",
        });
      } catch (error) {
        expect(error).toMatchObject({ code: "invalid_params" });
        expect(
          await engine.getPage(slug, { sourceId: "default" }),
        ).toBeNull();
        expect(
          fs.existsSync(resolvePageFilePath(brainDir, slug, "default")),
        ).toBe(false);
        return;
      }

      const rows = await engine.executeRaw<{ source_uri: string | null }>(
        `SELECT source_uri FROM pages WHERE source_id = $1 AND slug = $2`,
        ["default", slug],
      );
      expect(rows).toEqual([{ source_uri: null }]);

      const canonicalBytes = fs.readFileSync(
        path.join(brainDir, receipt.canonicalRelativePath),
      );
      expect(matter(canonicalBytes.toString("utf8")).data).not.toHaveProperty(
        "source_uri",
      );
      expect(receipt.contentDigest).toBe(
        createHash("sha256").update(canonicalBytes).digest("hex"),
      );
    });
  });
  test("rejects direct remote put_page in admission-only mode before it can persist caller-supplied content", async () => {
    await withIsolatedHome(async () => {
      const result = await dispatchToolCall(
        engine,
        "put_page",
        {
          slug: "meetings/forged-remote-write",
          content: admittedMarkdown,
          source_kind: "forged-client-provenance",
          source_uri: "https://attacker.invalid/forged",
          ingested_via: "forged-client-provenance",
        },
        { remote: true, hostedAdmissionOnly: true, sourceId: "default" },
      );

      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text)).toEqual({
        error: "permission_denied",
        message: "put_page is unavailable on the hosted admission-only path",
      });
      expect(
        await engine.getPage("meetings/forged-remote-write", {
          sourceId: "default",
        }),
      ).toBeNull();
    });
  });
  test("rejects remote delete_page in admission-only mode without soft-deleting the admitted page", async () => {
    await withIsolatedHome(async () => {
      const slug = "meetings/admission-only-delete-target";
      const compiledTruth =
        "The admitted page must remain readable after a remote delete attempt.";
      await engine.putPage(
        slug,
        {
          type: "meeting",
          title: "Admission-only delete target",
          compiled_truth: compiledTruth,
          timeline: "",
        },
        { sourceId: "default" },
      );

      const result = await dispatchToolCall(
        engine,
        "delete_page",
        { slug },
        { remote: true, hostedAdmissionOnly: true, sourceId: "default" },
      );

      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({
        error: "permission_denied",
      });
      expect(
        (await engine.getPage(slug, { sourceId: "default" }))?.compiled_truth,
      ).toBe(compiledTruth);
    });
  });
  test.each([
    "pause_job",
    "resume_job",
    "replay_job",
    "send_job_message",
    "reload_schema_pack",
  ])(
    "rejects remote %s in admission-only mode before parameter validation or handler execution",
    async (name) => {
      const result = await dispatchToolCall(
        engine,
        name,
        {},
        { remote: true, hostedAdmissionOnly: true, sourceId: "default" },
      );

      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text)).toEqual({
        error: "permission_denied",
        message: `${name} is unavailable on the hosted admission-only path`,
      });
    },
  );


  test("forces lexical-only storage and returns a canonical receipt for an admitted hosted write", async () => {
    await withIsolatedHome(async (home) => {
      await engine.setConfig("sync.repo_path", brainDir);
      // Every legacy post-hook is explicitly enabled. Their absence below must
      // come from the admitted-write policy, never from an ambient default.
      await engine.setConfig("auto_link", "true");
      await engine.setConfig("auto_timeline", "true");
      await engine.setConfig("facts.extraction_enabled", "true");
      await engine.setConfig("auto_chronicle", "true");
      await engine.setConfig("writer.lint_on_put_page", "true");
      await engine.putPage(
        "people/hosted-target",
        {
          type: "person",
          title: "Hosted target",
          compiled_truth: "Target page.",
          timeline: "",
        },
        { sourceId: "default" },
      );
      let embeddingAttempts = 0;
      configureGateway({
        embedding_model: "openai:text-embedding-3-large",
        embedding_dimensions: 1280,
        env: { OPENAI_API_KEY: "synthetic-hosted-write-port-test-key" },
      });
      __setEmbedTransportForTests(
        (async ({ values }: { values: readonly string[] }) => {
          embeddingAttempts += 1;
          return fakeEmbeddingBatch(values.length);
        }) as never,
      );


      const slug = "meetings/hosted-admission-record";
      const ingestedAt = "2026-07-11T10:15:30.123Z";
      const result = await createHostedWritePort(engine).putPage({
        slug,
        content: admittedMarkdown,
        sourceId: "default",
        sourceKind: "webhook",
        sourceUri: "https://ingest.example.test/records/42",
        ingestedVia: "brain-admission",
        ingestedAt,
      });

      const provenance = await engine.executeRaw<{
        source_kind: string | null;
        source_uri: string | null;
        ingested_via: string | null;
        ingested_at: Date | string | null;
      }>(
        `SELECT source_kind, source_uri, ingested_via, ingested_at
           FROM pages
          WHERE source_id = $1 AND slug = $2`,
        ["default", slug],
      );
      expect(provenance).toHaveLength(1);
      expect(provenance[0]).toMatchObject({
        source_kind: "webhook",
        source_uri: "https://ingest.example.test/records/42",
        ingested_via: "brain-admission",
      });
      const persistedIngestedAt = provenance[0]!.ingested_at;
      expect(
        persistedIngestedAt instanceof Date
          ? persistedIngestedAt.toISOString()
          : persistedIngestedAt,
      ).toBe(ingestedAt);

      const chunks = await engine.executeRaw<{
        chunks: number;
        embedded: number;
      }>(
        `SELECT count(*)::int AS chunks, count(ch.embedding)::int AS embedded
           FROM content_chunks ch
           JOIN pages p ON p.id = ch.page_id
          WHERE p.source_id = $1 AND p.slug = $2`,
        ["default", slug],
      );
      expect(Number(chunks[0]!.chunks)).toBeGreaterThan(0);
      expect(Number(chunks[0]!.embedded)).toBe(0);
      expect(embeddingAttempts).toBe(0);

      // auto-link and auto-timeline are intentionally enabled above; remote
      // admitted content must not create either derived projection.
      expect(await engine.getLinks(slug, { sourceId: "default" })).toEqual([]);
      expect(await engine.getTimeline(slug, { sourceId: "default" })).toEqual(
        [],
      );

      const chronicleJobs = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM minion_jobs WHERE name = 'chronicle_extract'`,
      );
      expect(Number(chronicleJobs[0]!.n)).toBe(0);

      // Facts is an in-process asynchronous queue, so its observable contract
      // is zero accepted work immediately after the admitted write returns.
      expect(getFactsQueue().getCounters().enqueued).toBe(0);
      expect(getFactsQueue().pendingCount()).toBe(0);
      expect(getFactsQueue().inflightCount()).toBe(0);

      // The fixture is deliberately lintable. A legacy post-write lint would
      // record both a durable ingest log and a local lint record; neither is
      // permitted for hosted admitted content.
      const lintPreview = await runPostWriteLint(engine, slug, {
        force: true,
        noLog: true,
      });
      expect(lintPreview.findings.length).toBeGreaterThan(0);
      const lintRows = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM ingest_log WHERE source_type = 'writer_lint'`,
      );
      expect(Number(lintRows[0]!.n)).toBe(0);
      expect(
        fs.existsSync(path.join(home, ".gbrain", "validator-lint.jsonl")),
      ).toBe(false);

      const canonicalRelativePath = `${slug}.md`;
      const writtenPath = path.join(brainDir, canonicalRelativePath);
      expect(fs.existsSync(writtenPath)).toBe(true);
      const canonicalBytes = fs.readFileSync(writtenPath);
      const rendered = canonicalBytes.toString("utf8");
      const renderedFrontmatter = matter(rendered).data as Record<string, unknown>;
      expect(renderedFrontmatter).toMatchObject({
        source_kind: "webhook",
        source_uri: "https://ingest.example.test/records/42",
        ingested_via: "brain-admission",
        ingested_at: ingestedAt,
      });
      expect(result).toEqual({
        canonicalRelativePath,
        contentDigest: createHash("sha256").update(canonicalBytes).digest("hex"),
      });
      expect(rendered).toContain("Hosted admission received");
      expect(
        fs
          .readdirSync(path.dirname(writtenPath))
          .some((name) => name.includes(".tmp.")),
      ).toBe(false);
    });
  });

  test("uses only admitted provenance and removes authority-absent keys from the row and canonical artifact", async () => {
    await withIsolatedHome(async () => {
      const slug = "meetings/closed-provenance-keys";
      const ingestedAt = "2026-07-11T10:15:32.456Z";
      const forgedMarkdown = `---
type: note
title: Closed provenance keys
source_kind: forged-markdown-kind
source_uri: https://attacker.invalid/forged-source
ingested_via: forged-markdown-via
ingested_at: "2001-02-03T04:05:06.789Z"
---

The hosted admission path must not preserve caller-owned provenance.`;
      await engine.setConfig("sync.repo_path", brainDir);

      const receipt = await createHostedWritePort(engine).putPage({
        slug,
        content: forgedMarkdown,
        sourceId: "default",
        sourceKind: "hosted-webhook",
        ingestedVia: "hosted-admission",
        ingestedAt,
      });

      const rows = await engine.executeRaw<{
        source_kind: string | null;
        source_uri: string | null;
        ingested_via: string | null;
        ingested_at: Date | string | null;
        frontmatter: Record<string, unknown> | string;
      }>(
        `SELECT source_kind, source_uri, ingested_via, ingested_at, frontmatter
           FROM pages
          WHERE source_id = $1 AND slug = $2`,
        ["default", slug],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        source_kind: "hosted-webhook",
        source_uri: null,
        ingested_via: "hosted-admission",
      });
      const storedIngestedAt = rows[0]!.ingested_at;
      expect(
        storedIngestedAt instanceof Date
          ? storedIngestedAt.toISOString()
          : storedIngestedAt,
      ).toBe(ingestedAt);
      const rowFrontmatter =
        typeof rows[0]!.frontmatter === "string"
          ? JSON.parse(rows[0]!.frontmatter)
          : rows[0]!.frontmatter;
      expect(rowFrontmatter).not.toHaveProperty("source_uri");
      expect([undefined, "hosted-webhook"]).toContain(
        rowFrontmatter.source_kind,
      );
      expect([undefined, "hosted-admission"]).toContain(
        rowFrontmatter.ingested_via,
      );
      expect([undefined, ingestedAt]).toContain(rowFrontmatter.ingested_at);

      const canonicalBytes = fs.readFileSync(
        path.join(brainDir, receipt.canonicalRelativePath),
      );
      expect(matter(canonicalBytes.toString("utf8")).data).toEqual({
        type: "note",
        title: "Closed provenance keys",
        source_kind: "hosted-webhook",
        ingested_via: "hosted-admission",
        ingested_at: ingestedAt,
      });
      expect(receipt.contentDigest).toBe(
        createHash("sha256").update(canonicalBytes).digest("hex"),
      );
    });
  });

  test("surfaces write-through failure even though the index import completed", async () => {
    await withIsolatedHome(async () => {
      const slug = "meetings/hosted-write-through-failure";
      await expect(
        createHostedWritePort(engine).putPage({
          slug,
          content: admittedMarkdown,
          sourceId: "default",
          sourceKind: "webhook",
          sourceUri: "https://ingest.example.test/records/43",
          ingestedVia: "brain-admission",
          ingestedAt: "2026-07-11T10:15:31.123Z",
        }),
      ).rejects.toMatchObject({
        code: "storage_error",
        message: "Hosted admitted write-through failed",
      });

      // The caller receives the fatal error instead of a false success, while
      // retaining the imported row needed for deterministic retry/reconciliation.
      expect(
        await engine.getPage(slug, { sourceId: "default" }),
      ).not.toBeNull();
    });
  });

  test("gives remote history the same public-only facts and no-takes body as remote get_page", async () => {
    const slug = "people/remote-history-privacy";
    const worldFact = "WORLD_HISTORY_FACT";
    const privateFact = "PRIVATE_HISTORY_FACT";
    const privateTake = "PRIVATE_HISTORY_TAKE";
    const compiledTruth = `# Remote history privacy

Public prose survives the remote read.

## Facts

${FACTS_FENCE_BEGIN}
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | ${worldFact} | fact | 1.0 | world | high | 2026-01-01 |  | source |  |
| 2 | ${privateFact} | fact | 1.0 | private | high | 2026-01-01 |  | source |  |
${FACTS_FENCE_END}

## Takes

${TAKES_FENCE_BEGIN}
| # | claim | kind | who | weight | since | source |
|---|-------|------|-----|--------|-------|--------|
| 1 | ${privateTake} | take | brain | 0.9 | 2026-01-01 | source |
${TAKES_FENCE_END}
`;
    await engine.putPage(
      slug,
      {
        type: "person",
        title: "Remote history privacy",
        compiled_truth: compiledTruth,
        timeline: "",
      },
      { sourceId: "default" },
    );
    await engine.createVersion(slug, { sourceId: "default" });

    const currentResult = await dispatchToolCall(
      engine,
      "get_page",
      { slug },
      { remote: true, takesHoldersAllowList: ["world"], sourceId: "default" },
    );
    const historyResult = await dispatchToolCall(
      engine,
      "get_versions",
      { slug },
      { remote: true, takesHoldersAllowList: ["world"], sourceId: "default" },
    );
    expect(currentResult.isError).toBeFalsy();
    expect(historyResult.isError).toBeFalsy();
    const current = JSON.parse(currentResult.content[0]!.text) as {
      compiled_truth: string;
    };
    const history = JSON.parse(historyResult.content[0]!.text) as Array<{
      compiled_truth: string;
    }>;

    expect(history.length).toBeGreaterThan(0);
    for (const version of history) {
      expect(version.compiled_truth).toBe(current.compiled_truth);
      expect(version.compiled_truth).toContain(worldFact);
      expect(version.compiled_truth).not.toContain(privateFact);
      expect(version.compiled_truth).not.toContain(privateTake);
      expect(version.compiled_truth).not.toContain(TAKES_FENCE_BEGIN);
    }
  });

  test("keeps a default PGlite connection usable without installing a live query engine", async () => {
    const defaultEngine = new PGLiteEngine();
    try {
      await defaultEngine.connect({});
      await defaultEngine.initSchema();
      expect(defaultEngine.getLiveQueryEngine()).toBeUndefined();

      await defaultEngine.putPage(
        "meetings/default-non-live",
        {
          type: "meeting",
          title: "Default non-live",
          compiled_truth:
            "Ordinary pages remain usable without hosted live queries.",
          timeline: "",
        },
        { sourceId: "default" },
      );
      expect(
        (
          await defaultEngine.getPage("meetings/default-non-live", {
            sourceId: "default",
          })
        )?.compiled_truth,
      ).toBe("Ordinary pages remain usable without hosted live queries.");
    } finally {
      await defaultEngine.disconnect();
    }
  }, 60_000);
  test("closes and clears an assigned PGlite client when live-query construction fails", async () => {
    const databasePath = fs.mkdtempSync(
      path.join(os.tmpdir(), "gbrain-hosted-live-failure-"),
    );
    const faultingEngine = new PGLiteEngine();
    let reopened: PGLiteEngine | undefined;
    let closeCalls = 0;
    const faultingSeam = faultingEngine as unknown as {
      makeLiveQueryEngine(db: { close(): Promise<void> }): never;
    };
    const originalMakeLiveQueryEngine = faultingSeam.makeLiveQueryEngine;
    faultingSeam.makeLiveQueryEngine = (db) => {
      const close = db.close.bind(db);
      db.close = async () => {
        closeCalls += 1;
        await close();
      };
      throw new Error("injected live-query construction failure");
    };

    try {
      await expect(
        faultingEngine.connect({
          database_path: databasePath,
          liveQueries: true,
        }),
      ).rejects.toThrow("injected live-query construction failure");

      expect(closeCalls).toBe(1);
      expect(() => faultingEngine.db).toThrow(
        "PGLite not connected. Call connect() first.",
      );
      expect(fs.existsSync(path.join(databasePath, ".gbrain-lock"))).toBe(
        false,
      );

      reopened = new PGLiteEngine();
      await reopened.connect({
        database_path: databasePath,
        liveQueries: true,
      });
      await reopened.initSchema();
      await reopened.putPage(
        "meetings/reopened-after-live-fault",
        {
          type: "meeting",
          title: "Reopened after live fault",
          compiled_truth:
            "A fresh owner can use the persistent database after the failed live setup.",
          timeline: "",
        },
        { sourceId: "default" },
      );
      expect(
        (
          await reopened.getPage("meetings/reopened-after-live-fault", {
            sourceId: "default",
          })
        )?.compiled_truth,
      ).toBe(
        "A fresh owner can use the persistent database after the failed live setup.",
      );
    } finally {
      faultingSeam.makeLiveQueryEngine = originalMakeLiveQueryEngine;
      await faultingEngine.disconnect();
      await reopened?.disconnect();
      fs.rmSync(databasePath, { recursive: true, force: true });
    }
  }, 60_000);

  test("uses the owning PGlite client for live updates and releases its subscription and database lock on disconnect", async () => {
    const databasePath = fs.mkdtempSync(
      path.join(os.tmpdir(), "gbrain-hosted-live-"),
    );
    const liveEngine = new PGLiteEngine();
    let reopened: PGLiteEngine | undefined;
    try {
      await liveEngine.connect({
        database_path: databasePath,
        liveQueries: true,
      });
      await liveEngine.initSchema();
      const liveQuery = liveEngine.getLiveQueryEngine();
      if (!liveQuery)
        throw new Error(
          "live query engine was not installed for the owning PGlite client",
        );

      const slug = "meetings/live-query-observation";
      let observed: readonly { slug: string }[] = [];
      let signalWrite!: () => void;
      const changed = new Promise<void>((resolve) => {
        signalWrite = resolve;
      });
      const subscription = await liveQuery.query<{ slug: string }>(
        "SELECT slug FROM pages ORDER BY slug",
        [],
        (rows) => {
          observed = rows;
          if (rows.some((row) => row.slug === slug)) signalWrite();
        },
      );

      expect(subscription.initialResults).toEqual([]);
      await liveEngine.putPage(
        slug,
        {
          type: "meeting",
          title: "Live query observation",
          compiled_truth: "The owner query receives this committed change.",
          timeline: "",
        },
        { sourceId: "default" },
      );
      await changed;
      expect(observed.map((row) => row.slug)).toContain(slug);
      expect((await subscription.refresh()).map((row) => row.slug)).toContain(
        slug,
      );

      // Deliberately leave the subscription active. The engine owns its live
      // client and must finalize it before releasing the persistent lock.
      await liveEngine.disconnect();
      reopened = new PGLiteEngine();
      await reopened.connect({
        database_path: databasePath,
        liveQueries: true,
      });
      expect(
        await reopened.getPage(slug, { sourceId: "default" }),
      ).not.toBeNull();
    } finally {
      await liveEngine.disconnect();
      await reopened?.disconnect();
      fs.rmSync(databasePath, { recursive: true, force: true });
    }
  }, 60_000);
});
