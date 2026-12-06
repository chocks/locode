import { z } from 'zod'

export const RoutingRuleSchema = z.object({
  pattern: z.string(),
  agent: z.enum(['local', 'claude']),
})

export const McpStdioServerSchema = z.object({
  type: z.literal('stdio'),
  command: z.string(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
})

export const McpRemoteServerSchema = z.object({
  type: z.literal('remote'),
  url: z.string().url(),
})

export const McpServerSchema = z.discriminatedUnion('type', [McpStdioServerSchema, McpRemoteServerSchema])

export const AgentConfigSchema = z.object({
  max_iterations: z.number().min(1).max(10).default(5),
  auto_confirm: z.boolean().default(false),
  show_plan: z.boolean().default(true),
  run_validation: z.boolean().default(true),
  validation_command: z.string().optional(),
})

export const RuntimeConfigSchema = z.object({
  artifacts_dir: z.string().default('.locode/runs'),
  approval_mode: z.enum(['prompt', 'auto', 'read-only']).default('prompt'),
  classifier: z.enum(['unified', 'legacy']).default('unified'),
})

export const PerformanceConfigSchema = z.object({
  parallel_reads: z.number().int().min(1).max(16).default(4),
  warm_index_on_startup: z.boolean().default(true),
  cache_context: z.boolean().default(true),
  cache_dir: z.string().default('.locode/context-cache'),
  cache_max_entries: z.number().int().min(1).default(200),
  cache_max_bytes: z.number().int().min(1024).default(5 * 1024 * 1024),
  max_prompt_chars: z.number().int().positive().default(24000),
  max_prompt_chars_claude: z.number().int().positive().default(100000),
  lazy_semantic_search: z.boolean().default(true),
})

export const IndexConfigSchema = z.object({
  enabled: z.boolean().default(true),
  ignore: z.array(z.string()).default([
    'node_modules', 'dist', '.git', 'coverage', '*.min.js', '*.lock',
  ]),
  languages: z.array(z.string()).default([
    'typescript', 'javascript', 'python', 'go', 'rust',
  ]),
  chunk_size: z.number().int().positive().default(50),
  storage_dir: z.string().default('.locode/index'),
  auto_update: z.boolean().default(true),
})

export const ContextRetrievalConfigSchema = z.object({
  max_files: z.number().int().min(1).default(5),
  max_tokens_per_file: z.number().int().positive().default(2000),
  max_total_tokens: z.number().int().positive().default(8000),
  strategy: z.enum(['deterministic-first', 'semantic-first']).default('deterministic-first'),
  confidence_threshold: z.number().min(0).max(1).default(0.7),
})

export const DEFAULT_RUNTIME_CONFIG = RuntimeConfigSchema.parse({})
export const DEFAULT_PERFORMANCE_CONFIG = PerformanceConfigSchema.parse({})
export const DEFAULT_INDEX_CONFIG = IndexConfigSchema.parse({})
export const DEFAULT_CONTEXT_RETRIEVAL_CONFIG = ContextRetrievalConfigSchema.parse({})

export const ConfigSchema = z.object({
  local_llm: z.object({
    provider: z.literal('ollama'),
    model: z.string(),
    base_url: z.string().url(),
    options: z.record(z.string(), z.number()).optional(),
    thinking: z.union([z.boolean(), z.enum(['high', 'medium', 'low'])]).optional(),
  }),
  claude: z.object({
    model: z.string(),
    token_threshold: z.number().min(0).max(1).default(0.99),
    max_tokens: z.number().int().positive().default(16384),
    thinking: z.enum(['off', 'adaptive', 'enabled']).default('off'),
    thinking_budget: z.number().int().min(1024).default(4096),
    prompt_cache: z.boolean().default(true),
  }).superRefine((value, ctx) => {
    if (value.thinking === 'enabled' && value.thinking_budget >= value.max_tokens) {
      ctx.addIssue({
        code: 'custom',
        message: 'thinking_budget must be less than max_tokens',
        path: ['thinking_budget'],
      })
    }
  }),
  routing: z.object({
    rules: z.array(RoutingRuleSchema),
    ambiguous_resolver: z.enum(['local']),
    escalation_threshold: z.number().min(0).max(1),
  }),
  context: z.object({
    handoff: z.literal('summary'),
    max_summary_tokens: z.number(),
    max_file_bytes: z.number().int().positive().default(51200),
    repo_context_files: z.array(z.string()).default(['AGENTS.md', 'CLAUDE.md']),
  }),
  token_tracking: z.object({
    enabled: z.boolean(),
    log_file: z.string(),
  }),
  agent: AgentConfigSchema.default({
    max_iterations: 5,
    auto_confirm: false,
    show_plan: true,
    run_validation: true,
  }),
  runtime: RuntimeConfigSchema.default({
    artifacts_dir: '.locode/runs',
    approval_mode: 'prompt',
    classifier: 'unified',
  }),
  performance: PerformanceConfigSchema.default({
    parallel_reads: 4,
    warm_index_on_startup: true,
    cache_context: true,
    cache_dir: '.locode/context-cache',
    cache_max_entries: 200,
    cache_max_bytes: 5 * 1024 * 1024,
    max_prompt_chars: 24000,
    max_prompt_chars_claude: 100000,
    lazy_semantic_search: true,
  }),
  index: IndexConfigSchema.default(DEFAULT_INDEX_CONFIG),
  context_retrieval: ContextRetrievalConfigSchema.default(DEFAULT_CONTEXT_RETRIEVAL_CONFIG),
  mcp_servers: z.record(z.string(), McpServerSchema).default({}),
  safety: z.object({
    always_confirm: z.array(z.string()).default([]),
    auto_approve: z.array(z.string()).default([
      'read_file', 'list_files', 'git_query',
    ]),
    allowed_write_paths: z.array(z.string()).default(['.']),
  }).default({
    always_confirm: [],
    auto_approve: ['read_file', 'list_files', 'git_query'],
    allowed_write_paths: ['.'],
  }),
})

export type Config = z.infer<typeof ConfigSchema>
export type PerformanceConfig = z.infer<typeof PerformanceConfigSchema>
export type IndexConfig = z.infer<typeof IndexConfigSchema>
export type ContextRetrievalConfig = z.infer<typeof ContextRetrievalConfigSchema>
