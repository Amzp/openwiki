import type { Claim } from "../../core/types.js";

/**
 * Current persisted code-brain sidecar schema version.
 */
export const CODE_CLAIMS_SCHEMA_VERSION = 1;

/**
 * OpenWiki-owned grounding state for one generated Markdown page.
 */
export interface PageClaims {
  /**
   * Persisted code-brain sidecar format version.
   */
  schemaVersion: number;

  /**
   * SHA-256 version of the finalized Markdown synchronized with these claims.
   */
  pageVersion: string;

  /**
   * Complete material claim set for the page.
   */
  claims: Claim[];
}

/**
 * Transient authoring metadata accepted with a Markdown write or edit.
 *
 * OpenWiki compiles this input into its internal Claim representation; the
 * input itself is never persisted.
 */
export interface GroundingInput {
  /**
   * Exact prose that occurs once in the resulting Markdown.
   */
  text: string;

  /**
   * Repository evidence identities supporting the exact prose.
   */
  evidence: string[];
}

/**
 * Deterministic reason a code-brain claim or page needs reconciliation.
 */
export type GroundingIssueKind =
  "stale" | "unresolved" | "ungrounded-page" | "out-of-sync-page";

/**
 * Internal deterministic grounding issue.
 */
export interface GroundingIssue {
  /**
   * Generated page requiring reconciliation.
   */
  page: string;

  /**
   * Deterministic issue category.
   */
  kind: GroundingIssueKind;

  /**
   * Existing claim identifier when the issue belongs to one claim.
   *
   * @default undefined when the issue belongs to the page as a whole.
   */
  claimId?: string;

  /**
   * Evidence resources whose state caused a claim-level issue.
   *
   * @default undefined for page-level synchronization issues.
   */
  resources?: string[];
}

/**
 * Compact prompt-facing summary of deterministic preflight findings.
 *
 * Internal Claim IDs, evidence versions, and page-level worklists deliberately
 * do not cross this boundary.
 */
export interface GroundingSummary {
  /**
   * Number of pages with at least one deterministic grounding issue.
   */
  affectedPageCount: number;

  /**
   * Number of Claims whose evidence changed or no longer resolves.
   */
  potentiallyStaleStatementCount: number;

  /**
   * Number of page or prose-anchor synchronization findings.
   */
  synchronizationIssueCount: number;
}
