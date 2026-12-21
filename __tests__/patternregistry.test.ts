import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ErrorPatternRegistry } from '../src/errors/PatternRegistry';
import { Logger } from '../logger';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

describe('ErrorPatternRegistry', () => {
  let registry: ErrorPatternRegistry;
  let logger: Logger;

  beforeEach(() => {
    logger = new Logger({ level: 'error' }, 'Test');
    registry = new ErrorPatternRegistry(logger);
  });

  describe('Default Patterns', () => {
    it('should have default patterns registered on initialization', () => {
      const patterns = registry.getAllPatterns();

      expect(patterns.length).toBeGreaterThan(0);

      // Check for common patterns
      const hasHttp429 = patterns.some(p => p.name === 'http-429');
      const hasRateLimitGeneral = patterns.some(p => p.name === 'rate-limit-general');
      const hasAnthropic = patterns.some(p => p.name === 'anthropic-rate-limit');
      const hasGoogle = patterns.some(p => p.name === 'google-rate-limit');
      const hasOpenAI = patterns.some(p => p.name === 'openai-rate-limit');

      expect(hasHttp429).toBe(true);
      expect(hasRateLimitGeneral).toBe(true);
      expect(hasAnthropic).toBe(true);
      expect(hasGoogle).toBe(true);
      expect(hasOpenAI).toBe(true);
    });

    it('should have patterns sorted by priority (higher first)', () => {
      const patterns = registry.getAllPatterns();

      for (let i = 0; i < patterns.length - 1; i++) {
        expect(patterns[i].priority).toBeGreaterThanOrEqual(patterns[i + 1].priority);
      }
    });
  });

  describe('isRateLimitError() - Error Detection', () => {
    it('should detect HTTP 429 status code errors', () => {
      const error = {
        name: 'APIError',
        data: {
          statusCode: 429,
          message: 'Too many requests',
        },
      };

      const result = registry.isRateLimitError(error);

      expect(result).toBe(true);
    });

    it('should detect rate limit keyword in error message', () => {
      const error = {
        name: 'Error',
        message: 'Rate limit exceeded',
      };

      const result = registry.isRateLimitError(error);

      expect(result).toBe(true);
    });

    it('should detect rate limit in responseBody', () => {
      const error = {
        data: {
          responseBody: JSON.stringify({ error: 'rate_limit_error' }),
        },
      };

      const result = registry.isRateLimitError(error);

      expect(result).toBe(true);
    });

    it('should ignore the benign Anthropic extra usage billing notice', () => {
      const error = {
        message: 'Third-party apps now draw from your extra usage, not your plan limits.',
      };

      const result = registry.isRateLimitError(error);

      expect(result).toBe(false);
      expect(registry.classifyError(error)).toBe('ignored');
    });

    it('should classify unmatched errors separately from ignored notices', () => {
      expect(registry.classifyError({ message: 'Invalid API key' })).toBe('other');
    });

    it('should discard invalid ignore patterns defensively', () => {
      const defensiveRegistry = new ErrorPatternRegistry(
        logger,
        ['valid notice', null, 123, ''] as any,
      );

      expect(defensiveRegistry.getIgnorePatterns()).toEqual(['valid notice']);
      expect(() => defensiveRegistry.isRateLimitError({ message: 'usage limit' })).not.toThrow();
    });

    it('should not let ignore patterns swallow an explicit HTTP 429 signal', () => {
      const error = {
        name: 'APIError',
        data: {
          statusCode: 429,
          message: 'Third-party apps now draw from your extra usage, not your plan limits.',
        },
      };

      const result = registry.isRateLimitError(error);

      expect(result).toBe(true);
      expect(registry.classifyError(error)).toBe('rate-limit');
    });

    it('should not let ignore patterns swallow an explicit rate_limit_error signal', () => {
      const error = {
        data: {
          responseBody: JSON.stringify({
            error: 'rate_limit_error',
            message: 'Third-party apps now draw from your extra usage, not your plan limits.',
          }),
        },
      };

      const result = registry.isRateLimitError(error);

      expect(result).toBe(true);
    });

    it('should detect "too many requests" keyword', () => {
      const error = {
        message: 'Too many requests, please try again later',
      };

      const result = registry.isRateLimitError(error);

      expect(result).toBe(true);
    });

    it('should detect "quota exceeded" keyword', () => {
      const error = {
        message: 'Quota exceeded for this account',
      };

      const result = registry.isRateLimitError(error);

      expect(result).toBe(true);
    });

    it('should detect 429 in error text (with word boundaries)', () => {
      const error = {
        message: 'Request failed with status 429',
      };

      const result = registry.isRateLimitError(error);

      expect(result).toBe(true);
    });

    it('should NOT detect 429 as part of a larger number (e.g., 4291)', () => {
      const error = {
        message: 'Request ID: 4291',
      };

      const result = registry.isRateLimitError(error);

      expect(result).toBe(false);
    });

    it('should NOT detect non-rate-limit errors', () => {
      const error = {
        name: 'Error',
        message: 'Invalid API key',
      };

      const result = registry.isRateLimitError(error);

      expect(result).toBe(false);
    });

    it('should NOT detect timeout errors', () => {
      const error = {
        name: 'TimeoutError',
        message: 'Request timed out after 30000ms',
      };

      const result = registry.isRateLimitError(error);

      expect(result).toBe(false);
    });

    it('should handle null or undefined errors gracefully', () => {
      expect(registry.isRateLimitError(null)).toBe(false);
      expect(registry.isRateLimitError(undefined)).toBe(false);
      expect(registry.isRateLimitError('string error')).toBe(false);
      expect(registry.isRateLimitError(123)).toBe(false);
    });

    it('should detect Anthropic-specific rate limit messages', () => {
      const errors = [
        { message: 'Rate limit exceeded for this model' },
        { message: 'Too many requests' },
        { message: 'quota exceeded' },
        { message: 'rate_limit_error' },
        { message: 'Service is overloaded' },
      ];

      for (const error of errors) {
        expect(registry.isRateLimitError(error, 'anthropic')).toBe(true);
      }
    });

    it('should preserve built-in provider detection when no provider hint is available', () => {
      expect(registry.isRateLimitError({ message: 'Service is overloaded' })).toBe(true);
      expect(registry.isRateLimitError({ message: 'resource exhausted' })).toBe(true);
      expect(registry.isRateLimitError({ message: 'insufficient_quota' })).toBe(true);
    });

    it('should detect Google/Gemini-specific rate limit messages', () => {
      const errors = [
        { message: 'Quota exceeded' },
        { message: 'Resource exhausted' },
        { message: 'Rate limit exceeded' },
        { message: 'User rate limit exceeded' },
        { message: 'Daily limit exceeded' },
      ];

      for (const error of errors) {
        expect(registry.isRateLimitError(error, 'google')).toBe(true);
      }
    });

    it('should detect OpenAI-specific rate limit messages', () => {
      const errors = [
        { message: 'Rate limit exceeded' },
        { message: 'You exceeded your current quota' },
        { message: 'Quota exceeded' },
        { message: 'Maximum requests per minute reached' },
        { message: 'insufficient_quota' },
      ];

      for (const error of errors) {
        expect(registry.isRateLimitError(error, 'openai')).toBe(true);
      }
    });

    it('should be case-insensitive when matching patterns', () => {
      const errors = [
        { message: 'RATE LIMIT EXCEEDED' },
        { message: 'Rate Limit Exceeded' },
        { message: 'rate limit exceeded' },
        { message: 'RaTe LiMiT eXcEeDeD' },
      ];

      for (const error of errors) {
        expect(registry.isRateLimitError(error)).toBe(true);
      }
    });
  });

  describe('getMatchedPattern()', () => {
    it('should return the matching pattern for a rate limit error', () => {
      const error = {
        message: 'Rate limit exceeded',
      };

      const pattern = registry.getMatchedPattern(error);

      expect(pattern).not.toBeNull();
      expect(pattern).toBeDefined();
      expect(pattern!.patterns).toContain('rate limit');
    });

    it('should return null for non-rate-limit errors', () => {
      const error = {
        message: 'Invalid API key',
      };

      const pattern = registry.getMatchedPattern(error);

      expect(pattern).toBeNull();
    });

    it('should return highest priority matching pattern', () => {
      // Register a custom high-priority pattern
      registry.register({
        name: 'custom-high-priority',
        patterns: ['exceeded'],
        priority: 150,
      });

      const error = {
        message: 'Rate limit exceeded',
      };

      const pattern = registry.getMatchedPattern(error);

      expect(pattern).not.toBeNull();
      expect(pattern!.priority).toBe(150);
      expect(pattern!.name).toBe('custom-high-priority');
    });

    it('should return null when an ignore pattern matches without a strong rate-limit signal', () => {
      const error = {
        message: 'Third-party apps now draw from your extra usage, not your plan limits.',
      };

      const pattern = registry.getMatchedPattern(error);

      expect(pattern).toBeNull();
    });
  });

  describe('register()', () => {
    it('should add a new pattern', () => {
      const initialCount = registry.getAllPatterns().length;

      registry.register({
        name: 'test-pattern',
        patterns: ['test error'],
        priority: 50,
      });

      const afterCount = registry.getAllPatterns().length;

      expect(afterCount).toBe(initialCount + 1);

      const testPattern = registry.getPatternByName('test-pattern');
      expect(testPattern).toBeDefined();
      expect(testPattern!.name).toBe('test-pattern');
      expect(testPattern!.priority).toBe(50);
    });

    it('should update an existing pattern with the same name', () => {
      const initialCount = registry.getAllPatterns().length;

      registry.register({
        name: 'test-pattern',
        patterns: ['test error'],
        priority: 50,
      });

      // Update with same name
      registry.register({
        name: 'test-pattern',
        patterns: ['test error v2'],
        priority: 75,
      });

      const afterCount = registry.getAllPatterns().length;

      expect(afterCount).toBe(initialCount + 1); // Should not add a new one

      const testPattern = registry.getPatternByName('test-pattern');
      expect(testPattern!.priority).toBe(75);
      expect(testPattern!.patterns).toContain('test error v2');
    });

    it('should sort patterns by priority after registration', () => {
      registry.registerMany([
        { name: 'low', patterns: ['low'], priority: 10 },
        { name: 'medium', patterns: ['medium'], priority: 50 },
        { name: 'high', patterns: ['high'], priority: 100 },
      ]);

      const patterns = registry.getAllPatterns();
      const priorityOrder = patterns.map(p => p.priority);

      expect(priorityOrder).toEqual(priorityOrder.sort((a, b) => b - a));
    });
  });

  describe('registerMany()', () => {
    it('should register multiple patterns at once', () => {
      const initialCount = registry.getAllPatterns().length;

      registry.registerMany([
        { name: 'pattern-1', patterns: ['error 1'], priority: 10 },
        { name: 'pattern-2', patterns: ['error 2'], priority: 20 },
        { name: 'pattern-3', patterns: ['error 3'], priority: 30 },
      ]);

      const afterCount = registry.getAllPatterns().length;

      expect(afterCount).toBe(initialCount + 3);
    });
  });

  describe('replaceCustomPatterns()', () => {
    it('removes stale file-configured patterns on reload', () => {
      registry.replaceCustomPatterns([
        { name: 'provider-capacity', patterns: ['capacity exhausted'], priority: 95 },
      ]);
      expect(registry.isRateLimitError({ message: 'capacity exhausted' })).toBe(true);

      registry.replaceCustomPatterns([]);

      expect(registry.getPatternByName('provider-capacity')).toBeUndefined();
      expect(registry.isRateLimitError({ message: 'capacity exhausted' })).toBe(false);
    });

    it('restores a built-in pattern after an overriding custom pattern is removed', () => {
      const builtIn = registry.getPatternByName('http-429');
      registry.replaceCustomPatterns([
        { name: 'http-429', patterns: ['custom throttle'], priority: 100 },
      ]);
      expect(registry.getPatternByName('http-429')?.patterns).toEqual(['custom throttle']);

      registry.replaceCustomPatterns([]);

      expect(registry.getPatternByName('http-429')).toEqual(builtIn);
      expect(registry.isRateLimitError({ name: 'APIError', data: { statusCode: 429 } })).toBe(true);
    });

    it('uses the last duplicate custom definition and still restores the built-in', () => {
      const builtIn = registry.getPatternByName('http-429');
      registry.replaceCustomPatterns([
        { name: 'http-429', patterns: ['first override'], priority: 99 },
        { name: 'http-429', patterns: ['last override'], priority: 100 },
      ]);

      expect(registry.getPatternByName('http-429')?.patterns).toEqual(['last override']);
      registry.replaceCustomPatterns([]);
      expect(registry.getPatternByName('http-429')).toEqual(builtIn);
    });

    it('ignores malformed custom entries defensively', () => {
      expect(() => registry.replaceCustomPatterns([null, {}] as any)).not.toThrow();
      expect(registry.isRateLimitError({ message: 'unrelated provider failure' })).toBe(false);
    });

    it('normalizes provider whitespace when matching custom patterns', () => {
      registry.replaceCustomPatterns([{
        name: 'provider-capacity',
        provider: ' Provider-X ',
        patterns: ['provider-capacity-e42'],
        priority: 95,
      }]);

      expect(registry.isRateLimitError({ message: 'provider-capacity-e42' }, 'provider-x')).toBe(true);
      expect(registry.isRateLimitError({ message: 'provider-capacity-e42' }, 'provider-y')).toBe(false);
      expect(registry.isRateLimitError({ message: 'provider-capacity-e42' })).toBe(false);
    });
  });

  describe('updateLearnedPatterns()', () => {
    it('keeps only valid learned entries defensively', () => {
      const valid = {
        name: 'learned-capacity',
        patterns: ['learned capacity signal'],
        priority: 70,
        confidence: 0.9,
        learnedAt: '2026-08-12T00:00:00.000Z',
        sampleCount: 4,
      };

      registry.updateLearnedPatterns([null, {}, valid] as any);

      expect(registry.getLearnedPatterns()).toEqual([valid]);
      expect(registry.isRateLimitError({ message: 'learned capacity signal' })).toBe(true);
    });

    it('should retain low-confidence entries for review without using them for detection', () => {
      const lowConfidence = {
        name: 'learned-low-confidence',
        patterns: ['uncertain-capacity-signal'],
        priority: 70,
        confidence: 0.7,
        learnedAt: '2026-08-12T00:00:00.000Z',
        sampleCount: 3,
      };

      registry.updateLearnedPatterns([lowConfidence]);

      expect(registry.getLearnedPatterns()).toEqual([lowConfidence]);
      expect(registry.isRateLimitError({ message: 'uncertain-capacity-signal' })).toBe(false);
    });
  });

  describe('removePattern()', () => {
    it('should remove a pattern by name', () => {
      registry.register({
        name: 'to-remove',
        patterns: ['remove me'],
        priority: 50,
      });

      const beforeCount = registry.getAllPatterns().length;

      const removed = registry.removePattern('to-remove');

      expect(removed).toBe(true);

      const afterCount = registry.getAllPatterns().length;
      expect(afterCount).toBe(beforeCount - 1);

      const removedPattern = registry.getPatternByName('to-remove');
      expect(removedPattern).toBeUndefined();
    });

    it('should return false when trying to remove non-existent pattern', () => {
      const result = registry.removePattern('non-existent-pattern');

      expect(result).toBe(false);
    });
  });

  describe('clearAllPatterns()', () => {
    it('should clear all patterns', () => {
      registry.register({
        name: 'test',
        patterns: ['test'],
        priority: 50,
      });

      registry.clearAllPatterns();

      const patterns = registry.getAllPatterns();
      expect(patterns.length).toBe(0);
    });
  });

  describe('resetToDefaults()', () => {
    it('should reset to default patterns', () => {
      registry.register({
        name: 'custom',
        patterns: ['custom'],
        priority: 50,
      });

      const customPattern = registry.getPatternByName('custom');
      expect(customPattern).toBeDefined();

      registry.resetToDefaults();

      const patterns = registry.getAllPatterns();

      expect(patterns.length).toBeGreaterThan(0);

      // Default patterns should be present
      expect(registry.getPatternByName('http-429')).toBeDefined();
      expect(registry.getPatternByName('rate-limit-general')).toBeDefined();

      // Custom pattern should be gone
      expect(registry.getPatternByName('custom')).toBeUndefined();
    });
  });

  describe('getStats()', () => {
    it('should return statistics about registered patterns', () => {
      const stats = registry.getStats();

      expect(stats).toHaveProperty('total');
      expect(stats).toHaveProperty('byProvider');
      expect(stats).toHaveProperty('byPriority');

      expect(typeof stats.total).toBe('number');
      expect(typeof stats.byProvider).toBe('object');
      expect(typeof stats.byPriority).toBe('object');

      expect(stats.total).toBeGreaterThan(0);
      expect(stats.total).toBe(registry.getAllPatterns().length);
    });

    it('should group patterns by provider', () => {
      registry.register({
        name: 'custom-provider-1',
        provider: 'custom-provider',
        patterns: ['error'],
        priority: 50,
      });

      const stats = registry.getStats();

      expect(stats.byProvider['custom-provider']).toBeDefined();
      expect(stats.byProvider['custom-provider']).toBe(1);
    });
  });

  describe('getPatternsForProvider()', () => {
    it('should return patterns for a specific provider', () => {
      const anthropicPatterns = registry.getPatternsForProvider('anthropic');

      expect(anthropicPatterns.length).toBeGreaterThan(0);

      for (const pattern of anthropicPatterns) {
        expect(pattern.provider === 'anthropic' || pattern.provider === undefined).toBe(true);
      }
    });

    it('should return generic patterns when provider is not specified', () => {
      registry.register({
        name: 'generic',
        patterns: ['generic error'],
        priority: 50,
      });

      const genericPatterns = registry.getPatternsForProvider('non-existent-provider');

      expect(genericPatterns.length).toBeGreaterThan(0);
      expect(genericPatterns.some(p => p.name === 'generic')).toBe(true);
    });
  });

  describe('configurePatternLearning()', () => {
    const learningConfig = {
      enabled: false,
      autoApproveThreshold: 0.8,
      maxLearnedPatterns: 20,
      minErrorFrequency: 3,
      learningWindowMs: 86400000,
    };

    it('should support enabling, disabling, and re-enabling learning', () => {
      registry.configurePatternLearning(learningConfig, '/tmp/config.json');
      expect(registry.getPatternLearner()).toBeNull();
      expect(registry.isLearningEnabled()).toBe(false);

      registry.configurePatternLearning({ ...learningConfig, enabled: true }, '/tmp/config.json');
      const learner = registry.getPatternLearner();
      expect(learner).not.toBeNull();
      expect(registry.isLearningEnabled()).toBe(true);

      registry.configurePatternLearning({ ...learningConfig, enabled: false });
      expect(registry.getPatternLearner()).toBe(learner);
      expect(registry.isLearningEnabled()).toBe(false);

      registry.configurePatternLearning({ ...learningConfig, enabled: true });
      expect(registry.getPatternLearner()).toBe(learner);
      expect(registry.isLearningEnabled()).toBe(true);
    });

    it('should enforce a lowered learned-pattern limit immediately', () => {
      registry.configurePatternLearning({ ...learningConfig, maxLearnedPatterns: 3 });
      registry.updateLearnedPatterns([
        {
          name: 'learned-low',
          patterns: ['vendor-low-capacity'],
          priority: 70,
          confidence: 0.8,
          learnedAt: '2026-08-12T00:00:00.000Z',
          sampleCount: 20,
        },
        {
          name: 'learned-high-fewer-samples',
          patterns: ['vendor-high-fewer'],
          priority: 70,
          confidence: 0.95,
          learnedAt: '2026-08-12T00:00:00.000Z',
          sampleCount: 2,
        },
        {
          name: 'learned-high-more-samples',
          patterns: ['vendor-high-more'],
          priority: 70,
          confidence: 0.95,
          learnedAt: '2026-08-12T00:00:00.000Z',
          sampleCount: 5,
        },
      ]);

      registry.configurePatternLearning({ ...learningConfig, maxLearnedPatterns: 1 });

      expect(registry.getLearnedPatterns().map(pattern => pattern.name))
        .toEqual(['learned-high-more-samples']);
      expect(registry.isRateLimitError({ message: 'vendor-high-more' })).toBe(true);
      expect(registry.isRateLimitError({ message: 'vendor-high-fewer' })).toBe(false);
    });

    it('should persist, activate, and provider-scope a learned pattern immediately', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'pattern-registry-learning-'));
      const configPath = join(directory, 'rate-limit-fallback.json');
      writeFileSync(configPath, JSON.stringify({ errorPatterns: { enableLearning: true } }));

      try {
        registry.configurePatternLearning({
          ...learningConfig,
          enabled: true,
          autoApproveThreshold: 0,
          minErrorFrequency: 2,
        }, configPath);
        const error = { message: 'burst_window_throttled' };

        expect(registry.isRateLimitError(error, 'provider-x')).toBe(false);
        expect(await registry.learnFromError(error, 'provider-x')).toBeNull();
        expect(await registry.learnFromError(error, 'provider-x')).not.toBeNull();

        expect(registry.isRateLimitError(error, 'provider-x')).toBe(true);
        expect(registry.isRateLimitError(error, 'provider-y')).toBe(false);
        expect(registry.isRateLimitError(error)).toBe(false);
        expect(registry.isRateLimitError(
          { message: `provider-x: ${error.message}` },
        )).toBe(true);
        const saved = JSON.parse(readFileSync(configPath, 'utf-8'));
        expect(saved.errorPatterns.learnedPatterns).toHaveLength(1);
        expect(saved.errorPatterns.learnedPatterns[0].provider).toBe('provider-x');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('should count live matches of learned patterns', () => {
      const metricsSink = {
        recordPatternErrorProcessed: vi.fn(),
        recordPatternLearned: vi.fn(),
        recordPatternRejected: vi.fn(),
        recordPatternPersistenceFailure: vi.fn(),
        recordLearnedPatternMatch: vi.fn(),
      };
      registry.setPatternLearningMetricsSink(metricsSink);
      registry.updateLearnedPatterns([{
        name: 'learned-provider-capacity',
        provider: 'provider-x',
        patterns: ['vendor-capacity-e42'],
        priority: 70,
        confidence: 0.9,
        learnedAt: '2026-08-12T00:00:00.000Z',
        sampleCount: 3,
      }]);

      expect(registry.isRateLimitError({ message: 'vendor-capacity-e42' }, 'provider-x')).toBe(true);
      expect(metricsSink.recordLearnedPatternMatch).toHaveBeenCalledOnce();
    });

    it('should promote an inactive same-provider pattern after new observations', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'pattern-registry-promotion-'));
      const configPath = join(directory, 'rate-limit-fallback.json');
      const inactivePattern = {
        name: 'learned-provider-x-throttle',
        provider: 'provider-x',
        patterns: ['burst_window_throttled', 'throttled'],
        priority: 70,
        confidence: 0.7,
        learnedAt: '2026-08-12T00:00:00.000Z',
        sampleCount: 1,
      };
      writeFileSync(configPath, JSON.stringify({
        errorPatterns: {
          enableLearning: true,
          learnedPatterns: [inactivePattern],
        },
      }));

      try {
        registry.updateLearnedPatterns([inactivePattern]);
        registry.configurePatternLearning({
          ...learningConfig,
          enabled: true,
          autoApproveThreshold: 0.8,
          minErrorFrequency: 1,
        }, configPath);
        const error = { message: 'burst_window_throttled' };
        expect(registry.isRateLimitError(error, 'provider-x')).toBe(false);

        expect(await registry.learnFromError(error, 'provider-x')).not.toBeNull();

        const promoted = registry.getLearnedPatterns();
        expect(promoted).toHaveLength(1);
        expect(promoted[0].confidence).toBeGreaterThan(0.7);
        expect(promoted[0].sampleCount).toBe(2);
        expect(registry.isRateLimitError(error, 'provider-x')).toBe(true);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  });

});

describe('provider-error classification (#45)', () => {
  let registry: ErrorPatternRegistry;
  let logger: Logger;

  beforeEach(() => {
    logger = new Logger({ level: 'error' }, 'Test');
    registry = new ErrorPatternRegistry(logger);
  });

  it('classifies structured 401/403 auth failures as provider-error', () => {
    expect(registry.classifyError({ name: 'APIError', data: { statusCode: 401, message: 'invalid api key' } })).toBe('provider-error');
    expect(registry.classifyError({ name: 'APIError', data: { statusCode: 403, message: 'forbidden' } })).toBe('provider-error');
  });

  it('classifies structured 5xx server errors as provider-error', () => {
    for (const statusCode of [500, 502, 503, 504]) {
      expect(registry.classifyError({ name: 'APIError', data: { statusCode, message: 'server error' } })).toBe('provider-error');
    }
  });

  it('keeps 429 classified as rate-limit, not provider-error', () => {
    expect(registry.classifyError({ name: 'APIError', data: { statusCode: 429, message: 'too many requests' } })).toBe('rate-limit');
  });

  it('does not classify unrelated 4xx as provider-error', () => {
    expect(registry.classifyError({ name: 'APIError', data: { statusCode: 400, message: 'bad request' } })).toBe('other');
    expect(registry.classifyError({ name: 'APIError', data: { statusCode: 404, message: 'model not found' } })).toBe('other');
  });

  it('classifies network failure codes as provider-error', () => {
    expect(registry.classifyError({ name: 'TypeError', message: 'fetch failed', code: 'ECONNRESET' })).toBe('provider-error');
    expect(registry.classifyError({ name: 'Error', message: 'request failed', code: 'ETIMEDOUT' })).toBe('provider-error');
    expect(registry.classifyError({ name: 'Error', message: 'getaddrinfo ENOTFOUND api.example.com' })).toBe('provider-error');
  });

  it('classifies canonical reason phrases as provider-error', () => {
    expect(registry.classifyError({ message: 'HTTP error: Internal Server Error' })).toBe('provider-error');
    expect(registry.classifyError({ message: '502 Bad Gateway' })).toBe('provider-error');
    expect(registry.classifyError({ message: '503 Service Unavailable' })).toBe('provider-error');
    expect(registry.classifyError({ message: 'socket hang up' })).toBe('provider-error');
  });

  it('does not treat bare status-like numbers in unrelated text as provider-error', () => {
    expect(registry.classifyError({ message: 'operation completed in 500ms with 503 items' })).toBe('other');
  });

  it('does not classify ordinary errors as provider-error', () => {
    expect(registry.classifyError({ message: 'unexpected tool output shape' })).toBe('other');
  });
});
