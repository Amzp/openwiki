import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { OpenWikiLocalShellBackend } from "../../../../src/agent/docs-only-backend.ts";
import { GroundedWikiSession } from "../../../../src/claims/brains/code/session.ts";
import { ClaimsStore } from "../../../../src/claims/brains/code/store.ts";
import type { PageClaims } from "../../../../src/claims/brains/code/types.ts";
import type {
  EvidenceResolver,
  ResolvedEvidence,
} from "../../../../src/claims/core/types.ts";

const PAGE = "/openwiki/page.md";
const RESOURCE = "repo://src/queue.ts#dequeue";
const OTHER_RESOURCE = "repo://src/queue.ts#enqueue";
const FIFO = "Tasks are processed FIFO.";
const PRIORITY = "Tasks are selected according to configured priority.";
const OUTSIDE = "The queue accepts tasks.";

describe("GroundedWikiSession", () => {
  let rootDir: string;
  let store: ClaimsStore;
  let backend: OpenWikiLocalShellBackend;
  let versions: Map<string, string>;
  let resolver: EvidenceResolver;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), "openwiki-grounded-session-"));
    store = new ClaimsStore(rootDir);
    backend = new OpenWikiLocalShellBackend({
      docsOnly: true,
      outputMode: "repository",
      rootDir,
      virtualMode: true,
    });
    versions = new Map([
      [RESOURCE, "version:1"],
      [OTHER_RESOURCE, "version:1"],
    ]);
    resolver = {
      resolve(resource): Promise<ResolvedEvidence | null> {
        const version = versions.get(resource);
        return Promise.resolve(
          version
            ? { evidence: { resource, version }, content: `source:${version}` }
            : null,
        );
      },
    };
  });

  afterEach(async () => {
    await rm(rootDir, { force: true, recursive: true });
  });

  function session(
    persisted: Map<string, PageClaims> = new Map(),
    customResolver = resolver,
  ): GroundedWikiSession {
    let id = 0;
    return new GroundedWikiSession({
      createClaimId: () => `claim_${++id}`,
      issues: [],
      orphanPages: [],
      persisted,
      resolver: customResolver,
      store,
    });
  }

  async function seed(
    content: string,
    claims: PageClaims["claims"],
  ): Promise<Map<string, PageClaims>> {
    const file = path.join(rootDir, "openwiki/page.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
    const pageClaims: PageClaims = {
      schemaVersion: 1,
      pageVersion: await store.hashPage(PAGE),
      claims,
    };
    await store.writePage(PAGE, pageClaims);
    return new Map([[PAGE, pageClaims]]);
  }

  test("validates exact grounding, resolves evidence, and persists page plus sidecar", async () => {
    const claims = session();
    const content = `# Queue\n\n${PRIORITY}\n`;

    await claims.write(backend, PAGE, content, [
      { text: PRIORITY, evidence: [RESOURCE] },
    ]);

    await expect(store.loadPage(PAGE)).resolves.toEqual({
      schemaVersion: 1,
      pageVersion: await store.hashPage(PAGE),
      claims: [
        {
          id: "claim_1",
          statement: PRIORITY,
          evidence: [{ resource: RESOURCE, version: "version:1" }],
        },
      ],
    });

    await expect(
      claims.write(backend, "/openwiki/missing.md", "# Missing\n", [
        { text: PRIORITY, evidence: [RESOURCE] },
      ]),
    ).rejects.toThrow("does not occur");
    await expect(
      claims.write(
        backend,
        "/openwiki/ambiguous.md",
        `${PRIORITY}\n${PRIORITY}\n`,
        [{ text: PRIORITY, evidence: [RESOURCE] }],
      ),
    ).rejects.toThrow("larger exact quote");
  });

  test("rejects serialized grounding metadata before writing Markdown", async () => {
    const claims = session();
    const malformed = `${FIFO}\n</content><parameter name="grounding">[]`;

    await expect(claims.write(backend, PAGE, malformed, [])).rejects.toThrow(
      "contains serialized grounding tool metadata",
    );

    await expect(store.loadPage(PAGE)).resolves.toBeNull();
    await expect(
      readFile(path.join(rootDir, "openwiki/page.md"), "utf8"),
    ).rejects.toThrow();
  });

  test("edit removes replaced grounding, creates replacement grounding, and preserves outside Claims", async () => {
    const content = `# Queue\n\n${OUTSIDE}\n\n${FIFO}\n`;
    const persisted = await seed(content, [
      {
        id: "claim_outside",
        statement: OUTSIDE,
        evidence: [{ resource: OTHER_RESOURCE, version: "version:1" }],
      },
      {
        id: "claim_old",
        statement: FIFO,
        evidence: [{ resource: RESOURCE, version: "version:1" }],
      },
    ]);

    await session(persisted).edit(backend, PAGE, FIFO, PRIORITY, false, [
      { text: PRIORITY, evidence: [RESOURCE] },
    ]);

    const result = await store.loadPage(PAGE);
    expect(result?.claims).toEqual([
      expect.objectContaining({ id: "claim_outside", statement: OUTSIDE }),
      expect.objectContaining({ id: "claim_1", statement: PRIORITY }),
    ]);
    expect(result?.claims.map((claim) => claim.id)).not.toContain("claim_old");
  });

  test("style-only edits preserve existing Claims", async () => {
    const persisted = await seed(`# Queue\n\n${FIFO}\n`, [
      {
        id: "claim_fifo",
        statement: FIFO,
        evidence: [{ resource: RESOURCE, version: "version:1" }],
      },
    ]);

    await session(persisted).edit(
      backend,
      PAGE,
      "# Queue",
      "# Task queue",
      false,
      [],
    );

    expect((await store.loadPage(PAGE))?.claims).toEqual(
      persisted.get(PAGE)?.claims,
    );
  });

  test("full writes preserve unchanged grounded prose", async () => {
    const persisted = await seed(`# Queue\n\n${FIFO}\n`, [
      {
        id: "claim_fifo",
        statement: FIFO,
        evidence: [{ resource: RESOURCE, version: "version:1" }],
      },
    ]);

    await session(persisted).write(
      backend,
      PAGE,
      `# Task queue\n\nIntro.\n\n${FIFO}\n`,
      [],
    );

    expect((await store.loadPage(PAGE))?.claims).toEqual(
      persisted.get(PAGE)?.claims,
    );
  });

  test("stale prose that survives a write remains stale until explicitly regrounded", async () => {
    const persisted = await seed(`# Queue\n\n${FIFO}\n`, [
      {
        id: "claim_fifo",
        statement: FIFO,
        evidence: [{ resource: RESOURCE, version: "version:1" }],
      },
    ]);
    versions.set(RESOURCE, "version:2");
    const claims = session(persisted);

    await claims.write(
      backend,
      PAGE,
      `# Queue\n\n${FIFO}\n\nMore detail.\n`,
      [],
    );

    expect((await store.loadPage(PAGE))?.claims[0]?.evidence[0]?.version).toBe(
      "version:1",
    );
    expect(
      await claims.augmentRead(PAGE, await store.readPage(PAGE)),
    ).toContain("may be stale");
  });

  test("regrounding unchanged prose preserves its internal ID and refreshes evidence", async () => {
    const content = `# Queue\n\n${FIFO}\n`;
    const persisted = await seed(content, [
      {
        id: "claim_fifo",
        statement: FIFO,
        evidence: [{ resource: RESOURCE, version: "version:1" }],
      },
    ]);
    versions.set(RESOURCE, "version:2");

    await session(persisted).write(backend, PAGE, content, [
      { text: FIFO, evidence: [RESOURCE] },
    ]);

    expect((await store.loadPage(PAGE))?.claims).toEqual([
      {
        id: "claim_fifo",
        statement: FIFO,
        evidence: [{ resource: RESOURCE, version: "version:2" }],
      },
    ]);
  });

  test("reads surface stale prose and evidence but omit metadata for current Claims", async () => {
    const persisted = await seed(`# Queue\n\n${FIFO}\n`, [
      {
        id: "claim_fifo",
        statement: FIFO,
        evidence: [{ resource: RESOURCE, version: "version:1" }],
      },
    ]);
    const claims = session(persisted);
    const current = await claims.augmentRead(PAGE, await store.readPage(PAGE));
    expect(current).toBe(`# Queue\n\n${FIFO}\n`);
    expect(current).not.toContain("claim_fifo");

    versions.set(RESOURCE, "version:2");
    const stale = await claims.augmentRead(PAGE, await store.readPage(PAGE));
    expect(stale).toContain("<grounding-warning>");
    expect(stale).toContain(FIFO);
    expect(stale).toContain(RESOURCE);
    expect(stale).not.toContain("claim_fifo");
  });

  test("deleting a page automatically deletes its Claims state", async () => {
    const persisted = await seed(`# Queue\n\n${FIFO}\n`, [
      {
        id: "claim_fifo",
        statement: FIFO,
        evidence: [{ resource: RESOURCE, version: "version:1" }],
      },
    ]);

    await session(persisted).delete(backend, PAGE);

    await expect(store.loadPage(PAGE)).resolves.toBeNull();
    await expect(
      readFile(path.join(rootDir, "openwiki/page.md"), "utf8"),
    ).rejects.toThrow();
  });

  test("evidence changing between grounding and persistence rolls back Markdown and sidecar", async () => {
    let calls = 0;
    const racingResolver: EvidenceResolver = {
      resolve(resource) {
        calls += 1;
        const version = calls === 1 ? "version:1" : "version:2";
        return Promise.resolve({
          evidence: { resource, version },
          content: version,
        });
      },
    };
    const claims = session(new Map(), racingResolver);

    await expect(
      claims.write(backend, PAGE, `# Queue\n\n${FIFO}\n`, [
        { text: FIFO, evidence: [RESOURCE] },
      ]),
    ).rejects.toThrow("Evidence changed while grounding");

    await expect(store.loadPage(PAGE)).resolves.toBeNull();
    await expect(
      readFile(path.join(rootDir, "openwiki/page.md"), "utf8"),
    ).rejects.toThrow();
  });

  test("finalization permits and preserves stale knowledge debt", async () => {
    const persisted = await seed(`# Queue\n\n${FIFO}\n`, [
      {
        id: "claim_fifo",
        statement: FIFO,
        evidence: [{ resource: RESOURCE, version: "version:1" }],
      },
    ]);
    versions.set(RESOURCE, "version:2");
    const claims = session(persisted);

    await expect(claims.finalize()).resolves.toBeUndefined();
    expect((await store.loadPage(PAGE))?.claims[0]?.evidence[0]?.version).toBe(
      "version:1",
    );
  });
});
