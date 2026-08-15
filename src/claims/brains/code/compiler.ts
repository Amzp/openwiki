import { randomUUID } from "node:crypto";
import { GroundingError } from "../../core/errors.js";
import type { Claim, Evidence, EvidenceResolver } from "../../core/types.js";
import { countExactOccurrences, retainAnchoredClaims } from "./document.js";
import type { GroundingInput } from "./types.js";

/**
 * Result of compiling transient grounding against one resulting page.
 */
export interface CompiledGrounding {
  /**
   * Complete Claim set to persist for the page.
   */
  claims: Claim[];

  /**
   * Supplied Claims requiring a final evidence check before persistence.
   */
  groundedClaims: Claim[];
}

/**
 * Construction options for the deterministic grounding compiler.
 */
export interface GroundingCompilerOptions {
  /**
   * Resolver for repository evidence identities.
   */
  resolver: EvidenceResolver;

  /**
   * Identifier factory for newly grounded prose.
   *
   * @default A cryptographically random `claim_`-prefixed UUID.
   */
  createClaimId?: () => string;
}

/**
 * Compiles transient authoring metadata into OpenWiki-owned Claims.
 *
 * The compiler is independent of filesystem mutation and persistence. It
 * preserves uniquely anchored existing Claims, resolves supplied evidence, and
 * assigns IDs without exposing any of those mechanics to the authoring agent.
 */
export class GroundingCompiler {
  /**
   * Resolver for the repository evidence namespace.
   */
  private readonly resolver: EvidenceResolver;

  /**
   * Factory for opaque internal Claim identifiers.
   */
  private readonly createClaimId: () => string;

  /**
   * Creates a compiler for one evidence namespace.
   *
   * @param options - Evidence resolver and optional Claim ID factory.
   */
  constructor(options: GroundingCompilerOptions) {
    this.resolver = options.resolver;
    this.createClaimId =
      options.createClaimId ??
      (() => `claim_${randomUUID().replaceAll("-", "")}`);
  }

  /**
   * Produces the complete next Claim set for a resulting Markdown page.
   *
   * @param existing - Claims persisted before the mutation.
   * @param content - Complete resulting Markdown.
   * @param grounding - Transient grounding supplied with the mutation.
   * @returns Compiled Claim state and the Claims refreshed by this operation.
   */
  async compile(
    existing: readonly Claim[],
    content: string,
    grounding: readonly GroundingInput[],
  ): Promise<CompiledGrounding> {
    const claims = retainAnchoredClaims(existing, content);
    const groundedClaims: Claim[] = [];
    const suppliedText = new Set<string>();

    for (const entry of grounding) {
      validateGroundingEntry(entry, content, suppliedText);
      const claim = await this.compileEntry(entry, claims);
      const existingIndex = claims.findIndex(
        (candidate) => candidate.statement === entry.text,
      );

      if (existingIndex === -1) claims.push(claim);
      else claims[existingIndex] = claim;

      groundedClaims.push(claim);
    }

    return { claims, groundedClaims };
  }

  /**
   * Verifies that evidence accepted during compilation is unchanged immediately
   * before its Claim sidecar is persisted.
   *
   * @param page - Canonical virtual page path used in retry guidance.
   * @param claims - Claims newly established by the current mutation.
   */
  async assertEvidenceCurrent(
    page: string,
    claims: readonly Claim[],
  ): Promise<void> {
    for (const claim of claims) {
      for (const accepted of claim.evidence) {
        const current = await this.resolver.resolve(accepted.resource);
        if (!current || current.evidence.version !== accepted.version) {
          throw new GroundingError(
            `Evidence changed while grounding ${page}: ${accepted.resource}. Retry the write against the current source.`,
          );
        }
      }
    }
  }

  /**
   * Compiles one validated grounding entry while preserving an existing ID.
   *
   * @param entry - Validated transient grounding entry.
   * @param claims - Claims already retained or compiled for the page.
   * @returns Resolved internal Claim.
   */
  private async compileEntry(
    entry: GroundingInput,
    claims: readonly Claim[],
  ): Promise<Claim> {
    const existing = claims.find((claim) => claim.statement === entry.text);
    return {
      id: existing?.id ?? this.allocateClaimId(claims),
      statement: entry.text,
      evidence: await this.resolveEvidence(entry.evidence),
    };
  }

  /**
   * Resolves and validates every evidence resource for one grounding entry.
   *
   * @param resources - Repository evidence identities supplied by the author.
   * @returns Versioned evidence records.
   */
  private async resolveEvidence(
    resources: readonly string[],
  ): Promise<Evidence[]> {
    if (resources.length === 0) {
      throw new GroundingError(
        "Grounding requires at least one evidence resource.",
      );
    }

    const evidence: Evidence[] = [];
    const seen = new Set<string>();
    for (const resource of resources) {
      validateEvidenceResource(resource);
      if (seen.has(resource)) {
        throw new GroundingError(
          `Grounding repeats evidence resource: ${resource}`,
        );
      }
      seen.add(resource);

      const resolved = await this.resolver.resolve(resource);
      if (!resolved) {
        throw new GroundingError(`Evidence does not resolve: ${resource}`);
      }
      evidence.push({ ...resolved.evidence });
    }
    return evidence;
  }

  /**
   * Allocates an opaque Claim ID not present in the current page state.
   *
   * @param claims - Claims whose IDs are already reserved.
   * @returns Unique internal Claim ID.
   */
  private allocateClaimId(claims: readonly Claim[]): string {
    const reserved = new Set(claims.map((claim) => claim.id));
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const id = this.createClaimId();
      if (id.trim() && id === id.trim() && !reserved.has(id)) return id;
    }
    throw new GroundingError("Unable to allocate a unique claim identifier.");
  }
}

/**
 * Validates one exact prose anchor before any evidence is resolved.
 *
 * @param entry - Candidate transient grounding entry.
 * @param content - Complete resulting Markdown.
 * @param suppliedText - Anchors already supplied in the same mutation.
 */
function validateGroundingEntry(
  entry: GroundingInput,
  content: string,
  suppliedText: Set<string>,
): void {
  if (!entry.text || entry.text !== entry.text.trim()) {
    throw new GroundingError(
      "Grounding text must be non-empty and have no surrounding whitespace.",
    );
  }

  const occurrences = countExactOccurrences(content, entry.text);
  if (occurrences !== 1) {
    throw new GroundingError(
      occurrences === 0
        ? `Grounding text does not occur in the resulting page: ${JSON.stringify(entry.text)}`
        : `Grounding text occurs ${occurrences} times in the resulting page. Provide a larger exact quote that is unique.`,
    );
  }
  if (suppliedText.has(entry.text)) {
    throw new GroundingError(
      `Grounding text is supplied more than once: ${JSON.stringify(entry.text)}`,
    );
  }
  suppliedText.add(entry.text);
}

/**
 * Requires a canonical resolver identity before performing repository I/O.
 *
 * @param resource - Candidate repository evidence identity.
 */
function validateEvidenceResource(resource: string): void {
  if (!resource.trim() || resource !== resource.trim()) {
    throw new GroundingError(
      "Evidence resources must be non-empty and trimmed.",
    );
  }
}
