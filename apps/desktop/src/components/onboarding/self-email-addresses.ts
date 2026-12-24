import type { Person, PersonEmail } from '@local-brain/core'

/** The self profile's saved addresses, primary first, without exact repeats. */
export function selfEmailAddresses(
  self: Person | null | undefined,
  saved: readonly PersonEmail[] | undefined,
): string[] {
  const addresses = [self?.primaryEmail, ...(saved ?? []).map((entry) => entry.email)]
  return [...new Set(addresses.filter((value): value is string => Boolean(value)))]
}
