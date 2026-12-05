import type { z } from 'zod';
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

/**
 * The destination cannot store an object under this key: a name is too long,
 * or a file or folder is already in its way. Permanent, for one item. The
 * destination itself is fine, so the run must not pause.
 */
export class KeyRejectedError extends Error {
  override name = 'KeyRejectedError';
}

/** The image reference is in a format this version cannot read. Permanent, for one item. */
export class ImageRefUnsupportedError extends Error {
  override name = 'ImageRefUnsupportedError';
}

/** The run is finished, or has nothing left to retry. The API answers 409. */
export class RunNotResumableError extends Error {
  override name = 'RunNotResumableError';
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

  /** One error per Zod issue, its path joined with dots: `status`, `source.workspaceIds.0`. */
  static fromZodIssues(issues: readonly z.core.$ZodIssue[], message?: string): ValidationError {
    return new ValidationError(
      issues.map((issue) => ({ path: issue.path.map(String).join('.'), message: issue.message })),
      message,
    );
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

/**
 * The system error code of an error (ENOENT, EACCES, ...), or a neutral phrase.
 * Never the error's message: a file system message holds the server's absolute
 * paths, and these texts end up in the API and in the customer's manifest.
 */
export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : 'unexpected error';
}

/** The full story of an error and its cause, for the server log only. */
export function describeForLog(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined ? `${error.name}: ${error.message}` : `${error.name}: ${error.message} <- ${describeForLog(cause)}`;
}

/** What the ledger and the API say when the cause is internal. The details go to the server log. */
export const INTERNAL_ERROR_NOTE = 'an internal error stopped this; the details are in the server log';
