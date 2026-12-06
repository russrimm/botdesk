/* Web Push handlers, loaded into the generated service worker with importScripts. */
/* Payload (JSON): { title, body, botId?, kind?, url?, tag? } */

/* Only ever open pages of this app, whatever the payload says. */
function safeTarget(raw) {
  try {
    var parsed = new URL(raw, self.location.origin);
    return parsed.origin === self.location.origin ? parsed.href : '/';
  } catch (_e) {
    return '/';
  }
}

self.addEventListener('push', function (event) {
  var data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (_e) {
    data = { title: 'BotDesk', body: event.data ? event.data.text() : '' };
  }
  var url = data.url || (data.botId ? '/#/bots/' + encodeURIComponent(data.botId) : '/#/inbox');
  var options = {
    body: data.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-72.png',
    tag: data.tag || data.kind || undefined,
    renotify: Boolean(data.tag),
    data: { url: url },
  };
  event.waitUntil(self.registration.showNotification(data.title || 'BotDesk', options));
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var target = safeTarget((event.notification.data && event.notification.data.url) || '/');
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (windows) {
      for (var i = 0; i < windows.length; i++) {
        var client = windows[i];
        if ('focus' in client) {
          if ('navigate' in client) {
            return client.navigate(target).then(function (c) {
              return c ? c.focus() : undefined;
            });
          }
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});
