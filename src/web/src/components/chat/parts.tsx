import { useState } from 'react';
import type { Message, MessagePart } from '@botdesk/shared';
import { cx } from '../../lib/cx';
import { Markdown } from '../../lib/markdown';
import { formatBytes } from '../../lib/time';
import { useOpenComputer } from '../../lib/useOpenComputer';
import { Button, Chip } from '../../ui/controls';
import { Icon, type IconName } from '../../ui/Icon';
import { Dialog } from '../../ui/overlay';
import { ApprovalCard } from '../cards/ApprovalCard';
import { CallCard } from '../cards/CallCard';
import { DraftCard } from '../cards/DraftCard';
import { SecureFormCard } from '../cards/SecureFormCard';
import { SuggestionCard } from '../cards/SuggestionCard';
import { TakeoverCard } from '../cards/TakeoverCard';

type Part<T extends MessagePart['type']> = Extract<MessagePart, { type: T }>;

export function Lightbox({ images, index, onClose, onIndex }: { images: { url: string; label: string }[]; index: number; onClose: () => void; onIndex: (i: number) => void }) {
  const current = images[index];
  return (
    <Dialog
      open={Boolean(current)}
      onClose={onClose}
      title={current?.label ?? 'Screenshot'}
      size="lg"
      footer={
        images.length > 1 ? (
          <>
            <Button icon="chevron-left" disabled={index === 0} onClick={() => onIndex(index - 1)}>
              Previous
            </Button>
            <Button icon="chevron-right" disabled={index === images.length - 1} onClick={() => onIndex(index + 1)}>
              Next
            </Button>
          </>
        ) : undefined
      }
    >
      {current ? <img className="lightbox__img" src={current.url} alt={current.label} /> : null}
    </Dialog>
  );
}

export function TextPart({ part, own }: { part: Part<'text'>; own: boolean }) {
  return <Markdown text={part.text} className={own ? 'md--own' : undefined} />;
}

export function AttachmentPart({ part }: { part: Part<'attachment'> }) {
  const [open, setOpen] = useState(false);
  if (part.mime.startsWith('image/')) {
    return (
      <>
        <button type="button" className="attach attach--image" onClick={() => setOpen(true)} aria-label={`Open ${part.name}`}>
          <img src={part.url} alt={part.name} loading="lazy" />
          <span className="attach__cap">{part.name}</span>
        </button>
        {open ? <Lightbox images={[{ url: part.url, label: part.name }]} index={0} onClose={() => setOpen(false)} onIndex={() => undefined} /> : null}
      </>
    );
  }
  return (
    <a className="attach attach--file" href={part.url} download={part.name}>
      <span className="attach__icon">
        <Icon name="file" size={20} />
      </span>
      <span className="attach__text">
        <span className="attach__name truncate">{part.name}</span>
        <span className="attach__meta">
          {part.mime.split('/')[1]?.toUpperCase() ?? 'File'} · {formatBytes(part.size)}
        </span>
      </span>
      <Icon name="download" size={17} />
    </a>
  );
}

const TOOL_ICONS: Record<string, IconName> = {
  web_search: 'search',
  web_fetch: 'globe',
  shell: 'terminal',
  read_file: 'file',
  write_file: 'file',
  email_send: 'mail',
};

export function ToolPart({ part }: { part: Part<'tool'> }) {
  const [open, setOpen] = useState(false);
  const icon = TOOL_ICONS[part.toolName] ?? (part.toolName.startsWith('mcp__') ? 'plug' : 'wrench');
  const expandable = Boolean(part.detail);
  return (
    <div className={cx('tool', `tool--${part.status}`)}>
      <button type="button" className="tool__row" aria-expanded={expandable ? open : undefined} disabled={!expandable} onClick={() => setOpen((v) => !v)}>
        <span className="tool__icon">
          <Icon name={icon} size={15} />
        </span>
        <span className="tool__summary truncate">{part.summary}</span>
        <span className="tool__state">
          {part.status === 'running' ? <span className="spinner" aria-label="Running" role="status" /> : null}
          {part.status === 'ok' ? <Icon name="check" size={15} label="Done" /> : null}
          {part.status === 'error' ? <Icon name="alert" size={15} label="Failed" /> : null}
        </span>
        {expandable ? <Icon name={open ? 'chevron-up' : 'chevron-down'} size={15} /> : null}
      </button>
      {open && part.detail ? <pre className="tool__detail">{part.detail}</pre> : null}
    </div>
  );
}

const COMPUTER_STATUS: Record<Part<'computer'>['status'], { tone: 'accent' | 'ok' | 'warn' | 'danger'; label: string }> = {
  running: { tone: 'accent', label: 'Working' },
  done: { tone: 'ok', label: 'Done' },
  blocked: { tone: 'warn', label: 'Paused' },
  error: { tone: 'danger', label: 'Failed' },
};

/** Computer task card: status, summary, thumbnails and a way into the live view. */
export function ComputerPart({ part }: { part: Part<'computer'> }) {
  const openComputer = useOpenComputer();
  const [lightbox, setLightbox] = useState<number | null>(null);
  const status = COMPUTER_STATUS[part.status];
  const images = part.frames.map((url, i) => ({ url, label: `Step ${i + 1} screenshot` }));
  return (
    <section className={cx('ctask', `ctask--${part.status}`)} role="group" aria-label={`Computer task: ${part.summary ?? status.label}`}>
      <header className="ctask__head">
        <span className="ctask__icon">
          <Icon name="monitor" size={18} />
        </span>
        <div className="ctask__text">
          <span className="xcard__kicker">Computer</span>
          <span className="ctask__summary">{part.summary ?? 'Working on the computer'}</span>
        </div>
        <Chip tone={status.tone}>
          {part.status === 'running' ? <span className="dot-live" aria-hidden="true" /> : null}
          {status.label}
        </Chip>
      </header>
      {images.length > 0 ? (
        <ul className="thumbs" aria-label="Screenshots from this task">
          {images.map((image, i) => (
            <li key={image.url + i}>
              <button type="button" className="thumb" onClick={() => setLightbox(i)} aria-label={`View ${image.label}`}>
                <img src={image.url} alt="" loading="lazy" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="ctask__foot">
        <Button size="sm" icon="monitor" onClick={() => openComputer(part.screenId)}>
          Open computer
        </Button>
      </div>
      {lightbox !== null ? <Lightbox images={images} index={lightbox} onClose={() => setLightbox(null)} onIndex={setLightbox} /> : null}
    </section>
  );
}

export function VoiceMemoPart({ part }: { part: Part<'voice_memo'> }) {
  return (
    <div className="voice">
      <audio controls preload="none" src={part.url} aria-label="Voice memo" />
      {part.transcript ? (
        <details className="voice__transcript">
          <summary>Transcript</summary>
          <p>{part.transcript}</p>
        </details>
      ) : null}
    </div>
  );
}

export function PartView({ part, message, own }: { part: MessagePart; message: Message; own: boolean }) {
  switch (part.type) {
    case 'text':
      return <TextPart part={part} own={own} />;
    case 'attachment':
      return <AttachmentPart part={part} />;
    case 'tool':
      return <ToolPart part={part} />;
    case 'computer':
      return <ComputerPart part={part} />;
    case 'approval':
      return <ApprovalCard approvalId={part.approvalId} />;
    case 'secure_form':
      return <SecureFormCard formId={part.formId} />;
    case 'takeover':
      return <TakeoverCard takeoverId={part.takeoverId} />;
    case 'draft':
      return <DraftCard draftId={part.draftId} />;
    case 'suggestion':
      return <SuggestionCard suggestionId={part.suggestionId} />;
    case 'call':
      return <CallCard callId={part.callId} messageId={message.id} />;
    case 'voice_memo':
      return <VoiceMemoPart part={part} />;
    default:
      return <span data-message={message.id} hidden />;
  }
}
