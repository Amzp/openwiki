import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { OpenWikiLocalShellBackend } from "../../../../src/agent/docs-only-backend.ts";
import {
  groupGroundingIssuesByPage,
  runClaimsPreflight,
} from "../../../../src/claims/brains/code/preflight.ts";
import {
  buildPageReconciliationQueue,
  captureFactualPageSnapshot,
  captureRecoverablePageStates,
  reconcilePageFresh,
  reconcilePagesSequentially,
  resolveCompleteClaimSet,
  PageReconciliationResultSchema,
  type PageReconciliationAgentFactory,
} from "../../../../src/claims/brains/code/reconciliation.ts";
import { ClaimsStore } from "../../../../src/claims/brains/code/store.ts";
import type { ClaimsPreflightResult } from "../../../../src/claims/brains/code/preflight.ts";
import type { PageReconciliationResult } from "../../../../src/claims/brains/code/types.ts";
import type { EvidenceResolver } from "../../../../src/claims/core/types.ts";

const RESOURCE = "repo://src/feature.ts";
const STATEMENT = "The feature is enabled.";

function markdown(title: string, statement = STATEMENT): string {
  return `---\ntype: Guide\ntitle: ${title}\n---\n\n# ${title}\n\n${statement}\n`;
}

function resolver(version = "version:current"): EvidenceResolver {
  return {
    resolve(resource) {
      return Promise.resolve(
        resource === RESOURCE
          ? {
              evidence: { resource, version },
              content: "export const enabled = true",
            }
          : null,
      );
    },
  };
}

function response(
  overrides: Partial<PageReconciliationResult> = {},
): PageReconciliationResult {
  return {
    status: "write",
    claims: [{ statement: STATEMENT, evidence: [{ resource: RESOURCE }] }],
    markdown: markdown("Page"),
    ...overrides,
  };
}

function factoryFrom(
  values: unknown[],
  inputs: Array<{ messages: Array<{ role: "user"; content: string }> }> = [],
): PageReconciliationAgentFactory {
  let index = 0;
  return () => ({
    invoke(input) {
      inputs.push(input);
      const structuredResponse = values[index];
      index += 1;
      return Promise.resolve({ structuredResponse });
    },
  });
}

describe("page reconciliation orchestration", () => {
  let rootDir: string;
  let store: ClaimsStore;
  let backend: OpenWikiLocalShellBackend;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), "openwiki-reconcile-"));
    store = new ClaimsStore(rootDir);
    backend = new OpenWikiLocalShellBackend({
      docsOnly: true,
      outputMode: "repository",
      rootDir,
      virtualMode: true,
    });
    await mkdir(path.join(rootDir, "src"), { recursive: true });
    await writeFile(
      path.join(rootDir, "src/feature.ts"),
      "export const enabled = true;\n",
    );
  });

  afterEach(async () => {
    await rm(rootDir, { force: true, recursive: true });
  });

  async function writePage(page: string, content: string): Promise<void> {
    const absolute = path.join(rootDir, page.replace(/^\/+/, ""));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
  }

  test("groups preflight issues by canonical page", () => {
    const grouped = groupGroundingIssuesByPage([
      { page: "openwiki/a.md", kind: "out-of-sync-page" },
      {
        page: "/openwiki/a.md",
        kind: "stale",
        claimId: "claim_a",
        resources: [RESOURCE],
      },
      { page: "/openwiki/b.md", kind: "ungrounded-page" },
    ]);

    expect([...grouped.keys()]).toEqual(["/openwiki/a.md", "/openwiki/b.md"]);
    expect(grouped.get("/openwiki/a.md")).toHaveLength(2);
    expect(
      grouped
        .get("/openwiki/a.md")
        ?.every((issue) => issue.page === "/openwiki/a.md"),
    ).toBe(true);
  });

  test("unions untouched preflight pages with created, modified, deleted, and orphan pages", () => {
    const preflight: ClaimsPreflightResult = {
      context: {
        issues: [{ page: "/openwiki/stale.md", kind: "ungrounded-page" }],
      },
      persisted: new Map(),
      orphanPages: ["/openwiki/orphan.md"],
    };
    const queue = buildPageReconciliationQueue({
      preflight,
      before: new Map([
        ["/openwiki/changed.md", "old"],
        ["/openwiki/deleted.md", "old"],
      ]),
      after: new Map([
        ["/openwiki/changed.md", "new"],
        ["/openwiki/created.md", "new"],
      ]),
    });

    expect(queue).toEqual([
      { page: "/openwiki/changed.md", causes: ["modified"], issues: [] },
      { page: "/openwiki/created.md", causes: ["created"], issues: [] },
      { page: "/openwiki/deleted.md", causes: ["deleted"], issues: [] },
      { page: "/openwiki/orphan.md", causes: ["orphan"], issues: [] },
      {
        page: "/openwiki/stale.md",
        causes: ["preflight"],
        issues: [{ page: "/openwiki/stale.md", kind: "ungrounded-page" }],
      },
    ]);
  });

  test("uses the same changed-page queue contract for init output", () => {
    const queue = buildPageReconciliationQueue({
      preflight: {
        context: { issues: [] },
        persisted: new Map(),
        orphanPages: [],
      },
      before: new Map(),
      after: new Map([["/openwiki/generated.md", "sha256:new"]]),
    });
    expect(queue).toEqual([
      { page: "/openwiki/generated.md", causes: ["created"], issues: [] },
    ]);
  });

  test("resolves complete claim sets, preserving valid IDs and assigning versions and new IDs", async () => {
    const claims = await resolveCompleteClaimSet({
      existing: [
        {
          id: "claim_keep",
          statement: "Old wording.",
          evidence: [{ resource: RESOURCE, version: "old" }],
        },
        {
          id: "claim_remove",
          statement: "Removed.",
          evidence: [{ resource: RESOURCE, version: "old" }],
        },
      ],
      proposed: [
        {
          id: "claim_keep",
          statement: STATEMENT,
          evidence: [{ resource: RESOURCE }],
        },
        { statement: "A second fact.", evidence: [{ resource: RESOURCE }] },
      ],
      resolver: resolver(),
      createClaimId: () => "claim_new",
    });

    expect(claims).toEqual([
      {
        id: "claim_keep",
        statement: STATEMENT,
        evidence: [{ resource: RESOURCE, version: "version:current" }],
      },
      {
        id: "claim_new",
        statement: "A second fact.",
        evidence: [{ resource: RESOURCE, version: "version:current" }],
      },
    ]);
  });

  test("requires a complete result rather than accepting mutation protocol fields", () => {
    expect(
      PageReconciliationResultSchema.safeParse({
        ...response(),
        operations: [{ op: "add" }],
      }).success,
    ).toBe(false);
  });

  test("constructs fresh one-message agents so page B cannot inherit page A history", async () => {
    for (const page of ["/openwiki/a.md", "/openwiki/b.md"]) {
      await writePage(page, markdown(path.posix.basename(page, ".md")));
    }
    const inputs: Array<{
      messages: Array<{ role: "user"; content: string }>;
    }> = [];
    const createdAgents: number[] = [];
    const values = [
      response({ markdown: markdown("A") }),
      response({ markdown: markdown("B") }),
    ];
    let index = 0;
    const createAgent: PageReconciliationAgentFactory = () => {
      const agentId = createdAgents.length;
      createdAgents.push(agentId);
      return {
        invoke(input) {
          inputs.push(input);
          return Promise.resolve({ structuredResponse: values[index++] });
        },
      };
    };

    await reconcilePagesSequentially({
      queue: [
        { page: "/openwiki/a.md", causes: ["modified"], issues: [] },
        { page: "/openwiki/b.md", causes: ["modified"], issues: [] },
      ],
      store,
      resolver: resolver(),
      backend,
      createAgent,
    });

    expect(createdAgents).toEqual([0, 1]);
    expect(inputs).toHaveLength(2);
    expect(inputs.every((input) => input.messages.length === 1)).toBe(true);
    expect(inputs[0].messages[0].content).toContain('"page": "/openwiki/a.md"');
    expect(inputs[1].messages[0].content).toContain('"page": "/openwiki/b.md"');
    expect(inputs[1].messages[0].content).not.toContain(
      '"page": "/openwiki/a.md"',
    );
  });

  test("malformed output gets one retry and cannot overwrite an existing valid pair", async () => {
    const page = "/openwiki/page.md";
    const original = markdown("Original");
    await writePage(page, original);
    const persisted = {
      schemaVersion: 1 as const,
      pageVersion: await store.hashPage(page),
      claims: [
        {
          id: "claim_existing",
          statement: STATEMENT,
          evidence: [{ resource: RESOURCE, version: "version:current" }],
        },
      ],
    };
    await store.writePage(page, persisted);
    const recoverablePages = await captureRecoverablePageStates(
      store,
      new Map([[page, persisted]]),
    );
    await writePage(page, markdown("Unsafe normal-agent draft"));
    const inputs: Array<{
      messages: Array<{ role: "user"; content: string }>;
    }> = [];

    const outcome = await reconcilePageFresh({
      item: { page, causes: ["preflight"], issues: [] },
      store,
      resolver: resolver(),
      backend,
      createAgent: factoryFrom([undefined, { status: "write" }], inputs),
      recoverablePages,
    });

    expect(outcome).toMatchObject({ status: "deferred", attempts: 2 });
    expect(inputs).toHaveLength(2);
    expect(inputs[1].messages[0].content).toContain(
      "prior candidate was rejected",
    );
    await expect(store.readPage(page)).resolves.toBe(original);
    await expect(store.loadPage(page)).resolves.toEqual(persisted);
  });

  test("successful reconciliation atomically synchronizes Markdown and clears stale obligations", async () => {
    const page = "/openwiki/page.md";
    await writePage(page, markdown("Old"));
    await store.writePage(page, {
      schemaVersion: 1,
      pageVersion: await store.hashPage(page),
      claims: [
        {
          id: "claim_existing",
          statement: STATEMENT,
          evidence: [{ resource: RESOURCE, version: "version:old" }],
        },
      ],
    });
    const before = await captureFactualPageSnapshot(store);
    await writePage(page, markdown("Draft"));
    const after = await captureFactualPageSnapshot(store);
    const currentResolver = resolver();

    const [outcome] = await reconcilePagesSequentially({
      queue: buildPageReconciliationQueue({
        preflight: await runClaimsPreflight(store, currentResolver),
        before,
        after,
      }),
      store,
      resolver: currentResolver,
      backend,
      createAgent: factoryFrom([
        response({
          claims: [
            {
              id: "claim_existing",
              statement: STATEMENT,
              evidence: [{ resource: RESOURCE }],
            },
          ],
          markdown: markdown("Current"),
        }),
      ]),
    });

    expect(outcome.status).toBe("written");
    const persisted = await store.loadPage(page);
    expect(persisted?.pageVersion).toBe(await store.hashPage(page));
    expect(persisted?.claims[0].evidence[0].version).toBe("version:current");
    const final = await runClaimsPreflight(store, currentResolver);
    expect(final.context.issues).toEqual([]);
    expect(final.orphanPages).toEqual([]);
  });

  test("bounded failure remains recoverable through deterministic preflight", async () => {
    const page = "/openwiki/new.md";
    await writePage(page, markdown("New"));
    const createAgent = vi.fn(factoryFrom([undefined, undefined]));

    const outcome = await reconcilePageFresh({
      item: { page, causes: ["created"], issues: [] },
      store,
      resolver: resolver(),
      backend,
      createAgent,
    });

    expect(outcome.status).toBe("deferred");
    expect(createAgent).toHaveBeenCalledTimes(2);
    const final = await runClaimsPreflight(store, resolver());
    expect(final.context.issues).toEqual([{ page, kind: "ungrounded-page" }]);
    await expect(
      readFile(path.join(rootDir, "openwiki/new.md"), "utf8"),
    ).resolves.toBe(markdown("New"));
  });
});
