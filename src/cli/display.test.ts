import { describe, it, expect, vi } from 'vitest'
import { formatPrompt, formatContinuation, formatSeparator, formatClaudeEvent, printResult } from './display'

describe('formatPrompt', () => {
  it('returns green prompt for hybrid mode', () => {
    const result = formatPrompt('hybrid')
    expect(result).toContain('>')
    expect(result).toContain('\x1b[32m')
  })

  it('returns cyan prompt with "local" for local-only mode', () => {
    const result = formatPrompt('local')
    expect(result).toContain('local')
    expect(result).toContain('\x1b[36m')
  })

  it('returns magenta prompt with "claude" for claude-only mode', () => {
    const result = formatPrompt('claude')
    expect(result).toContain('claude')
    expect(result).toContain('\x1b[35m')
  })
})

describe('formatContinuation', () => {
  it('returns a dim continuation prompt', () => {
    const result = formatContinuation()
    expect(result).toContain('\x1b[2m')
    expect(result).toContain('...')
  })
})

describe('formatSeparator', () => {
  it('returns a line of ─ characters', () => {
    const result = formatSeparator(40)
    expect(result).toContain('─'.repeat(40))
  })

  it('uses dim ANSI styling', () => {
    const result = formatSeparator(20)
    expect(result).toContain('\x1b[2m')
    expect(result).toContain('\x1b[0m')
  })

  it('defaults to 80 columns when no width given', () => {
    const result = formatSeparator()
    expect(result).toContain('─'.repeat(80))
  })
})

describe('formatClaudeEvent', () => {
  it('writes a text delta unchanged', () => {
    expect(formatClaudeEvent({ type: 'text', text: 'hello' })).toBe('hello')
  })

  it('writes a tool use on its own line', () => {
    const line = formatClaudeEvent({ type: 'tool_use', name: 'read_file' })
    expect(line).toContain('read_file')
    expect(line.startsWith('\n')).toBe(true)
    expect(line.endsWith('\n')).toBe(true)
  })
})

describe('printResult', () => {
  it('skips the body when the answer was already streamed', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    printResult('full answer', 'claude', 'rule', 'because', 'claude-sonnet-4-6', true)
    const printed = log.mock.calls.map(call => call.join(' ')).join('\n')
    expect(printed).toContain('claude-sonnet-4-6')
    expect(printed).not.toContain('full answer')
    log.mockRestore()
  })
})
