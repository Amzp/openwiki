import type {
  OpenWikiCommand,
  OpenWikiOutputMode,
} from "../../../agent/types.js";
import { OpenWikiIgnore } from "../../../agent/openwiki-ignore.js";
import { runClaimsPreflight } from "./preflight.js";
import { RepositoryEvidenceResolver } from "../../evidence/repository/resolver.js";
import { GroundedWikiSession } from "./session.js";
import { ClaimsStore } from "./store.js";
import type { GroundingSummary } from "./types.js";

/**
 * Prepared repository Claims state for one init or update run.
 */
export interface ClaimsRuntime {
  /**
   * Run-scoped working state used by tools and finalization.
   */
  session: GroundedWikiSession;

  /**
   * Compact deterministic reconciliation worklist.
   */
  context: GroundingSummary;
}

/**
 * Prepares Claims only for repository init and update runs.
 *
 * @param command - Current OpenWiki command.
 * @param outputMode - Current output target.
 * @param cwd - Absolute repository root.
 * @param openWikiIgnore - Repository read-boundary rules.
 * @returns Prepared Claims runtime, or `undefined` outside code generation.
 */
export async function prepareClaimsRuntime(
  command: OpenWikiCommand,
  outputMode: OpenWikiOutputMode,
  cwd: string,
  openWikiIgnore: OpenWikiIgnore,
): Promise<ClaimsRuntime | undefined> {
  if (outputMode !== "repository" || command === "chat") {
    return undefined;
  }

  const store = new ClaimsStore(cwd);
  const resolver = new RepositoryEvidenceResolver({
    rootDir: cwd,
    openWikiIgnore,
  });

  if (command === "init") {
    return {
      session: new GroundedWikiSession({
        resolver,
        store,
        persisted: new Map(),
        issues: [],
        orphanPages: await store.discoverSidecarPages(),
      }),
      context: emptyGroundingSummary(),
    };
  }

  const preflight = await runClaimsPreflight(store, resolver);
  const session = new GroundedWikiSession({
    resolver,
    store,
    persisted: preflight.persisted,
    issues: preflight.issues,
    orphanPages: preflight.orphanPages,
  });
  return {
    session,
    context: preflight.summary,
  };
}

/**
 * Returns the prompt-facing grounding state for a clean init run.
 *
 * @returns Empty aggregate grounding counts.
 */
function emptyGroundingSummary(): GroundingSummary {
  return {
    affectedPageCount: 0,
    potentiallyStaleStatementCount: 0,
    synchronizationIssueCount: 0,
  };
}
