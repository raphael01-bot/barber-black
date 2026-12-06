// Service Worker oficial para notificaciones en Android e iOS (PWA)
self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Escucha mensajes desde la página web para mostrar notificaciones nativas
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

// Escucha eventos Web Push si en el futuro se envían desde servidor
self.addEventListener('push', (event) => {
  let data = {
    title: '🦁 ¡Confirma tu cita! - The Black Lion',
    body: 'Tu cita es en 1 hora. Tienes 15 minutos para confirmar asistencia.'
  };
  try {
    if (event.data) data = event.data.json();
  } catch (e) {}

  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: 'https://cdn-icons-png.flaticon.com/512/1057/1057370.png',
      requireInteraction: true,
      vibrate: [300, 150, 300]
    })
  );
});

// Al tocar la notificación abre o enfoca la ventana de la barbería
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow('/');
    })
  );
});