/**
 * Product limits, mirrored from the Grok Bot documentation so behavior is comparable.
 * Sources: routine-triggers (Limits), approvals-security-and-privacy (Auto Review),
 * computer-and-apps (agent email), skills-routines-and-automations (Teach a task).
 */
export const LIMITS = {
  routines: {
    perBot: 50,
    runRecordsKept: 20,
    minScheduleMinutes: 5,
    triggersPerRoutine: 8,
    watchedTargetsPerRoutine: 3,
    watchedWebPagesTotal: 5,
    watchAppIntervalMinutes: 10,
    watchWebMinIntervalMinutes: 15,
    runsPerHourAll: 300,
    runsPerHourPerRoutine: 200,
    emailSendersPerTrigger: 50,
  },
  autoReview: {
    maxAskRules: 20,
    maxAllowRules: 20,
    maxRuleChars: 1000,
    /** Approval cards raised by background work (routines, incoming messages) expire after this. */
    backgroundApprovalTtlMs: 30 * 60 * 1000,
  },
  teach: {
    maxRecordingMs: 10 * 60 * 1000,
  },
  mail: {
    maxRecipients: 50,
    maxAttachments: 10,
    maxAttachmentBytes: 10 * 1024 * 1024,
    maxTotalAttachmentBytes: 25 * 1024 * 1024,
    maxNameLength: 64,
    reservedNames: [
      'support', 'admin', 'billing', 'security', 'help', 'info', 'team', 'root', 'postmaster',
      'abuse', 'noreply', 'no-reply', 'copilot', 'microsoft', 'azure',
    ],
  },
  vault: {
    csvMaxBytes: 5 * 1024 * 1024,
  },
  secureForm: {
    /** Unsaved secure-form values are kept in memory only, and expire. */
    valueTtlMs: 30 * 60 * 1000,
  },
  computer: {
    defaultWidth: 1280,
    defaultHeight: 800,
    /** One computer-use task per screen at a time. */
    maxConcurrentTasksPerScreen: 1,
    idleSuspendMinutes: 15,
  },
} as const;
