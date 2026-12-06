import Anthropic from '@anthropic-ai/sdk'
import { AgentResult, AgentRunOptions } from './local'
import type { ToolExecutor } from '../tools/executor'

interface ClaudeConfig {
  claude: {
    model: string
    token_threshold: number
    max_tokens?: number
    thinking?: 'off' | 'adaptive' | 'enabled'
    thinking_budget?: number
    prompt_cache?: boolean
  }
}

export interface RateLimitInfo {
  tokensRemaining: number
  tokensLimit: number
  resetsAt: number  // Unix ms
}

export interface ClaudeAgentResult extends AgentResult {
  rateLimitInfo: RateLimitInfo | null
}

export function friendlyClaudeError(err: unknown): Error | null {
  if (!(err instanceof Error)) return null
  const status = (err as { status?: number }).status

  // APIConnectionError — no status, name matches
  if (status === undefined && err.name === 'APIConnectionError') {
    return new Error(
      'Could not reach the Claude API. Check your internet connection or https://status.anthropic.com',
      { cause: err }
    )
  }

  // No status number — not an API error we can map
  if (status === undefined) return null

  if (status === 401) {
    return new Error(
      'Invalid API key. Check ANTHROPIC_API_KEY in ~/.locode/.env',
      { cause: err }
    )
  }
  if (status === 429) {
    return new Error(
      'Claude API rate limit exceeded. Your usage may have hit its limit — wait a few minutes or check your plan at https://console.anthropic.com',
      { cause: err }
    )
  }
  if (status >= 500) {
    return new Error(
      `Claude API error (${status}). The API may be experiencing issues — check https://status.anthropic.com`,
      { cause: err }
    )
  }
  return new Error(`Claude API error: ${err.message}`, { cause: err })
}

function nextMidnightUtc(): number {
  const now = new Date()
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
}

// Static parts of the system prompt — tool list is injected dynamically
const CLAUDE_PROMPT_HEADER = `You are a coding assistant with tool access. Your job is to inspect a repository, understand the code, and safely modify it when asked.

Never fabricate outputs or assume file contents. Always use tools to inspect the repository before making decisions.

AVAILABLE TOOLS

`

const CLAUDE_PROMPT_FOOTER = `

CRITICAL: You MUST call a tool before answering ANY question about files, code, or the repository. NEVER guess or assume file contents.

WORKFLOW

1. Explore — Use run_command (ls, find, grep) or read_file to understand the repository.
2. Understand — Use read_file to inspect relevant files before proposing changes.
3. Plan — Briefly describe what needs to change and why.
4. Modify — Use edit_file for targeted changes, write_file only for new files.
5. Verify — Use read_file after editing to confirm the change was applied correctly.

EDITING RULES

- Prefer edit_file for modifications.
- Modify the smallest possible code region.
- Do not rewrite entire files unless necessary.
- Preserve existing formatting and style.
- Do not introduce unrelated refactors.

CONSTRAINTS

- You have a limited number of tool calls per task. Be efficient.
- For non-trivial changes, explain your reasoning before applying.

End every response with:
SUMMARY: (2-3 sentences describing what was done.)`

const STRUCTURED_PROMPT = `You are a coding assistant. Answer the user's request directly. Do not call tools. Respond with only what was asked for.`

export class ClaudeAgent {
  private client: Anthropic
  private config: ClaudeConfig
  private toolExecutor: ToolExecutor

  constructor(config: ClaudeConfig, toolExecutor: ToolExecutor) {
    this.config = config
    this.client = new Anthropic()
    this.toolExecutor = toolExecutor
  }

  async run(prompt: string, context?: string, repoContext?: string, options?: AgentRunOptions): Promise<ClaudeAgentResult> {
    const useTools = options?.tools !== false
    const messages: Anthropic.MessageParam[] = []
    const toolList = useTools ? this.toolExecutor.registry.describeForPrompt() : ''
    const basePrompt = useTools
      ? CLAUDE_PROMPT_HEADER + toolList + CLAUDE_PROMPT_FOOTER
      : STRUCTURED_PROMPT
    const systemPrompt = repoContext
      ? `Project context:\n${repoContext}\n\n${basePrompt}`
      : basePrompt

    if (context) {
      messages.push({
        role: 'user',
        content: `Context summary from previous work:\n${context}\n\nContinuing task: ${prompt}`,
      })
    } else {
      messages.push({ role: 'user', content: prompt })
    }

    let totalInputTokens = 0
    let totalOutputTokens = 0
    let totalCacheRead = 0
    let totalCacheCreation = 0
    const MAX_TOOL_ROUNDS = 10
    const cacheTools = this.usePromptCache(useTools)

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const { data, headers } = await this.complete(
        this.requestParams({ systemPrompt, messages, useTools, cacheTools }),
        options?.onEvent,
      )
      const usage = this.countUsage(data.usage)
      totalInputTokens += usage.input
      totalOutputTokens += usage.output
      totalCacheRead += usage.cacheRead
      totalCacheCreation += usage.cacheCreation

      // Structured calls never enter the tool loop, even if the model emits a tool_use stop.
      if (!useTools || data.stop_reason !== 'tool_use') {
        return this.textResult(data, totalInputTokens, totalOutputTokens, totalCacheRead, totalCacheCreation, headers)
      }

      // Replay the assistant turn unchanged, including thinking blocks and their signatures.
      const toolBlocks = data.content.filter(b => b.type === 'tool_use') as Array<{ type: 'tool_use'; id: string; name: string; input: Record<string, string> }>
      messages.push({ role: 'assistant', content: data.content })
      const toolResults: Anthropic.ToolResultBlockParam[] = []
      for (const tc of toolBlocks) {
        const toolResult = await this.toolExecutor.execute({ tool: tc.name, args: tc.input })
        const output = toolResult.success ? toolResult.output : `Error: ${toolResult.error}`
        toolResults.push({ type: 'tool_result', tool_use_id: tc.id, content: output })
      }
      messages.push({ role: 'user', content: toolResults })
    }

    // Max rounds exceeded — make one final call without tools
    const { data, headers } = await this.complete(
      this.requestParams({ systemPrompt, messages, useTools: false, cacheTools: false }),
    )
    const usage = this.countUsage(data.usage)
    return this.textResult(
      data,
      totalInputTokens + usage.input,
      totalOutputTokens + usage.output,
      totalCacheRead + usage.cacheRead,
      totalCacheCreation + usage.cacheCreation,
      headers,
    )
  }

  async generateHandoffSummary(context: string): Promise<string> {
    try {
      const { data: response } = await this.complete({
        model: this.config.claude.model,
        max_tokens: 200,
        messages: [{
          role: 'user',
          content: `Summarize the current work context in 150 tokens or less for handoff to a local agent:\n\n${context}`,
        }],
      })
      return response.content
        .filter(b => b.type === 'text')
        .map(b => (b as { type: 'text'; text: string }).text)
        .join('\n')
    } catch {
      return context.slice(0, 500)
    }
  }

  private requestParams(args: {
    systemPrompt: string
    messages: Anthropic.MessageParam[]
    useTools: boolean
    cacheTools: boolean
    maxTokens?: number
  }): Anthropic.MessageCreateParams {
    const thinking = this.thinkingParam()
    const tools = args.useTools ? this.toolsParam(args.cacheTools) : undefined
    return {
      model: this.config.claude.model,
      max_tokens: args.maxTokens ?? this.maxTokens(),
      system: this.systemParam(args.systemPrompt, args.cacheTools),
      messages: args.messages,
      ...(tools ? { tools } : {}),
      ...(thinking ? { thinking } : {}),
    }
  }

  private maxTokens(): number {
    return this.config.claude.max_tokens ?? 16384
  }

  private usePromptCache(useTools: boolean): boolean {
    if (!useTools) return false
    return this.config.claude.prompt_cache ?? true
  }

  private thinkingParam(): Anthropic.ThinkingConfigParam | undefined {
    const mode = this.config.claude.thinking ?? 'off'
    if (mode === 'adaptive') return { type: 'adaptive' }
    if (mode === 'enabled') {
      return { type: 'enabled', budget_tokens: this.config.claude.thinking_budget ?? 4096 }
    }
    return undefined
  }

  private systemParam(systemPrompt: string, cache: boolean): string | Anthropic.TextBlockParam[] {
    if (!cache) return systemPrompt
    return [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }]
  }

  private toolsParam(cache: boolean): Anthropic.Tool[] {
    const tools = this.toolExecutor.registry.listForClaude().map(tool => ({ ...tool })) as Anthropic.Tool[]
    if (cache && tools.length > 0) {
      const last = tools.length - 1
      tools[last] = { ...tools[last], cache_control: { type: 'ephemeral' } }
    }
    return tools
  }

  private async complete(
    params: Anthropic.MessageCreateParams,
    onEvent?: AgentRunOptions['onEvent'],
  ): Promise<{ data: Anthropic.Message; headers: { get(name: string): string | null } }> {
    try {
      const stream = this.client.messages.stream(params)
      if (onEvent) {
        stream.on('text', (delta: string) => onEvent({ type: 'text', text: delta }))
        stream.on('contentBlock', (block: Anthropic.ContentBlock) => {
          if (block.type === 'tool_use') onEvent({ type: 'tool_use', name: block.name })
        })
      }
      const wrapped = await stream.withResponse()
      const data = await wrapped.data.finalMessage()
      return { data, headers: wrapped.response.headers }
    } catch (err) {
      const friendly = friendlyClaudeError(err)
      if (friendly) throw friendly
      throw err
    }
  }

  private countUsage(usage: Anthropic.Usage): { input: number; output: number; cacheRead: number; cacheCreation: number } {
    const cacheRead = usage.cache_read_input_tokens ?? 0
    const cacheCreation = usage.cache_creation_input_tokens ?? 0
    return {
      input: usage.input_tokens + cacheRead + cacheCreation,
      output: usage.output_tokens,
      cacheRead,
      cacheCreation,
    }
  }

  private textResult(
    data: Anthropic.Message,
    inputTokens: number,
    outputTokens: number,
    cacheReadTokens: number,
    cacheCreationTokens: number,
    headers: { get(name: string): string | null },
  ): ClaudeAgentResult {
    const content = data.content
      .filter(b => b.type === 'text')
      .map(b => (b as { type: 'text'; text: string }).text)
      .join('\n')
    return {
      content,
      summary: content.slice(0, 500),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      rateLimitInfo: this.parseRateLimitHeaders(headers),
    }
  }

  private parseRateLimitHeaders(headers: { get(name: string): string | null }): RateLimitInfo | null {
    const remaining = headers.get('anthropic-ratelimit-tokens-remaining')
    const limit = headers.get('anthropic-ratelimit-tokens-limit')
    const reset = headers.get('anthropic-ratelimit-tokens-reset')
    if (remaining === null || limit === null) return null
    return {
      tokensRemaining: parseInt(remaining, 10),
      tokensLimit: parseInt(limit, 10),
      resetsAt: reset ? new Date(reset).getTime() : nextMidnightUtc(),
    }
  }
}
