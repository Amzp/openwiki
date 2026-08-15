import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const graphHarness = vi.hoisted(() => ({ createDeepAgent: vi.fn() }));

vi.mock("deepagents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("deepagents")>()),
  createDeepAgent: graphHarness.createDeepAgent,
}));

vi.mock("../../src/agent/skills.js", () => ({
  syncBundledSkills: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../src/config/env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/config/env.js")>()),
  loadOpenWikiEnv: vi.fn(() => Promise.resolve()),
}));

import { runOpenWikiAgent } from "../../src/agent/index.ts";
import { OpenWikiIgnore } from "../../src/agent/openwiki-ignore.ts";
import { prepareClaimsRuntime } from "../../src/claims/brains/code/runtime.ts";
import { ClaimsStore } from "../../src/claims/brains/code/store.ts";
import {
  OPENROUTER_API_KEY_ENV_KEY,
  OPENWIKI_PROVIDER_ENV_KEY,
} from "../../src/config/constants.ts";

describe("durable stale grounding lifecycle", () => {
  const temporaryDirectories: string[] = [];
  const originalProvider = process.env[OPENWIKI_PROVIDER_ENV_KEY];
  const originalApiKey = process.env[OPENROUTER_API_KEY_ENV_KEY];

  beforeEach(() => {
    process.env[OPENWIKI_PROVIDER_ENV_KEY] = "openrouter";
    process.env[OPENROUTER_API_KEY_ENV_KEY] = "test-key";
    graphHarness.createDeepAgent.mockReset();
    graphHarness.createDeepAgent.mockReturnValue({
      stream: () => ({
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield null;
        },
      }),
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalProvider === undefined)
      delete process.env[OPENWIKI_PROVIDER_ENV_KEY];
    else process.env[OPENWIKI_PROVIDER_ENV_KEY] = originalProvider;
    if (originalApiKey === undefined)
      delete process.env[OPENROUTER_API_KEY_ENV_KEY];
    else process.env[OPENROUTER_API_KEY_ENV_KEY] = originalApiKey;
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((directory) => rm(directory, { force: true, recursive: true })),
    );
  });

  test("a run may complete with stale Claims and the next preflight detects them again", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "openwiki-stale-lifecycle-"));
    temporaryDirectories.push(cwd);
    await mkdir(path.join(cwd, "openwiki"));
    await writeFile(path.join(cwd, "README.md"), "# Repository\n", "utf8");
    await writeFile(
      path.join(cwd, "openwiki/page.md"),
      "# Page\n\nThe repository has a README.\n",
      "utf8",
    );
    const store = new ClaimsStore(cwd);
    await store.writePage("/openwiki/page.md", {
      schemaVersion: 1,
      pageVersion: await store.hashPage("/openwiki/page.md"),
      claims: [
        {
          id: "claim_readme",
          statement: "The repository has a README.",
          evidence: [
            { resource: "repo://README.md", version: "stale-version" },
          ],
        },
      ],
    });

    await expect(
      runOpenWikiAgent("update", cwd, {
        outputMode: "repository",
        userMessage: "Update only relevant documentation.",
      }),
    ).resolves.toEqual(expect.objectContaining({ command: "update" }));

    expect(
      (await store.loadPage("/openwiki/page.md"))?.claims[0]?.evidence[0]
        ?.version,
    ).toBe("stale-version");

    const next = await prepareClaimsRuntime(
      "update",
      "repository",
      cwd,
      new OpenWikiIgnore([]),
    );
    expect(next?.context).toEqual({
      affectedPageCount: 1,
      potentiallyStaleStatementCount: 1,
      synchronizationIssueCount: 0,
    });
    await expect(
      next?.session.getReadWarnings("/openwiki/page.md"),
    ).resolves.toContain("repo://README.md");
  });
});
