import type {
  BackendProtocolV2,
  DeleteResult,
  EditResult,
  WriteResult,
} from "deepagents";
import { GroundingError } from "../../core/errors.js";
import type { Claim, EvidenceResolver } from "../../core/types.js";
import { type CompiledGrounding, GroundingCompiler } from "./compiler.js";
import {
  cloneClaims,
  countExactOccurrences,
  hashMarkdown,
  retainAnchoredClaims,
} from "./document.js";
import { isGroundedWikiPage, normalizeWikiPagePath } from "./paths.js";
import { ClaimsStore } from "./store.js";
import {
  CODE_CLAIMS_SCHEMA_VERSION,
  type GroundingInput,
  type GroundingIssue,
  type PageClaims,
} from "./types.js";

/**
 * Detects grounding parameters accidentally serialized into Markdown content.
 */
const SERIALIZED_GROUNDING_PARAMETER =
  /<\/(?:content|new_string|parameter)>\s*<parameter\s+name=["']grounding["']>/iu;

/**
 * Construction options for one run-scoped grounded document session.
 */
export interface GroundedWikiSessionOptions {
  /**
   * Resolver used for read-time freshness checks and grounding compilation.
   */
  resolver: EvidenceResolver;

  /**
   * Persistent Markdown and sidecar store for the repository.
   */
  store: ClaimsStore;

  /**
   * Valid sidecars loaded during deterministic preflight.
   */
  persisted: Map<string, PageClaims>;

  /**
   * Preflight issues used to detect page-level anchor drift on reads.
   */
  issues: GroundingIssue[];

  /**
   * Sidecars whose owning Markdown page no longer exists.
   */
  orphanPages: string[];

  /**
   * Optional deterministic Claim ID factory used by tests.
   */
  createClaimId?: () => string;
}

/**
 * Coordinates grounded OpenWiki reads and filesystem mutations for one run.
 *
 * The session owns run-local page state and consistency boundaries. Pure Claim
 * compilation lives in {@link GroundingCompiler}; durable filesystem access
 * remains in {@link ClaimsStore}.
 */
export class GroundedWikiSession {
  /**
   * Resolver used for read-time freshness checks.
   */
  private readonly resolver: EvidenceResolver;

  /**
   * Repository-scoped Markdown and sidecar persistence.
   */
  private readonly store: ClaimsStore;

  /**
   * Deterministic transient-grounding compiler.
   */
  private readonly compiler: GroundingCompiler;

  /**
   * Run-local synchronized page state keyed by virtual path.
   */
  private readonly pages: Map<string, PageClaims>;

  /**
   * Pages whose preflight findings may require read-time synchronization warnings.
   */
  private readonly issuePages: Set<string>;

  /**
   * Sidecars whose owning Markdown was absent during preflight.
   */
  private readonly orphanPages: string[];

  /**
   * Per-page mutation barriers for run-local serialization.
   */
  private readonly pending = new Map<string, Promise<void>>();

  /**
   * Creates a session from deterministic preflight state.
   *
   * @param options - Resolver, store, persisted state, and optional ID factory.
   */
  constructor(options: GroundedWikiSessionOptions) {
    this.resolver = options.resolver;
    this.store = options.store;
    this.compiler = new GroundingCompiler({
      resolver: options.resolver,
      createClaimId: options.createClaimId,
    });
    this.pages = new Map(
      [...options.persisted].map(([page, value]) => [
        normalizeWikiPagePath(page),
        { ...value, claims: cloneClaims(value.claims) },
      ]),
    );
    this.issuePages = new Set(
      options.issues.map((issue) => normalizeWikiPagePath(issue.page)),
    );
    this.orphanPages = [
      ...new Set(options.orphanPages.map(normalizeWikiPagePath)),
    ];
  }

  /**
   * Adds concise stale or unresolved annotations to an agent-facing page read.
   *
   * @param pageInput - Candidate virtual OpenWiki page path.
   * @param content - Markdown returned by the underlying filesystem read.
   * @returns Original content with relevant grounding warnings appended.
   */
  async augmentRead(pageInput: string, content: string): Promise<string> {
    const warnings = await this.getReadWarnings(pageInput);
    return warnings ? `${content}\n\n${warnings}` : content;
  }

  /**
   * Creates model-facing warnings without exposing internal Claim metadata.
   *
   * @param pageInput - Candidate virtual OpenWiki page path.
   * @returns Warning blocks for stale grounding, or `null` when none apply.
   */
  async getReadWarnings(pageInput: string): Promise<string | null> {
    if (!isGroundedWikiPage(pageInput)) return null;
    const page = normalizeWikiPagePath(pageInput);
    const persisted = this.pages.get(page);
    if (!persisted) return null;

    const warnings: string[] = [];
    for (const claim of persisted.claims) {
      const changed: string[] = [];
      const unresolved: string[] = [];
      for (const evidence of claim.evidence) {
        const current = await this.resolver.resolve(evidence.resource);
        if (!current) unresolved.push(evidence.resource);
        else if (current.evidence.version !== evidence.version) {
          changed.push(evidence.resource);
        }
      }
      if (changed.length > 0 || unresolved.length > 0) {
        const reason =
          unresolved.length > 0
            ? "its supporting source can no longer be resolved"
            : "its supporting source changed";
        warnings.push(
          `<grounding-warning>\nThis statement may be stale because ${reason}:\n${claim.statement}\n${[
            ...unresolved,
            ...changed,
          ].join("\n")}\n</grounding-warning>`,
        );
      }
    }

    let anchorsOutOfSync = false;
    if (warnings.length === 0 && this.issuePages.has(page)) {
      const markdown = await this.store.readPage(page);
      anchorsOutOfSync = persisted.claims.some(
        (claim) => countExactOccurrences(markdown, claim.statement) !== 1,
      );
    }
    if (anchorsOutOfSync) {
      warnings.push(
        "<grounding-warning>\nGrounding for this page is out of sync with its prose. Review factual statements against repository evidence when editing this page.\n</grounding-warning>",
      );
    }
    return warnings.length === 0 ? null : warnings.join("\n\n");
  }

  /**
   * Writes content and its compiled grounding as one recoverable operation.
   *
   * Non-OpenWiki files pass directly to the underlying backend.
   *
   * @param backend - Guarded filesystem backend used by the agent.
   * @param pageInput - Destination virtual path.
   * @param content - Complete resulting file content.
   * @param grounding - Transient factual grounding supplied with the write.
   * @returns Underlying backend write result.
   */
  async write(
    backend: BackendProtocolV2,
    pageInput: string,
    content: string,
    grounding: readonly GroundingInput[],
  ): Promise<WriteResult> {
    if (!isGroundedWikiPage(pageInput))
      return backend.write(pageInput, content);
    const page = normalizeWikiPagePath(pageInput);
    return this.serialize(page, async () => {
      assertNoSerializedGrounding(content, "write_file content");
      const previous = await readExistingText(backend, page);
      const compiled = await this.compiler.compile(
        this.pages.get(page)?.claims ?? [],
        content,
        grounding,
      );
      const result = await backend.write(page, content);
      if (result.error) return result;
      await this.commitOrRollback(backend, page, previous, content, compiled);
      return result;
    });
  }

  /**
   * Applies an exact edit and recompiles grounding against the resulting page.
   *
   * @param backend - Guarded filesystem backend used by the agent.
   * @param pageInput - Edited virtual path.
   * @param oldString - Exact text to replace.
   * @param newString - Replacement text.
   * @param replaceAll - Whether to replace every occurrence.
   * @param grounding - Transient grounding introduced by the replacement.
   * @returns Underlying backend edit result.
   */
  async edit(
    backend: BackendProtocolV2,
    pageInput: string,
    oldString: string,
    newString: string,
    replaceAll: boolean,
    grounding: readonly GroundingInput[],
  ): Promise<EditResult> {
    if (!isGroundedWikiPage(pageInput)) {
      return backend.edit(pageInput, oldString, newString, replaceAll);
    }
    const page = normalizeWikiPagePath(pageInput);
    return this.serialize(page, async () => {
      assertNoSerializedGrounding(newString, "edit_file new_string");
      const previous = await readExistingText(backend, page);
      if (previous === null) return { error: `File not found: ${page}` };
      const occurrences = countExactOccurrences(previous, oldString);
      if (oldString.length === 0 || occurrences === 0) {
        return { error: `String not found in ${page}` };
      }
      if (!replaceAll && occurrences > 1) {
        return {
          error: `String occurs ${occurrences} times in ${page}; provide a larger unique old_string or set replace_all.`,
        };
      }
      const content = replaceAll
        ? previous.replaceAll(oldString, newString)
        : previous.replace(oldString, newString);
      for (const entry of grounding) {
        if (!newString.includes(entry.text)) {
          throw new GroundingError(
            `Grounding text for edit_file must occur in new_string: ${JSON.stringify(entry.text)}`,
          );
        }
      }
      const compiled = await this.compiler.compile(
        this.pages.get(page)?.claims ?? [],
        content,
        grounding,
      );
      const result = await backend.edit(page, oldString, newString, replaceAll);
      if (result.error) return result;
      await this.commitOrRollback(backend, page, previous, content, compiled);
      return result;
    });
  }

  /**
   * Deletes a file and automatically removes its OpenWiki grounding sidecar.
   *
   * @param backend - Guarded filesystem backend used by the agent.
   * @param pageInput - Deleted virtual path.
   * @returns Underlying backend deletion result.
   */
  async delete(
    backend: BackendProtocolV2,
    pageInput: string,
  ): Promise<DeleteResult> {
    if (!isGroundedWikiPage(pageInput)) {
      if (!backend.delete)
        return { error: "Backend does not support deletion" };
      return backend.delete(pageInput);
    }
    const page = normalizeWikiPagePath(pageInput);
    return this.serialize(page, async () => {
      const previous = await readExistingText(backend, page);
      if (!backend.delete)
        return { error: "Backend does not support deletion" };
      const result = await backend.delete(page);
      if (result.error) return result;
      try {
        await this.store.deletePage(page);
        this.pages.delete(page);
        this.issuePages.delete(page);
      } catch (error) {
        if (previous !== null) await backend.write(page, previous);
        throw error;
      }
      return result;
    });
  }

  /**
   * Returns factual constraints for a safe internally owned translation.
   *
   * Internal Claim IDs and evidence versions are intentionally excluded from
   * the translation model's context.
   *
   * @param pageInput - Candidate virtual OpenWiki page path.
   * @returns Grounded statements, or `null` when preflight found page issues.
   */
  getTranslationStatements(pageInput: string): string[] | null {
    if (!isGroundedWikiPage(pageInput)) return [];
    const page = normalizeWikiPagePath(pageInput);
    if (this.issuePages.has(page)) return null;
    return (this.pages.get(page)?.claims ?? []).map((claim) => claim.statement);
  }

  /**
   * Synchronizes sidecar anchors after an internally owned translation.
   *
   * @param pageInput - Translated virtual OpenWiki page path.
   */
  async recordOwnedTranslation(pageInput: string): Promise<void> {
    if (!isGroundedWikiPage(pageInput)) return;
    const page = normalizeWikiPagePath(pageInput);
    const state = this.pages.get(page);
    if (!state) return;
    const content = await this.store.readPage(page);
    const claims = retainAnchoredClaims(state.claims, content);
    await this.persist(page, content, claims);
  }

  /**
   * Synchronizes sidecars after OpenWiki-owned validators and removes orphans.
   * Stale evidence is deliberately preserved as durable knowledge debt.
   */
  async finalize(): Promise<void> {
    for (const orphan of this.orphanPages) await this.store.deletePage(orphan);
    for (const [page, state] of this.pages) {
      let content: string;
      try {
        content = await this.store.readPage(page);
      } catch {
        await this.store.deletePage(page);
        continue;
      }
      const claims = retainAnchoredClaims(state.claims, content);
      const pageVersion = hashMarkdown(content);
      if (pageVersion !== state.pageVersion) {
        await this.persist(page, content, claims);
      }
    }
  }

  /**
   * Validates accepted evidence and persists the sidecar, restoring Markdown
   * when either step fails.
   *
   * @param backend - Backend whose successful mutation may need rollback.
   * @param page - Canonical virtual page path.
   * @param previous - Page content before mutation, or `null` when absent.
   * @param content - Complete content written by the mutation.
   * @param compiled - Complete compiled Claim state for the content.
   */
  private async commitOrRollback(
    backend: BackendProtocolV2,
    page: string,
    previous: string | null,
    content: string,
    compiled: CompiledGrounding,
  ): Promise<void> {
    try {
      await this.compiler.assertEvidenceCurrent(page, compiled.groundedClaims);
      await this.persist(page, content, compiled.claims);
    } catch (error) {
      const rollback =
        previous === null
          ? backend.delete
            ? await backend.delete(page)
            : { error: "Backend does not support rollback deletion" }
          : await backend.write(page, previous);
      if (rollback.error) {
        throw new GroundingError(
          `Claims persistence failed for ${page} and Markdown rollback also failed: ${rollback.error}`,
        );
      }
      throw error;
    }
  }

  /**
   * Persists one synchronized page snapshot and advances run-local state.
   *
   * @param page - Canonical virtual page path.
   * @param content - Complete synchronized Markdown.
   * @param claims - Complete Claim set anchored to the Markdown.
   */
  private async persist(
    page: string,
    content: string,
    claims: Claim[],
  ): Promise<void> {
    const next: PageClaims = {
      schemaVersion: CODE_CLAIMS_SCHEMA_VERSION,
      pageVersion: hashMarkdown(content),
      claims: cloneClaims(claims),
    };
    await this.store.writePage(page, next);
    this.pages.set(page, next);
    this.issuePages.delete(page);
  }

  /**
   * Serializes mutations to the same page while allowing unrelated pages to
   * proceed concurrently.
   */
  private async serialize<Result>(
    page: string,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const previous = this.pending.get(page) ?? Promise.resolve();
    let release = (): void => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.pending.set(page, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.pending.get(page) === current) this.pending.delete(page);
    }
  }
}

/**
 * Rejects model tool-protocol fragments before they can enter Markdown.
 *
 * A malformed provider tool call can place a later `grounding` parameter at
 * the end of `content` or `new_string`. Rejecting that recognizable boundary is
 * safer than silently publishing tool metadata as documentation.
 *
 * @param content - Candidate Markdown or replacement text.
 * @param field - Tool field used in retry guidance.
 */
function assertNoSerializedGrounding(content: string, field: string): void {
  if (SERIALIZED_GROUNDING_PARAMETER.test(content)) {
    throw new GroundingError(
      `${field} contains serialized grounding tool metadata. Retry the call with content and grounding as separate arguments.`,
    );
  }
}

/**
 * Reads an existing text file while distinguishing absence from backend
 * failure.
 */
async function readExistingText(
  backend: BackendProtocolV2,
  page: string,
): Promise<string | null> {
  let result;
  try {
    result = await backend.readRaw(page);
  } catch (error) {
    const candidate = error as NodeJS.ErrnoException;
    if (candidate.code === "ENOENT") return null;
    throw error;
  }
  if (result.error) {
    return /not found|does not exist|enoent/iu.test(result.error)
      ? null
      : Promise.reject(new GroundingError(result.error));
  }
  const content = result.data?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.join("\n");
  throw new GroundingError(`Expected ${page} to be a text file.`);
}
