import { describe, it, expect, beforeEach } from 'vitest'
import { TokenTracker } from './tracker'

describe('TokenTracker', () => {
  let tracker: TokenTracker

  beforeEach(() => {
    tracker = new TokenTracker({ enabled: true, log_file: '/tmp/test-locode.log' })
  })

  it('records token usage per turn', () => {
    tracker.record({ agent: 'local', input: 100, output: 50, model: 'qwen3:8b' })
    tracker.record({ agent: 'claude', input: 2000, output: 400, model: 'claude-sonnet-4-6' })
    const stats = tracker.getStats()
    expect(stats.local.inputTokens).toBe(100)
    expect(stats.claude.inputTokens).toBe(2000)
    expect(stats.total.inputTokens).toBe(2100)
  })

  it('calculates estimated cost', () => {
    tracker.record({ agent: 'claude', input: 1000000, output: 0, model: 'claude-sonnet-4-6' })
    const stats = tracker.getStats()
    expect(stats.claude.estimatedCostUsd).toBeGreaterThan(0)
  })

  it('prices cache writes above uncached input and cache reads below it', () => {
    tracker.record({
      agent: 'claude',
      input: 3_000_000,
      output: 0,
      cacheCreation: 1_000_000,
      cacheRead: 1_000_000,
      model: 'claude-sonnet-4-6',
    })
    // 1M uncached * $3 + 1M cache write * $3.75 + 1M cache read * $0.30
    expect(tracker.getStats().claude.estimatedCostUsd).toBeCloseTo(7.05, 5)
  })

  it('leaves unknown models at zero cost when cache tokens are present', () => {
    tracker.record({
      agent: 'claude',
      input: 2_000_000,
      output: 100,
      cacheRead: 1_000_000,
      model: 'future-model',
    })
    expect(tracker.getStats().claude.estimatedCostUsd).toBe(0)
  })

  it('tracks local routing percentage', () => {
    tracker.record({ agent: 'local', input: 100, output: 50, model: 'qwen3:8b' })
    tracker.record({ agent: 'local', input: 100, output: 50, model: 'qwen3:8b' })
    tracker.record({ agent: 'claude', input: 2000, output: 400, model: 'claude-sonnet-4-6' })
    const stats = tracker.getStats()
    expect(stats.localRoutingPct).toBeCloseTo(66.67, 1)
  })
})
