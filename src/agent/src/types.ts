import type {
  Approval,
  ApprovalWarning,
  Bot,
  BotStatus,
  Id,
  MessagePart,
  TakeoverKind,
} from '@botdesk/shared';
import type { ApprovalResolution, RunContext } from './ports';

/** The bot record fields the runtime needs (a full `Bot` fits). */
export type BotProfile = Pick<
  Bot,
  'id' | 'name' | 'label' | 'job' | 'draftsFirst' | 'enabledSkillIds'
>;

/** One earlier message of the conversation, already reduced to text by the hub. */
export interface ConversationTurn {
  /** `user` = the human, `bot` = this bot, `other` = anything else (email, another bot, system). */
  author: 'user' | 'bot' | 'other';
  text: string;
  /** For `other`: where it came from, e.g. `email:alice@example.com`, `bot:Ada`. Wrapped as untrusted. */
  source?: string;
}

export interface RunInput {
  ctx: RunContext;
  bot: BotProfile;
  /**
   * The trusted instruction for this run: the human's chat message, or the instruction the human saved on the routine.
   * Omit it when the run only reacts to outside content (a bot message, an inbound email without a routine instruction).
   */
  instruction?: string;
  /** Outside content that triggered the run (email, webhook body, bot message, watched-page change). Always wrapped as untrusted. */
  trigger?: { source: string; text: string };
  attachments?: { name: string; mime: string; url: string; size: number }[];
  /** Earlier turns, oldest first. */
  history?: ConversationTurn[];
  /** Receives every `RuntimeEvent` of this run. Must not throw. */
  onEvent?: (event: RuntimeEvent) => void;
}

export type ComputerTaskStatus = 'done' | 'blocked' | 'error' | 'stopped' | 'budget';

export interface DeniedAction {
  tool: string;
  summary: string;
  by: 'user' | 'auto_review' | 'expired';
}

export interface UsageTotals {
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
}

export type RunStatus =
  /** Final answer produced. */
  | 'completed'
  /** The human stopped the run. */
  | 'stopped'
  /** The bot asked the human a question and is waiting for the next message. */
  | 'needs_input'
  /** Step or time budget exhausted. */
  | 'budget_exhausted'
  | 'error';

export interface RunResult {
  status: RunStatus;
  /** Final assistant text (also posted as the last part of the run message). */
  text: string;
  /** The message the runtime posted through `MessagingPort`, when anything was posted. */
  messageId?: Id;
  parts: MessagePart[];
  steps: number;
  toolCalls: number;
  durationMs: number;
  usage: UsageTotals;
  /** Actions that were denied by the human or Auto Review; the bot must not retry them until the next user message. */
  denied: DeniedAction[];
  /** Short, safe error description when `status` is `error`. */
  error?: string;
}

export type RuntimeEvent =
  | { type: 'run.started'; runId: Id; botId: Id; background: boolean }
  | { type: 'status'; status: BotStatus }
  | { type: 'text'; text: string; final: boolean }
  | { type: 'tool.started'; callId: string; tool: string; summary: string }
  | {
      type: 'tool.finished';
      callId: string;
      tool: string;
      ok: boolean;
      summary: string;
      durationMs: number;
    }
  | { type: 'computer.started'; taskId: string; screenId: Id; task: string }
  | {
      type: 'computer.progress';
      taskId: string;
      step: number;
      summary: string;
      thumbnailUrl?: string;
    }
  | {
      type: 'computer.finished';
      taskId: string;
      status: ComputerTaskStatus;
      summary: string;
      steps: number;
    }
  | {
      type: 'approval.requested';
      approvalId: Id;
      kind: Approval['kind'];
      summary: string;
      warnings: ApprovalWarning[];
      background: boolean;
      reason?: string;
    }
  | { type: 'approval.resolved'; approvalId: Id; decision: ApprovalResolution }
  | { type: 'takeover.requested'; takeoverId: Id; kind: TakeoverKind; reason: string }
  | {
      type: 'takeover.resolved';
      takeoverId: Id;
      status: 'done' | 'cancelled' | 'expired';
      note?: string;
    }
  | { type: 'secure_form.requested'; formId: Id; site: string }
  | { type: 'secure_form.resolved'; formId: Id; status: 'submitted' | 'cancelled' | 'expired' }
  | { type: 'run.finished'; result: RunResult };

export type RuntimeEventType = RuntimeEvent['type'];
