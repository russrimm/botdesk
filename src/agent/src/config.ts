import type { Clock } from './util/budget';
import { systemClock } from './util/budget';

export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
// (unvalidated) The planner/computer-use `reasoningEffort` settings are passed through as `reasoning.effort` but were not
// exercised against the live deployment; only the review path (`low`, json_schema output) was.

export interface PlannerConfig {
  /** Model round trips per run. */
  maxSteps: number;
  /** Wall-clock budget; time spent waiting for a human is not charged. */
  maxDurationMs: number;
  maxOutputTokens: number;
  /** Tool results longer than this are truncated before they reach the model. */
  maxToolResultChars: number;
  reasoningEffort?: ReasoningEffort;
}

export interface CuaConfig {
  /** Model round trips per computer-use task. */
  maxSteps: number;
  maxDurationMs: number;
  /** Actions executed from one `computer_call`; extra actions are dropped and the model is told. */
  maxActionsPerBatch: number;
  maxOutputTokens: number;
  /** Save a transcript thumbnail every N steps (the first and last frames are always kept). */
  thumbnailEvery: number;
  maxThumbnails: number;
  /** Screenshot encoding sent to the model. PNG keeps small text legible. */
  screenshotFormat: 'png' | 'jpeg';
  /** `detail` hint on screenshots; undefined omits the field. */
  imageDetail?: 'low' | 'high' | 'auto' | 'original';
  truncation?: 'auto' | 'disabled';
  /** Stop after this many failed action batches in a row. */
  maxConsecutiveFailures: number;
  /** Stop when the model repeats the identical batch this many times in a row. */
  maxRepeatedBatches: number;
  reasoningEffort?: ReasoningEffort;
}

export interface ReviewConfig {
  maxOutputTokens: number;
  reasoningEffort?: ReasoningEffort;
}

export interface MemoryConfig {
  /** Summarize each run that used tools into a `worklog` memory entry (one extra cheap model call). */
  worklog: boolean;
  /** Character budget for the memory block of the system prompt. */
  maxPromptChars: number;
  /** Most recent work-log entries injected into the prompt. */
  maxWorklogInPrompt: number;
  maxOutputTokens: number;
  reasoningEffort?: ReasoningEffort;
}

/** Per-role deployment overrides; each falls back to the model client's default deployment. */
export interface ModelNames {
  planner?: string;
  cua?: string;
  review?: string;
  summarize?: string;
}

export interface RuntimeConfig {
  planner?: Partial<PlannerConfig>;
  cua?: Partial<CuaConfig>;
  review?: Partial<ReviewConfig>;
  memory?: Partial<MemoryConfig>;
  models?: ModelNames;
  /** Injectable clock (tests simulate time without sleeping). */
  clock?: Clock;
}

export interface ResolvedConfig {
  planner: PlannerConfig;
  cua: CuaConfig;
  review: ReviewConfig;
  memory: MemoryConfig;
  models: ModelNames;
  clock: Clock;
}

export const DEFAULT_CONFIG: Omit<ResolvedConfig, 'clock'> = {
  planner: {
    maxSteps: 40,
    maxDurationMs: 15 * 60_000,
    maxOutputTokens: 8000,
    maxToolResultChars: 24_000,
  },
  cua: {
    maxSteps: 40,
    maxDurationMs: 10 * 60_000,
    maxActionsPerBatch: 20,
    maxOutputTokens: 4000,
    thumbnailEvery: 3,
    maxThumbnails: 12,
    screenshotFormat: 'png',
    imageDetail: 'original',
    truncation: 'auto',
    maxConsecutiveFailures: 4,
    maxRepeatedBatches: 4,
  },
  // `reasoning: { effort: 'low' }` was accepted by gpt-6-luna with json_schema output in the live smoke run; a deployment
  // that rejects it is retried without it. The planner and computer-use models keep the deployment default.
  review: { maxOutputTokens: 1500, reasoningEffort: 'low' },
  memory: {
    worklog: false,
    maxPromptChars: 6000,
    maxWorklogInPrompt: 6,
    maxOutputTokens: 600,
    reasoningEffort: 'low',
  },
  models: {},
};

export function resolveConfig(config: RuntimeConfig = {}): ResolvedConfig {
  return {
    planner: { ...DEFAULT_CONFIG.planner, ...config.planner },
    cua: { ...DEFAULT_CONFIG.cua, ...config.cua },
    review: { ...DEFAULT_CONFIG.review, ...config.review },
    memory: { ...DEFAULT_CONFIG.memory, ...config.memory },
    models: { ...config.models },
    clock: config.clock ?? systemClock,
  };
}
