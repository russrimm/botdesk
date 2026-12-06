import type { Bot, BotStatus, Group } from '@botdesk/shared';
import { initials, readableOn } from '../lib/describe';
import { cx } from '../lib/cx';
import { Icon } from './Icon';

export const STATUS_LABEL: Record<BotStatus, string> = {
  idle: 'Idle',
  thinking: 'Thinking',
  working: 'Working',
  waiting: 'Waiting for you',
};

interface BotAvatarProps {
  bot: Pick<Bot, 'name' | 'avatar'> & Partial<Pick<Bot, 'status'>>;
  size?: number;
  /** Show the live status dot. */
  status?: boolean;
  className?: string;
}

/** Bot avatar: shape + color come from the Bot, initials are chosen for contrast. */
export function BotAvatar({ bot, size = 40, status = false, className }: BotAvatarProps) {
  const { shape, color, imageUrl } = bot.avatar;
  const label = status && bot.status ? `${bot.name}, ${STATUS_LABEL[bot.status]}` : bot.name;
  return (
    <span
      className={cx('avatar', className)}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.4) }}
      role="img"
      aria-label={label}
    >
      <span
        className="avatar__shape"
        data-shape={shape}
        style={{ background: color, color: readableOn(color) }}
      >
        {imageUrl ? <img src={imageUrl} alt="" draggable={false} /> : initials(bot.name)}
      </span>
      {status && bot.status ? <span className="avatar__status" data-status={bot.status} /> : null}
    </span>
  );
}

export function GroupAvatar({ group, size = 40 }: { group: Pick<Group, 'name'>; size?: number }) {
  return (
    <span className="avatar" style={{ width: size, height: size }} role="img" aria-label={`${group.name}, group`}>
      <span className="avatar__shape avatar__shape--group" data-shape="square">
        <Icon name="users" size={Math.round(size * 0.48)} />
      </span>
    </span>
  );
}

export function UserAvatar({ name, size = 32 }: { name: string; size?: number }) {
  return (
    <span className="avatar" style={{ width: size, height: size, fontSize: Math.round(size * 0.4) }} role="img" aria-label={name}>
      <span className="avatar__shape avatar__shape--user" data-shape="circle">
        {initials(name)}
      </span>
    </span>
  );
}
