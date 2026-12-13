/**
 * @botdesk/agent: the bot runtime (planner loop + computer-use loop on the Foundry Responses API), tools, Auto Review,
 * memory/skills logic and the ports the hub implements. See README.md.
 */

// Runtime
export { BotRuntime } from './runtime/runtime';
export type { BotRuntimeOptions } from './runtime/runtime';
export { resolveConfig, DEFAULT_CONFIG } from './config';
export type {
  RuntimeConfig,
  ResolvedConfig,
  PlannerConfig,
  CuaConfig,
  ReviewConfig,
  MemoryConfig,
  ModelNames,
  ReasoningEffort,
} from './config';
export type {
  BotProfile,
  ConversationTurn,
  RunInput,
  RunResult,
  RunStatus,
  RuntimeEvent,
  RuntimeEventType,
  ComputerTaskStatus,
  DeniedAction,
  UsageTotals,
} from './types';

// Ports (the hub implements these)
export { noopLogger } from './ports';
export type {
  AcquireScreenOptions,
  AgentPorts,
  ApprovalPort,
  ApprovalRequest,
  ApprovalResolution,
  ApprovalTicket,
  ArtifactImage,
  ArtifactsPort,
  BotPeer,
  ComputerDescriptor,
  ComputerPort,
  ConnectorCallRequest,
  ConnectorCallResult,
  ConnectorToolSpec,
  ConnectorsPort,
  GroupPeer,
  MailPort,
  MailSearchQuery,
  MemoryPort,
  MessagingPort,
  OutgoingMail,
  PhoneCallBrief,
  PhoneCallPlan,
  PhonePort,
  RoutinesPort,
  RulesPort,
  RunContext,
  RunLogger,
  RunTrigger,
  ScreenLease,
  SecureFormFillRequest,
  SecureFormOutcome,
  SecureFormPort,
  SecureFormSpec,
  SecureFormTicket,
  SettingsPort,
  SkillsPort,
  TakeoverOutcome,
  TakeoverPort,
  TakeoverSpec,
  TakeoverTicket,
  VaultContactFillRequest,
  VaultLoginFillRequest,
  VaultPort,
  WebPage,
  WebPort,
  WebSearchResult,
} from './ports';

// Model layer
export type {
  ComputerCallItem,
  ComputerCallOutputItem,
  ComputerToolDef,
  FunctionCallItem,
  FunctionCallOutputItem,
  FunctionToolDef,
  InputContentPart,
  InputItem,
  InputMessage,
  ModelCallOptions,
  ModelClient,
  ModelRequest,
  ModelResponse,
  ModelUsage,
  OutputItem,
  SafetyCheck,
  TextFormat,
  ToolDef,
  WireComputerAction,
} from './model/types';
export { computerCalls, countInputImages, functionCalls, responseText } from './model/types';
export {
  FoundryResponsesClient,
  FOUNDRY_SCOPE,
  createTokenProvider,
  foundryBaseUrl,
} from './model/foundry';
export type { FoundryResponsesClientOptions, TokenProvider } from './model/foundry';
export { ScriptedModel, ScriptProtocolError, reply, scanText } from './model/scripted';
export type {
  RecordedCall,
  ScriptCall,
  ScriptStep,
  ScriptedModelOptions,
  ScriptedResponseInit,
} from './model/scripted';
export { extractJson, generateJson, toJsonSchema } from './model/json';
export type { GenerateJsonOptions } from './model/json';

// Computer use
export { ComputerUseTask } from './computer-use/task';
export type { ComputerUseResult, ComputerUseTaskOptions } from './computer-use/task';
export { parseWireAction } from './computer-use/actions';

// Auto Review
export { AutoReview } from './review/auto-review';
export type { AutoReviewOptions } from './review/auto-review';
export { prePass, ALWAYS_ASK } from './review/deterministic';
export { selectRules, validateRuleInput } from './review/rules';
export type {
  ReviewCategory,
  ReviewDecision,
  ReviewRequest,
  ReviewResult,
  ReviewSource,
} from './review/types';

// Memory and skills
export {
  MAX_MEMORY_CHARS,
  formatMemoryForPrompt,
  summarizeWork,
  validateMemoryText,
} from './memory/memory';
export {
  SKILL_LIMITS,
  enabledSkills,
  findSkill,
  formatSkillsForPrompt,
  validateSkillInput,
} from './skills/skills';
export { draftSkillFromRecording } from './skills/draft';
export type { RecordedStep, RecordedTarget, RecordingTrace, SkillDraft } from './skills/draft';

// Tools
export {
  buildConnectorTools,
  classifyConnectorTool,
  connectorToolName,
} from './tools/connector-tools';
export { validateRoutineTriggers } from './tools/routine-tools';
export { isReadOnlyCommand } from './tools/file-tools';
export type { Tool, ToolResult, ToolRuntime } from './tools/types';

// Safety helpers
export { UNTRUSTED_TAG, escapeUntrusted, wrapUntrusted } from './util/untrusted';
export { detectInjection, findCredentialPatterns, looksLikeCredential } from './util/patterns';
export { checkNavigationUrl, hostMatches, isPrivateHostname } from './util/urls';
export type { NavCheck } from './util/urls';
export { maskSecretInputs, redactUrl, sanitizeArgs } from './util/sanitize';
export { systemClock } from './util/budget';
export type { Clock } from './util/budget';
