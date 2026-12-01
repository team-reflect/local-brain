import { z } from 'zod'
import { call } from './invoke'

/**
 * Typed bindings for native storage diagnostics.
 *
 * Rust owns the durable SQLite connection and returns the resolved path here.
 */

/** The resolved durable database path (diagnostics). */
export function databasePath(): Promise<string> {
  return call('database_path', {}, z.string())
}
