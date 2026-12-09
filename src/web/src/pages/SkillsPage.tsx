import { useState } from 'react';
import type { Skill } from '@botdesk/shared';
import { friendlyError } from '../api/client';
import { gap } from '../lib/cx';
import { Markdown } from '../lib/markdown';
import { formatDateTime } from '../lib/time';
import { usePageTitle } from '../lib/usePageTitle';
import { useApi, useResource } from '../store/context';
import { Button, Chip, Field, IconButton, TextArea, TextInput } from '../ui/controls';
import { EmptyState, ErrorState, SkeletonRows, useToast } from '../ui/feedback';
import { Icon } from '../ui/Icon';
import { Page } from '../ui/layout';
import { ConfirmDialog, Dialog } from '../ui/overlay';

const SOURCE_LABEL: Record<Skill['source'], string> = {
  user: 'You wrote this',
  bot: 'Written by a Bot',
  taught: 'Taught by demonstration',
  catalog: 'From the catalog',
};

const TEMPLATE = `## When to use
Describe the situations where this skill applies.

## Inputs and access
What the Bot needs from you, and which sites or apps it uses.

## Steps
1. First step
2. Second step

## Check your work
How to confirm it worked.

## What to return
What the Bot should report back.

## Needs approval
Anything that sends, pays, deletes or changes settings.
`;

function SkillDialog({ skill, onClose }: { skill: Skill | null; onClose: () => void }) {
  const api = useApi();
  const toast = useToast();
  const [name, setName] = useState(skill?.name ?? '');
  const [description, setDescription] = useState(skill?.description ?? '');
  const [instructions, setInstructions] = useState(skill?.instructions ?? '');
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);

  const save = async (): Promise<void> => {
    const found: Record<string, string> = {};
    if (!name.trim()) found['name'] = 'Give the skill a name.';
    if (!description.trim()) found['description'] = 'Describe when a Bot should use this skill.';
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    setBusy(true);
    setFailure(null);
    try {
      const body = { name: name.trim(), description: description.trim(), instructions };
      if (skill) await api('PATCH /api/skills/:skillId', { params: { skillId: skill.id }, body });
      else await api('POST /api/skills', { body });
      toast.show('Skill saved.', { tone: 'success' });
      onClose();
    } catch (cause) {
      setFailure(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title={skill ? 'Edit skill' : 'New skill'}
      description="A skill is reusable know-how. Bots read the description to decide when to use it."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Save skill
          </Button>
        </>
      }
    >
      <div className="stack">
        <Field label="Name" required error={errors['name']}>
          {(p) => <TextInput {...p} data-autofocus value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Field label="Description" required error={errors['description']} hint="One or two sentences: when should a Bot reach for this?">
          {(p) => <TextArea {...p} rows={2} value={description} maxLength={400} onChange={(e) => setDescription(e.target.value)} />}
        </Field>
        <div className="row row--between">
          <span className="field__label" id="skill-instructions-label">
            Instructions (Markdown)
          </span>
          <div className="row" style={gap(6)}>
            {!instructions.trim() ? (
              <Button size="sm" variant="ghost" onClick={() => setInstructions(TEMPLATE)}>
                Use template
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" aria-pressed={preview} onClick={() => setPreview((v) => !v)}>
              {preview ? 'Edit' : 'Preview'}
            </Button>
          </div>
        </div>
        {preview ? (
          <div className="card card__pad">
            <Markdown text={instructions || '_Nothing yet._'} />
          </div>
        ) : (
          <TextArea aria-labelledby="skill-instructions-label" rows={12} value={instructions} spellCheck onChange={(e) => setInstructions(e.target.value)} />
        )}
        {failure ? (
          <p className="field__error" role="alert">
            {failure}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

export function SkillsPage() {
  usePageTitle('Skills');
  const api = useApi();
  const toast = useToast();
  const skills = useResource<Skill[]>('skills', async (client, signal) => (await client('GET /api/skills', { signal })).skills);
  const [editing, setEditing] = useState<Skill | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Skill | null>(null);
  const [publishing, setPublishing] = useState<string | null>(null);

  const publish = async (skill: Skill): Promise<void> => {
    setPublishing(skill.id);
    try {
      await api('PATCH /api/skills/:skillId', { params: { skillId: skill.id }, body: { draft: false } });
      toast.show(`“${skill.name}” is ready to use.`, { tone: 'success' });
      skills.reload();
    } catch (cause) {
      toast.show(friendlyError(cause), { tone: 'error' });
    } finally {
      setPublishing(null);
    }
  };

  const list = skills.data ?? [];
  const drafts = list.filter((s) => s.draft);
  // The empty-state box carries the create button, so the header copy hides while the box shows.
  const isEmpty = skills.data !== undefined && list.length === 0;
  const newSkill = (
    <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
      New skill
    </Button>
  );

  return (
    <Page
      title="Skills"
      lede="Skills teach your Bots how you like things done. Write one, let a Bot write one, or show a Bot once and it drafts the skill."
      actions={isEmpty ? undefined : newSkill}
    >
      {drafts.length > 0 ? (
        <p className="callout callout--warn" role="status" style={{ marginBottom: 20 }}>
          <Icon name="info" size={18} />
          <span>
            {drafts.length === 1 ? '1 skill is a draft' : `${drafts.length} skills are drafts`} drafted from what you showed a Bot. Review the steps, then publish.
          </span>
        </p>
      ) : null}
      {skills.loading && !skills.data ? <SkeletonRows count={3} label="Loading skills" /> : null}
      {skills.error && !skills.data ? <ErrorState message={skills.error} onRetry={skills.reload} /> : null}
      {isEmpty ? (
        <EmptyState icon="sparkles" title="No skills yet" action={newSkill}>
          Try teaching a task: take control of the computer, do it once, and your Bot drafts the skill for you.
        </EmptyState>
      ) : null}
      <ul className="list" aria-label="Skills">
        {list.map((skill) => (
          <li key={skill.id} className="list-item list-item--top">
            <span className="list-item__icon">
              <Icon name="sparkles" size={20} />
            </span>
            <div className="list-item__main">
              <span className="list-item__title">{skill.name}</span>
              <span className="list-item__meta">{skill.description}</span>
              <ul className="chips" aria-label="Details">
                {skill.draft ? (
                  <li>
                    <Chip tone="warn">Draft</Chip>
                  </li>
                ) : null}
                <li>
                  <Chip>{SOURCE_LABEL[skill.source]}</Chip>
                </li>
                <li>
                  <Chip tone="outline">Updated {formatDateTime(skill.updatedAt)}</Chip>
                </li>
              </ul>
              {skill.draft ? (
                <p className="callout callout--warn" style={{ marginTop: 8 }}>
                  <Icon name="info" size={18} />
                  <span>This is a draft from your demonstration. Check the steps, then publish it so Bots can use it.</span>
                </p>
              ) : null}
            </div>
            <div className="list-item__actions">
              {skill.draft ? (
                <Button size="sm" variant="primary" icon="check" busy={publishing === skill.id} onClick={() => void publish(skill)}>
                  Publish
                </Button>
              ) : null}
              <Button size="sm" icon="edit" onClick={() => setEditing(skill)} aria-label={`Edit ${skill.name}`}>
                Edit
              </Button>
              <IconButton icon="trash" label={`Delete ${skill.name}`} size="sm" onClick={() => setDeleting(skill)} />
            </div>
          </li>
        ))}
      </ul>

      {editing ? (
        <SkillDialog
          key={editing === 'new' ? 'new' : editing.id}
          skill={editing === 'new' ? null : editing}
          onClose={() => {
            setEditing(null);
            skills.reload();
          }}
        />
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        title={`Delete “${deleting?.name ?? 'this skill'}”?`}
        message="Bots that use it will stop using it. This can’t be undone."
        confirmLabel="Delete skill"
        onConfirm={async () => {
          if (!deleting) return;
          await api('DELETE /api/skills/:skillId', { params: { skillId: deleting.id } });
          skills.mutate((current) => current?.filter((s) => s.id !== deleting.id));
        }}
        onClose={() => setDeleting(null)}
      />
    </Page>
  );
}
