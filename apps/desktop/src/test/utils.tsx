import type { ReactElement, ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { setBridge } from '@local-brain/core'
import { render, type RenderResult } from '@testing-library/react'
import { RouterProvider } from '../routing/router'
import { ChatSessionProvider } from '../providers/chat-session'
import { ThemeProvider } from '../providers/theme-provider'
import { UpdateProvider } from '../providers/update-provider'

export interface FakeBridgeOptions {
  /** Rows returned for every `db_query` (default: none). */
  queryRows?: unknown[]
  /** Per-query rows, chosen from the compiled SQL — overrides `queryRows`. */
  query?: (sql: string, params: unknown[]) => Promise<unknown[]> | unknown[]
  /**
   * Answer specific non-db commands (e.g. `active_brain`, `list_brains`). Return
   * `undefined` to fall through to the built-in defaults. A `db_batch` it leaves
   * unanswered is offered again one statement at a time as `db_execute`, so a
   * fixture need not know which writes travel with their search chunks.
   */
  respond?: (command: string, args: Record<string, unknown>) => unknown
  /**
   * Optional event subscription handler for native IPC events (e.g. `calendar:changed`).
   */
  listen?: (event: string, handler: (payload: unknown) => void) => Promise<() => void> | (() => void)
}

function answerBatch(
  args: Record<string, unknown>,
  respond: FakeBridgeOptions['respond'],
): Promise<unknown[]> {
  const { statements, ...pinned } = args
  return Promise.all(
    ((statements as Array<Record<string, unknown>> | undefined) ?? []).map(
      (statement) => respond?.('db_execute', { ...statement, ...pinned }) ?? 1,
    ),
  )
}

/**
 * Install an in-memory IPC bridge for component tests: `db_query` returns the
 * supplied rows (optionally per-SQL), writes report one affected row, and
 * `app_version` returns a stub. Mirrors the shape the real Tauri bridge speaks
 * so hooks resolve.
 */
export function installFakeBridge(options: FakeBridgeOptions = {}): void {
  setBridge({
    invoke: (command, args) => {
      if (options.respond) {
        const answer = options.respond(command, args)
        if (answer !== undefined) return Promise.resolve(answer)
      }
      switch (command) {
        case 'db_query': {
          if (options.query) {
            const sql = String(args['sql'] ?? '')
            const params = (args['params'] as unknown[]) ?? []
            return Promise.resolve(options.query(sql, params))
          }
          return Promise.resolve(options.queryRows ?? [])
        }
        case 'db_execute':
          return Promise.resolve(1)
        case 'db_batch':
          return answerBatch(args, options.respond)
        case 'active_database_identity':
        case 'embed_database_identity':
          return Promise.resolve({ databasePath: '/test/brain.sqlite', generation: 1 })
        case 'app_version':
          return Promise.resolve({ name: 'Local Brain', version: '0.1.0', platform: 'test' })
        case 'cli_ai_detect':
          return Promise.resolve({
            claude: {
              id: 'claude',
              installed: false,
              authenticated: false,
              available: false,
              binaryPath: null,
              version: null,
              authSummary: null,
              detail: 'Install Claude Code CLI and run `claude auth login`.',
            },
            codex: {
              id: 'codex',
              installed: false,
              authenticated: false,
              available: false,
              binaryPath: null,
              version: null,
              authSummary: null,
              detail: 'Install Codex CLI and run `codex login`.',
            },
          })
        case 'cli_status':
          return Promise.resolve({
            supported: true,
            bundledPath: '/Applications/Local Brain.app/Contents/MacOS/brain',
            bundledVersion: 'brain 0.1.0',
            installTargetPath: '/mock-home/.local/bin/brain',
            installTargetDir: '/mock-home/.local/bin',
            targetDirOnPath: true,
            installedPath: null,
            installedVersion: null,
            installState: 'missing',
          })
        case 'cli_install':
          return Promise.resolve({
            supported: true,
            bundledPath: '/Applications/Local Brain.app/Contents/MacOS/brain',
            bundledVersion: 'brain 0.1.0',
            installTargetPath: '/mock-home/.local/bin/brain',
            installTargetDir: '/mock-home/.local/bin',
            targetDirOnPath: true,
            installedPath: '/Applications/Local Brain.app/Contents/MacOS/brain',
            installedVersion: 'brain 0.1.0',
            installState: 'current',
          })
        case 'cli_uninstall':
          return Promise.resolve({
            supported: true,
            bundledPath: '/Applications/Local Brain.app/Contents/MacOS/brain',
            bundledVersion: 'brain 0.1.0',
            installTargetPath: '/mock-home/.local/bin/brain',
            installTargetDir: '/mock-home/.local/bin',
            targetDirOnPath: true,
            installedPath: null,
            installedVersion: null,
            installState: 'missing',
          })
        case 'skill_status':
          return Promise.resolve({
            supported: true,
            installTargetDir: '/mock-home/.agents/skills',
            installState: 'missing',
            skills: [
              {
                id: 'brain',
                installTargetDir: '/mock-home/.agents/skills/brain',
                bundledHash: 'abc123abc123abc123',
                installedHash: null,
                installState: 'missing',
              },
              {
                id: 'brain-backfill',
                installTargetDir: '/mock-home/.agents/skills/brain-backfill',
                bundledHash: 'def456def456def456',
                installedHash: null,
                installState: 'missing',
              },
              {
                id: 'brain-sync',
                installTargetDir: '/mock-home/.agents/skills/brain-sync',
                bundledHash: '321fed321fed321fed',
                installedHash: null,
                installState: 'missing',
              },
              {
                id: 'brain-task-review',
                installTargetDir: '/mock-home/.agents/skills/brain-task-review',
                bundledHash: '789abc789abc789abc',
                installedHash: null,
                installState: 'missing',
              },
            ],
          })
        case 'skill_install':
          return Promise.resolve({
            supported: true,
            installTargetDir: '/mock-home/.agents/skills',
            installState: 'current',
            skills: [
              {
                id: 'brain',
                installTargetDir: '/mock-home/.agents/skills/brain',
                bundledHash: 'abc123abc123abc123',
                installedHash: 'abc123abc123abc123',
                installState: 'current',
              },
              {
                id: 'brain-backfill',
                installTargetDir: '/mock-home/.agents/skills/brain-backfill',
                bundledHash: 'def456def456def456',
                installedHash: 'def456def456def456',
                installState: 'current',
              },
              {
                id: 'brain-sync',
                installTargetDir: '/mock-home/.agents/skills/brain-sync',
                bundledHash: '321fed321fed321fed',
                installedHash: '321fed321fed321fed',
                installState: 'current',
              },
              {
                id: 'brain-task-review',
                installTargetDir: '/mock-home/.agents/skills/brain-task-review',
                bundledHash: '789abc789abc789abc',
                installedHash: '789abc789abc789abc',
                installState: 'current',
              },
            ],
          })
        case 'skill_uninstall':
          return Promise.resolve({
            supported: true,
            installTargetDir: '/mock-home/.agents/skills',
            installState: 'missing',
            skills: [
              {
                id: 'brain',
                installTargetDir: '/mock-home/.agents/skills/brain',
                bundledHash: 'abc123abc123abc123',
                installedHash: null,
                installState: 'missing',
              },
              {
                id: 'brain-backfill',
                installTargetDir: '/mock-home/.agents/skills/brain-backfill',
                bundledHash: 'def456def456def456',
                installedHash: null,
                installState: 'missing',
              },
              {
                id: 'brain-sync',
                installTargetDir: '/mock-home/.agents/skills/brain-sync',
                bundledHash: '321fed321fed321fed',
                installedHash: null,
                installState: 'missing',
              },
              {
                id: 'brain-task-review',
                installTargetDir: '/mock-home/.agents/skills/brain-task-review',
                bundledHash: '789abc789abc789abc',
                installedHash: null,
                installState: 'missing',
              },
            ],
          })
        case 'calendar_authorization_status':
          return Promise.resolve('unsupported')
        case 'calendar_request_access':
          return Promise.resolve(false)
        case 'calendar_list_calendars':
        case 'calendar_list_events':
          return Promise.resolve([])
        case 'calendar_open_system_settings':
          return Promise.resolve(null)
        default:
          return Promise.resolve(null)
      }
    },
    listen: (event, handler) =>
      Promise.resolve(options.listen ? options.listen(event, handler) : () => {}),
  })
}

function Providers({ children }: { children: ReactNode }): ReactElement {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return (
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <UpdateProvider autoCheck={false}>
          <RouterProvider>
            <ChatSessionProvider>{children}</ChatSessionProvider>
          </RouterProvider>
        </UpdateProvider>
      </QueryClientProvider>
    </ThemeProvider>
  )
}

/** Render a component inside the query + router providers used by the app. */
export function renderWithProviders(ui: ReactElement): RenderResult {
  return render(<Providers>{ui}</Providers>)
}
