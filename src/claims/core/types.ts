/**
 * Versioned source evidence supporting a claim.
 */
export interface Evidence {
  /**
   * Stable resolver-owned source identity.
   */
  resource: string;

  /**
   * Opaque resolver-owned fingerprint observed when the claim was established.
   */
  version: string;
}

/**
 * A material factual proposition OpenWiki currently believes.
 */
export interface Claim {
  /**
   * Stable OpenWiki-generated identifier.
   */
  id: string;

  /**
   * Atomic factual proposition used as an artifact's factual backbone.
   */
  statement: string;

  /**
   * One or more source resources that jointly support the proposition.
   */
  evidence: Evidence[];
}

/**
 * Current resolved representation of one evidence resource.
 */
export interface ResolvedEvidence {
  /**
   * Persistable evidence identity and version.
   */
  evidence: Evidence;

  /**
   * Exact current source content represented by the evidence.
   */
  content: string;
}

/**
 * Generic resolver for one evidence namespace.
 */
export interface EvidenceResolver {
  /**
   * Resolves the current source identity and version, or `null` when it no longer exists.
   *
   * @param resource - Stable resolver-owned source identity.
   * @returns Current resolved evidence, or `null` for a missing resource.
   */
  resolve(resource: string): Promise<ResolvedEvidence | null>;
}
