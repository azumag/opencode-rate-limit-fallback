/**
 * Error Pattern Registry for rate limit error detection
 */

import type {
  ErrorPattern,
  LearnedPattern,
  PatternLearningConfig,
  PatternLearningMetricsSink,
} from '../types/index.js';
import type { Logger } from '../../logger.js';
import {
  DEFAULT_ERROR_PATTERNS_CONFIG,
  DEFAULT_PATTERN_LEARNING_CONFIG,
} from '../config/defaults.js';
import { isValidErrorPattern, isValidLearnedPattern } from '../config/patternValidation.js';
import { PatternLearner } from './PatternLearner.js';

export type ErrorClassification = 'rate-limit' | 'provider-error' | 'ignored' | 'other';

// #45: auth (401/403) and server (5xx) statuses mean this provider cannot serve
// the request at all, so the same fallback path applies as for rate limits.
// 429 itself is covered by the rate-limit patterns above.
const PROVIDER_ERROR_STATUS_CODES = new Set([401, 403, 500, 502, 503, 504]);

// Transport-level failures: the request never reached a healthy provider, so
// retrying the same model immediately would likely fail again.
const NETWORK_ERROR_CODES = /econnreset|econnrefused|econnaborted|etimedout|enotfound|eai_again|epipe|ehostunreach|enetunreach|esocket/i;

// Canonical reason phrases and transport failure wording. Bare status numbers
// are deliberately not matched: "500ms" or a byte count in an unrelated error
// must not trigger fallback.
const PROVIDER_ERROR_PHRASES = [
  'internal server error',
  'bad gateway',
  'service unavailable',
  'gateway timeout',
  'unauthorized',
  'forbidden',
  'fetch failed',
  'socket hang up',
  'network error',
  'connection reset',
  'connection refused',
  'timed out',
];

const MIN_LEARNED_PATTERN_CONFIDENCE = 0.7;

function normalizeProvider(provider?: string): string | undefined {
  const normalized = provider?.trim().toLowerCase();
  return normalized || undefined;
}

/**
 * Error Pattern Registry class
 * Manages and matches error patterns for rate limit detection
 */
export class ErrorPatternRegistry {
  private patterns: ErrorPattern[] = [];
  private ignorePatterns: (string | RegExp)[] = [];
  private learnedPatterns: LearnedPattern[] = [];
  private customPatternNames = new Set<string>();
  private overriddenPatterns = new Map<string, ErrorPattern>();
  private patternLearner: PatternLearner | null = null;
  private learningConfig: PatternLearningConfig | null = null;
  private patternLearningMetricsSink?: PatternLearningMetricsSink;
  // Logger is available for future use
  // @ts-ignore - Unused but kept for potential future use
  private _logger: Logger;

  constructor(
    logger?: Logger,
    ignorePatterns: readonly (string | RegExp)[] | null = [...(DEFAULT_ERROR_PATTERNS_CONFIG.ignorePatterns ?? [])],
  ) {
    // Initialize logger
    this._logger = logger || {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    } as unknown as Logger;

    this.registerDefaultPatterns();
    this.registerIgnorePatterns(ignorePatterns);
  }

  /**
   * Register default rate limit error patterns
   */
  registerDefaultPatterns(): void {
    // Common rate limit patterns (provider-agnostic)
    this.register({
      name: 'http-429',
      patterns: [/\b429\b/gi],  // HTTP 429 status code with word boundaries
      priority: 100,
    });

    this.register({
      name: 'rate-limit-general',
      patterns: [
        'rate limit',
        'rate_limit',
        'ratelimit',
        'too many requests',
        'usage limit',
        'quota exceeded',
        'usage exceeded',
        'high concurrency',
        'reduce concurrency',
      ],
      priority: 90,
    });

    // Anthropic-specific patterns
    this.register({
      name: 'anthropic-rate-limit',
      provider: 'anthropic',
      patterns: [
        'rate limit exceeded',
        'too many requests',
        'quota exceeded',
        'rate_limit_error',
        'overloaded',
      ],
      priority: 80,
    });

    // Google/Gemini-specific patterns
    this.register({
      name: 'google-rate-limit',
      provider: 'google',
      patterns: [
        'quota exceeded',
        'resource exhausted',
        'rate limit exceeded',
        'user rate limit exceeded',
        'daily limit exceeded',
      ],
      priority: 80,
    });

    // OpenAI-specific patterns
    this.register({
      name: 'openai-rate-limit',
      provider: 'openai',
      patterns: [
        'rate limit exceeded',
        'you exceeded your current quota',
        'quota exceeded',
        'maximum requests per minute reached',
        'insufficient_quota',
      ],
      priority: 80,
    });
  }

  /**
   * Register a new error pattern
   */
  register(pattern: ErrorPattern): void {
    if (!isValidErrorPattern(pattern)) {
      this._logger.warn('Ignoring invalid error pattern');
      return;
    }

    // Check for duplicate names
    const existingIndex = this.patterns.findIndex(p => p.name === pattern.name);
    if (existingIndex >= 0) {
      // Update existing pattern
      this.patterns[existingIndex] = pattern;
    } else {
      // Add new pattern, sorted by priority (higher priority first)
      this.patterns.push(pattern);
      this.patterns.sort((a, b) => b.priority - a.priority);
    }
  }

  /**
   * Register multiple error patterns
   */
  registerMany(patterns: ErrorPattern[]): void {
    for (const pattern of patterns) {
      this.register(pattern);
    }
  }

  /**
   * Replace file-configured patterns so removals take effect during hot reload.
   */
  replaceCustomPatterns(patterns: readonly ErrorPattern[]): void {
    const validPatterns = Array.isArray(patterns)
      ? patterns.filter(isValidErrorPattern)
      : [];
    const nextPatterns = this.patterns.filter(pattern => !this.customPatternNames.has(pattern.name));
    for (const overridden of this.overriddenPatterns.values()) {
      nextPatterns.push(overridden);
    }
    const nextCustomPatternNames = new Set<string>();
    const nextOverriddenPatterns = new Map<string, ErrorPattern>();

    // Build the complete next state before replacing the live registry.
    for (const pattern of validPatterns) {
      const existingIndex = nextPatterns.findIndex(candidate => candidate.name === pattern.name);
      if (existingIndex >= 0 && !nextCustomPatternNames.has(pattern.name)) {
        nextOverriddenPatterns.set(pattern.name, nextPatterns[existingIndex]);
      }
      if (existingIndex >= 0) {
        nextPatterns[existingIndex] = pattern;
      } else {
        nextPatterns.push(pattern);
      }
      nextCustomPatternNames.add(pattern.name);
    }

    nextPatterns.sort((a, b) => b.priority - a.priority);
    this.patterns = nextPatterns;
    this.customPatternNames = nextCustomPatternNames;
    this.overriddenPatterns = nextOverriddenPatterns;
  }

  registerIgnorePatterns(patterns: readonly (string | RegExp)[] | null | undefined): void {
    this.ignorePatterns = Array.isArray(patterns)
      ? patterns.filter((pattern): pattern is string | RegExp =>
        (typeof pattern === 'string' && pattern.trim().length > 0) || pattern instanceof RegExp)
      : [];
  }

  getIgnorePatterns(): (string | RegExp)[] {
    return [...this.ignorePatterns];
  }

  /**
   * Initialize pattern learning
   */
  initializePatternLearning(config: PatternLearningConfig, configFilePath: string): void {
    this.configurePatternLearning(config, configFilePath);
  }

  /**
   * Apply pattern learning settings, creating a learner only when enabled.
   */
  configurePatternLearning(config: PatternLearningConfig, configFilePath?: string): void {
    this.learningConfig = { ...config };
    this.learnedPatterns = this.limitLearnedPatterns(this.learnedPatterns);

    if (!this.patternLearner && config.enabled) {
      this.patternLearner = new PatternLearner(
        config,
        this._logger,
        patterns => this.updateLearnedPatterns([...patterns]),
        this.patternLearningMetricsSink,
      );
    } else if (this.patternLearner) {
      this.patternLearner.updateConfig(config);
    }

    if (this.patternLearner && configFilePath) {
      this.patternLearner.setConfigFilePath(configFilePath);
    }
  }

  /**
   * Check if pattern learning is enabled
   */
  isLearningEnabled(): boolean {
    return this.learningConfig?.enabled === true && this.patternLearner !== null;
  }

  /**
   * Get the pattern learner instance
   */
  getPatternLearner(): PatternLearner | null {
    return this.patternLearner;
  }

  setPatternLearningMetricsSink(metricsSink?: PatternLearningMetricsSink): void {
    this.patternLearningMetricsSink = metricsSink;
    this.patternLearner?.setMetricsSink(metricsSink);
  }

  async learnFromError(error: unknown, providerHint?: string): Promise<LearnedPattern | null> {
    if (!this.isLearningEnabled() || !this.patternLearner) {
      return null;
    }

    const activePatterns = this.getAllPatterns().filter(pattern => {
      const confidence = (pattern as Partial<LearnedPattern>).confidence;
      return confidence === undefined || confidence > MIN_LEARNED_PATTERN_CONFIDENCE;
    });
    return this.patternLearner.processError(error, providerHint, activePatterns);
  }

  /**
   * Add a learned pattern
   */
  addLearnedPattern(pattern: LearnedPattern): void {
    if (!isValidLearnedPattern(pattern)) {
      this._logger.warn('Ignoring invalid learned pattern');
      return;
    }

    // Check for duplicates by name
    const existingIndex = this.learnedPatterns.findIndex(p => p.name === pattern.name);
    if (existingIndex >= 0) {
      this.learnedPatterns[existingIndex] = pattern;
    } else {
      this.learnedPatterns.push(pattern);
    }
    this.learnedPatterns = this.limitLearnedPatterns(this.learnedPatterns);
  }

  /**
   * Get all learned patterns
   */
  getLearnedPatterns(): LearnedPattern[] {
    return [...this.learnedPatterns];
  }

  /**
   * Clear all learned patterns
   */
  clearLearnedPatterns(): void {
    this.learnedPatterns = [];
  }

  /**
   * Update learned patterns
   */
  updateLearnedPatterns(patterns: LearnedPattern[]): void {
    this.learnedPatterns = this.limitLearnedPatterns(patterns);
  }

  private limitLearnedPatterns(patterns: readonly LearnedPattern[]): LearnedPattern[] {
    const validPatterns = Array.isArray(patterns)
      ? patterns.filter(isValidLearnedPattern)
      : [];
    const configuredLimit = this.learningConfig?.maxLearnedPatterns ??
      DEFAULT_PATTERN_LEARNING_CONFIG.maxLearnedPatterns;
    const limit = Math.max(1, Math.floor(configuredLimit));

    return [...validPatterns]
      .sort((a, b) => {
        if (a.confidence !== b.confidence) {
          return b.confidence - a.confidence;
        }
        return b.sampleCount - a.sampleCount;
      })
      .slice(0, limit);
  }

  /**
   * Check if an error matches any registered rate limit pattern
   */
  isRateLimitError(error: unknown, providerHint?: string): boolean {
    return this.classifyError(error, providerHint) === 'rate-limit';
  }

  /**
   * Classify an error so ignored notices are not counted as model failures.
   */
  classifyError(error: unknown, providerHint?: string): ErrorClassification {
    return this.analyzeError(error, providerHint).classification;
  }

  /**
   * Get the matched pattern for an error, or null if no match
   * Checks default patterns first, then learned patterns
   */
  getMatchedPattern(error: unknown, providerHint?: string): ErrorPattern | null {
    return this.analyzeError(error, providerHint).pattern;
  }

  private analyzeError(error: unknown, providerHint?: string): { classification: ErrorClassification; pattern: ErrorPattern | null } {
    if (!error || typeof error !== 'object') {
      return { classification: 'other', pattern: null };
    }

    const err = error as {
      name?: string;
      message?: string;
      code?: string;
      status?: number;
      statusCode?: number;
      data?: {
        statusCode?: number;
        message?: string;
        responseBody?: string;
      };
    };

    // Extract error text to search
    const responseBody = String(err.data?.responseBody || '');
    const message = String(err.data?.message || err.message || '');
    const name = String(err.name || '');
    const statusCode = err.data?.statusCode?.toString() || '';

    // Combine all text sources for matching
    const allText = [responseBody, message, name, statusCode].join(' ').toLowerCase();
    const normalizedProvider = normalizeProvider(providerHint) || this.inferProvider(allText);

    const hasStrongRateLimitSignal = this.hasStrongRateLimitSignal(allText);
    if (!hasStrongRateLimitSignal && this.matchesIgnorePattern(allText)) {
      return { classification: 'ignored', pattern: null };
    }

    // Check each pattern in default patterns first
    for (const pattern of this.patterns) {
      if (pattern.provider) {
        const isCustomPattern = this.customPatternNames.has(pattern.name);
        if ((normalizedProvider && normalizeProvider(pattern.provider) !== normalizedProvider) ||
            (!normalizedProvider && isCustomPattern)) {
          continue;
        }
      }
      for (const patternStr of pattern.patterns) {
        if (this.matchesPattern(patternStr, allText)) {
          return { classification: 'rate-limit', pattern };
        }
      }
    }

    // Check learned patterns
    for (const pattern of this.learnedPatterns) {
      if (pattern.confidence <= MIN_LEARNED_PATTERN_CONFIDENCE ||
          (pattern.provider && normalizeProvider(pattern.provider) !== normalizedProvider)) {
        continue;
      }
      for (const patternStr of pattern.patterns) {
        if (this.matchesPattern(patternStr, allText)) {
          this.patternLearningMetricsSink?.recordLearnedPatternMatch();
          return { classification: 'rate-limit', pattern };
        }
      }
    }

    // #45: auth failures, server errors, and transport failures are not rate
    // limits, but they mean this provider cannot serve the request now — the
    // same fallback path applies. Checked after the rate-limit patterns so a
    // 429 or explicit quota message keeps its more specific classification.
    if (this.isProviderErrorShape(err, allText)) {
      return { classification: 'provider-error', pattern: null };
    }

    return { classification: 'other', pattern: null };
  }

  private isProviderErrorShape(
    err: { code?: string; status?: number; statusCode?: number; data?: { statusCode?: number } },
    allText: string,
  ): boolean {
    const rawStatus = err.data?.statusCode ?? err.statusCode ?? err.status;
    const status = typeof rawStatus === 'number' ? rawStatus : Number(rawStatus);
    if (Number.isInteger(status) && PROVIDER_ERROR_STATUS_CODES.has(status)) {
      return true;
    }
    if (typeof err.code === 'string' && NETWORK_ERROR_CODES.test(err.code)) {
      return true;
    }
    if (NETWORK_ERROR_CODES.test(allText)) {
      return true;
    }
    return PROVIDER_ERROR_PHRASES.some((phrase) => allText.includes(phrase));
  }

  /**
   * Get all registered patterns (including learned patterns)
   */
  getAllPatterns(): ErrorPattern[] {
    return [...this.patterns, ...this.learnedPatterns];
  }

  /**
   * Get patterns for a specific provider
   */
  getPatternsForProvider(provider: string): ErrorPattern[] {
    const normalizedProvider = normalizeProvider(provider);
    return this.patterns.filter(pattern =>
      !pattern.provider || normalizeProvider(pattern.provider) === normalizedProvider);
  }

  /**
   * Get patterns by name
   */
  getPatternByName(name: string): ErrorPattern | undefined {
    return this.patterns.find(p => p.name === name);
  }

  /**
   * Remove a pattern by name
   */
  removePattern(name: string): boolean {
    const index = this.patterns.findIndex(p => p.name === name);
    if (index >= 0) {
      this.patterns.splice(index, 1);
      return true;
    }
    return false;
  }

  /**
   * Clear all patterns (including default ones)
   */
  clearAllPatterns(): void {
    this.patterns = [];
    this.customPatternNames.clear();
    this.overriddenPatterns.clear();
  }

  /**
   * Reset to default patterns only
   */
  resetToDefaults(): void {
    this.clearAllPatterns();
    this.registerDefaultPatterns();
  }

  /**
   * Get statistics about registered patterns
   */
  getStats(): { total: number; default: number; learned: number; byProvider: Record<string, number>; byPriority: Record<string, number> } {
    const byProvider: Record<string, number> = {};
    const byPriority: Record<string, number> = {};

    for (const pattern of [...this.patterns, ...this.learnedPatterns]) {
      // Count by provider
      const provider = normalizeProvider(pattern.provider) || 'generic';
      byProvider[provider] = (byProvider[provider] || 0) + 1;

      // Count by priority range
      const priorityRange = this.getPriorityRange(pattern.priority);
      byPriority[priorityRange] = (byPriority[priorityRange] || 0) + 1;
    }

    return {
      total: this.patterns.length + this.learnedPatterns.length,
      default: this.patterns.length,
      learned: this.learnedPatterns.length,
      byProvider,
      byPriority,
    };
  }

  /**
   * Get a readable priority range string
   */
  private getPriorityRange(priority: number): string {
    if (priority >= 90) return 'high (90-100)';
    if (priority >= 70) return 'medium (70-89)';
    if (priority >= 50) return 'low (50-69)';
    return 'very low (<50)';
  }

  private matchesIgnorePattern(text: string): boolean {
    for (const pattern of this.ignorePatterns) {
      if (this.matchesPattern(pattern, text)) {
        return true;
      }
    }

    return false;
  }

  private hasStrongRateLimitSignal(text: string): boolean {
    return this.matchesPattern(/\b429\b/i, text) || this.matchesPattern('rate_limit_error', text);
  }

  private inferProvider(text: string): string | undefined {
    const providers = new Set(
      [...this.patterns, ...this.learnedPatterns]
        .map(pattern => normalizeProvider(pattern.provider))
        .filter((provider): provider is string => Boolean(provider)),
    );
    return [...providers].find(provider => {
      const escapedProvider = provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(^|[^a-z0-9_-])${escapedProvider}([^a-z0-9_-]|$)`, 'i').test(text);
    });
  }

  private matchesPattern(pattern: string | RegExp, text: string): boolean {
    if (typeof pattern === 'string') {
      return text.includes(pattern.toLowerCase());
    }

    pattern.lastIndex = 0;
    return pattern.test(text);
  }
}
