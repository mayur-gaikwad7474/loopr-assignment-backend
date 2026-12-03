import type { ConfigError } from '../types';

/** The image reference points to nothing. Permanent, for one item. */
export class ImageNotFoundError extends Error {
  override name = 'ImageNotFoundError';
}

/** Image storage failed in a way that may pass. Temporary, for one item. */
export class ImageUnavailableError extends Error {
  override name = 'ImageUnavailableError';
}

/** The destination as a whole cannot be used. Destination-wide. */
export class DestinationUnavailableError extends Error {
  override name = 'DestinationUnavailableError';
}

/** A path or key tries to leave its root. Permanent, for one item. */
export class KeyOutsideRootError extends Error {
  override name = 'KeyOutsideRootError';
}

/** renderKey was given an invalid template. A bug or a bad config. */
export class TemplateError extends Error {
  override name = 'TemplateError';
}

/** A config is invalid. The API answers 400. */
export class ValidationError extends Error {
  override name = 'ValidationError';
  readonly errors: ConfigError[];

  constructor(errors: ConfigError[], message = 'The export configuration is invalid') {
    super(message);
    this.errors = errors;
  }
}

/** The thing does not exist for this tenant. The API answers 404. */
export class NotFoundError extends Error {
  override name = 'NotFoundError';
}

/** Another runner holds a live lease. The API answers 409. */
export class LeaseHeldError extends Error {
  override name = 'LeaseHeldError';
}

/** This runner's lease was taken over. The runner stops at once. */
export class LeaseLostError extends Error {
  override name = 'LeaseLostError';
}

/** Stands for the process dying. Engine code must never catch it. */
export class SimulatedCrash extends Error {
  override name = 'SimulatedCrash';
}
