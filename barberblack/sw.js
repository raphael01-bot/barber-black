javascript
// Service Worker oficial para notificaciones Web Push en segundo plano (Android e iOS PWA)
self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Escucha mensajes directos cuando la pestaña está abierta
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SHOW_APPT_NOTIFICATION') {
    const { title, body, tag } = event.data;
    event.waitUntil(
      self.registration.showNotification(title, {
        body: body,
        icon: 'https://cdn-icons-png.flaticon.com/512/1057/1057370.png',
        badge: 'https://cdn-icons-png.flaticon.com/512/1057/1057370.png',
        tag: tag || 'blacklion-cita',
        requireInteraction: true,
        vibrate: [300, 150, 300, 150, 400]
      })
    );
  }
});

// Escucha eventos Web Push enviados desde el servidor aunque el navegador esté cerrado
self.addEventListener('push', (event) => {
  let data = {
    title: '🦁 ¡Confirma tu cita! - The Black Lion',
    body: 'Tu cita es en 1 hora. Tienes 15 minutos para confirmar asistencia.',
    url: '/'
  };
  try {
    if (event.data) {
      const parsed = event.data.json();
      data = { ...data, ...parsed };
    }
  } catch (e) {
    if (event.data) data.body = event.data.text();
  }

  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: 'https://cdn-icons-png.flaticon.com/512/1057/1057370.png',
      badge: 'https://cdn-icons-png.flaticon.com/512/1057/1057370.png',
      tag: 'blacklion-push-1h',
      requireInteraction: true,
      vibrate: [300, 150, 300, 150, 400],
      data: { url: data.url || '/' }
    })
  );
});

// Al tocar la notificación abre o enfoca la ventana de la barbería
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
