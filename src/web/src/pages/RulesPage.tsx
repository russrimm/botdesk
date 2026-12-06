import { useState } from 'react';
import type { Rule } from '@botdesk/shared';
import { LIMITS } from '@botdesk/shared';
import { friendlyError } from '../api/client';
import { usePageTitle } from '../lib/usePageTitle';
import { useActions, useApi, useResource, useSelector } from '../store/context';
import { Button, Chip, Field, IconButton, SelectInput, Switch, TextArea } from '../ui/controls';
import { EmptyState, ErrorState, SkeletonRows, useToast } from '../ui/feedback';
import { Icon } from '../ui/Icon';
import { Page, Section } from '../ui/layout';
import { ConfirmDialog, Dialog } from '../ui/overlay';

type Effect = Rule['effect'];

const EFFECT_LABEL: Record<Effect, string> = { ask: 'Ask first', allow: 'Allow automatically' };
const MAX: Record<Effect, number> = { ask: LIMITS.autoReview.maxAskRules, allow: LIMITS.autoReview.maxAllowRules };

function RuleEditor({ rule, onClose }: { rule: Rule; onClose: () => void }) {
  const api = useApi();
  const [text, setText] = useState(rule.text);
  const [effect, setEffect] = useState<Effect>(rule.effect);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (): Promise<void> => {
    if (!text.trim()) {
      setError('Describe the action this rule is about.');
      return;
    }
    setBusy(true);
    try {
      await api('PATCH /api/rules/:ruleId', { params: { ruleId: rule.id }, body: { text: text.trim(), effect } });
      onClose();
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title="Edit rule"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="stack">
        <Field label="When your Bot wants to:" error={error} hint={`${text.length} / ${LIMITS.autoReview.maxRuleChars}`}>
          {(p) => <TextArea {...p} data-autofocus rows={3} maxLength={LIMITS.autoReview.maxRuleChars} value={text} onChange={(e) => setText(e.target.value)} />}
        </Field>
        <Field label="It should:">
          {(p) => (
            <SelectInput {...p} value={effect} onChange={(e) => setEffect(e.target.value as Effect)}>
              <option value="ask">{EFFECT_LABEL.ask}</option>
              <option value="allow">{EFFECT_LABEL.allow}</option>
            </SelectInput>
          )}
        </Field>
      </div>
    </Dialog>
  );
}

function RuleList({ effect, rules, onEdit, onDelete }: { effect: Effect; rules: Rule[]; onEdit: (r: Rule) => void; onDelete: (r: Rule) => void }) {
  return (
    <Section
      title={EFFECT_LABEL[effect]}
      hint={effect === 'ask' ? 'Your Bot always stops and asks before doing these.' : 'Your Bot can do these without asking, unless something else needs your OK.'}
      actions={
        <Chip tone={rules.length >= MAX[effect] ? 'warn' : 'neutral'}>
          {rules.length} of {MAX[effect]}
        </Chip>
      }
    >
      {rules.length === 0 ? (
        <p className="muted">No {EFFECT_LABEL[effect].toLowerCase()} rules yet.</p>
      ) : (
        <ul className="list" aria-label={`${EFFECT_LABEL[effect]} rules`}>
          {rules.map((rule) => (
            <li key={rule.id} className="list-item">
              <span className="list-item__icon">
                <Icon name={effect === 'ask' ? 'hand' : 'check'} size={20} />
              </span>
              <div className="list-item__main">
                <span className="list-item__title">{rule.text}</span>
                {rule.source === 'always_allow' ? <span className="list-item__meta">Saved when you chose “Always allow” on an approval.</span> : null}
              </div>
              <div className="list-item__actions">
                <Button size="sm" icon="edit" onClick={() => onEdit(rule)} aria-label={`Edit rule: ${rule.text}`}>
                  Edit
                </Button>
                <IconButton icon="trash" label={`Delete rule: ${rule.text}`} size="sm" onClick={() => onDelete(rule)} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

export function RulesPage() {
  usePageTitle('Auto Review');
  const api = useApi();
  const actions = useActions();
  const toast = useToast();
  const autoReview = useSelector((s) => s.me?.settings.autoReview ?? true);
  const version = useSelector((s) => s.versions.rules);
  const rules = useResource<Rule[]>('rules', async (client, signal) => (await client('GET /api/rules', { signal })).rules, version);
  const [text, setText] = useState('');
  const [effect, setEffect] = useState<Effect>('ask');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Rule | null>(null);
  const [deleting, setDeleting] = useState<Rule | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);

  const list = rules.data ?? [];
  const ask = list.filter((r) => r.effect === 'ask');
  const allow = list.filter((r) => r.effect === 'allow');
  const countFor = effect === 'ask' ? ask.length : allow.length;
  const atLimit = countFor >= MAX[effect];

  const add = async (): Promise<void> => {
    if (!text.trim()) {
      setError('Describe the action, like “send an email on my behalf”.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api('POST /api/rules', { body: { text: text.trim(), effect } });
      setText('');
      rules.reload();
      toast.show('Rule added.', { tone: 'success' });
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (next: boolean): void => {
    if (!next) {
      setConfirmOff(true);
      return;
    }
    actions.updateSettings({ autoReview: true }).catch((cause: unknown) => toast.show(friendlyError(cause), { tone: 'error' }));
  };

  return (
    <Page title="Auto Review" lede="Decide which actions your Bots can take on their own and which need your OK first.">
      <div className="card card__pad stack" style={{ marginBottom: 28 }}>
        <Switch
          label="Auto Review"
          description="A reviewer checks every action your Bot is about to take and asks you when it matters."
          checked={autoReview}
          onChange={toggle}
        />
        {!autoReview ? (
          <p className="callout callout--warn" role="status">
            <Icon name="alert" size={18} />
            <span>Auto Review is off. Your Bots run actions without review. Your rules are kept but not used until you turn it back on.</span>
          </p>
        ) : null}
      </div>

      <Section title="Add a rule">
        <form
          className="card card__pad stack"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <Field label="When your Bot wants to:" error={error} hint={`${text.length} / ${LIMITS.autoReview.maxRuleChars}`}>
            {(p) => (
              <TextArea
                {...p}
                rows={2}
                maxLength={LIMITS.autoReview.maxRuleChars}
                value={text}
                placeholder="send an email on my behalf"
                onChange={(e) => setText(e.target.value)}
              />
            )}
          </Field>
          <div className="row row--wrap" style={{ alignItems: 'flex-end' }}>
            <Field label="It should:" className="grow">
              {(p) => (
                <SelectInput {...p} value={effect} onChange={(e) => setEffect(e.target.value as Effect)}>
                  <option value="ask">{EFFECT_LABEL.ask}</option>
                  <option value="allow">{EFFECT_LABEL.allow}</option>
                </SelectInput>
              )}
            </Field>
            <Button type="submit" variant="primary" icon="plus" busy={busy} disabled={atLimit}>
              Add rule
            </Button>
          </div>
          {atLimit ? (
            <p className="callout callout--warn" role="status">
              <Icon name="info" size={18} />
              <span>
                You’ve reached the limit of {MAX[effect]} “{EFFECT_LABEL[effect]}” rules. Delete one to add another.
              </span>
            </p>
          ) : (
            <p className="subtle">
              {countFor} of {MAX[effect]} “{EFFECT_LABEL[effect]}” rules used.
            </p>
          )}
          <p className="callout callout--accent">
            <Icon name="shield" size={18} />
            <span>
              <strong>Ask first wins.</strong> If an Ask first rule and an Allow automatically rule both match an action, your Bot asks.
            </span>
          </p>
        </form>
      </Section>

      {rules.loading && !rules.data ? <SkeletonRows count={3} label="Loading rules" /> : null}
      {rules.error && !rules.data ? <ErrorState message={rules.error} onRetry={rules.reload} /> : null}
      {rules.data && list.length === 0 ? (
        <EmptyState icon="shield" title="No rules yet">
          Without rules, Auto Review uses its own judgment. Add a rule when you want a specific action to always need your OK, or to never get in your way.
        </EmptyState>
      ) : null}
      {rules.data && list.length > 0 ? (
        <>
          <RuleList effect="ask" rules={ask} onEdit={setEditing} onDelete={setDeleting} />
          <RuleList effect="allow" rules={allow} onEdit={setEditing} onDelete={setDeleting} />
        </>
      ) : null}

      {editing ? (
        <RuleEditor
          key={editing.id}
          rule={editing}
          onClose={() => {
            setEditing(null);
            rules.reload();
          }}
        />
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        title="Delete this rule?"
        message={deleting?.text}
        confirmLabel="Delete rule"
        onConfirm={async () => {
          if (!deleting) return;
          await api('DELETE /api/rules/:ruleId', { params: { ruleId: deleting.id } });
          rules.mutate((current) => current?.filter((r) => r.id !== deleting.id));
        }}
        onClose={() => setDeleting(null)}
      />
      <ConfirmDialog
        open={confirmOff}
        title="Turn off Auto Review?"
        message="Your Bots will run actions without a review. Your rules stay saved, but they won’t be used."
        confirmLabel="Turn off"
        onConfirm={() => actions.updateSettings({ autoReview: false })}
        onClose={() => setConfirmOff(false)}
      />
    </Page>
  );
}
