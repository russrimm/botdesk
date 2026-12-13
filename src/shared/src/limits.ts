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
  skillImport: {
    /** Skills imported in one go, and skills whose descriptions are read in one request. */
    maxPerImport: 25,
    maxPerDescribe: 50,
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
  /**
   * Outbound phone calls (docs/VOICE-CALLS.md). The hub can lower these with settings, never raise the hard ones.
   * Prices are estimates used for the approval card and the spend cap, not what the carrier or Azure will bill.
   */
  phone: {
    /** Longest a call may last by default, and the ceiling no setting or tool argument can exceed. */
    defaultMaxMinutes: 10,
    hardMaxMinutes: 30,
    /** Concurrency: per user and across the whole hub (the call bridge lives in one process). */
    maxConcurrentPerUser: 1,
    maxConcurrentPerHub: 2,
    /** Calls placed per rolling 24 hours, per user. */
    maxCallsPerDay: 10,
    /** Estimated spend per rolling 24 hours, per user (USD). */
    dailySpendCapUsd: 5,
    /** Seconds the phone may ring before the call is given up. */
    ringTimeoutSeconds: 40,
    /** Seconds on hold, or of silence, before the call is ended (the clock is money). */
    maxHoldSeconds: 300,
    maxSilenceSeconds: 90,
    /** How long the voice model waits for the owner to answer a question before it wraps up. */
    askOwnerTimeoutSeconds: 90,
    /** What the Bot may hand to the voice model. Short on purpose: the whole brief is shown on the approval card. */
    maxFacts: 10,
    maxFactChars: 200,
    maxPurposeChars: 200,
    maxAskForChars: 80,
    maxAuthorized: 4,
    maxAuthorizedChars: 150,
    /** Numbers background work (routines, mail, webhooks, other Bots) may call without a new approval. */
    maxBackgroundNumbers: 20,
    maxAllowedCountries: 12,
    /** Transcript kept per call, and how long a call record lives. */
    maxTranscriptEntries: 600,
    maxTranscriptEntryChars: 1000,
    retentionDays: 30,
    /** Estimated rates (USD) behind the cost estimates. Override per hub with VOICE_RATE_*. */
    rates: {
      /** Carrier voice + media stream, per minute (Twilio US/Canada outbound $0.0140 + Media Streams ~$0.0044). */
      carrierPerMinute: 0.02,
      /** Speech-to-speech model, per minute. A conservative ceiling for a GPT realtime deployment; MAI Realtime 1 lists $0.01 plus reasoning tokens. */
      modelPerMinute: 0.1,
      /** Answering-machine detection, per call (Twilio $0.0075). */
      answeringMachinePerCall: 0.0075,
    },
  },
} as const;
