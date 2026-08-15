import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { CompositeBackend } from "deepagents";
import { OpenWikiLocalShellBackend } from "../../../../src/agent/docs-only-backend.ts";
import { createGroundedFilesystemIntegration } from "../../../../src/claims/brains/code/filesystem-integration.ts";
import { GroundedWikiSession } from "../../../../src/claims/brains/code/session.ts";
import { ClaimsStore } from "../../../../src/claims/brains/code/store.ts";
import type { PageClaims } from "../../../../src/claims/brains/code/types.ts";

const PAGE = "/openwiki/page.md";
const STATEMENT = "Tasks are processed FIFO.";
const RESOURCE = "repo://src/queue.ts#dequeue";

describe("grounded filesystem integration", () => {
  let rootDir: string;
  let store: ClaimsStore;
  let backend: OpenWikiLocalShellBackend;

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), "openwiki-grounded-tools-"));
    store = new ClaimsStore(rootDir);
    backend = new OpenWikiLocalShellBackend({
      docsOnly: true,
      outputMode: "repository",
      rootDir,
      virtualMode: true,
    });
  });

  afterEach(async () => {
    await rm(rootDir, { force: true, recursive: true });
  });

  async function createSession(version: string): Promise<GroundedWikiSession> {
    await mkdir(path.join(rootDir, "openwiki"), { recursive: true });
    await writeFile(
      path.join(rootDir, "openwiki/page.md"),
      `# Queue\n\n${STATEMENT}\n`,
    );
    const persisted: PageClaims = {
      schemaVersion: 1,
      pageVersion: await store.hashPage(PAGE),
      claims: [
        {
          id: "claim_fifo",
          statement: STATEMENT,
          evidence: [{ resource: RESOURCE, version: "version:1" }],
        },
      ],
    };
    await store.writePage(PAGE, persisted);
    return new GroundedWikiSession({
      issues: [],
      orphanPages: [],
      persisted: new Map([[PAGE, persisted]]),
      resolver: {
        resolve(resource) {
          return Promise.resolve({
            evidence: { resource, version },
            content: version,
          });
        },
      },
      store,
    });
  }

  async function invokeGroundedRead(
    session: GroundedWikiSession,
    readFileTool: StructuredToolInterface,
  ): Promise<unknown> {
    const integration = createGroundedFilesystemIntegration(backend, session);
    const middleware = integration.middleware[1];
    const wrapper = middleware.wrapToolCall;
    if (typeof wrapper !== "function") {
      throw new Error("grounding read middleware has no tool wrapper");
    }
    const request = {
      runtime: {},
      state: { messages: [] },
      tool: readFileTool,
      toolCall: { args: { file_path: PAGE }, id: "read-1", name: "read_file" },
    } as Parameters<typeof wrapper>[0];
    return wrapper(request, () => readFileTool.invoke({ file_path: PAGE }));
  }

  test("read_file automatically surfaces stale prose and evidence", async () => {
    const session = await createSession("version:2");
    const integration = createGroundedFilesystemIntegration(backend, session);
    const readFileTool = integration.middleware[0].tools?.find(
      (candidate) => candidate.name === "read_file",
    );
    if (!readFileTool) throw new Error("read_file was not registered");

    const result = await invokeGroundedRead(session, readFileTool);
    expect(JSON.stringify(result)).toContain("grounding-warning");
    expect(JSON.stringify(result)).toContain(STATEMENT);
    expect(JSON.stringify(result)).toContain(RESOURCE);
    expect(JSON.stringify(result)).not.toContain("claim_fifo");
  });

  test("read_file returns normal content for current Claims", async () => {
    const session = await createSession("version:1");
    const integration = createGroundedFilesystemIntegration(backend, session);
    const readFileTool = integration.middleware[0].tools?.find(
      (candidate) => candidate.name === "read_file",
    );
    if (!readFileTool) throw new Error("read_file was not registered");

    const result = JSON.stringify(
      await invokeGroundedRead(session, readFileTool),
    );
    expect(result).toContain(STATEMENT);
    expect(result).not.toContain("grounding-warning");
    expect(result).not.toContain("claim_fifo");
  });

  test("write_file and edit_file keep their names and expose transient grounding", async () => {
    const session = new GroundedWikiSession({
      issues: [],
      orphanPages: [],
      persisted: new Map(),
      resolver: { resolve: () => Promise.resolve(null) },
      store,
    });
    const { middleware } = createGroundedFilesystemIntegration(
      backend,
      session,
    );
    const filesystemMiddleware = middleware[0];
    for (const name of ["write_file", "edit_file"]) {
      const filesystemTool = filesystemMiddleware.tools?.find(
        (candidate) => candidate.name === name,
      );
      expect(filesystemTool?.name).toBe(name);
      const parsed = await filesystemTool?.schema.parseAsync(
        name === "write_file"
          ? {
              file_path: PAGE,
              content: STATEMENT,
              grounding: [{ text: STATEMENT, evidence: [RESOURCE] }],
            }
          : {
              file_path: PAGE,
              old_string: "old",
              new_string: STATEMENT,
              grounding: [{ text: STATEMENT, evidence: [RESOURCE] }],
            },
      );
      expect(parsed).toHaveProperty("grounding");

      await expect(
        filesystemTool?.schema.parseAsync(
          name === "write_file"
            ? { file_path: PAGE, content: STATEMENT }
            : {
                file_path: PAGE,
                old_string: "old",
                new_string: STATEMENT,
              },
        ),
      ).rejects.toThrow();
    }
    expect(
      filesystemMiddleware.tools?.some((tool) => tool.name === "fetch_claims"),
    ).toBe(false);
    expect(
      filesystemMiddleware.tools?.some((tool) => tool.name === "update_claims"),
    ).toBe(false);
  });

  test("write_file rejects serialized grounding metadata before mutation", async () => {
    const session = new GroundedWikiSession({
      issues: [],
      orphanPages: [],
      persisted: new Map(),
      resolver: { resolve: () => Promise.resolve(null) },
      store,
    });
    const integration = createGroundedFilesystemIntegration(backend, session);
    const writeFileTool = integration.middleware[0].tools?.find(
      (candidate) => candidate.name === "write_file",
    );
    if (!writeFileTool) throw new Error("write_file was not registered");

    const result = await writeFileTool.invoke({
      file_path: PAGE,
      content: `${STATEMENT}\n</content>\n<parameter name="grounding">[]`,
      grounding: [],
    });

    expect(JSON.stringify(result)).toContain(
      "contains serialized grounding tool metadata",
    );
    await expect(store.loadPage(PAGE)).resolves.toBeNull();
  });

  test("write_file compiles grounding supplied in the same tool call", async () => {
    const session = new GroundedWikiSession({
      createClaimId: () => "claim_created",
      issues: [],
      orphanPages: [],
      persisted: new Map(),
      resolver: {
        resolve(resource) {
          return Promise.resolve({
            evidence: { resource, version: "version:current" },
            content: "source",
          });
        },
      },
      store,
    });
    const integration = createGroundedFilesystemIntegration(backend, session);
    const writeFileTool = integration.middleware[0].tools?.find(
      (candidate) => candidate.name === "write_file",
    );
    if (!writeFileTool) throw new Error("write_file was not registered");

    await writeFileTool.invoke({
      file_path: PAGE,
      content: `# Queue\n\n${STATEMENT}\n`,
      grounding: [{ text: STATEMENT, evidence: [RESOURCE] }],
    });

    await expect(store.loadPage(PAGE)).resolves.toEqual(
      expect.objectContaining({
        claims: [
          {
            id: "claim_created",
            statement: STATEMENT,
            evidence: [{ resource: RESOURCE, version: "version:current" }],
          },
        ],
      }),
    );
  });

  test("grounded mutation tools retain filesystem permission denials", async () => {
    const session = new GroundedWikiSession({
      issues: [],
      orphanPages: [],
      persisted: new Map(),
      resolver: { resolve: () => Promise.resolve(null) },
      store,
    });
    const permissions = [
      {
        operations: ["write"] as const,
        paths: ["/skills/**"],
        mode: "deny" as const,
      },
    ];
    const composite = new CompositeBackend(backend, { "/skills/": backend });
    const integration = createGroundedFilesystemIntegration(
      composite,
      session,
      permissions,
    );
    const writeFileTool = integration.middleware[0].tools?.find(
      (candidate) => candidate.name === "write_file",
    );
    const editFileTool = integration.middleware[0].tools?.find(
      (candidate) => candidate.name === "edit_file",
    );
    if (!writeFileTool || !editFileTool) {
      throw new Error("grounded mutation tools were not registered");
    }

    const writeResult = await writeFileTool.invoke({
      file_path: "/skills/injected.md",
      content: "bad",
      grounding: [],
    });
    const editResult = await editFileTool.invoke({
      file_path: "/skills/injected.md",
      old_string: "bad",
      new_string: "worse",
      grounding: [],
    });
    const deleteResult: unknown = await integration.tools[0].invoke({
      file_path: "/skills/injected.md",
    });

    for (const result of [writeResult, editResult, deleteResult]) {
      expect(JSON.stringify(result)).toContain("permission denied");
    }
  });
});
