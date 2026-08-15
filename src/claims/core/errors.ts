/**
 * Base error for deterministic Grounded Claims failures.
 */
export class ClaimsError extends Error {
  /**
   * Creates a deterministic Claims failure.
   *
   * @param message - Human-readable failure detail.
   */
  constructor(message: string) {
    super(message);
    this.name = "ClaimsError";
  }
}

/**
 * Reports invalid or unsafe claim persistence state.
 */
export class ClaimsPersistenceError extends ClaimsError {
  /**
   * Creates a Claim persistence failure.
   *
   * @param message - Human-readable failure detail.
   */
  constructor(message: string) {
    super(message);
    this.name = "ClaimsPersistenceError";
  }
}

/**
 * Reports a malformed or unsafe evidence resource.
 */
export class EvidenceResourceError extends ClaimsError {
  /**
   * Creates an invalid evidence-resource failure.
   *
   * @param message - Human-readable failure detail.
   */
  constructor(message: string) {
    super(message);
    this.name = "EvidenceResourceError";
  }
}

/**
 * Reports an operational failure while resolving otherwise valid evidence.
 */
export class EvidenceResolutionError extends ClaimsError {
  /**
   * Creates an operational evidence-resolution failure.
   *
   * @param message - Human-readable failure detail.
   */
  constructor(message: string) {
    super(message);
    this.name = "EvidenceResolutionError";
  }
}

/**
 * Reports invalid grounding supplied with an OpenWiki filesystem mutation.
 */
export class GroundingError extends ClaimsError {
  /**
   * Creates a model-correctable grounding failure.
   *
   * @param message - Human-readable failure detail.
   */
  constructor(message: string) {
    super(message);
    this.name = "GroundingError";
  }
}
