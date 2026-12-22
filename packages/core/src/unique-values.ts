import { normalizeEmail, trimToNull } from './text/normalize'

/** Distinct non-null results of `normalize`, in first-occurrence order. */
function uniqueNormalized(
  values: readonly string[],
  normalize: (value: string) => string | null,
): string[] {
  return [...new Set(values.map(normalize).filter((value) => value !== null))]
}

/** Trim values, dropping blanks and repeats while keeping first-occurrence order. */
export function uniqueTrimmed(values: readonly string[]): string[] {
  return uniqueNormalized(values, trimToNull)
}

/** Normalize emails, dropping blanks and repeats while keeping first-occurrence order. */
export function uniqueNormalizedEmails(values: readonly string[]): string[] {
  return uniqueNormalized(values, normalizeEmail)
}
