import { useState } from 'react';
import type { Bot, BotAvatar as BotAvatarData, Skill } from '@botdesk/shared';
import { friendlyError } from '../../api/client';
import { gap } from '../../lib/cx';
import { AVATAR_COLORS, AVATAR_SHAPES } from '../../lib/describe';
import { botPath, navigate } from '../../router';
import { useActions, useResource, useSelector } from '../../store/context';
import { BotAvatar } from '../../ui/Avatar';
import { Button, Field, Switch, TextArea, TextInput } from '../../ui/controls';
import { useToast } from '../../ui/feedback';
import { Dialog } from '../../ui/overlay';

const SHAPE_LABEL: Record<BotAvatarData['shape'], string> = {
  circle: 'Circle',
  square: 'Rounded square',
  hex: 'Hexagon',
  diamond: 'Diamond',
  star: 'Star',
};

function AvatarPicker({ name, value, onChange }: { name: string; value: BotAvatarData; onChange: (next: BotAvatarData) => void }) {
  return (
    <div className="stack" style={gap(14)}>
      <div>
        <div className="field__label" id="avatar-shape-label">
          Shape
        </div>
        <div className="picker" role="radiogroup" aria-labelledby="avatar-shape-label">
          {AVATAR_SHAPES.map((shape) => (
            <button
              key={shape}
              type="button"
              role="radio"
              aria-checked={value.shape === shape}
              aria-label={SHAPE_LABEL[shape]}
              title={SHAPE_LABEL[shape]}
              className="picker__item"
              onClick={() => onChange({ ...value, shape })}
            >
              <BotAvatar bot={{ name: name || 'Bot', avatar: { ...value, shape } }} size={36} />
            </button>
          ))}
        </div>
      </div>
      <div>
        <div className="field__label" id="avatar-color-label">
          Color
        </div>
        <div className="picker" role="radiogroup" aria-labelledby="avatar-color-label">
          {AVATAR_COLORS.map((color) => (
            <button
              key={color}
              type="button"
              role="radio"
              aria-checked={value.color === color}
              aria-label={`Color ${color}`}
              className="picker__item picker__swatch"
              style={{ background: color }}
              onClick={() => onChange({ ...value, color })}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

export function NewBotDialog() {
  const open = useSelector((s) => s.ui.newBotOpen);
  const actions = useActions();
  const toast = useToast();
  const [name, setName] = useState('');
  const [label, setLabel] = useState('');
  const [job, setJob] = useState('');
  const [avatar, setAvatar] = useState<BotAvatarData>({ shape: 'circle', color: AVATAR_COLORS[0] ?? '#0E7C72' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = (): void => {
    actions.setUi({ newBotOpen: false });
    setError(null);
  };

  const submit = async (): Promise<void> => {
    if (!name.trim()) {
      setError('Give your Bot a name.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const bot = await actions.createBot({ name: name.trim(), label: label.trim() || undefined, job: job.trim() || undefined, avatar });
      setName('');
      setLabel('');
      setJob('');
      actions.setUi({ newBotOpen: false });
      toast.show(`${bot.name} is ready. Say hello.`, { tone: 'success' });
      navigate(botPath(bot.id));
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title="New Bot"
      description="A Bot is a teammate with its own conversation and memory. They all share your computer."
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void submit()}>
            Create Bot
          </Button>
        </>
      }
    >
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field label="Name" required error={error}>
          {(props) => <TextInput {...props} data-autofocus value={name} maxLength={40} placeholder="Scout" onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Field label="Title" hint="Shown under the name, like “Research & errands”.">
          {(props) => <TextInput {...props} value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} />}
        </Field>
        <Field label="Job" hint="The one thing this Bot owns. A focused job works better than a vague one.">
          {(props) => <TextArea {...props} rows={2} value={job} maxLength={300} onChange={(e) => setJob(e.target.value)} />}
        </Field>
        <AvatarPicker name={name} value={avatar} onChange={setAvatar} />
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

export function BotSettingsDialog() {
  const botId = useSelector((s) => s.ui.botSettingsId);
  const bot = useSelector((s) => (s.ui.botSettingsId ? s.bots[s.ui.botSettingsId] : undefined));
  const actions = useActions();
  return (
    <>
      {bot && botId ? <BotSettingsForm key={botId} bot={bot} onClose={() => actions.setUi({ botSettingsId: null })} /> : null}
    </>
  );
}

function BotSettingsForm({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const actions = useActions();
  const toast = useToast();
  const skills = useResource<Skill[]>('skills', async (api) => (await api('GET /api/skills')).skills);
  const [name, setName] = useState(bot.name);
  const [label, setLabel] = useState(bot.label ?? '');
  const [job, setJob] = useState(bot.job ?? '');
  const [avatar, setAvatar] = useState<BotAvatarData>(bot.avatar);
  const [notifications, setNotifications] = useState(bot.notifications);
  const [draftsFirst, setDraftsFirst] = useState(bot.draftsFirst);
  const [skillIds, setSkillIds] = useState<string[]>(bot.enabledSkillIds);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (): Promise<void> => {
    if (!name.trim()) {
      setError('Give your Bot a name.');
      return;
    }
    setBusy(true);
    try {
      await actions.updateBot(bot.id, {
        name: name.trim(),
        label: label.trim() || undefined,
        job: job.trim() || undefined,
        avatar,
        notifications,
        draftsFirst,
        enabledSkillIds: skillIds,
      });
      toast.show('Saved.', { tone: 'success' });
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
      title={`${bot.name} settings`}
      size="lg"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="stack" style={gap(18)}>
        <div className="form-grid">
          <Field label="Name" required error={error}>
            {(props) => <TextInput {...props} value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />}
          </Field>
          <Field label="Title">
            {(props) => <TextInput {...props} value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} />}
          </Field>
        </div>
        <Field label="Job" hint="The one thing this Bot owns.">
          {(props) => <TextArea {...props} rows={2} value={job} maxLength={300} onChange={(e) => setJob(e.target.value)} />}
        </Field>
        <AvatarPicker name={name} value={avatar} onChange={setAvatar} />
        <Switch label="Notifications" description="Tell me when this Bot finishes, needs approval or needs me." checked={notifications} onChange={setNotifications} />
        <Switch label="Drafts first" description="Messages this Bot writes are saved as drafts until you press Send." checked={draftsFirst} onChange={setDraftsFirst} />
        <fieldset className="fieldset">
          <legend className="field__label">Skills this Bot can use</legend>
          {skills.loading && !skills.data ? <p className="subtle">Loading skills…</p> : null}
          {skills.data?.length === 0 ? <p className="subtle">No skills yet. Create one on the Skills page.</p> : null}
          <div className="stack" style={gap(8)}>
            {(skills.data ?? [])
              .filter((s) => !s.draft)
              .map((skill) => (
                <label key={skill.id} className="check">
                  <input
                    type="checkbox"
                    checked={skillIds.includes(skill.id)}
                    onChange={(e) => setSkillIds((ids) => (e.target.checked ? [...ids, skill.id] : ids.filter((id) => id !== skill.id)))}
                  />
                  <span>
                    <strong>{skill.name}</strong>
                    <br />
                    <span className="subtle">{skill.description}</span>
                  </span>
                </label>
              ))}
          </div>
        </fieldset>
      </div>
    </Dialog>
  );
}

export function SectionDialog({ bot, sections, onClose }: { bot: Bot | null; sections: string[]; onClose: () => void }) {
  const actions = useActions();
  const toast = useToast();
  return bot ? <SectionForm key={bot.id} bot={bot} sections={sections} onClose={onClose} actions={actions} toast={toast} /> : null;
}

function SectionForm({ bot, sections, onClose, actions, toast }: { bot: Bot; sections: string[]; onClose: () => void; actions: ReturnType<typeof useActions>; toast: ReturnType<typeof useToast> }) {
  const [value, setValue] = useState(bot.section ?? '');
  const [busy, setBusy] = useState(false);
  const save = async (): Promise<void> => {
    setBusy(true);
    try {
      await actions.updateBot(bot.id, { section: value.trim() || null });
      onClose();
    } catch (cause) {
      toast.show(friendlyError(cause), { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title="Move to a section"
      size="sm"
      description={`Group ${bot.name} with related Bots in your list. Leave it empty to remove the section.`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <Field label="Section name">
          {(props) => (
            <>
              <TextInput {...props} data-autofocus list="section-options" value={value} maxLength={30} placeholder="Work" onChange={(e) => setValue(e.target.value)} />
              <datalist id="section-options">
                {sections.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </>
          )}
        </Field>
      </form>
    </Dialog>
  );
}
