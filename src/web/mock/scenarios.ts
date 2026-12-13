import type { Approval, Id, MessagePart, SecureFormRequest, Takeover } from '@botdesk/shared';
import { LIMITS, estimateCallCostUsd } from '@botdesk/shared';
import { CallPlayer, DENTIST, phoneConfig } from './calls';
import type { ScreenHub } from './screens';
import { fromNow, type MockHub } from './state';

const text = (t: string): MessagePart => ({ type: 'text', text: t });

/** Scripted bot behavior: makes the mock feel alive (tasks, approvals, forms, take-overs, drafts, phone calls). */
export class Scenarios {
  private runs = new Map<Id, number>();
  private ambientStarted = false;
  readonly calls: CallPlayer;

  constructor(
    private readonly hub: MockHub,
    private readonly screens: ScreenHub,
  ) {
    this.calls = new CallPlayer(hub);
  }

  private begin(botId: Id): number {
    const token = (this.runs.get(botId) ?? 0) + 1;
    this.runs.set(botId, token);
    return token;
  }

  private current(botId: Id, token: number): boolean {
    return this.runs.get(botId) === token;
  }

  private screenFor(botId: Id): Id | undefined {
    for (const s of this.hub.screens.values()) if (s.botId === botId) return s.id;
    return undefined;
  }

  private thumbs(botId: Id, count: number): string[] {
    const suffix = botId === 'bot_ledger' ? 'ledger' : botId === 'bot_ember' ? 'ember' : 'scout';
    return Array.from({ length: count }, (_v, i) => `/files/thumb_${suffix}_${(i % 3) + 1}`);
  }

  private botName(botId: Id): string {
    return this.hub.bots.get(botId)?.name ?? 'Bot';
  }

  /** The user wrote to a bot (directly or through a group). */
  onUserMessage(botId: Id, conversationId: Id, input: string): void {
    const token = this.begin(botId);
    const t = input.toLowerCase();
    if (/(^|\W)(call|phone|dial|ring)(\W|$)/.test(t)) this.callFlow(botId, conversationId, token);
    else if (/(^|\W)(approve|buy|order|purchase|checkout)(\W|$)/.test(t)) this.approvalFlow(botId, conversationId, token);
    else if (/sign.?in|log.?in|password|credential/.test(t)) this.formFlow(botId, conversationId, token);
    else if (/captcha|take.?over|verify/.test(t)) this.takeoverFlow(botId, conversationId, token);
    else if (/draft|e-?mail|write to|reply/.test(t)) this.draftFlow(botId, conversationId, token);
    else if (/routine|every|schedule|remind/.test(t)) this.suggestionFlow(botId, conversationId, token);
    else if (/voice|memo/.test(t)) this.voiceFlow(botId, conversationId, token);
    else this.researchFlow(botId, conversationId, token, input);
  }

  stop(botId: Id): void {
    this.begin(botId);
    const screenId = this.screenFor(botId);
    for (const m of [...this.hub.messages].reverse()) {
      if (m.authorId !== botId) continue;
      const running = m.parts.some((p) => p.type === 'computer' && p.status === 'running');
      if (!running) continue;
      this.hub.updateMessage(m.id, (msg) => ({
        ...msg,
        parts: msg.parts.map((p) =>
          p.type === 'computer' && p.status === 'running'
            ? { ...p, status: 'blocked' as const, summary: 'Stopped. Nothing else will run.' }
            : p.type === 'tool' && p.status === 'running'
              ? { ...p, status: 'error' as const }
              : p,
        ),
      }));
      break;
    }
    if (screenId) this.screens.endTask(screenId);
    this.hub.setStatus(botId, 'idle');
    const conv = this.hub.conversationId(botId);
    this.hub.addMessage({ conversationId: conv, authorKind: 'bot', authorId: botId, parts: [text('Stopped. I didn’t finish the last step, and nothing that already ran was undone.')] });
  }

  // -- flows -------------------------------------------------------------------

  private researchFlow(botId: Id, conversationId: Id, token: number, prompt: string): void {
    const hub = this.hub;
    const screenId = this.screenFor(botId);
    const live = (fn: () => void) => () => {
      if (this.current(botId, token)) fn();
    };
    hub.after(300, live(() => hub.setStatus(botId, 'thinking')));
    let messageId: Id | undefined;
    hub.after(1000, live(() => {
      hub.setStatus(botId, 'working');
      const m = hub.addMessage({
        conversationId,
        authorKind: 'bot',
        authorId: botId,
        parts: [{ type: 'tool', toolName: 'web_search', summary: 'Searching the web…', status: 'running' }],
      });
      messageId = m.id;
    }));
    hub.after(2400, live(() => {
      if (!messageId) return;
      if (screenId) this.screens.startTask(screenId, 'Researching on the web');
      hub.updateMessage(messageId, (m) => ({
        ...m,
        parts: [
          { type: 'tool', toolName: 'web_search', summary: `Searched “${prompt.slice(0, 60)}”`, status: 'ok', detail: '8 results from 5 sites' },
          { type: 'computer', screenId: screenId ?? 'scr_scout', runId: hub.next('run'), summary: 'Opening the top results…', status: 'running', frames: [] },
        ],
      }));
    }));
    for (const [i, delay] of [3800, 5200, 6600].entries()) {
      hub.after(delay, live(() => {
        if (!messageId) return;
        hub.updateMessage(messageId, (m) => ({
          ...m,
          parts: m.parts.map((p) => (p.type === 'computer' ? { ...p, frames: this.thumbs(botId, i + 1), summary: ['Reading the first result…', 'Comparing the options…', 'Writing up what I found…'][i] } : p)),
        }));
      }));
    }
    hub.after(7800, live(() => {
      if (!messageId) return;
      if (screenId) this.screens.endTask(screenId);
      hub.updateMessage(messageId, (m) => ({
        ...m,
        parts: m.parts.map((p) => (p.type === 'computer' ? { ...p, status: 'done' as const, summary: 'Checked three sources and compared them' } : p)),
      }));
      hub.addMessage({
        conversationId,
        authorKind: 'bot',
        authorId: botId,
        parts: [text(`Here’s the short version for “${prompt.slice(0, 80)}”:\n\n- The best option is also the simplest one\n- I checked **three sources** and they agree\n- Want me to go deeper or act on it?`)],
      });
      hub.setStatus(botId, 'idle');
      hub.notify({ kind: 'done', title: `${this.botName(botId)} finished`, body: 'Your request is done.', botId });
    }));
  }

  private approvalFlow(botId: Id, conversationId: Id, token: number): void {
    const hub = this.hub;
    hub.after(300, () => this.current(botId, token) && hub.setStatus(botId, 'thinking'));
    hub.after(1500, () => {
      if (!this.current(botId, token)) return;
      const approval: Approval = {
        id: hub.next('appr'),
        userId: hub.user.id,
        botId,
        conversationId,
        runId: hub.next('run'),
        kind: 'action',
        action: { tool: 'computer', summary: 'Place the order for the Aeron Chair ($1,245.00) on shop.example.com', target: 'https://shop.example.com/checkout' },
        warnings: ['irreversible', 'shares_data'],
        offerAlways: true,
        status: 'pending',
        background: false,
        createdAt: new Date().toISOString(),
      };
      hub.setApproval(approval);
      hub.addMessage({ conversationId, authorKind: 'bot', authorId: botId, parts: [text('I’m at the last step. Placing an order needs your OK first.'), { type: 'approval', approvalId: approval.id }] });
      hub.setStatus(botId, 'waiting');
      hub.notify({ kind: 'needs_approval', title: `${this.botName(botId)} needs approval`, body: approval.action.summary, botId });
    });
  }

  onApprovalDecided(approval: Approval): void {
    if (approval.action.tool === 'phone_call') return this.onCallDecided(approval);
    const hub = this.hub;
    const botId = approval.botId;
    const token = this.begin(botId);
    hub.after(700, () => {
      if (!this.current(botId, token)) return;
      hub.setStatus(botId, approval.status === 'allowed' ? 'working' : 'idle');
    });
    hub.after(2200, () => {
      if (!this.current(botId, token)) return;
      const allowed = approval.status === 'allowed';
      hub.addMessage({
        conversationId: approval.conversationId,
        authorKind: 'bot',
        authorId: botId,
        parts: [text(allowed ? 'Done. The order is placed (simulated). Confirmation **BD-48213**.' : 'Understood. I won’t do that, and I’ll check with you before trying again.')],
      });
      hub.setStatus(botId, 'idle');
    });
  }

  /** A request to call someone: the Bot asks first, with everything the call may do, and dials only after the owner allows it. */
  private callFlow(botId: Id, conversationId: Id, token: number): void {
    const hub = this.hub;
    hub.after(300, () => this.current(botId, token) && hub.setStatus(botId, 'thinking'));
    hub.after(1500, () => {
      if (!this.current(botId, token)) return;
      const settings = hub.settings.phone;
      if (!settings.enabled) {
        hub.addMessage({ conversationId, authorKind: 'bot', authorId: botId, parts: [text('I can’t place calls yet: phone calls are turned off. You can turn them on in Settings, under Phone calls, and then ask me again.')] });
        hub.setStatus(botId, 'idle');
        return;
      }
      const approval: Approval = {
        id: hub.next('appr'),
        userId: hub.user.id,
        botId,
        conversationId,
        runId: hub.next('run'),
        kind: 'action',
        action: {
          tool: 'phone_call',
          summary: `Call ${DENTIST.number} and ask for ${DENTIST.askFor?.toLowerCase()}: ${DENTIST.purpose}`,
          target: DENTIST.number,
          args: {
            number: DENTIST.number,
            purpose: DENTIST.purpose,
            askFor: DENTIST.askFor,
            facts: DENTIST.facts,
            authorized: DENTIST.authorized,
            maxMinutes: settings.maxMinutesPerCall,
            estimatedMaxCostUsd: estimateCallCostUsd(settings.maxMinutesPerCall * 60, LIMITS.phone.rates),
            disclosure: phoneConfig(hub).disclosure,
          },
        },
        warnings: ['shares_data'],
        offerAlways: false,
        status: 'pending',
        background: false,
        createdAt: new Date().toISOString(),
      };
      hub.setApproval(approval);
      hub.addMessage({ conversationId, authorKind: 'bot', authorId: botId, parts: [text('I can call them. Here’s exactly what I’d do. Nothing happens until you say so.'), { type: 'approval', approvalId: approval.id }] });
      hub.setStatus(botId, 'waiting');
      hub.notify({ kind: 'needs_approval', title: `${this.botName(botId)} needs approval`, body: approval.action.summary, botId });
    });
  }

  private onCallDecided(approval: Approval): void {
    const hub = this.hub;
    const botId = approval.botId;
    this.begin(botId);
    if (approval.status !== 'allowed') {
      hub.setStatus(botId, 'idle');
      hub.addMessage({ conversationId: approval.conversationId, authorKind: 'bot', authorId: botId, parts: [text('Understood. I won’t place the call.')] });
      return;
    }
    hub.after(600, () => {
      this.calls.place({ ...DENTIST, botId, demo: false });
      hub.setStatus(botId, 'idle');
    });
  }

  private formFlow(botId: Id, conversationId: Id, token: number): void {
    const hub = this.hub;
    hub.after(300, () => this.current(botId, token) && hub.setStatus(botId, 'thinking'));
    hub.after(1400, () => {
      if (!this.current(botId, token)) return;
      const form: SecureFormRequest = {
        id: hub.next('form'),
        userId: hub.user.id,
        botId,
        conversationId,
        runId: hub.next('run'),
        screenId: this.screenFor(botId),
        site: 'shop.example.com',
        title: 'Sign in to Example Shop',
        description: 'The site needs your sign-in to continue.',
        fields: [
          { name: 'username', label: 'Email', type: 'email', required: true },
          { name: 'password', label: 'Password', type: 'password', required: true },
        ],
        offerSave: true,
        saveAs: 'login',
        status: 'pending',
        createdAt: new Date().toISOString(),
        expiresAt: fromNow(30),
      };
      hub.setForm(form);
      hub.addMessage({ conversationId, authorKind: 'bot', authorId: botId, parts: [text('The site wants you to sign in. I’ll never see your password.'), { type: 'secure_form', formId: form.id }] });
      hub.setStatus(botId, 'waiting');
      hub.notify({ kind: 'secure_form', title: `${this.botName(botId)} needs your sign-in`, body: 'Enter your details for shop.example.com.', botId });
    });
  }

  onFormResolved(form: SecureFormRequest): void {
    const hub = this.hub;
    const botId = form.botId;
    const token = this.begin(botId);
    hub.after(1200, () => {
      if (!this.current(botId, token)) return;
      hub.addMessage({
        conversationId: form.conversationId,
        authorKind: 'bot',
        authorId: botId,
        parts: [text(form.status === 'submitted' ? 'Signed in. Continuing with your request.' : 'No problem. I stopped before signing in.')],
      });
      hub.setStatus(botId, 'idle');
    });
  }

  private takeoverFlow(botId: Id, conversationId: Id, token: number): void {
    const hub = this.hub;
    const screenId = this.screenFor(botId);
    if (!screenId) return;
    hub.after(300, () => this.current(botId, token) && hub.setStatus(botId, 'working'));
    hub.after(1600, () => {
      if (!this.current(botId, token)) return;
      const takeover: Takeover = {
        id: hub.next('take'),
        userId: hub.user.id,
        botId,
        conversationId,
        screenId,
        kind: 'captcha',
        reason: 'The site is showing a CAPTCHA. Solve it, then click “I’m done”.',
        status: 'requested',
        background: false,
        createdAt: new Date().toISOString(),
      };
      hub.setTakeover(takeover);
      hub.addMessage({ conversationId, authorKind: 'bot', authorId: botId, parts: [text('I hit a step I can’t do myself.'), { type: 'takeover', takeoverId: takeover.id }] });
      hub.setStatus(botId, 'waiting');
      hub.notify({ kind: 'needs_takeover', title: `${this.botName(botId)} needs you`, body: takeover.reason, botId });
    });
  }

  onTakeoverFinished(takeover: Takeover): void {
    const hub = this.hub;
    const botId = takeover.botId;
    const token = this.begin(botId);
    hub.setStatus(botId, takeover.status === 'done' ? 'working' : 'idle');
    hub.after(1500, () => {
      if (!this.current(botId, token)) return;
      hub.addMessage({
        conversationId: takeover.conversationId,
        authorKind: 'bot',
        authorId: botId,
        parts: [text(takeover.status === 'done' ? `Thanks${takeover.note ? ` (“${takeover.note}”)` : ''}. I’m continuing from here.` : 'Okay, I won’t continue with that step.')],
      });
      hub.setStatus(botId, 'idle');
    });
  }

  private draftFlow(botId: Id, conversationId: Id, token: number): void {
    const hub = this.hub;
    hub.after(300, () => this.current(botId, token) && hub.setStatus(botId, 'thinking'));
    hub.after(1500, () => {
      if (!this.current(botId, token)) return;
      const draft = hub.setDraft({
        id: hub.next('draft'),
        userId: hub.user.id,
        botId,
        kind: 'email',
        to: ['team@example.org'],
        cc: [],
        subject: 'Quick update',
        body: 'Hi team,\n\nHere’s a short update on where things stand. Let me know if you’d like more detail.\n\nThanks,\nAlex',
        attachments: [],
        status: 'pending',
        origin: 'chat',
        createdAt: new Date().toISOString(),
      });
      hub.addMessage({ conversationId, authorKind: 'bot', authorId: botId, parts: [text('I wrote a draft. Nothing is sent until you press Send.'), { type: 'draft', draftId: draft.id }] });
      hub.setStatus(botId, 'idle');
    });
  }

  private suggestionFlow(botId: Id, conversationId: Id, token: number): void {
    const hub = this.hub;
    hub.after(300, () => this.current(botId, token) && hub.setStatus(botId, 'thinking'));
    hub.after(1400, () => {
      if (!this.current(botId, token)) return;
      const suggestion = {
        id: hub.next('sug'),
        userId: hub.user.id,
        botId,
        kind: 'routine' as const,
        title: 'Run this every weekday at 9 AM',
        description: 'I can do this automatically each weekday morning and message you the result.',
        payload: { name: 'Weekday morning check', everyMinutes: 1440 },
        status: 'pending' as const,
        createdAt: new Date().toISOString(),
      };
      hub.suggestions.set(suggestion.id, suggestion);
      hub.emit({ type: 'suggestion.updated', suggestion });
      hub.addMessage({ conversationId, authorKind: 'bot', authorId: botId, parts: [text('This sounds like something I could do on a schedule.'), { type: 'suggestion', suggestionId: suggestion.id }] });
      hub.setStatus(botId, 'idle');
    });
  }

  private voiceFlow(botId: Id, conversationId: Id, token: number): void {
    const hub = this.hub;
    hub.after(900, () => {
      if (!this.current(botId, token)) return;
      hub.addMessage({
        conversationId,
        authorKind: 'bot',
        authorId: botId,
        parts: [{ type: 'voice_memo', url: '/files/voice_1', transcript: 'Quick update: everything is on track, and nothing needs you right now.' }],
      });
    });
  }

  /** A few unprompted events so unread badges, notifications and status dots appear without any clicking. */
  startAmbient(): void {
    if (this.ambientStarted) return;
    this.ambientStarted = true;
    this.ambient();
  }

  ambient(): void {
    const hub = this.hub;
    hub.after(6000, () => {
      hub.setStatus('bot_ember', 'working');
      hub.addMessage({ conversationId: 'conv_ember', authorKind: 'bot', authorId: 'bot_ember', origin: 'email', parts: [text('New receipt from **Acme Hosting** arrived. I filed it under Receipts.')] });
      hub.notify({ kind: 'done', title: 'Ember filed a receipt', body: 'Acme Hosting, $1,480.00', botId: 'bot_ember' });
    });
    hub.after(9000, () => hub.setStatus('bot_ember', 'idle'));
    hub.after(24000, () => {
      hub.addMessage({ conversationId: 'conv_ledger', authorKind: 'bot', authorId: 'bot_ledger', parts: [text('Heads up: invoice **#4471** is due Friday. Want me to schedule the payment?')] });
    });
  }

  /** For `POST /mock/scenario`: behave as if the user had typed `prompt` to the bot. */
  run(prompt: string, botId: Id = 'bot_scout'): void {
    this.onUserMessage(botId, this.hub.conversationId(botId), prompt);
  }
}
