import { useEffect, useState } from 'react';
import type { SecureFormField } from '@botdesk/shared';
import { friendlyError } from '../../api/client';
import { gap } from '../../lib/cx';
import { timeUntil } from '../../lib/time';
import { useNow } from '../../lib/useNow';
import { useActions, useSelector } from '../../store/context';
import { Button, Chip, Field, IconButton, TextInput } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { CardShell, CardSkeleton } from './CardShell';

const MASKED: SecureFormField['type'][] = ['password', 'secret'];

function inputProps(field: SecureFormField): { type: string; inputMode?: 'numeric' | 'tel' | 'email'; autoComplete: string } {
  switch (field.type) {
    case 'password':
    case 'secret':
      return { type: 'password', autoComplete: 'off' };
    case 'otp':
      return { type: 'text', inputMode: 'numeric', autoComplete: 'one-time-code' };
    case 'email':
      return { type: 'email', inputMode: 'email', autoComplete: 'off' };
    case 'tel':
      return { type: 'tel', inputMode: 'tel', autoComplete: 'off' };
    default:
      return { type: 'text', autoComplete: 'off' };
  }
}

/**
 * Secure form: values go to the hub and straight into the page. They are kept only in this component's
 * state while the form is open, are cleared on submit/cancel, and are never read back from the server.
 */
export function SecureFormCard({ formId, compact }: { formId: string; compact?: boolean }) {
  const form = useSelector((s) => s.secureForms[formId]);
  const botName = useSelector((s) => (form ? s.bots[form.botId]?.name : undefined));
  const actions = useActions();
  const now = useNow(30_000);
  const [values, setValues] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [save, setSave] = useState(false);
  const [busy, setBusy] = useState<'submit' | 'cancel' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState<string[]>([]);

  useEffect(() => {
    if (!form) void actions.loadSecureForm(formId).catch(() => undefined);
  }, [form, formId, actions]);

  if (!form) return <CardSkeleton label="form" />;

  const pending = form.status === 'pending';
  const expired = pending && Date.parse(form.expiresAt) <= now;

  const clear = (): void => {
    setValues({});
    setRevealed({});
    setSave(false);
  };

  const submit = async (): Promise<void> => {
    const empty = form.fields.filter((f) => f.required && !(values[f.name] ?? '').trim()).map((f) => f.name);
    setMissing(empty);
    if (empty.length > 0) return;
    setBusy('submit');
    setError(null);
    try {
      await actions.submitSecureForm(form.id, values, save && form.offerSave);
      clear();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  };

  const cancel = async (): Promise<void> => {
    setBusy('cancel');
    setError(null);
    try {
      await actions.cancelSecureForm(form.id);
      clear();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(null);
    }
  };

  const status =
    form.status === 'submitted' ? (
      <Chip tone="ok" icon="check">
        Filled
      </Chip>
    ) : form.status === 'cancelled' ? (
      <Chip>Cancelled</Chip>
    ) : form.status === 'expired' || expired ? (
      <Chip>Expired</Chip>
    ) : (
      <Chip tone="human">Needs you</Chip>
    );

  return (
    <CardShell
      tone={form.status === 'submitted' ? 'ok' : pending && !expired ? 'human' : 'muted'}
      icon="lock"
      kicker="Secure form"
      title={form.title}
      status={status}
      label={`Secure form: ${form.title}`}
      compact={compact}
    >
      <div className="xcard__stack">
        {pending && !expired ? (
          <>
            {form.description ? <p className="xcard__meta">{form.description}</p> : null}
            <p className="secure-note">
              <Icon name="shield" size={15} />
              <span>
                Never shown to {botName ?? 'your Bot'}. Filled directly to <strong>{form.site}</strong>.
              </span>
            </p>
            <form
              className="stack"
              style={gap(12)}
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
              noValidate
            >
              {form.fields.map((field) => {
                const props = inputProps(field);
                const masked = MASKED.includes(field.type);
                const visible = masked && revealed[field.name];
                return (
                  <Field
                    key={field.name}
                    label={field.label}
                    required={field.required}
                    error={missing.includes(field.name) ? `${field.label} is required.` : undefined}
                  >
                    {(control) => (
                      <div className="row" style={gap(6)}>
                        <TextInput
                          {...control}
                          {...props}
                          type={visible ? 'text' : props.type}
                          name={`secure-${field.name}`}
                          spellCheck={false}
                          autoCapitalize="off"
                          autoCorrect="off"
                          placeholder={field.placeholder}
                          value={values[field.name] ?? ''}
                          onChange={(e) => setValues((v) => ({ ...v, [field.name]: e.target.value }))}
                        />
                        {masked ? (
                          <IconButton
                            icon={visible ? 'eye-off' : 'eye'}
                            label={visible ? `Hide ${field.label}` : `Show ${field.label}`}
                            aria-pressed={Boolean(visible)}
                            onClick={() => setRevealed((r) => ({ ...r, [field.name]: !r[field.name] }))}
                          />
                        ) : null}
                      </div>
                    )}
                  </Field>
                );
              })}
              {form.offerSave ? (
                <label className="check">
                  <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
                  <span>Securely save to {botName ? `${botName}’s` : 'the Bot’s'} vault</span>
                </label>
              ) : null}
              <p className="xcard__meta">Expires {timeUntil(form.expiresAt, now)}.</p>
              {error ? (
                <p className="field__error" role="alert">
                  {error}
                </p>
              ) : null}
              <div className="xcard__actions">
                <Button type="submit" variant="primary" size="sm" icon="lock" busy={busy === 'submit'} disabled={busy !== null}>
                  Fill securely
                </Button>
                <Button size="sm" variant="ghost" busy={busy === 'cancel'} disabled={busy !== null} onClick={() => void cancel()}>
                  Cancel
                </Button>
              </div>
            </form>
          </>
        ) : form.status === 'submitted' ? (
          <p className="xcard__meta">Filled into the page. Secret values were never shown to {botName ?? 'your Bot'}.</p>
        ) : form.status === 'cancelled' ? (
          <p className="xcard__meta">Cancelled. Nothing was filled.</p>
        ) : (
          <p className="xcard__meta">This form expired before it was filled. Ask your Bot to try again.</p>
        )}
      </div>
    </CardShell>
  );
}
