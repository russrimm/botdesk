import { useState } from 'react';
import { useApi, useResource } from '../../store/context';
import { disablePush, enablePush, hasPushSubscription, pushPermission } from '../../pwa/push';
import { Button, Chip } from '../../ui/controls';
import { useToast } from '../../ui/feedback';
import { Icon } from '../../ui/Icon';

/** Web Push opt-in with graceful fallbacks (unsupported browser, blocked permission, hub without VAPID keys). */
export function PushCard() {
  const api = useApi();
  const toast = useToast();
  const state = useResource<{ permission: ReturnType<typeof pushPermission>; subscribed: boolean }>('push-state', async () => ({
    permission: pushPermission(),
    subscribed: await hasPushSubscription(),
  }));
  const [busy, setBusy] = useState(false);
  const permission = state.data?.permission ?? 'default';
  const subscribed = state.data?.subscribed ?? false;

  const turnOn = async (): Promise<void> => {
    setBusy(true);
    const result = await enablePush(api);
    setBusy(false);
    if (result.ok) toast.show('Notifications are on for this device.', { tone: 'success' });
    else toast.show(result.message, { tone: result.reason === 'no_server_key' ? 'info' : 'error' });
    state.reload();
  };

  const turnOff = async (): Promise<void> => {
    setBusy(true);
    try {
      await disablePush();
      toast.show('Notifications are off for this device.', { tone: 'success' });
    } catch {
      toast.show('Couldn’t turn notifications off.', { tone: 'error' });
    } finally {
      setBusy(false);
      state.reload();
    }
  };

  return (
    <div className="card card__pad pushcard">
      <span className="list-item__icon">
        <Icon name="bell" size={20} />
      </span>
      <div className="list-item__main">
        <span className="list-item__title">Push notifications on this device</span>
        <span className="list-item__meta">
          {permission === 'unsupported'
            ? 'This browser can’t receive push notifications. Installing BotDesk as an app often fixes that.'
            : permission === 'denied'
              ? 'Notifications are blocked for this site. Allow them in your browser’s site settings to turn this on.'
              : subscribed
                ? 'You’ll get a notification when a Bot finishes, needs approval, or needs you at the computer.'
                : 'Get a notification when a Bot needs you, even when BotDesk is closed.'}
        </span>
      </div>
      {permission === 'unsupported' ? (
        <Chip>Unavailable</Chip>
      ) : subscribed ? (
        <Button size="sm" busy={busy} onClick={() => void turnOff()}>
          Turn off
        </Button>
      ) : (
        <Button size="sm" variant="primary" busy={busy} disabled={permission === 'denied'} onClick={() => void turnOn()}>
          Turn on
        </Button>
      )}
    </div>
  );
}
