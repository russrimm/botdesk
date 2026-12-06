import type { SecureFormField, TakeoverKind, VaultItemMeta } from '@botdesk/shared';
import { z } from 'zod';
import { oneLine, truncate } from '../util/text';
import { describeFill, describeFillError, hostOf, requireScreen } from './helpers';
import type { Tool, ToolResult } from './types';
import { defineTool, failure } from './types';

function formatVaultItem(item: VaultItemMeta): string {
  const label = item.nickname ? ` "${oneLine(item.nickname, 60)}"` : '';
  const hint = item.hints ? ` Hint: ${oneLine(item.hints, 160)}` : '';
  if (item.type === 'login' && item.login) {
    const l = item.login;
    return `- [${item.id}] login${label} for ${l.site} (username: ${l.username}; password ${l.hasPassword ? 'saved' : 'not saved'}; one-time codes ${l.hasTotp ? 'available' : 'not available'}; allowed on: ${l.allowedDomains.join(', ') || l.site}).${hint}`;
  }
  if (item.type === 'contact' && item.contact) {
    const fields = Object.entries(item.contact)
      .filter(([, v]) => typeof v === 'string' && v)
      .map(([k, v]) => `${k}: ${oneLine(String(v), 80)}`)
      .join('; ');
    return `- [${item.id}] contact${label}: ${fields}.${hint}`;
  }
  if (item.type === 'secret' && item.secret) {
    return `- [${item.id}] secret${label} named "${item.secret.name}"${item.secret.description ? `: ${oneLine(item.secret.description, 120)}` : ''} (value never shown).${hint}`;
  }
  return `- [${item.id}] ${item.type}${label}.${hint}`;
}

const vaultList = defineTool({
  name: 'vault_list',
  description:
    'List what is saved in the vault: logins (site, username, whether a password / one-time code exists), contact details and named secrets. Values such as passwords are never shown. Use it to choose which item to fill.',
  schema: z.object({}),
  scope: 'both',
  describe: () => 'Checking saved logins',
  async run(_args, rt): Promise<ToolResult> {
    const items = await rt.ports.vault.list(rt.ctx);
    if (items.length === 0) {
      return {
        text: 'The vault is empty. To sign in, use secure_form to ask the user for the details, or request_takeover.',
      };
    }
    return {
      text: items.slice(0, 50).map(formatVaultItem).join('\n'),
      summary: `Checked saved logins (${items.length})`,
    };
  },
});

const vaultFill = defineTool({
  name: 'vault_fill',
  description:
    "Type a saved login value into the page WITHOUT ever showing it to you. First click the username / password / code field (or pass its ref), then call this with the field kind. The fill only works on the saved login's own website. Never type passwords yourself and never ask the user to tell you one.",
  schema: z.object({
    field: z
      .enum(['username', 'password', 'totp'])
      .describe('Which value to type: the username, the password, or the current one-time code.'),
    site: z.string().optional().describe('Site (hostname or URL) when several logins could apply.'),
    item_id: z.string().optional().describe('Vault item id from vault_list.'),
    ref: z
      .string()
      .optional()
      .describe('Element ref to fill (semantic mode). Omit to fill the focused field.'),
    submit: z.boolean().optional().describe('Press Enter after typing.'),
  }),
  scope: 'both',
  changesScreen: true,
  describe: (a) => `Filling ${a.field === 'totp' ? 'one-time code' : a.field} from the vault`,
  async run(a, rt): Promise<ToolResult> {
    const lease = await requireScreen(rt);
    try {
      const result = await rt.ports.vault.fillLogin(rt.ctx, lease, {
        field: a.field,
        ...(a.site ? { site: a.site } : {}),
        ...(a.item_id ? { itemId: a.item_id } : {}),
        ...(a.ref ? { ref: a.ref } : {}),
        ...(a.submit ? { submit: true } : {}),
      });
      return describeFill(result, a.field === 'totp' ? 'one-time code' : a.field);
    } catch (err) {
      return (
        describeFillError(
          err,
          'No saved login matches this site. Use secure_form to ask the user for the details, or request_takeover so they can sign in themselves.',
        ) ??
        failure(
          'The vault could not fill that field. Use request_takeover so the user can enter it.',
        )
      );
    }
  },
});

const CONTACT_FIELDS = [
  'fullName',
  'email',
  'phone',
  'address1',
  'address2',
  'city',
  'region',
  'postalCode',
  'country',
] as const;

const vaultFillContact = defineTool({
  name: 'vault_fill_contact',
  description:
    'Type one saved contact detail (name, email, phone, address part) into the focused field or the given ref.',
  schema: z.object({
    field: z.enum(CONTACT_FIELDS),
    item_id: z.string().optional().describe('Vault contact id from vault_list.'),
    ref: z.string().optional(),
  }),
  scope: 'both',
  changesScreen: true,
  describe: (a) => `Filling contact ${a.field}`,
  async run(a, rt): Promise<ToolResult> {
    const lease = await requireScreen(rt);
    try {
      const result = await rt.ports.vault.fillContact(rt.ctx, lease, {
        field: a.field,
        ...(a.item_id ? { itemId: a.item_id } : {}),
        ...(a.ref ? { ref: a.ref } : {}),
      });
      return describeFill(result, `contact ${a.field}`);
    } catch (err) {
      return (
        describeFillError(err, 'No saved contact matches. Ask the user for the detail instead.') ??
        failure('The contact could not be filled.')
      );
    }
  },
});

const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

const secureForm = defineTool({
  name: 'secure_form',
  description:
    'Ask the user to enter sensitive values (password, one-time code, card details...) in a private form. The values go straight into the page and are NEVER shown to you. Use it when no saved login exists or a one-time code arrives only to the user. After the user submits, call secure_fill for each field.',
  schema: z.object({
    site: z.string().min(1).describe('Website the values will be typed into (hostname or URL).'),
    title: z.string().optional().describe('Short title for the card, e.g. "Sign in to Example".'),
    description: z.string().optional(),
    fields: z
      .array(
        z.object({
          name: z
            .string()
            .regex(FIELD_NAME)
            .describe('Identifier used later in secure_fill (letters, digits, underscore).'),
          label: z.string().min(1),
          type: z.enum(['text', 'password', 'otp', 'email', 'tel', 'secret']),
          required: z.boolean().optional(),
          placeholder: z.string().optional(),
        }),
      )
      .min(1)
      .max(8),
    offer_save: z.boolean().optional().describe('Offer to save these values to the vault.'),
    save_as: z.enum(['login', 'contact', 'secret']).optional(),
  }),
  transcript: 'none',
  scope: 'both',
  describe: (a) => `Asking you for secure details for ${hostOf(a.site)}`,
  async run(a, rt): Promise<ToolResult> {
    const lease = await requireScreen(rt);
    const site = hostOf(a.site);
    const fields: SecureFormField[] = a.fields.map((f) => ({
      name: f.name,
      label: oneLine(f.label, 80),
      type: f.type,
      ...(f.required !== undefined ? { required: f.required } : {}),
      ...(f.placeholder ? { placeholder: oneLine(f.placeholder, 80) } : {}),
    }));
    const ticket = await rt.ports.secureForm.request(rt.ctx, {
      site,
      title: oneLine(a.title ?? `Secure details for ${site}`, 100),
      ...(a.description ? { description: truncate(a.description, 300) } : {}),
      fields,
      offerSave: a.offer_save ?? false,
      ...(a.save_as ? { saveAs: a.save_as } : {}),
      screenId: lease.screenId,
    });
    rt.transcript.add({ type: 'secure_form', formId: ticket.formId });
    rt.emit({ type: 'secure_form.requested', formId: ticket.formId, site });
    rt.emit({ type: 'status', status: 'waiting' });
    let outcome;
    try {
      outcome = await rt.waitHuman(ticket.outcome);
    } finally {
      rt.emit({ type: 'status', status: 'working' });
    }
    rt.emit({ type: 'secure_form.resolved', formId: ticket.formId, status: outcome.status });
    if (outcome.status === 'submitted') {
      return {
        text: `The user submitted the secure form ${ticket.formId} (fields: ${outcome.fields.join(', ')}). The values are not visible to you. For each field: click the matching input on the page, then call secure_fill with form_id "${ticket.formId}" and the field name.`,
        summary: `Secure details received for ${site}`,
      };
    }
    return {
      text: `The user did not provide the details (${outcome.status}). Do not try to get them another way. Tell the user what is needed and wait for their next message.`,
      ok: false,
      blocked: true,
      summary: `Secure form ${outcome.status}`,
    };
  },
});

const secureFill = defineTool({
  name: 'secure_fill',
  description:
    'Type one value from a submitted secure form into the page WITHOUT showing it to you. Click the right input first (or pass its ref).',
  schema: z.object({
    form_id: z.string().min(1),
    field: z.string().min(1).describe('Field name from the secure form.'),
    ref: z.string().optional(),
    submit: z.boolean().optional().describe('Press Enter after typing.'),
  }),
  scope: 'both',
  changesScreen: true,
  describe: (a) => `Filling "${a.field}" from the secure form`,
  async run(a, rt): Promise<ToolResult> {
    const lease = await requireScreen(rt);
    try {
      const result = await rt.ports.secureForm.fill(rt.ctx, lease, {
        formId: a.form_id,
        field: a.field,
        ...(a.ref ? { ref: a.ref } : {}),
        ...(a.submit ? { submit: true } : {}),
      });
      return describeFill(result, `"${a.field}"`);
    } catch (err) {
      return (
        describeFillError(
          err,
          'That secure form or field does not exist or has expired. Ask the user again with secure_form.',
        ) ??
        failure(
          'The secure value could not be filled. Use request_takeover so the user can enter it.',
        )
      );
    }
  },
});

const TAKEOVER_KINDS = [
  'sso',
  'passkey',
  'captcha',
  'qr',
  'verification',
  'manual',
  'other',
] as const satisfies readonly TakeoverKind[];

const requestTakeover = defineTool({
  name: 'request_takeover',
  description:
    'Hand the screen to the user for a step you cannot or must not do: SSO prompts, passkeys, CAPTCHAs, QR codes, device verification, or anything else that needs a human. You pause until they click "I\'m done", then continue from a fresh screenshot.',
  schema: z.object({
    reason: z
      .string()
      .min(3)
      .describe(
        'Plain-language instruction for the user, e.g. "Complete the SSO prompt, then click I\'m done".',
      ),
    kind: z.enum(TAKEOVER_KINDS).optional(),
  }),
  transcript: 'none',
  scope: 'both',
  changesScreen: true,
  describe: (a) => `Asking you to take over: ${oneLine(a.reason, 80)}`,
  async run(a, rt): Promise<ToolResult> {
    const lease = await requireScreen(rt);
    // A computer with no viewer and no input forwarding (a Cloud PC reached through the Agent 365 gateway) cannot hand the screen over.
    if (lease.computer.capabilities.takeover === 'none') {
      return {
        text: 'This computer has no way to hand the screen to the user, so a step that needs a person (a CAPTCHA, an SSO prompt, a device check) cannot be done here. Tell the user what they need to do themselves.',
        ok: false,
        blocked: true,
        summary: 'Take-over is not available on this computer',
      };
    }
    const kind: TakeoverKind = a.kind ?? 'manual';
    const reason = truncate(a.reason, 300);
    const ticket = await rt.ports.takeover.request(rt.ctx, {
      screenId: lease.screenId,
      kind,
      reason,
    });
    rt.transcript.add({ type: 'takeover', takeoverId: ticket.takeoverId });
    rt.emit({ type: 'takeover.requested', takeoverId: ticket.takeoverId, kind, reason });
    rt.emit({ type: 'status', status: 'waiting' });
    let outcome;
    try {
      outcome = await rt.waitHuman(ticket.outcome);
    } finally {
      rt.emit({ type: 'status', status: 'working' });
    }
    rt.emit({
      type: 'takeover.resolved',
      takeoverId: ticket.takeoverId,
      status: outcome.status,
      ...(outcome.status === 'done' && outcome.note ? { note: truncate(outcome.note, 500) } : {}),
    });
    if (outcome.status === 'done') {
      const note = outcome.note?.trim() ? truncate(outcome.note.trim(), 500) : '';
      // The human's own words are an instruction source for Auto Review.
      if (note) rt.state.userInstructions.push(note);
      return {
        text: `The user took control, finished, and handed the screen back.${note ? ` Their note: "${note}".` : ''} The page may have changed: look at the fresh screenshot before continuing.`,
        summary: 'You completed a step on the screen',
      };
    }
    return {
      text: `The user did not complete the step (${outcome.status}). Stop working on this and tell the user what is still needed.`,
      ok: false,
      blocked: true,
      summary: `Take-over ${outcome.status}`,
    };
  },
});

export const credentialTools: Tool[] = [
  vaultList,
  vaultFill,
  vaultFillContact,
  secureForm,
  secureFill,
  requestTakeover,
];
