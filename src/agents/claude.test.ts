import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ClaudeAgent, friendlyClaudeError } from './claude'
import { ToolRegistry } from '../tools/registry'
import type { ToolExecutor } from '../tools/executor'

function makeMockExecutor(): ToolExecutor {
  const registry = new ToolRegistry()
  for (const [name, desc, schema, cat] of [
    ['read_file', 'Read a file', { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }, 'read'],
    ['run_command', 'Run a shell command', { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] }, 'shell'],
    ['git_query', 'Run a git command', { type: 'object', properties: { args: { type: 'string' } }, required: ['args'] }, 'git'],
    ['write_file', 'Write a file', { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] }, 'write'],
    ['edit_file', 'Edit a file', { type: 'object', properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } }, required: ['path', 'old_string', 'new_string'] }, 'write'],
  ] as const) {
    registry.register({
      name,
      description: desc,
      inputSchema: schema as Record<string, unknown>,
      handler: async () => ({ success: true, output: 'mock output' }),
      category: cat as 'read' | 'write' | 'shell' | 'git',
    })
  }
  return {
    registry,
    execute: vi.fn().mockResolvedValue({ success: true, output: 'mock output' }),
    executeParallel: vi.fn().mockResolvedValue([]),
  } as unknown as ToolExecutor
}

// Minimal mock classes matching the Anthropic SDK error hierarchy
class MockAPIError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'APIError'
    this.status = status
  }
}

class MockConnectionError extends Error {
  readonly status = undefined
  constructor(message: string) {
    super(message)
    this.name = 'APIConnectionError'
  }
}

const makeHeaders = (remaining: string | null, limit: string | null, reset: string | null) => ({
  get: (h: string) => {
    if (h === 'anthropic-ratelimit-tokens-remaining') return remaining
    if (h === 'anthropic-ratelimit-tokens-limit') return limit
    if (h === 'anthropic-ratelimit-tokens-reset') return reset
    return null
  },
})

const mockStream = vi.fn()

vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    messages = { stream: mockStream }
  },
}))

function makeStreamResponse(
  text: string,
  inputTokens: number,
  outputTokens: number,
  headers = makeHeaders('50000', '100000', '2026-03-07T00:00:00.000Z'),
  extra?: {
    content?: Array<Record<string, unknown>>
    stop_reason?: string
    cacheRead?: number
    cacheCreation?: number
  },
) {
  const resolvedHeaders = headers ?? makeHeaders('50000', '100000', '2026-03-07T00:00:00.000Z')
  const content = extra?.content ?? [{ type: 'text', text }]
  const data = {
    content,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_input_tokens: extra?.cacheRead ?? null,
      cache_creation_input_tokens: extra?.cacheCreation ?? null,
    },
    stop_reason: extra?.stop_reason ?? 'end_turn',
  }
  const stream = {
    on: vi.fn(function (this: { on: unknown }, event: string, listener: (payload: unknown, snapshot?: unknown) => void) {
      if (event === 'text' && text) listener(text, text)
      if (event === 'contentBlock') {
        for (const block of content) listener(block)
      }
      return this
    }),
    finalMessage: vi.fn().mockResolvedValue(data),
    withResponse: vi.fn(),
  }
  stream.withResponse.mockResolvedValue({
    data: stream,
    response: { headers: resolvedHeaders },
  })
  return stream
}

function makeCreateResponse(text: string, inputTokens: number, outputTokens: number, headers = makeHeaders('50000', '100000', '2026-03-07T00:00:00.000Z')) {
  return makeStreamResponse(text, inputTokens, outputTokens, headers)
}

function makeToolUseResponse(toolName: string, toolId: string, input: Record<string, string>, inputTokens: number, outputTokens: number, headers = makeHeaders('50000', '100000', '2026-03-07T00:00:00.000Z')) {
  return makeStreamResponse('', inputTokens, outputTokens, headers, {
    stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: toolId, name: toolName, input }],
  })
}

function systemText(system: unknown): string {
  if (typeof system === 'string') return system
  if (Array.isArray(system)) {
    return system.map(block => (block as { text?: string }).text ?? '').join('\n')
  }
  return ''
}

function makeRejectedStream(err: unknown) {
  return {
    on: vi.fn().mockReturnThis(),
    finalMessage: vi.fn().mockRejectedValue(err),
    withResponse: vi.fn().mockRejectedValue(err),
  }
}

describe('ClaudeAgent', () => {
  const config = { claude: { model: 'test-model', token_threshold: 0.99 } }

  beforeEach(() => {
    mockStream.mockReset()
    mockStream.mockReturnValue(makeCreateResponse('Here is the refactored code.', 1500, 300))
  })

  it('returns content and token counts', async () => {
    const agent = new ClaudeAgent(config, makeMockExecutor())
    const result = await agent.run('Refactor this function', 'previous context')
    expect(result.content).toContain('refactored')
    expect(result.inputTokens).toBe(1500)
    expect(result.outputTokens).toBe(300)
  })

  it('parses rate limit headers into rateLimitInfo', async () => {
    const agent = new ClaudeAgent(config, makeMockExecutor())
    const result = await agent.run('Refactor this function')
    expect(result.rateLimitInfo).not.toBeNull()
    expect(result.rateLimitInfo!.tokensRemaining).toBe(50000)
    expect(result.rateLimitInfo!.tokensLimit).toBe(100000)
    expect(result.rateLimitInfo!.resetsAt).toBe(new Date('2026-03-07T00:00:00.000Z').getTime())
  })

  it('returns null rateLimitInfo when headers are absent', async () => {
    mockStream.mockReturnValueOnce(makeCreateResponse('response', 100, 50, makeHeaders(null, null, null)))
    const agent = new ClaudeAgent(config, makeMockExecutor())
    const result = await agent.run('prompt')
    expect(result.rateLimitInfo).toBeNull()
  })

  it('generateHandoffSummary returns a compact summary string', async () => {
    mockStream.mockReturnValueOnce(makeCreateResponse('Key work: refactored auth module.', 50, 30))
    const agent = new ClaudeAgent(config, makeMockExecutor())
    const summary = await agent.generateHandoffSummary('We were working on auth.')
    expect(typeof summary).toBe('string')
    expect(summary.length).toBeGreaterThan(0)
  })

  it('uses next midnight UTC as resetsAt when reset header is absent', async () => {
    mockStream.mockReturnValueOnce(makeCreateResponse('response', 100, 50, makeHeaders('1000', '100000', null)))
    const agent = new ClaudeAgent(config, makeMockExecutor())
    const result = await agent.run('prompt')
    expect(result.rateLimitInfo).not.toBeNull()
    expect(result.rateLimitInfo!.tokensRemaining).toBe(1000)
    // resetsAt should be midnight UTC — after now but within 24h
    const now = Date.now()
    expect(result.rateLimitInfo!.resetsAt).toBeGreaterThan(now)
    expect(result.rateLimitInfo!.resetsAt).toBeLessThanOrEqual(now + 24 * 60 * 60 * 1000)
  })

  it('passes repo context as system parameter when provided', async () => {
    const agent = new ClaudeAgent(config, makeMockExecutor())
    await agent.run('hello', undefined, '--- CLAUDE.md ---\n# My Project')

    const createCall = mockStream.mock.calls[0][0]
    expect(systemText(createCall.system)).toContain('# My Project')
  })

  it('includes base system prompt when no repo context provided', async () => {
    const agent = new ClaudeAgent(config, makeMockExecutor())
    await agent.run('hello')

    const createCall = mockStream.mock.calls[0][0]
    expect(systemText(createCall.system)).toContain('tool')
  })

  it('includes base system prompt alongside repo context', async () => {
    const agent = new ClaudeAgent(config, makeMockExecutor())
    await agent.run('hello', undefined, '--- CLAUDE.md ---\n# My Project')

    const createCall = mockStream.mock.calls[0][0]
    expect(systemText(createCall.system)).toContain('# My Project')
    expect(systemText(createCall.system)).toContain('tool')
  })

  it('omits tools and the tool-use instructions when tools are disabled', async () => {
    const agent = new ClaudeAgent(config, makeMockExecutor())
    await agent.run('return JSON only', undefined, '--- CLAUDE.md ---\n# My Project', { tools: false })

    const createCall = mockStream.mock.calls[0][0]
    expect(createCall.tools).toBeUndefined()
    const system = typeof createCall.system === 'string' ? createCall.system : JSON.stringify(createCall.system)
    expect(system).toContain('# My Project')
    expect(system).not.toContain('MUST call a tool')
    expect(system).not.toContain('AVAILABLE TOOLS')
  })

  it('caches the system prompt and the last tool by default', async () => {
    const agent = new ClaudeAgent(config, makeMockExecutor())
    await agent.run('hello')

    const call = mockStream.mock.calls[0][0]
    expect(call.max_tokens).toBe(16384)
    expect(call.thinking).toBeUndefined()
    expect(call.system).toEqual([
      expect.objectContaining({ type: 'text', cache_control: { type: 'ephemeral' } }),
    ])
    expect(call.system[0].text).toContain('tool')
    expect(call.tools.at(-1).cache_control).toEqual({ type: 'ephemeral' })
    expect(call.tools.slice(0, -1).every((tool: { cache_control?: unknown }) => tool.cache_control === undefined)).toBe(true)
  })

  it('sends a plain system prompt when prompt caching is off', async () => {
    const agent = new ClaudeAgent({
      claude: { model: 'test-model', token_threshold: 0.99, prompt_cache: false, max_tokens: 2048 },
    }, makeMockExecutor())
    await agent.run('hello')

    const call = mockStream.mock.calls[0][0]
    expect(call.max_tokens).toBe(2048)
    expect(typeof call.system).toBe('string')
    expect(call.tools.at(-1).cache_control).toBeUndefined()
  })

  it('sends adaptive thinking when configured', async () => {
    const agent = new ClaudeAgent({
      claude: { model: 'test-model', token_threshold: 0.99, thinking: 'adaptive' },
    }, makeMockExecutor())
    await agent.run('hello')

    expect(mockStream.mock.calls[0][0].thinking).toEqual({ type: 'adaptive' })
  })

  it('sends a thinking budget when extended thinking is enabled', async () => {
    const agent = new ClaudeAgent({
      claude: { model: 'test-model', token_threshold: 0.99, thinking: 'enabled', thinking_budget: 2048 },
    }, makeMockExecutor())
    await agent.run('hello')

    expect(mockStream.mock.calls[0][0].thinking).toEqual({ type: 'enabled', budget_tokens: 2048 })
  })

  it('skips cache markers on a structured call', async () => {
    const agent = new ClaudeAgent(config, makeMockExecutor())
    await agent.run('return JSON only', undefined, undefined, { tools: false })

    const call = mockStream.mock.calls[0][0]
    expect(call.tools).toBeUndefined()
    expect(call.system?.cache_control).toBeUndefined()
    if (Array.isArray(call.system)) {
      expect(call.system.every((block: { cache_control?: unknown }) => block.cache_control === undefined)).toBe(true)
    }
  })

  it('replays thinking blocks on the next tool round', async () => {
    mockStream
      .mockReturnValueOnce(makeStreamResponse('', 100, 40, undefined, {
        stop_reason: 'tool_use',
        content: [
          { type: 'thinking', thinking: 'look at the file', signature: 'sig_1' },
          { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } },
        ],
      }))
      .mockReturnValueOnce(makeCreateResponse('done', 80, 20))

    const agent = new ClaudeAgent(config, makeMockExecutor())
    await agent.run('find it')

    const assistant = mockStream.mock.calls[1][0].messages.find((message: { role: string }) => message.role === 'assistant')
    expect(assistant.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'thinking', thinking: 'look at the file', signature: 'sig_1' }),
    ]))
  })

  it('counts cache reads and writes in the returned usage', async () => {
    mockStream.mockReturnValueOnce(makeStreamResponse('ok', 100, 20, undefined, { cacheRead: 400, cacheCreation: 50 }))
    const agent = new ClaudeAgent(config, makeMockExecutor())
    const result = await agent.run('hello')

    expect(result.inputTokens).toBe(550)
    expect(result.outputTokens).toBe(20)
    expect(result.cacheReadTokens).toBe(400)
    expect(result.cacheCreationTokens).toBe(50)
  })

  it('emits text and tool-use events while the response streams', async () => {
    mockStream
      .mockReturnValueOnce(makeToolUseResponse('read_file', 'toolu_1', { path: 'a.ts' }, 40, 10))
      .mockReturnValueOnce(makeCreateResponse('Found it.', 20, 5))
    const events: Array<{ type: string; text?: string; name?: string }> = []
    const agent = new ClaudeAgent(config, makeMockExecutor())
    await agent.run('find it', undefined, undefined, {
      onEvent: event => events.push(event),
    })

    expect(events).toEqual(expect.arrayContaining([
      { type: 'tool_use', name: 'read_file' },
      { type: 'text', text: 'Found it.' },
    ]))
  })

  it('passes tools to the API call', async () => {
    const agent = new ClaudeAgent(config, makeMockExecutor())
    await agent.run('hello')

    const createCall = mockStream.mock.calls[0][0]
    expect(createCall.tools).toBeDefined()
    expect(createCall.tools.length).toBe(5)
    const toolNames = createCall.tools.map((t: { name: string }) => t.name)
    expect(toolNames).toContain('read_file')
    expect(toolNames).toContain('run_command')
    expect(toolNames).toContain('git_query')
    expect(toolNames).toContain('write_file')
    expect(toolNames).toContain('edit_file')
  })

  it('executes tool calls and loops back to API', async () => {
    // First call: tool_use, second call: final text
    mockStream
      .mockReturnValueOnce(makeToolUseResponse('read_file', 'toolu_1', { path: 'src/foo.ts' }, 500, 50))
      .mockReturnValueOnce(makeCreateResponse('Found the bug in foo.ts', 800, 200))

    const executor = makeMockExecutor()
    const agent = new ClaudeAgent(config, executor)
    const result = await agent.run('find the bug')

    expect(mockStream).toHaveBeenCalledTimes(2)
    expect(executor.execute).toHaveBeenCalledWith({ tool: 'read_file', args: { path: 'src/foo.ts' } })
    expect(result.content).toContain('Found the bug')
  })

  it('accumulates tokens across tool rounds', async () => {
    mockStream
      .mockReturnValueOnce(makeToolUseResponse('run_command', 'toolu_1', { command: 'ls src' }, 500, 50))
      .mockReturnValueOnce(makeCreateResponse('Here are the files.', 800, 200))

    const agent = new ClaudeAgent(config, makeMockExecutor())
    const result = await agent.run('list files')

    expect(result.inputTokens).toBe(500 + 800)
    expect(result.outputTokens).toBe(50 + 200)
  })

  it('respects max tool rounds and returns last response', async () => {
    // 15 tool calls then a final text (but max rounds should cap it at 10)
    for (let i = 0; i < 15; i++) {
      mockStream.mockReturnValueOnce(makeToolUseResponse('read_file', `toolu_${i}`, { path: 'f.ts' }, 100, 10))
    }
    mockStream.mockReturnValueOnce(makeCreateResponse('gave up', 100, 10))

    const agent = new ClaudeAgent(config, makeMockExecutor())
    const result = await agent.run('infinite loop')

    // Should stop before 15 rounds (max 10) + 1 final call without tools
    expect(mockStream.mock.calls.length).toBeLessThanOrEqual(12)
    expect(result.content).toBeDefined()
  })

  it('dispatches git tool calls correctly', async () => {
    mockStream
      .mockReturnValueOnce(makeToolUseResponse('git_query', 'toolu_1', { args: 'log --oneline -5' }, 500, 50))
      .mockReturnValueOnce(makeCreateResponse('Recent commits show...', 800, 200))

    const executor = makeMockExecutor()
    const agent = new ClaudeAgent(config, executor)
    await agent.run('show recent commits')

    expect(executor.execute).toHaveBeenCalledWith({ tool: 'git_query', args: { args: 'log --oneline -5' } })
  })

  it('dispatches write_file tool calls correctly', async () => {
    mockStream
      .mockReturnValueOnce(makeToolUseResponse('write_file', 'toolu_1', { path: 'src/new.ts', content: 'export {}' }, 500, 50))
      .mockReturnValueOnce(makeCreateResponse('Created the file.', 800, 200))

    const executor = makeMockExecutor()
    const agent = new ClaudeAgent(config, executor)
    await agent.run('create a new file')

    expect(executor.execute).toHaveBeenCalledWith({ tool: 'write_file', args: { path: 'src/new.ts', content: 'export {}' } })
  })

  it('dispatches edit_file tool calls correctly', async () => {
    mockStream
      .mockReturnValueOnce(makeToolUseResponse('edit_file', 'toolu_1', { path: 'src/foo.ts', old_string: 'return 1', new_string: 'return 2' }, 500, 50))
      .mockReturnValueOnce(makeCreateResponse('Fixed the bug.', 800, 200))

    const executor = makeMockExecutor()
    const agent = new ClaudeAgent(config, executor)
    await agent.run('fix the bug')

    expect(executor.execute).toHaveBeenCalledWith({ tool: 'edit_file', args: { path: 'src/foo.ts', old_string: 'return 1', new_string: 'return 2' } })
  })

  it('generateHandoffSummary falls back to truncated context on error', async () => {
    mockStream.mockReturnValueOnce(makeRejectedStream(new Error('out of tokens')))
    const agent = new ClaudeAgent(config, makeMockExecutor())
    const summary = await agent.generateHandoffSummary('A'.repeat(1000))
    expect(summary.length).toBeLessThanOrEqual(500)
  })

  it('wraps AuthenticationError with a helpful message', async () => {
    const err = new MockAPIError(401, 'invalid x-api-key')
    mockStream.mockReturnValueOnce(makeRejectedStream(err))
    const agent = new ClaudeAgent(config, makeMockExecutor())
    await expect(agent.run('hello')).rejects.toThrow(/ANTHROPIC_API_KEY/)
  })

  it('wraps RateLimitError with a helpful message', async () => {
    const err = new MockAPIError(429, 'rate limit exceeded')
    mockStream.mockReturnValueOnce(makeRejectedStream(err))
    const agent = new ClaudeAgent(config, makeMockExecutor())
    await expect(agent.run('hello')).rejects.toThrow(/[Rr]ate.?limit/)
  })

  it('wraps server errors with status page link', async () => {
    const err = new MockAPIError(500, 'internal server error')
    mockStream.mockReturnValueOnce(makeRejectedStream(err))
    const agent = new ClaudeAgent(config, makeMockExecutor())
    await expect(agent.run('hello')).rejects.toThrow(/status\.anthropic\.com/)
  })

  it('wraps connection errors with status page link', async () => {
    const err = new MockConnectionError('Connection error')
    mockStream.mockReturnValueOnce(makeRejectedStream(err))
    const agent = new ClaudeAgent(config, makeMockExecutor())
    await expect(agent.run('hello')).rejects.toThrow(/status\.anthropic\.com/)
  })

  it('re-throws unknown errors unchanged', async () => {
    const err = new Error('something weird')
    mockStream.mockReturnValueOnce(makeRejectedStream(err))
    const agent = new ClaudeAgent(config, makeMockExecutor())
    await expect(agent.run('hello')).rejects.toThrow('something weird')
  })
})

describe('friendlyClaudeError', () => {
  it('returns helpful message for 401', () => {
    const err = new MockAPIError(401, 'invalid x-api-key')
    const result = friendlyClaudeError(err)
    expect(result.message).toContain('ANTHROPIC_API_KEY')
  })

  it('returns helpful message for 429', () => {
    const err = new MockAPIError(429, 'rate limit exceeded')
    const result = friendlyClaudeError(err)
    expect(result.message).toMatch(/[Rr]ate.?limit/)
  })

  it('returns helpful message for 500+', () => {
    const err = new MockAPIError(529, 'overloaded')
    const result = friendlyClaudeError(err)
    expect(result.message).toContain('status.anthropic.com')
  })

  it('returns null for non-API errors', () => {
    const err = new Error('random')
    expect(friendlyClaudeError(err)).toBeNull()
  })
})
