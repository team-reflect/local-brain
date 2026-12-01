import { z } from 'zod'

/** Shared Zod primitives for native IPC response validation. */

/** Tauri commands returning `()` serialize as JSON `null`; accept and discard it. */
export const voidSchema = z.unknown()

/** Affected-row count returned by native SQLite write commands. */
export const affectedSchema = z.number().int().nonnegative()

/** List of per-statement affected-row counts returned by `db_batch`. */
export const affectedListSchema = z.array(affectedSchema)

/** Install-state enum shared by bundled CLI and managed-skill installers. */
export const installStateSchema = z.enum(['unsupported', 'missing', 'current', 'stale', 'conflict'])

export type InstallState = z.infer<typeof installStateSchema>
