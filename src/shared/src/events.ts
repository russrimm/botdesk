/**
 * Realtime protocol.
 *
 *  1. `/ws`                    JSON `ServerEvent`s for the signed-in user (+ optional `ClientEvent`s).
 *  2. `/ws/screens/:screenId`  live view + take-over for one screen:
 *       server -> client: text `ScreenSocketServerMessage` (JSON) and binary frames (JPEG bytes)
 *       client -> server: text `ScreenSocketClientMessage` (JSON)
 *     Input is honored only while the human holds control of the screen.
 */
import type { HumanInputEvent, ScreenController } from './computer';
import type {
  AppNotification,
  Approval,
  Bot,
  ComputerRecord,
  Connector,
  Draft,
  MailMessage,
  Message,
  PhoneCall,
  PhoneTranscriptEntry,
  Recording,
  Routine,
  RoutineRun,
  ScreenState,
  SecureFormRequest,
  Suggestion,
  Takeover,
} from './domain';
import type { Id } from './ids';

export type ServerEvent =
  | { type: 'hello'; userId: Id; serverTime: string; devMode: boolean }
  | { type: 'message.created'; message: Message }
  | { type: 'message.updated'; message: Message }
  | { type: 'bot.updated'; bot: Bot }
  | { type: 'bot.deleted'; botId: Id }
  | { type: 'computer.state'; computer: ComputerRecord; screens: ScreenState[] }
  | { type: 'screen.updated'; screen: ScreenState }
  | { type: 'screen.closed'; screenId: Id }
  | { type: 'approval.updated'; approval: Approval }
  | { type: 'secureform.updated'; form: SecureFormRequest }
  | { type: 'takeover.updated'; takeover: Takeover }
  | { type: 'routine.updated'; routine: Routine }
  | { type: 'routine.deleted'; routineId: Id }
  | { type: 'routine.run.updated'; run: RoutineRun }
  | { type: 'draft.updated'; draft: Draft }
  | { type: 'suggestion.updated'; suggestion: Suggestion }
  | { type: 'notification.created'; notification: AppNotification }
  | { type: 'connector.updated'; connector: Connector }
  | { type: 'connector.deleted'; connectorId: Id }
  | { type: 'mail.received'; message: MailMessage }
  | { type: 'recording.updated'; recording: Recording }
  | { type: 'call.updated'; call: PhoneCall }
  | { type: 'call.transcript'; callId: Id; entry: PhoneTranscriptEntry }
  | { type: 'vault.changed' }
  | { type: 'rules.changed' }
  | { type: 'memory.changed'; botId?: Id };

export type ServerEventType = ServerEvent['type'];

export type ClientEvent = { type: 'ping' };

export type ScreenSocketServerMessage =
  | { type: 'meta'; screenId: Id; width: number; height: number; controller: ScreenController; label: string }
  | { type: 'control'; controller: ScreenController }
  | { type: 'ended' }
  | { type: 'error'; message: string };

export type ScreenSocketClientMessage =
  | { type: 'hello'; mode: 'watch' | 'control'; fps?: number; quality?: number }
  | { type: 'input'; event: HumanInputEvent };
