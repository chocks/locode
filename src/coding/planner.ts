import type { AgentResult } from '../agents/local'
import type { EditPlan, GatheredContext } from './types'

interface LLMAgent {
  run(prompt: string, previousSummary?: string, repoContext?: string, options?: { tools?: boolean }): Promise<AgentResult>
}

export class Planner {
  constructor(
    private localAgent: LLMAgent,
    private claudeAgent: LLMAgent | null,
  ) {}

  async generatePlan(
    prompt: string,
    context: GatheredContext,
    agent: 'local' | 'claude',
  ): Promise<EditPlan> {
    const systemPrompt = this.buildPlanPrompt(prompt, context)
    const llm = this.selectAgent(agent)
    const result = await llm.run(systemPrompt, undefined, undefined, { tools: false })
    return this.parsePlan(result.content)
  }

  async refinePlan(
    plan: EditPlan,
    errors: string[],
    agent: 'local' | 'claude',
  ): Promise<EditPlan> {
    const prompt = this.buildRefinePrompt(plan, errors)
    const llm = this.selectAgent(agent)
    const result = await llm.run(prompt, undefined, undefined, { tools: false })
    return this.parsePlan(result.content)
  }

  private selectAgent(agent: 'local' | 'claude'): LLMAgent {
    if (agent === 'claude' && this.claudeAgent) {
      return this.claudeAgent
    }
    return this.localAgent
  }

  private buildPlanPrompt(prompt: string, context: GatheredContext): string {
    const fileSummary = context.files
      .map(f => `--- ${f.path} (${f.relevance}) ---\n${f.content}`)
      .join('\n\n')

    const searchSummary = context.searchResults.length > 0
      ? `Search results:\n${context.searchResults.map(r => `${r.file}:${r.line}: ${r.match}`).join('\n')}`
      : ''

    return `You are a code editing planner. Create an edit plan as JSON. Do NOT write code.

RULES:
- Use "create" to make NEW files. Never insert/replace into an existing file to create something unrelated.
- Use "insert", "replace", or "patch" ONLY when modifying existing code in a file (e.g. fixing a method, adding an import).
- Prefer "patch" when you can express the change as a unified diff with one or more hunks.
- If the request is for something new (e.g. "write a hello world script"), create a new file.
- If the request mentions a specific file or method, edit that file.

REQUEST: ${prompt}

FILES:
${fileSummary}

${searchSummary}

${context.memory.recentFiles.length > 0 ? `Recently accessed: ${context.memory.recentFiles.join(', ')}` : ''}

Respond with ONLY a JSON object:
{
  "description": "what this plan does",
  "steps": [
    {
      "description": "what this step does",
      "file": "path/to/file",
      "operation": "insert|replace|delete|create|patch",
      "search": "exact text to find in file (only for insert/replace/delete)",
      "patch": { "unifiedDiff": "--- a/file\\n+++ b/file\\n@@ ..." },
      "reasoning": "why this change"
    }
  ],
  "estimatedFiles": ["list", "of", "files"]
}`
  }

  private buildRefinePrompt(plan: EditPlan, errors: string[]): string {
    return `The following edit plan failed. Fix it based on the errors.

ORIGINAL PLAN:
${JSON.stringify(plan, null, 2)}

ERRORS:
${errors.map((e, i) => `${i + 1}. ${e}`).join('\n')}

Respond with ONLY the corrected JSON plan (same format as above).`
  }

  private parsePlan(response: string): EditPlan {
    // Try direct JSON parse
    try {
      const plan = JSON.parse(response)
      return this.validatePlan(plan)
    } catch {
      // Fall through to regex extraction
    }

    // Try extracting JSON from markdown code blocks
    const jsonMatch = response.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/)
    if (jsonMatch) {
      try {
        const plan = JSON.parse(jsonMatch[1])
        return this.validatePlan(plan)
      } catch {
        // Fall through
      }
    }

    // Try finding a JSON object in the response
    const braceMatch = response.match(/\{[\s\S]*"steps"[\s\S]*\}/)
    if (braceMatch) {
      try {
        const plan = JSON.parse(braceMatch[0])
        return this.validatePlan(plan)
      } catch {
        // Fall through
      }
    }

    throw new Error('Failed to parse edit plan from LLM response')
  }

  private validatePlan(plan: unknown): EditPlan {
    const p = plan as EditPlan
    if (!p.description || !Array.isArray(p.steps)) {
      throw new Error('Invalid plan: missing description or steps')
    }
    return {
      description: p.description,
      steps: p.steps.map(s => ({
        description: s.description ?? '',
        file: s.file ?? '',
        operation: this.normalizeOperation(s.operation),
        search: s.search,
        patch: s.patch,
        precondition: s.precondition,
        reasoning: s.reasoning ?? '',
      })),
      estimatedFiles: p.estimatedFiles ?? p.steps.map(s => s.file),
    }
  }

  private normalizeOperation(op: string | undefined): 'insert' | 'replace' | 'delete' | 'create' | 'patch' {
    const valid = ['insert', 'replace', 'delete', 'create', 'patch']
    if (op && valid.includes(op)) return op as 'insert' | 'replace' | 'delete' | 'create' | 'patch'
    // Map common LLM mistakes to valid operations
    if (op === 'edit' || op === 'edit_file' || op === 'modify' || op === 'update') return 'replace'
    if (op === 'diff' || op === 'block_replace') return 'patch'
    if (op === 'add' || op === 'append') return 'insert'
    if (op === 'write' || op === 'write_file' || op === 'new') return 'create'
    return 'replace'
  }
}
