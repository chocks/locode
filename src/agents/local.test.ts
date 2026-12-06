import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Ollama } from 'ollama'
import { LocalAgent } from './local'
import { ToolRegistry } from '../tools/registry'
import type { ToolExecutor } from '../tools/executor'

const { mockChat } = vi.hoisted(() => ({
  mockChat: vi.fn().mockResolvedValue({
    message: { content: 'The answer is 42.', tool_calls: [] },
    prompt_eval_count: 50,
    eval_count: 10,
  }),
}))

// Mock ollama to avoid requiring a running instance in tests
vi.mock('ollama', () => ({
  Ollama: vi.fn().mockImplementation(function (this: { chat: typeof mockChat }) {
    this.chat = mockChat
  }),
  default: {
    chat: mockChat,
  },
}))

function makeMockExecutor(): ToolExecutor {
  const registry = new ToolRegistry()
  registry.register({
    name: 'run_command',
    description: 'Run a shell command',
    inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    handler: async () => ({ success: true, output: 'shell output' }),
    category: 'shell',
  })
  registry.register({
    name: 'read_file',
    description: 'Read a file',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    handler: async () => ({ success: true, output: 'file contents' }),
    category: 'read',
  })
  registry.register({
    name: 'git_query',
    description: 'Run a git command',
    inputSchema: { type: 'object', properties: { args: { type: 'string' } }, required: ['args'] },
    handler: async () => ({ success: true, output: 'git output' }),
    category: 'git',
  })
  return {
    registry,
    execute: vi.fn().mockResolvedValue({ success: true, output: 'mock output' }),
    executeParallel: vi.fn().mockResolvedValue([]),
  } as unknown as ToolExecutor
}

describe('LocalAgent', () => {
  const config = {
    local_llm: { provider: 'ollama' as const, model: 'qwen3:8b', base_url: 'http://localhost:11434' },
  }

  beforeEach(() => {
    mockChat.mockReset()
    mockChat.mockResolvedValue({
      message: { content: 'The answer is 42.', tool_calls: [] },
      prompt_eval_count: 50,
      eval_count: 10,
    })
  })

  it('creates Ollama client with configured base_url', () => {
    new LocalAgent(config, makeMockExecutor())
    expect(vi.mocked(Ollama)).toHaveBeenCalledWith({ host: 'http://localhost:11434' })
  })

  it('returns a response and token counts', async () => {
    const agent = new LocalAgent(config, makeMockExecutor())
    const result = await agent.run('What is 6 times 7?')
    expect(result.content).toContain('42')
    expect(result.inputTokens).toBe(50)
    expect(result.outputTokens).toBe(10)
  })

  it('produces a summary for handoff', async () => {
    const agent = new LocalAgent(config, makeMockExecutor())
    const result = await agent.run('explore the repo structure')
    expect(result.summary).toBeDefined()
    expect(typeof result.summary).toBe('string')
  })

  it('truncates summary to max_summary_tokens', async () => {
    const configWithSmallSummary = {
      local_llm: { provider: 'ollama' as const, model: 'qwen3:8b', base_url: 'http://localhost:11434' },
      context: { handoff: 'summary' as const, max_summary_tokens: 10 },
    }
    const agent = new LocalAgent(configWithSmallSummary, makeMockExecutor())
    const result = await agent.run('explore the repo')
    expect(result.summary.length).toBeLessThanOrEqual(10)
  })

  it('calls a tool when the model requests it', async () => {

    // First call returns a tool_call, second call returns final answer
    mockChat
      .mockResolvedValueOnce({
        message: {
          content: '',
          tool_calls: [{ function: { name: 'run_command', arguments: { command: 'echo hello' } } }],
        },
        prompt_eval_count: 30,
        eval_count: 5,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)
      .mockResolvedValueOnce({
        message: { content: 'The output was: hello', tool_calls: [] },
        prompt_eval_count: 40,
        eval_count: 8,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)

    const agent = new LocalAgent({ local_llm: { provider: 'ollama' as const, model: 'qwen3:8b', base_url: 'http://localhost:11434' } }, makeMockExecutor())
    const result = await agent.run('what does echo hello output?')
    expect(result.content).toContain('hello')
    expect(mockChat).toHaveBeenCalledTimes(2)
  })

  it('forces a final response when model returns empty after tool use', async () => {

    // Round 0: tool call succeeds, Round 1: empty content with no tool calls
    // Round 2 (retry without tools): model produces actual answer
    mockChat
      .mockResolvedValueOnce({
        message: {
          content: '',
          tool_calls: [{ function: { name: 'read_file', arguments: { path: 'README.md' } } }],
        },
        prompt_eval_count: 30,
        eval_count: 5,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)
      .mockResolvedValueOnce({
        message: { content: '', tool_calls: [] },
        prompt_eval_count: 40,
        eval_count: 3,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)
      .mockResolvedValueOnce({
        message: { content: 'The README starts with # Locode', tool_calls: [] },
        prompt_eval_count: 50,
        eval_count: 10,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)

    const agent = new LocalAgent(config, makeMockExecutor())
    const result = await agent.run('show readme')

    expect(result.content).toContain('Locode')
    expect(mockChat).toHaveBeenCalledTimes(3)
  })

  it('breaks out of loop when same tool call fails repeatedly', async () => {

    const treeResponse = {
      message: {
        content: '',
        tool_calls: [{ function: { name: 'run_command', arguments: { command: 'tree' } } }],
      },
      prompt_eval_count: 30,
      eval_count: 5,
    } as unknown as Awaited<ReturnType<typeof Ollama.chat>>
    // Two rounds of the same failing call, then fallback without tools
    mockChat
      .mockResolvedValueOnce(treeResponse)
      .mockResolvedValueOnce(treeResponse)
      .mockResolvedValueOnce({
        message: { content: 'Here are the files.', tool_calls: [] },
        prompt_eval_count: 40,
        eval_count: 8,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)

    const executor = makeMockExecutor()
    vi.mocked(executor.execute).mockResolvedValue({ success: false, output: '', error: 'Error: spawnSync tree ENOENT' })
    const agent = new LocalAgent(config, executor)
    const result = await agent.run('show files')

    // Should stop after 2 identical failures, not retry more
    const executeCalls = vi.mocked(executor.execute).mock.calls
    expect(executeCalls.length).toBe(2)
    expect(result.content).toContain('files')
  })

  it('includes tool_calls in assistant message history', async () => {

    const toolCalls = [{ function: { name: 'run_command', arguments: { command: 'ls' } } }]
    mockChat
      .mockResolvedValueOnce({
        message: {
          role: 'assistant',
          content: 'Let me check.',
          tool_calls: toolCalls,
        },
        prompt_eval_count: 30,
        eval_count: 5,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)
      .mockResolvedValueOnce({
        message: { role: 'assistant', content: 'Done.', tool_calls: [] },
        prompt_eval_count: 40,
        eval_count: 8,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)

    const agent = new LocalAgent(config, makeMockExecutor())
    await agent.run('list files')

    // Second call should have assistant message WITH tool_calls in history
    const secondCall = mockChat.mock.calls[1][0]
    const assistantMsg = secondCall.messages.find(
      (m: { role: string }) => m.role === 'assistant'
    ) as { role: string; content: string; tool_calls?: unknown[] }
    expect(assistantMsg).toBeDefined()
    expect(assistantMsg.tool_calls).toEqual(toolCalls)
  })

  it('binds each tool result to the tool that produced it', async () => {
    mockChat
      .mockResolvedValueOnce({
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ function: { name: 'run_command', arguments: { command: 'ls' } } }],
        },
        prompt_eval_count: 30,
        eval_count: 5,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)
      .mockResolvedValueOnce({
        message: { role: 'assistant', content: 'Done.', tool_calls: [] },
        prompt_eval_count: 40,
        eval_count: 8,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)

    const agent = new LocalAgent(config, makeMockExecutor())
    await agent.run('list files')

    const secondCall = mockChat.mock.calls[1][0]
    const toolMsg = secondCall.messages.find((message: { role: string }) => message.role === 'tool') as { tool_name?: string; content: string }
    expect(toolMsg.tool_name).toBe('run_command')
    expect(toolMsg.content).toBe('mock output')
  })

  it('logs separate thinking text when verbose and keeps it out of the answer', async () => {
    mockChat.mockResolvedValueOnce({
      message: { content: 'The answer', thinking: 'secret reasoning', tool_calls: [] },
      prompt_eval_count: 10,
      eval_count: 4,
    } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const agent = new LocalAgent(config, makeMockExecutor(), { verbose: true })
    const result = await agent.run('hello')
    expect(result.content).toBe('The answer')
    expect(result.content).not.toContain('secret reasoning')
    const logged = stderr.mock.calls.map(call => String(call[0])).join('')
    expect(logged).toContain('secret reasoning')
    stderr.mockRestore()
  })

  it('parses text-based <tool_call> when model emits them in content', async () => {

    // Model emits tool call as text instead of structured tool_calls
    mockChat
      .mockResolvedValueOnce({
        message: {
          role: 'assistant',
          content: '<tool_call>\n{"name": "read_file", "arguments": {"path": "README.md"}}\n</tool_call>',
          tool_calls: [],
        },
        prompt_eval_count: 30,
        eval_count: 5,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)
      .mockResolvedValueOnce({
        message: { content: 'The README contains project info.', tool_calls: [] },
        prompt_eval_count: 40,
        eval_count: 8,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)

    const executor = makeMockExecutor()
    const agent = new LocalAgent(config, executor)
    const result = await agent.run('show readme')

    expect(executor.execute).toHaveBeenCalledWith({ tool: 'read_file', args: { path: 'README.md' } })
    expect(mockChat).toHaveBeenCalledTimes(2)
    expect(result.content).toContain('README contains')
  })

  it('parses text-based <tool_call> inside <think> tags', async () => {

    mockChat
      .mockResolvedValueOnce({
        message: {
          role: 'assistant',
          content: '<think>\nI should read the file.\n</think>\n<tool_call>\n{"name": "read_file", "arguments": {"path": "README.md"}}\n</tool_call>',
          tool_calls: [],
        },
        prompt_eval_count: 30,
        eval_count: 5,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)
      .mockResolvedValueOnce({
        message: { content: 'Here are the first 5 lines.', tool_calls: [] },
        prompt_eval_count: 40,
        eval_count: 8,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)

    const executor = makeMockExecutor()
    const agent = new LocalAgent(config, executor)
    const result = await agent.run('top 5 lines of readme')

    expect(executor.execute).toHaveBeenCalledWith({ tool: 'read_file', args: { path: 'README.md' } })
    expect(result.content).toContain('first 5 lines')
  })

  it('logs tool calls and results to stderr when verbose is enabled', async () => {

    mockChat
      .mockResolvedValueOnce({
        message: {
          content: '',
          tool_calls: [{ function: { name: 'read_file', arguments: { path: 'README.md' } } }],
        },
        prompt_eval_count: 30,
        eval_count: 5,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)
      .mockResolvedValueOnce({
        message: { content: 'Here is the readme.', tool_calls: [] },
        prompt_eval_count: 40,
        eval_count: 8,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const executor = makeMockExecutor()
    const agent = new LocalAgent(config, executor, { verbose: true })
    await agent.run('show readme')

    const output = stderrSpy.mock.calls.map(c => c[0]).join('')
    expect(output).toContain('read_file')
    expect(output).toContain('README.md')
    expect(output).toContain('mock output')
    stderrSpy.mockRestore()
  })

  it('does not log tool calls when verbose is disabled', async () => {

    mockChat
      .mockResolvedValueOnce({
        message: {
          content: '',
          tool_calls: [{ function: { name: 'read_file', arguments: { path: 'README.md' } } }],
        },
        prompt_eval_count: 30,
        eval_count: 5,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)
      .mockResolvedValueOnce({
        message: { content: 'Done.', tool_calls: [] },
        prompt_eval_count: 40,
        eval_count: 8,
      } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const agent = new LocalAgent(config, makeMockExecutor())
    await agent.run('show readme')

    const output = stderrSpy.mock.calls.map(c => c[0]).join('')
    expect(output).not.toContain('read_file')
    stderrSpy.mockRestore()
  })

  it('treats malformed tool_calls as no tool calls', async () => {

    // Model returns tool_calls with null/undefined entries
    mockChat.mockResolvedValueOnce({
      message: {
        role: 'assistant',
        content: 'Hello!',
        tool_calls: [null, undefined],
      },
      prompt_eval_count: 50,
      eval_count: 10,
    } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)

    const agent = new LocalAgent(config, makeMockExecutor())
    const result = await agent.run('hello')

    // Should return the response directly, not crash or loop
    expect(result.content).toBe('Hello!')
    expect(mockChat).toHaveBeenCalledTimes(1)
  })

  it('strips <think> tags from response content', async () => {

    mockChat.mockResolvedValueOnce({
      message: {
        role: 'assistant',
        content: 'Let me think about this...\n</think>\n\nHello! How can I help?\n\nSUMMARY\nGreeting response.',
        tool_calls: [],
      },
      prompt_eval_count: 50,
      eval_count: 20,
    } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)

    const agent = new LocalAgent(config, makeMockExecutor())
    const result = await agent.run('hello')

    expect(result.content).not.toContain('</think>')
    expect(result.content).not.toContain('Let me think about this')
    expect(result.content).toBe('Hello! How can I help?\n\nSUMMARY\nGreeting response.')
  })

  it('strips full <think>...</think> blocks from response', async () => {

    mockChat.mockResolvedValueOnce({
      message: {
        role: 'assistant',
        content: '<think>\nI should greet the user.\n</think>\n\nHi there!',
        tool_calls: [],
      },
      prompt_eval_count: 50,
      eval_count: 15,
    } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)

    const agent = new LocalAgent(config, makeMockExecutor())
    const result = await agent.run('hello')

    expect(result.content).toBe('Hi there!')
  })

  it('returns think content when stripping tags leaves empty response', async () => {

    mockChat.mockResolvedValueOnce({
      message: {
        role: 'assistant',
        content: '<think>\nThe README has these lines:\n1. # Locode\n2. A CLI tool\n</think>',
        tool_calls: [],
      },
      prompt_eval_count: 50,
      eval_count: 15,
    } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)

    const agent = new LocalAgent(config, makeMockExecutor())
    const result = await agent.run('show readme')

    expect(result.content).not.toContain('<think>')
    expect(result.content).toContain('README has these lines')
  })

  it('passes options to Ollama.chat when configured', async () => {
    const configWithOptions = {
      local_llm: {
        provider: 'ollama' as const,
        model: 'qwen3:8b',
        base_url: 'http://localhost:11434',
        options: { num_ctx: 1024, num_thread: 4 },
      },
    }
    const agent = new LocalAgent(configWithOptions, makeMockExecutor())
    await agent.run('hello')

    const chatCall = mockChat.mock.calls[0][0]
    expect(chatCall.options).toEqual({ num_ctx: 1024, num_thread: 4 })
  })

  it('omits options from Ollama.chat when not configured', async () => {
    const agent = new LocalAgent(config, makeMockExecutor())
    await agent.run('hello')

    const chatCall = mockChat.mock.calls[0][0]
    expect(chatCall.options).toBeUndefined()
  })

  it('passes think: true to Ollama.chat when thinking is enabled', async () => {
    const configWithThinking = {
      local_llm: {
        provider: 'ollama' as const,
        model: 'gemma4:e4b',
        base_url: 'http://localhost:11434',
        thinking: true,
      },
    }
    const agent = new LocalAgent(configWithThinking, makeMockExecutor())
    await agent.run('hello')

    const chatCall = mockChat.mock.calls[0][0]
    expect(chatCall.think).toBe(true)
  })

  it('passes think: false to Ollama.chat when thinking is disabled', async () => {
    const configWithThinking = {
      local_llm: {
        provider: 'ollama' as const,
        model: 'gemma4:e4b',
        base_url: 'http://localhost:11434',
        thinking: false,
      },
    }
    const agent = new LocalAgent(configWithThinking, makeMockExecutor())
    await agent.run('hello')

    const chatCall = mockChat.mock.calls[0][0]
    expect(chatCall.think).toBe(false)
  })

  it('passes a thinking effort level through to Ollama', async () => {
    const configWithThinking = {
      local_llm: {
        provider: 'ollama' as const,
        model: 'gemma4:e4b',
        base_url: 'http://localhost:11434',
        thinking: 'high' as const,
      },
    }
    const agent = new LocalAgent(configWithThinking, makeMockExecutor())
    await agent.run('hello')

    expect(mockChat.mock.calls[0][0].think).toBe('high')
  })

  it('defaults think to false when thinking is not configured', async () => {
    const agent = new LocalAgent(config, makeMockExecutor())
    await agent.run('hello')

    const chatCall = mockChat.mock.calls[0][0]
    expect(chatCall.think).toBe(false)
  })

  it('throws a helpful error when Ollama is not reachable', async () => {

    const fetchError = new TypeError('fetch failed')
    fetchError.cause = { code: 'ECONNREFUSED' }
    mockChat.mockRejectedValue(fetchError)

    const agent = new LocalAgent(config, makeMockExecutor())
    await expect(agent.run('hello')).rejects.toThrow(/[Oo]llama/)
    await expect(agent.run('hello')).rejects.toThrow(/running/)
  })

  it('re-throws non-connection errors from Ollama unchanged', async () => {

    mockChat.mockRejectedValueOnce(new Error('model not found'))

    const agent = new LocalAgent(config, makeMockExecutor())
    await expect(agent.run('hello')).rejects.toThrow('model not found')
  })

  it('returns the answer without calling tools when tools are disabled', async () => {
    mockChat.mockResolvedValueOnce({
      message: {
        content: '<think>planning</think>{"description":"Add logging"}',
        tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }],
      },
      prompt_eval_count: 10,
      eval_count: 5,
    } as unknown as Awaited<ReturnType<typeof Ollama.chat>>)

    const executor = makeMockExecutor()
    const agent = new LocalAgent(config, executor)
    const result = await agent.run('plan this', undefined, '--- CLAUDE.md ---\n# My Project', { tools: false })

    expect(result.content).toContain('Add logging')
    expect(result.content).not.toContain('<think>')
    expect(executor.execute).not.toHaveBeenCalled()
    const chatCall = mockChat.mock.calls[0][0]
    expect(chatCall.tools).toBeUndefined()
    expect(chatCall.messages[0].content).toContain('# My Project')
  })

  it('includes repo context in system prompt when provided', async () => {
    const agent = new LocalAgent(config, makeMockExecutor())
    await agent.run('hello', undefined, '--- CLAUDE.md ---\n# My Project')

    const chatCall = mockChat.mock.calls[0][0]
    const systemMsg = chatCall.messages[0]
    expect(systemMsg.role).toBe('system')
    expect((systemMsg as { content: string }).content).toContain('# My Project')
    expect((systemMsg as { content: string }).content).toContain('You are a coding assistant')
  })
})
