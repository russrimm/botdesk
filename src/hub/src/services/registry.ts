import type { HubContext } from '../context';
import type { ArtifactsServiceImpl } from './artifacts';
import type { ApprovalsServiceImpl } from './approvals';
import type { AuditServiceImpl } from './audit';
import type { BotsServiceImpl } from './bots';
import type { ComputerManager } from './computers/manager';
import type { ConversationsServiceImpl } from './conversations';
import type { GroupsServiceImpl } from './groups';
import type { MemoryServiceImpl } from './memory';
import type { MessagingServiceImpl } from './messaging';
import type { NotificationsServiceImpl } from './notifications';
import type { RulesServiceImpl } from './rules';
import type { ModelProvider } from './runs/model';
import type { RunServiceImpl } from './runs/service';
import type { SecureFormsServiceImpl } from './secure-forms';
import type { SkillsServiceImpl } from './skills';
import type { TakeoversServiceImpl } from './takeovers';
import { SERVICE_KEYS, getService } from './types';
import type { VaultServiceImpl } from './vault/service';
import type { WebServiceImpl } from './web/service';

/** The hub-core services with their full (internal) types. Routes and ports use this; other modules use `types.ts`. */
export interface CoreServices {
  readonly audit: AuditServiceImpl;
  readonly notifications: NotificationsServiceImpl;
  readonly artifacts: ArtifactsServiceImpl;
  readonly conversations: ConversationsServiceImpl;
  readonly bots: BotsServiceImpl;
  readonly groups: GroupsServiceImpl;
  readonly memory: MemoryServiceImpl;
  readonly skills: SkillsServiceImpl;
  readonly rules: RulesServiceImpl;
  readonly computers: ComputerManager;
  readonly vault: VaultServiceImpl;
  readonly secureForms: SecureFormsServiceImpl;
  readonly takeovers: TakeoversServiceImpl;
  readonly approvals: ApprovalsServiceImpl;
  readonly runs: RunServiceImpl;
  readonly messaging: MessagingServiceImpl;
  readonly web: WebServiceImpl;
  readonly models: ModelProvider;
}

/**
 * Typed, lazy access to the core services. Each property is looked up in `hub.services` when it is read, so a service
 * replaced after startup (tests) is honored and registration order never matters.
 */
export function core(hub: HubContext): CoreServices {
  const get = <T>(key: string): T => getService<T>(hub, key);
  return {
    get audit() {
      return get<AuditServiceImpl>(SERVICE_KEYS.audit);
    },
    get notifications() {
      return get<NotificationsServiceImpl>(SERVICE_KEYS.notifications);
    },
    get artifacts() {
      return get<ArtifactsServiceImpl>(SERVICE_KEYS.artifacts);
    },
    get conversations() {
      return get<ConversationsServiceImpl>(SERVICE_KEYS.conversations);
    },
    get bots() {
      return get<BotsServiceImpl>(SERVICE_KEYS.bots);
    },
    get groups() {
      return get<GroupsServiceImpl>(SERVICE_KEYS.groups);
    },
    get memory() {
      return get<MemoryServiceImpl>(SERVICE_KEYS.memory);
    },
    get skills() {
      return get<SkillsServiceImpl>(SERVICE_KEYS.skills);
    },
    get rules() {
      return get<RulesServiceImpl>(SERVICE_KEYS.rules);
    },
    get computers() {
      return get<ComputerManager>(SERVICE_KEYS.computers);
    },
    get vault() {
      return get<VaultServiceImpl>(SERVICE_KEYS.vault);
    },
    get secureForms() {
      return get<SecureFormsServiceImpl>(SERVICE_KEYS.secureForms);
    },
    get takeovers() {
      return get<TakeoversServiceImpl>(SERVICE_KEYS.takeovers);
    },
    get approvals() {
      return get<ApprovalsServiceImpl>(SERVICE_KEYS.approvals);
    },
    get runs() {
      return get<RunServiceImpl>(SERVICE_KEYS.runs);
    },
    get messaging() {
      return get<MessagingServiceImpl>(SERVICE_KEYS.messaging);
    },
    get web() {
      return get<WebServiceImpl>(SERVICE_KEYS.web);
    },
    get models() {
      return get<ModelProvider>(SERVICE_KEYS.models);
    },
  };
}
