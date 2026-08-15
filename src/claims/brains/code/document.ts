import { createHash } from "node:crypto";
import type { Claim } from "../../core/types.js";

/**
 * Counts non-overlapping occurrences of an exact prose anchor.
 *
 * Claims use unique exact text as their deliberately small v1 anchoring model.
 * Keeping the primitive here ensures preflight, compilation, and finalization
 * all make the same preservation decision.
 *
 * @param content - Complete Markdown content to inspect.
 * @param text - Exact prose anchor to locate.
 * @returns Number of non-overlapping occurrences.
 */
export function countExactOccurrences(content: string, text: string): number {
  if (!text) return 0;

  let count = 0;
  let offset = 0;
  while ((offset = content.indexOf(text, offset)) !== -1) {
    count += 1;
    offset += text.length;
  }
  return count;
}

/**
 * Retains structurally independent Claims whose prose remains uniquely
 * identifiable in the resulting page.
 *
 * @param claims - Existing persisted Claims.
 * @param content - Complete resulting Markdown.
 * @returns Claims safe to carry into the next sidecar.
 */
export function retainAnchoredClaims(
  claims: readonly Claim[],
  content: string,
): Claim[] {
  return cloneClaims(
    claims.filter(
      (claim) => countExactOccurrences(content, claim.statement) === 1,
    ),
  );
}

/**
 * Clones Claim records across persistence and run-state ownership boundaries.
 *
 * @param claims - Claim records to clone.
 * @returns Structurally independent Claim records.
 */
export function cloneClaims(claims: readonly Claim[]): Claim[] {
  return claims.map((claim) => ({
    ...claim,
    evidence: claim.evidence.map((evidence) => ({ ...evidence })),
  }));
}

/**
 * Creates the page version stored beside compiled grounding state.
 *
 * @param content - Complete finalized Markdown.
 * @returns Stable SHA-256 page version.
 */
export function hashMarkdown(content: string): string {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}
