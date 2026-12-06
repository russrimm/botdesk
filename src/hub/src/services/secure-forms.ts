import {
  BotdeskError,
  LIMITS,
  Secret,
  inMs,
  newId,
  nowIso,
  type ContactInfo,
  type Id,
  type SecretFillResult,
  type SecretKind,
  type SecureFormField,
  type SecureFormRequest,
} from '@botdesk/shared';
import type {
  RunContext,
  ScreenLease,
  SecureFormFillRequest,
  SecureFormOutcome,
  SecureFormPort,
  SecureFormSpec,
  SecureFormTicket,
} from '@botdesk/agent';
import { registrableDomain } from '@botdesk/computer-core';
import type { HubContext } from '../context';
import { AbortedError, KeyedQueue, deferred, type Deferred } from '../util/async';
import { getOwned, truncate } from '../util/docs';
import { safeAudit } from './audit';
import type { BotsServiceImpl } from './bots';
import type { NotificationsServiceImpl } from './notifications';
import { SERVICE_KEYS, type AuditService } from './types';
import type { VaultServiceImpl } from './vault/service';

export const SECURE_FORMS_COLLECTION = 'secure_forms';
const MAX_FIELDS = 8;
const MAX_VALUE_CHARS = 4096;

interface Runtime {
  runId: Id;
  outcome: Deferred<SecureFormOutcome>;
  /** Submitted values: in memory only, as `Secret`s, never persisted, logged, audited or sent to a client. */
  values?: Map<string, Secret>;
  timer?: ReturnType<typeof setTimeout>;
  detach?: () => void;
}

const bad = (message: string): BotdeskError => new BotdeskError('bad_request', message, 400);

function secretKind(field: SecureFormField): SecretKind {
  if (field.type === 'password') return 'password';
  if (field.type === 'otp') return 'totp';
  return 'text';
}

const CONTACT_ALIASES: Record<string, keyof ContactInfo> = {
  fullname: 'fullName',
  name: 'fullName',
  email: 'email',
  phone: 'phone',
  tel: 'phone',
  address1: 'address1',
  address: 'address1',
  street: 'address1',
  address2: 'address2',
  city: 'city',
  region: 'region',
  state: 'region',
  postalcode: 'postalCode',
  zip: 'postalCode',
  zipcode: 'postalCode',
  country: 'country',
};

/** Maps submitted values to something the vault can store, or `undefined` when they do not fit the requested kind. */
function buildVaultSave(
  form: SecureFormRequest,
  values: Map<string, Secret>,
): Parameters<VaultServiceImpl['saveFromForm']>[1] | undefined {
  const present = form.fields.filter((f) => values.has(f.name));
  if (form.saveAs === 'login') {
    const password = present.find((f) => f.type === 'password');
    const textual = present.filter((f) => f.type === 'text' || f.type === 'email');
    const username = textual.find((f) => /user|email|login|account/i.test(`${f.name} ${f.label}`)) ?? textual[0];
    if (!password || !username) return undefined;
    return {
      type: 'login',
      site: form.site,
      username: (values.get(username.name) as Secret).reveal(),
      password: values.get(password.name) as Secret,
      nickname: truncate(form.title, 80),
    };
  }
  if (form.saveAs === 'contact') {
    const contact: ContactInfo = {};
    for (const field of present) {
      const key = CONTACT_ALIASES[field.name.toLowerCase().replace(/[^a-z0-9]/g, '')] ?? (field.type === 'email' ? 'email' : field.type === 'tel' ? 'phone' : undefined);
      if (key) contact[key] = (values.get(field.name) as Secret).reveal();
    }
    return Object.keys(contact).length > 0 ? { type: 'contact', contact, nickname: truncate(form.title, 80) } : undefined;
  }
  if (form.saveAs === 'secret') {
    const field = present.find((f) => f.type === 'secret') ?? present.find((f) => f.type === 'password') ?? present[0];
    if (!field) return undefined;
    return { type: 'secret', name: truncate(field.label || form.title, 80), value: values.get(field.name) as Secret, nickname: truncate(form.title, 80) };
  }
  return undefined;
}

/**
 * Secure forms: the human types sensitive values into a card; they go to the page without the bot ever seeing them.
 * Values are held only in memory as `Secret`s (expiring after `LIMITS.secureForm.valueTtlMs`), saved to the vault only on
 * request, and the ticket outcome carries field NAMES only.
 */
export class SecureFormsServiceImpl implements SecureFormPort {
  readonly #runtime = new Map<Id, Runtime>();
  readonly #writes = new KeyedQueue();

  constructor(
    private readonly hub: HubContext,
    private readonly deps: { vault: VaultServiceImpl; bots: BotsServiceImpl; notifications: NotificationsServiceImpl },
  ) {}

  // -- REST ------------------------------------------------------------------------------------------------------

  get(userId: Id, formId: Id): Promise<SecureFormRequest> {
    return getOwned<SecureFormRequest>(this.hub.store, SECURE_FORMS_COLLECTION, userId, formId, 'Form');
  }

  submit(userId: Id, formId: Id, input: { values: Record<string, string>; saveToVault?: boolean }): Promise<SecureFormRequest> {
    return this.#writes.run(formId, async () => {
      const form = await this.get(userId, formId);
      const rt = this.#runtime.get(formId);
      if (form.status !== 'pending' || !rt) {
        throw new BotdeskError('conflict', form.status === 'pending' ? 'This form is no longer waiting for details.' : `This form was already ${form.status}.`, 409);
      }
      const known = new Set(form.fields.map((f) => f.name));
      const unknown = Object.keys(input.values).filter((name) => !known.has(name));
      if (unknown.length > 0) throw bad(`Unknown field(s): ${unknown.join(', ')}`);
      const values = new Map<string, Secret>();
      for (const field of form.fields) {
        const value = input.values[field.name];
        if (value === undefined || value === '') {
          if (field.required) throw bad(`"${field.label}" is required`);
          continue;
        }
        if (value.length > MAX_VALUE_CHARS) throw bad(`"${field.label}" is too long`);
        values.set(field.name, new Secret(value));
      }
      if (values.size === 0) throw bad('Enter at least one value');

      if (input.saveToVault) {
        if (!form.offerSave || !form.saveAs) throw bad('This form does not offer saving to the vault');
        const save = buildVaultSave(form, values);
        if (!save) throw bad('These details cannot be saved to the vault as a ' + form.saveAs);
        await this.deps.vault.saveFromForm(userId, save);
      }

      // The values now live as long as `valueTtlMs` from this moment.
      const expiresAt = inMs(LIMITS.secureForm.valueTtlMs);
      const submitted: SecureFormRequest = { ...form, status: 'submitted', expiresAt };
      await this.hub.store.put(SECURE_FORMS_COLLECTION, submitted);
      rt.values = values;
      this.#arm(formId, rt, LIMITS.secureForm.valueTtlMs);
      rt.outcome.resolve({ status: 'submitted', fields: [...values.keys()] });
      this.hub.bus.publish(userId, { type: 'secureform.updated', form: submitted });
      void this.#audit(userId, 'secureform.submitted', { formId, fields: [...values.keys()], savedToVault: Boolean(input.saveToVault) }, form.botId);
      return submitted;
    });
  }

  cancel(userId: Id, formId: Id): Promise<SecureFormRequest> {
    return this.#writes.run(formId, async () => {
      const form = await this.get(userId, formId);
      if (form.status !== 'pending') throw new BotdeskError('conflict', `This form was already ${form.status}.`, 409);
      return this.#finish(form, 'cancelled', 'cancelled');
    });
  }

  // -- SecureFormPort ----------------------------------------------------------------------------------------------

  async request(ctx: RunContext, spec: SecureFormSpec): Promise<SecureFormTicket> {
    if (ctx.signal.aborted) throw new AbortedError();
    if (spec.fields.length === 0 || spec.fields.length > MAX_FIELDS) throw bad(`A secure form needs 1 to ${MAX_FIELDS} fields`);
    const domain = registrableDomain(spec.site);
    if (!domain) throw bad('A secure form needs the site the values will be typed into');
    const form: SecureFormRequest = {
      id: newId('sfm'),
      userId: ctx.userId,
      botId: ctx.botId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      ...(spec.screenId ? { screenId: spec.screenId } : {}),
      site: truncate(spec.site, 200),
      title: truncate(spec.title, 100),
      ...(spec.description ? { description: truncate(spec.description, 300) } : {}),
      fields: spec.fields.map((f) => ({ ...f, label: truncate(f.label, 80) })),
      offerSave: spec.offerSave,
      ...(spec.saveAs ? { saveAs: spec.saveAs } : {}),
      status: 'pending',
      createdAt: nowIso(),
      expiresAt: inMs(LIMITS.secureForm.valueTtlMs),
    };
    const outcome = deferred<SecureFormOutcome>();
    const rt: Runtime = { runId: ctx.runId, outcome };
    this.#runtime.set(form.id, rt);
    this.#arm(form.id, rt, LIMITS.secureForm.valueTtlMs);
    const onAbort = (): void => {
      void this.#writes.run(form.id, async () => {
        const current = await this.hub.store.get<SecureFormRequest>(SECURE_FORMS_COLLECTION, form.id);
        if (current && current.status === 'pending') await this.#finish(current, 'cancelled', 'cancelled');
        else this.#forget(form.id);
      });
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    rt.detach = () => ctx.signal.removeEventListener('abort', onAbort);
    await this.hub.store.put(SECURE_FORMS_COLLECTION, form);
    this.hub.bus.publish(ctx.userId, { type: 'secureform.updated', form });
    const bot = await this.deps.bots.get(ctx.userId, ctx.botId);
    void this.deps.notifications
      .notify({
        userId: ctx.userId,
        botId: ctx.botId,
        kind: 'secure_form',
        title: `${bot?.name ?? 'Your Bot'} needs secure details`,
        body: `${form.title} (filled directly into ${domain}; the Bot never sees it)`,
      })
      .catch(() => undefined);
    void this.#audit(ctx.userId, 'secureform.requested', { formId: form.id, site: domain, fields: form.fields.map((f) => f.name) }, ctx.botId);
    return { formId: form.id, outcome: outcome.promise };
  }

  /** Types one submitted value into the leased screen, bound to the form's site. The value never leaves this method. */
  async fill(ctx: RunContext, lease: ScreenLease, request: SecureFormFillRequest): Promise<SecretFillResult> {
    const form = await this.get(ctx.userId, request.formId);
    const rt = this.#runtime.get(form.id);
    const gone = new BotdeskError('not_found', 'That secure form has not been submitted or has expired.', 404);
    if (form.botId !== ctx.botId || form.status !== 'submitted' || !rt?.values) throw gone;
    const field = form.fields.find((f) => f.name === request.field);
    if (!field) throw new BotdeskError('not_found', 'That secure form has no such field.', 404);
    const value = rt.values.get(field.name);
    if (!value) throw new BotdeskError('not_found', 'That field was left empty.', 404);
    const domain = registrableDomain(form.site);
    if (!domain) throw new BotdeskError('policy_denied', 'The form has no valid site to bind the value to.', 403);
    const result = await lease.computer.fillSecret(lease.screenId, {
      value,
      kind: secretKind(field),
      allowedDomains: [domain],
      clearFirst: true,
      ...(request.ref ? { ref: request.ref } : {}),
      ...(request.submit ? { submit: true } : {}),
    });
    void this.#audit(
      ctx.userId,
      'secureform.fill',
      { formId: form.id, field: field.name, ok: result.ok, ...(result.reason ? { reason: result.reason } : {}) },
      ctx.botId,
    );
    return result;
  }

  // -- lifecycle ---------------------------------------------------------------------------------------------------

  /** Drops the submitted values of a run that ended (the bot can no longer use them). */
  async purgeRun(runId: Id): Promise<void> {
    for (const [formId, rt] of [...this.#runtime]) {
      if (rt.runId !== runId) continue;
      const doc = await this.hub.store.get<SecureFormRequest>(SECURE_FORMS_COLLECTION, formId);
      if (doc?.status === 'pending') await this.#writes.run(formId, () => this.#finish(doc, 'cancelled', 'cancelled'));
      else this.#forget(formId);
    }
  }

  /** After a restart nobody waits for old forms and their values are gone: close them. */
  async expireOrphans(): Promise<void> {
    for (const status of ['pending', 'submitted'] as const) {
      const forms = await this.hub.store.list<SecureFormRequest>(SECURE_FORMS_COLLECTION, { where: { status } });
      for (const form of forms) {
        if (this.#runtime.has(form.id)) continue;
        await this.hub.store.put(SECURE_FORMS_COLLECTION, { ...form, status: 'expired' });
      }
    }
  }

  close(): void {
    for (const formId of [...this.#runtime.keys()]) this.#forget(formId);
  }

  // -- internals ---------------------------------------------------------------------------------------------------

  async #finish(form: SecureFormRequest, status: 'cancelled' | 'expired', outcome: 'cancelled' | 'expired'): Promise<SecureFormRequest> {
    const next: SecureFormRequest = { ...form, status };
    await this.hub.store.put(SECURE_FORMS_COLLECTION, next);
    const rt = this.#runtime.get(form.id);
    rt?.outcome.resolve({ status: outcome });
    this.#forget(form.id);
    this.hub.bus.publish(form.userId, { type: 'secureform.updated', form: next });
    void this.#audit(form.userId, `secureform.${status}`, { formId: form.id }, form.botId);
    return next;
  }

  /** (Re)starts the expiry timer for a form: pending forms expire, submitted ones lose their values. */
  #arm(formId: Id, rt: Runtime, ms: number): void {
    if (rt.timer) clearTimeout(rt.timer);
    rt.timer = setTimeout(() => {
      void this.#writes.run(formId, async () => {
        const form = await this.hub.store.get<SecureFormRequest>(SECURE_FORMS_COLLECTION, formId);
        if (form && (form.status === 'pending' || form.status === 'submitted')) await this.#finish(form, 'expired', 'expired');
        else this.#forget(formId);
      });
    }, ms);
    rt.timer.unref?.();
  }

  #forget(formId: Id): void {
    const rt = this.#runtime.get(formId);
    if (!rt) return;
    if (rt.timer) clearTimeout(rt.timer);
    rt.detach?.();
    rt.values?.clear();
    this.#runtime.delete(formId);
  }

  #audit(userId: Id, kind: string, detail: Record<string, unknown>, botId?: Id): Promise<void> {
    return safeAudit(this.hub.services.get(SERVICE_KEYS.audit) as AuditService | undefined, userId, kind, detail, botId);
  }
}
