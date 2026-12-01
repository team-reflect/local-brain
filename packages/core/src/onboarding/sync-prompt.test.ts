import { describe, expect, it } from 'vitest'
import {
  ONBOARDING_SOURCES,
  buildMcpSetupSnippet,
  buildSyncPrompt,
  formatSyncScopeSummary,
  parseEmailList,
} from './sync-prompt'

describe('ONBOARDING_SOURCES', () => {
  it('lists the five canonical onboarding sources in order', () => {
    expect(ONBOARDING_SOURCES.map((source) => source.id)).toEqual([
      'gmail',
      'granola',
      'reflect',
      'messages',
      'files',
    ])
    for (const source of ONBOARDING_SOURCES) {
      expect(source.label.length).toBeGreaterThan(0)
      expect(source.shortLabel.length).toBeGreaterThan(0)
      expect(source.description.length).toBeGreaterThan(0)
    }
  })
})

describe('parseEmailList', () => {
  it('splits comma, semicolon, and whitespace separators, normalizes, and dedupes preserving order', () => {
    expect(
      parseEmailList(
        '  Maya@Example.ORG, maya@work.example.com; maya@example.org\n\tsecond@example.com  MAYA@WORK.EXAMPLE.COM ',
      ),
    ).toEqual(['maya@example.org', 'maya@work.example.com', 'second@example.com'])
  })

  it('drops empty and structurally invalid tokens', () => {
    expect(
      parseEmailList('not-an-email, @missing-local, missing-domain@, a@b@c, , ; valid@example.com'),
    ).toEqual(['valid@example.com'])
    expect(parseEmailList('   ')).toEqual([])
  })
})

describe('buildMcpSetupSnippet', () => {
  it('returns the Claude Code CLI registration command', () => {
    expect(buildMcpSetupSnippet('claude')).toEqual({
      label: 'Claude Code',
      command: 'claude mcp add local-brain -- brain mcp',
      isJson: false,
    })
  })

  it('returns the Codex CLI registration command', () => {
    expect(buildMcpSetupSnippet('codex')).toEqual({
      label: 'Codex CLI',
      command: 'codex mcp add local-brain -- brain mcp',
      isJson: false,
    })
  })

  it('returns formatted MCP JSON config for other agents', () => {
    const snippet = buildMcpSetupSnippet('other')
    expect(snippet.isJson).toBe(true)
    expect(JSON.parse(snippet.command)).toEqual({
      mcpServers: {
        'local-brain': {
          command: 'brain',
          args: ['mcp'],
        },
      },
    })
  })
})

describe('formatSyncScopeSummary', () => {
  it('summarizes selected sources, lookback, and cadence concisely', () => {
    expect(formatSyncScopeSummary(['gmail', 'granola'], '90d', 'daily')).toBe(
      'Gmail, Granola · 90d backfill · Daily auto',
    )
    expect(formatSyncScopeSummary(['reflect', 'reflect', 'files'], '30d', 'manual')).toBe(
      'Reflect, Files · 30d backfill · Manual sync',
    )
  })

  it('uses a clear fallback when no sources are selected', () => {
    expect(formatSyncScopeSummary([], '1y', 'daily')).toBe(
      'Auto-detect sources · 1y backfill · Daily auto',
    )
  })
})

describe('buildSyncPrompt', () => {
  it('formats Claude skills, target brain path, self identity, safety rules, and daily schedule', () => {
    const prompt = buildSyncPrompt({
      brainRoot: '/Users/maya/Local Brain',
      sources: ['gmail', 'granola'],
      lookback: '90d',
      cadence: 'daily',
      agent: 'claude',
      selfName: '  Maya   Chen ',
      selfEmails: ['Maya@Example.ORG', 'maya@work.example.com', 'maya@example.org'],
    })

    expect(prompt).toContain('/brain, /brain-backfill, and /brain-sync')
    expect(prompt).toContain('brain --brain "/Users/maya/Local Brain" --json doctor')
    expect(prompt).toContain('Gmail / Workspace, Granola (last 90 days)')
    expect(prompt).toContain('Self identity: Maya Chen (maya@example.org, maya@work.example.com)')
    expect(prompt).toContain('connector access')
    expect(prompt).toContain('project boundaries for sign-off')
    expect(prompt).toContain('OTPs, promos, alerts, receipts')
    expect(prompt).toContain('participant normalization')
    expect(prompt).toContain('brain --brain "/Users/maya/Local Brain" --json embed')
    expect(prompt).toContain('Claude Code scheduled task')
    expect(prompt).toContain('launchd')
    expect(prompt).toContain("today's daily brief")
  })

  it('formats Codex skills with $ prefix and omits daily step when cadence is manual', () => {
    const prompt = buildSyncPrompt({
      brainRoot: '/Users/maya/brains/main',
      sources: ['reflect'],
      lookback: '30d',
      cadence: 'manual',
      agent: 'codex',
    })

    expect(prompt).toContain('$brain and $brain-backfill')
    expect(prompt).not.toContain('$brain-sync')
    expect(prompt).not.toContain('recurring daily sync')
    expect(prompt).toContain('Reflect / Notes (last 30 days)')
    expect(prompt).not.toContain('Self identity:')
  })

  it('formats plain skill names for other agents, handles empty sources, and escapes shell characters', () => {
    const prompt = buildSyncPrompt({
      brainRoot: '/tmp/maya "work" $brain\\1',
      sources: [],
      lookback: '1y',
      cadence: 'daily',
      agent: 'other',
      selfEmails: ['only@example.com'],
    })

    expect(prompt).toContain('brain, brain-backfill, and brain-sync')
    expect(prompt).toContain('brain --brain "/tmp/maya \\"work\\" \\$brain\\\\1" --json doctor')
    expect(prompt).toContain('whatever connected or local sources I have available')
    expect(prompt).toContain('last 1 year')
    expect(prompt).toContain('Self identity: only@example.com.')
    expect(prompt).toContain('your agent scheduler')
  })
})
