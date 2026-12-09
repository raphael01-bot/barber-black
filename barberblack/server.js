const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const path = require('path');
const webpush = require('web-push');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" }
});

app.use(express.json());

const PORT = process.env.PORT || 3000;

const JSONBIN_BIN_ID = process.env.JSONBIN_BIN_ID || "6af74e00ffd5d16053bf473b";
const JSONBIN_API_KEY = process.env.JSONBIN_API_KEY || "$2a$10$17Ob.9aN2Q6NU4oIEVWZm.aoAUi5qHZMco1EUEhizSZULxyLoPE0K";
let detectedSiteUrl = process.env.SITE_URL || "https://black-lion-barber.onrender.com";

const CHANCES_RESET_MS = 4 * 60 * 60 * 1000;

let bookings = {};
let customCatalog = null;
let pausedDays = [];
let bankInfo = null;
let customTimeSlots = null;
let dailyTimeSlots = {};
let phoneAttempts = {};
let vapidKeys = null;
let whatsappConfig = {
  provider: process.env.WA_PROVIDER || "ultramsg",
  instanceId: process.env.ULTRAMSG_INSTANCE_ID || "",
  token: process.env.ULTRAMSG_TOKEN || "",
  webhookUrl: process.env.WA_WEBHOOK_URL || ""
};
let isLoaded = false;

app.use((req, res, next) => {
  const host = req.get('host');
  if (host && !host.includes('localhost') && !host.includes('127.0.0.1')) {
    const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
    detectedSiteUrl = `${proto}://${host}`;
  }
  next();
});

function ensureVapidConfigured() {
  if (!vapidKeys || !vapidKeys.publicKey || !vapidKeys.privateKey) {
    vapidKeys = webpush.generateVAPIDKeys();
  }
  webpush.setVapidDetails(
    'mailto:contacto@theblacklionbarbershop.com',
    vapidKeys.publicKey,
    vapidKeys.privateKey
  );
}

async function sendWebPushNotification(subscription, payloadObj) {
  if (!subscription || !subscription.endpoint) return false;
  try {
    ensureVapidConfigured();
    await webpush.sendNotification(subscription, JSON.stringify(payloadObj));
    return true;
  } catch (err) {
    console.error('Error enviando Web Push:', err.statusCode || err.message);
    return false;
  }
}

function formatMexicoPhoneForWhatsApp(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return '521' + digits;
  if (digits.length === 12 && digits.startsWith('52') && !digits.startsWith('521')) {
    return '521' + digits.slice(2);
  }
  return digits;
}

function normalizeUltraMsgInstanceId(rawId) {
  const clean = String(rawId || '').trim().replace(/^#/, '');
  if (!clean) return '';
  if (/^\d+$/.test(clean)) return 'instance' + clean;
  return clean;
}

function httpGenericRequest(urlStr, method, headers = {}, bodyStr = null) {
  return new Promise((resolve, reject) => {
    try {
      const parsed = new URL(urlStr);
      const client = parsed.protocol === 'https:' ? https : http;
      const finalHeaders = { ...headers };
      if (bodyStr) {
        finalHeaders['Content-Length'] = Buffer.byteLength(bodyStr);
      }
      const req = client.request({
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: method,
        headers: finalHeaders
      }, (res) => {
        let raw = '';
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => {
          resolve({ statusCode: res.statusCode, body: raw });
        });
      });
      req.on('error', reject);
      if (bodyStr) req.write(bodyStr);
      req.end();
    } catch (err) {
      reject(err);
    }
  });
}

async function sendAutomaticWhatsAppMessage(clientPhone, messageText, customCfg = null) {
  const cfg = customCfg || whatsappConfig;
  const formattedPhone = formatMexicoPhoneForWhatsApp(clientPhone);
  if (!formattedPhone || !cfg) {
    return { ok: false, error: 'Telefono o configuracion de WhatsApp incompleta.' };
  }

  try {
    if (cfg.provider === 'custom' && cfg.webhookUrl) {
      const res = await httpGenericRequest(
        cfg.webhookUrl,
        'POST',
        { 'Content-Type': 'application/json' },
        JSON.stringify({ phone: formattedPhone, message: messageText })
      );
      return { ok: res.statusCode >= 200 && res.statusCode < 300, error: res.body };
    }

    if (cfg.provider === 'callmebot' && cfg.token) {
      const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(formattedPhone)}&text=${encodeURIComponent(messageText)}&apikey=${encodeURIComponent(cfg.token)}`;
      const res = await httpGenericRequest(url, 'GET');
      return { ok: res.statusCode >= 200 && res.statusCode < 300, error: res.body };
    }

    const cleanInstanceId = normalizeUltraMsgInstanceId(cfg.instanceId);
    const cleanToken = String(cfg.token || '').trim();

    if (cleanInstanceId && cleanToken) {
      const url = `https://api.ultramsg.com/${encodeURIComponent(cleanInstanceId)}/messages/chat`;
      const payload = `token=${encodeURIComponent(cleanToken)}&to=${encodeURIComponent(formattedPhone)}&body=${encodeURIComponent(messageText)}`;
      const res = await httpGenericRequest(
        url,
        'POST',
        { 'Content-Type': 'application/x-www-form-urlencoded' },
        payload
      );
      let parsed = {};
      try { parsed = JSON.parse(res.body); } catch (e) {}
      const sent = res.statusCode >= 200 && res.statusCode < 300 && (parsed.sent === 'true' || parsed.sent === true || parsed.id) && !parsed.error;
      return { ok: sent, error: parsed.error || parsed.message || res.body };
    }

    return { ok: false, error: 'Falta configurar Instance ID y Token en Panel Admin.' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function cleanupExpiredPhoneAttempts() {
  const now = Date.now();
  let changed = false;

  for (const phone of Object.keys(phoneAttempts)) {
    const entry = phoneAttempts[phone];
    if (typeof entry === 'number') {
      phoneAttempts[phone] = { count: entry, firstAttemptAt: now };
      changed = true;
    } else if (entry && typeof entry === 'object') {
      if (now - (entry.firstAttemptAt || 0) >= CHANCES_RESET_MS) {
        delete phoneAttempts[phone];
        changed = true;
      }
    }
  }
  return changed;
}

function parseMexicoDateTimeMs(dateRaw, timeSlot) {
  try {
    const [year, month, day] = String(dateRaw).split('-').map(Number);
    const [timePart, modifier] = String(timeSlot).split(' ');
    let [hours, minutes] = timePart.split(':').map(Number);

    if (modifier === 'PM' && hours !== 12) hours += 12;
    if (modifier === 'AM' && hours === 12) hours = 0;

    return Date.UTC(year, month - 1, day, hours + 6, minutes || 0, 0);
  } catch (e) {
    return Date.now() + 86400000;
  }
}

async function sweepUnconfirmedExpiredBookings() {
  if (!isLoaded) return;
  const nowMs = Date.now();
  let changed = cleanupExpiredPhoneAttempts();

  for (const dateRaw of Object.keys(bookings)) {
    if (!Array.isArray(bookings[dateRaw])) continue;
    const validItems = [];

    for (const item of bookings[dateRaw]) {
      const slot = typeof item === 'string' ? item : item.slot;
      const confirmed = typeof item === 'object' ? !!item.confirmed : false;
      const createdAt = (typeof item === 'object' && item.createdAt) ? item.createdAt : 0;
      const isLastMinute = typeof item === 'object' ? !!item.isLastMinute : false;
      const isContinuation = typeof item === 'object' ? !!item.isContinuation : false;
      const apptMs = parseMexicoDateTimeMs(dateRaw, slot);
      const oneHourBeforeMs = apptMs - 60 * 60 * 1000;

      if (
        typeof item === 'object' &&
        !isContinuation &&
        !confirmed &&
        !isLastMinute &&
        !item.pushSent &&
        item.pushSubscription &&
        nowMs >= oneHourBeforeMs &&
        nowMs < apptMs
      ) {
        item.pushSent = true;
        changed = true;
        sendWebPushNotification(item.pushSubscription, {
          title: '🦁 ¡Confirma tu cita! - The Black Lion',
          body: `Tu cita es en 1 hora (${slot}). Tienes 15 minutos para confirmar asistencia o el lugar se liberará.`,
          url: '/'
        }).then(ok => {
          if (ok) console.log(`Notificacion Push enviada a ${item.clientName} (${dateRaw} ${slot})`);
        });
      }

      if (
        typeof item === 'object' &&
        !isContinuation &&
        !confirmed &&
        !item.whatsappReminderSent &&
        item.clientPhone &&
        nowMs >= oneHourBeforeMs &&
        nowMs < apptMs
      ) {
        item.whatsappReminderSent = true;
        changed = true;

        const waReminderText = isLastMinute
          ? `🦁 *CITA PRÓXIMA - THE BLACK LION BARBER SHOP* 🦁\n\n` +
            `Hola *${item.clientName || 'Cliente'}*, apartaste tu cita de hoy a las *${slot}* (menos de 1 hora).\n\n` +
            `⚡ *Importante:* Sé puntual y entra ahora al sitio para presionar *"Confirmar Asistencia"* en menos de *10 minutos* o el lugar se liberará:\n` +
            `👉 ${detectedSiteUrl}\n\n` +
            `¡Te esperamos en The Black Lion! 💈`
          : `🦁 *RECORDATORIO DE CITA - THE BLACK LION BARBER SHOP* 🦁\n\n` +
            `Hola *${item.clientName || 'Cliente'}*, tu cita de hoy es en *1 hora* (*${slot}*).\n\n` +
            `⚠️ *Importante:* Ingresa ahora al sitio y presiona *"Confirmar Asistencia"* antes de que pasen 15 minutos o el lugar se liberará automáticamente:\n` +
            `👉 ${detectedSiteUrl}\n\n` +
            `¡Te esperamos en The Black Lion! 💈`;

        sendAutomaticWhatsAppMessage(item.clientPhone, waReminderText).then(res => {
          if (res.ok) {
            console.log(`WhatsApp automatico enviado a ${item.clientName} (${item.clientPhone})`);
          } else {
            console.warn(`No se pudo enviar WhatsApp automatico a ${item.clientPhone}:`, res.error);
          }
        });
      }

      const deadlineMs = isLastMinute
        ? Math.min(apptMs, createdAt + 10 * 60 * 1000)
        : apptMs - 45 * 60 * 1000;

      if (!confirmed && nowMs >= deadlineMs && nowMs < apptMs + 2 * 60 * 60 * 1000) {
        changed = true;
        io.emit('bookingCancelled', { dateRaw, timeSlot: slot, reason: 'timeout' });
        console.log(`Cita liberada automaticamente por falta de confirmacion: ${dateRaw} ${slot}`);
      } else {
        validItems.push(item);
      }
    }
    bookings[dateRaw] = validItems;
  }

  if (changed) {
    await saveToCloud();
  }
}

setInterval(sweepUnconfirmedExpiredBookings, 15000);

function jsonBinRequest(method, endpointPath, bodyData = null) {
  return new Promise((resolve, reject) => {
    const payload = bodyData ? JSON.stringify(bodyData) : null;
    const headers = {
      'X-Master-Key': JSONBIN_API_KEY
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = https.request({
      hostname: 'api.jsonbin.io',
      path: endpointPath,
      method: method,
      headers: headers
    }, (res) => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(raw));
        } catch (e) {
          reject(new Error('Respuesta invalida de JSONBin'));
        }
      });
    });

    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function loadFromCloud() {
  try {
    const data = await jsonBinRequest('GET', `/v3/b/${JSONBIN_BIN_ID}/latest`);
    if (data && data.record) {
      bookings = data.record.bookings || {};
      customCatalog = data.record.catalog || null;
      pausedDays = Array.isArray(data.record.pausedDays) ? data.record.pausedDays : [];
      bankInfo = data.record.bankInfo || null;
      customTimeSlots = Array.isArray(data.record.timeSlots) ? data.record.timeSlots : null;
      dailyTimeSlots = (data.record.dailyTimeSlots && typeof data.record.dailyTimeSlots === 'object') ? data.record.dailyTimeSlots : {};
      phoneAttempts = data.record.phoneAttempts || {};
      vapidKeys = data.record.vapidKeys || null;
      if (data.record.whatsappConfig && typeof data.record.whatsappConfig === 'object') {
        whatsappConfig = { ...whatsappConfig, ...data.record.whatsappConfig };
      }
      cleanupExpiredPhoneAttempts();
      console.log("Datos cargados desde JSONBin correctamente:", Object.keys(bookings).length, "dias con citas");
    } else {
      console.warn("Respuesta inesperada de JSONBin al cargar:", JSON.stringify(data));
    }
  } catch (err) {
    console.error("Error al cargar de JSONBin:", err.message);
  } finally {
    const hadVapid = !!(vapidKeys && vapidKeys.publicKey);
    ensureVapidConfigured();
    isLoaded = true;
    if (!hadVapid) {
      saveToCloud().catch(() => {});
    }
  }
}

async function saveToCloud() {
  try {
    const res = await jsonBinRequest('PUT', `/v3/b/${JSONBIN_BIN_ID}`, {
      bookings: bookings,
      catalog: customCatalog,
      pausedDays: pausedDays,
      bankInfo: bankInfo,
      timeSlots: customTimeSlots,
      dailyTimeSlots: dailyTimeSlots,
      phoneAttempts: phoneAttempts,
      vapidKeys: vapidKeys,
      whatsappConfig: whatsappConfig
    });
    if (res && res.record) {
      console.log("Cambios respaldados en JSONBin con exito");
    } else {
      console.error("JSONBin no confirmo el guardado:", JSON.stringify(res));
    }
  } catch (err) {
    console.error("Error al guardar en JSONBin:", err.message);
  }
}

app.get('/ping', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  await sweepUnconfirmedExpiredBookings();
  res.status(200).send('OK');
});

app.get('/manifest.json', (req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json');
  res.sendFile(path.join(__dirname, 'manifest.json'));
});

app.get('/sw.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'sw.js'));
});

app.use(express.static(__dirname));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/api/state', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  await sweepUnconfirmedExpiredBookings();
  res.json({
    bookings,
    catalog: customCatalog,
    pausedDays,
    bankInfo,
    timeSlots: customTimeSlots,
    dailyTimeSlots
  });
});

app.get('/api/admin/state', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  res.json({
    whatsappConfig: {
      provider: whatsappConfig.provider || 'ultramsg',
      instanceId: whatsappConfig.instanceId || '',
      token: whatsappConfig.token || '',
      webhookUrl: whatsappConfig.webhookUrl || ''
    }
  });
});

app.get('/api/vapid-public-key', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  ensureVapidConfigured();
  res.json({ publicKey: vapidKeys.publicKey });
});

app.post('/api/admin/test-whatsapp', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  const { whatsappConfig: tempCfg, testPhone } = req.body || {};
  if (tempCfg && typeof tempCfg === 'object') {
    whatsappConfig = {
      ...whatsappConfig,
      ...tempCfg,
      instanceId: normalizeUltraMsgInstanceId(tempCfg.instanceId)
    };
    await saveToCloud();
  }
  const targetPhone = String(testPhone || '').replace(/\D/g, '');
  if (targetPhone.length < 10) {
    return res.status(400).json({ success: false, error: 'Escribe un número de WhatsApp de 10 dígitos para recibir la prueba (distinto al celular vinculado).' });
  }
  const result = await sendAutomaticWhatsAppMessage(
    targetPhone,
    "🦁 *Prueba exitosa* - El sistema de recordatorios automáticos por WhatsApp de *The Black Lion Barber Shop* está conectado correctamente.",
    whatsappConfig
  );
  if (result.ok) {
    return res.json({ success: true });
  }
  return res.status(400).json({ success: false, error: result.error });
});

app.post('/api/push-subscribe', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  const { dateRaw, timeSlot, clientPhone, subscription } = req.body || {};
  if (!subscription || !subscription.endpoint) {
    return res.status(400).json({ error: 'Suscripcion push invalida' });
  }

  let updated = false;
  if (dateRaw && timeSlot && Array.isArray(bookings[dateRaw])) {
    const found = bookings[dateRaw].find(item => typeof item === 'object' && item.slot === timeSlot && !item.isContinuation);
    if (found) {
      found.pushSubscription = subscription;
      updated = true;
    }
  } else if (clientPhone) {
    const cleanPhone = String(clientPhone).replace(/\D/g, '');
    for (const d of Object.keys(bookings)) {
      if (!Array.isArray(bookings[d])) continue;
      for (const item of bookings[d]) {
        if (typeof item === 'object' && !item.isContinuation && item.clientPhone === cleanPhone) {
          item.pushSubscription = subscription;
          updated = true;
        }
      }
    }
  }

  if (updated) {
    await saveToCloud();
  }
  return res.json({ success: true });
});

app.post('/api/book', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  await sweepUnconfirmedExpiredBookings();

  const { dateRaw, timeSlot, secondarySlot, clientName, clientPhone, servicesList, paymentMethod, pushSubscription, groupBookings } = req.body || {};

  if (!dateRaw || !timeSlot) {
    return res.status(400).json({ error: 'Datos de cita incompletos.' });
  }

  const nameWords = String(clientName || '').trim().split(/\s+/).filter(w => w.length >= 2);
  if (nameWords.length < 2) {
    return res.status(400).json({ error: 'Por favor ingresa tu Nombre y Apellido completos para agendar.' });
  }

  const cleanPhone = String(clientPhone || '').replace(/\D/g, '');
  const now = Date.now();
  const phoneRecord = cleanPhone ? phoneAttempts[cleanPhone] : null;
  const currentCount = phoneRecord ? (typeof phoneRecord === 'number' ? phoneRecord : (phoneRecord.count || 0)) : 0;

  if (cleanPhone && currentCount >= 2) {
    const firstAt = (phoneRecord && typeof phoneRecord === 'object' && phoneRecord.firstAttemptAt) ? phoneRecord.firstAttemptAt : now;
    const remMs = Math.max(0, CHANCES_RESET_MS - (now - firstAt));
    const remHours = Math.ceil(remMs / (60 * 60 * 1000));
    return res.status(403).json({
      error: `Has agotado tus 2 oportunidades para agendar cita. Se restableceran automaticamente en aproximadamente ${remHours} hora(s).`
    });
  }

  if (pausedDays.includes(dateRaw)) {
    return res.status(409).json({ error: 'Este dia se encuentra cerrado por la barberia.' });
  }

  const apptMs = parseMexicoDateTimeMs(dateRaw, timeSlot);
  if (now >= apptMs) {
    return res.status(409).json({ error: 'Este horario ya paso y se cerro automaticamente.' });
  }

  const isLastMinute = (apptMs - now) < 60 * 60 * 1000;

  if (!bookings[dateRaw]) {
    bookings[dateRaw] = [];
  }

  const extras = Array.isArray(groupBookings) ? groupBookings : [];
  const requestedSlots = new Set();

  const validateAndRegisterSlot = (slotName, labelWho) => {
    if (!slotName) return null;
    if (requestedSlots.has(slotName)) {
      return `El horario ${slotName} está duplicado dentro de tu grupo (${labelWho}). Elige horarios distintos para cada persona.`;
    }
    const slotMs = parseMexicoDateTimeMs(dateRaw, slotName);
    if (now >= slotMs) {
      return `El horario ${slotName} (${labelWho}) ya pasó y no está disponible.`;
    }
    const taken = bookings[dateRaw].some(item => (typeof item === 'string' ? item : item.slot) === slotName);
    if (taken) {
      return `El horario ${slotName} (${labelWho}) acaba de ser ocupado por otro cliente. Por favor elige otra hora.`;
    }
    requestedSlots.add(slotName);
    return null;
  };

  let validationErr = validateAndRegisterSlot(timeSlot, 'Tu cita');
  if (!validationErr && secondarySlot) {
    validationErr = validateAndRegisterSlot(secondarySlot, '2da hora de tu paquete');
  }
  for (let i = 0; i < extras.length && !validationErr; i++) {
    const g = extras[i] || {};
    const who = g.guestName ? g.guestName : `Acompañante ${i + 1}`;
    validationErr = validateAndRegisterSlot(g.timeSlot, who);
    if (!validationErr && g.secondarySlot) {
      validationErr = validateAndRegisterSlot(g.secondarySlot, `2da hora de ${who}`);
    }
  }

  if (validationErr) {
    return res.status(409).json({ error: validationErr });
  }

  const extraSlotsFlat = [];
  extras.forEach(g => {
    if (g && g.timeSlot) extraSlotsFlat.push(g.timeSlot);
    if (g && g.secondarySlot) extraSlotsFlat.push(g.secondarySlot);
  });

  bookings[dateRaw].push({
    slot: timeSlot,
    secondarySlot: secondarySlot || null,
    groupSlots: extraSlotsFlat,
    clientName: String(clientName).trim(),
    clientPhone: cleanPhone,
    servicesList: servicesList || 'Servicios reservados',
    paymentMethod: paymentMethod || 'Efectivo',
    confirmed: false,
    isLastMinute: isLastMinute,
    pushSubscription: pushSubscription || null,
    pushSent: false,
    whatsappReminderSent: false,
    createdAt: now
  });

  if (secondarySlot) {
    bookings[dateRaw].push({
      slot: secondarySlot,
      parentSlot: timeSlot,
      isContinuation: true,
      clientName: String(clientName).trim(),
      clientPhone: cleanPhone,
      servicesList: `${servicesList || 'Paquete'} (2da hora)`,
      paymentMethod: paymentMethod || 'Efectivo',
      confirmed: false,
      isLastMinute: isLastMinute,
      createdAt: now
    });
  }

  extras.forEach((g, idx) => {
    if (!g || !g.timeSlot) return;
    const guestLabel = (g.guestName && String(g.guestName).trim())
      ? `${String(g.guestName).trim()} (Invitado de ${String(clientName).trim()})`
      : `Acompañante ${idx + 1} de ${String(clientName).trim()}`;
    const guestService = g.serviceName || 'Servicio de acompañante';

    bookings[dateRaw].push({
      slot: g.timeSlot,
      parentSlot: timeSlot,
      isContinuation: true,
      clientName: guestLabel,
      clientPhone: cleanPhone,
      servicesList: guestService,
      paymentMethod: paymentMethod || 'Efectivo',
      confirmed: false,
      isLastMinute: isLastMinute,
      createdAt: now
    });

    if (g.secondarySlot) {
      bookings[dateRaw].push({
        slot: g.secondarySlot,
        parentSlot: timeSlot,
        isContinuation: true,
        clientName: guestLabel,
        clientPhone: cleanPhone,
        servicesList: `${guestService} (2da hora)`,
        paymentMethod: paymentMethod || 'Efectivo',
        confirmed: false,
        isLastMinute: isLastMinute,
        createdAt: now
      });
    }
  });

  if (cleanPhone) {
    const existingFirstAt = (phoneRecord && typeof phoneRecord === 'object' && phoneRecord.firstAttemptAt) ? phoneRecord.firstAttemptAt : now;
    phoneAttempts[cleanPhone] = {
      count: currentCount + 1,
      firstAttemptAt: existingFirstAt
    };
  }

  requestedSlots.forEach(s => {
    io.emit('bookingUpdated', { dateRaw, timeSlot: s, confirmed: false });
  });
  await sweepUnconfirmedExpiredBookings();
  await saveToCloud();

  return res.json({ success: true, bookings });
});

app.post('/api/confirm-attendance', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  const { dateRaw, timeSlot } = req.body || {};
  if (dateRaw && timeSlot && Array.isArray(bookings[dateRaw])) {
    const found = bookings[dateRaw].find(item => (typeof item === 'string' ? item : item.slot) === timeSlot);
    if (found && typeof found === 'object') {
      found.confirmed = true;
      io.emit('bookingUpdated', { dateRaw, timeSlot, confirmed: true });

      const linkedSlots = new Set();
      if (found.secondarySlot) linkedSlots.add(found.secondarySlot);
      if (Array.isArray(found.groupSlots)) found.groupSlots.forEach(gs => linkedSlots.add(gs));

      bookings[dateRaw].forEach(item => {
        if (typeof item === 'object' && (linkedSlots.has(item.slot) || item.parentSlot === timeSlot)) {
          item.confirmed = true;
          io.emit('bookingUpdated', { dateRaw, timeSlot: item.slot, confirmed: true });
        }
      });
      await saveToCloud();
    }
  }
  return res.json({ success: true });
});

app.post('/api/cancel', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  const { dateRaw, timeSlot, reason } = req.body || {};
  if (dateRaw && timeSlot && Array.isArray(bookings[dateRaw])) {
    const targetObj = bookings[dateRaw].find(item => typeof item === 'object' && item.slot === timeSlot);
    const rootSlot = (targetObj && targetObj.parentSlot) ? targetObj.parentSlot : timeSlot;
    const rootObj = bookings[dateRaw].find(item => typeof item === 'object' && item.slot === rootSlot);

    const slotsToRemove = new Set([timeSlot, rootSlot]);
    if (targetObj && targetObj.secondarySlot) slotsToRemove.add(targetObj.secondarySlot);
    if (rootObj && rootObj.secondarySlot) slotsToRemove.add(rootObj.secondarySlot);
    if (rootObj && Array.isArray(rootObj.groupSlots)) {
      rootObj.groupSlots.forEach(gs => slotsToRemove.add(gs));
    }
    bookings[dateRaw].forEach(item => {
      if (typeof item === 'object' && item.parentSlot === rootSlot) {
        slotsToRemove.add(item.slot);
      }
    });

    bookings[dateRaw] = bookings[dateRaw].filter(item => {
      const s = typeof item === 'string' ? item : item.slot;
      return !slotsToRemove.has(s);
    });

    slotsToRemove.forEach(s => {
      io.emit('bookingCancelled', { dateRaw, timeSlot: s, reason });
    });
    await saveToCloud();
  }
  return res.json({ success: true, bookings });
});

app.post('/api/admin/save', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  const { catalog, pausedDays: newPaused, bankInfo: newBank, timeSlots: newTimeSlots, dailyTimeSlots: newDailySlots, whatsappConfig: newWaConfig } = req.body || {};

  if (catalog && Array.isArray(catalog.services) && Array.isArray(catalog.packages)) {
    customCatalog = catalog;
    io.emit('catalogUpdated', customCatalog);
  }
  if (Array.isArray(newPaused)) {
    pausedDays = newPaused;
    io.emit('pausedDaysUpdated', pausedDays);
  }
  if (newBank && typeof newBank === 'object') {
    bankInfo = newBank;
    io.emit('bankInfoUpdated', bankInfo);
  }
  if (Array.isArray(newTimeSlots) && newTimeSlots.length > 0) {
    customTimeSlots = newTimeSlots;
    io.emit('timeSlotsUpdated', customTimeSlots);
  }
  if (newDailySlots && typeof newDailySlots === 'object') {
    dailyTimeSlots = newDailySlots;
    io.emit('dailyTimeSlotsUpdated', dailyTimeSlots);
  }
  if (newWaConfig && typeof newWaConfig === 'object') {
    whatsappConfig = {
      ...whatsappConfig,
      ...newWaConfig,
      instanceId: normalizeUltraMsgInstanceId(newWaConfig.instanceId)
    };
  }

  await saveToCloud();
  return res.json({ success: true });
});

io.on('connection', async (socket) => {
  if (!isLoaded) {
    await loadFromCloud();
  }

  socket.emit('initBookings', bookings);
  socket.emit('pausedDaysUpdated', pausedDays);
  if (customCatalog) {
    socket.emit('catalogUpdated', customCatalog);
  }
  if (bankInfo) {
    socket.emit('bankInfoUpdated', bankInfo);
  }
  if (customTimeSlots) {
    socket.emit('timeSlotsUpdated', customTimeSlots);
  }
  if (dailyTimeSlots) {
    socket.emit('dailyTimeSlotsUpdated', dailyTimeSlots);
  }

  socket.on('newBooking', async (data) => {
    const { dateRaw, timeSlot } = data;
    if (dateRaw && timeSlot && !pausedDays.includes(dateRaw)) {
      if (!bookings[dateRaw]) {
        bookings[dateRaw] = [];
      }
      const exists = bookings[dateRaw].some(item => (typeof item === 'string' ? item : item.slot) === timeSlot);
      if (!exists) {
        bookings[dateRaw].push({ slot: timeSlot, confirmed: false, createdAt: Date.now() });
        io.emit('bookingUpdated', { dateRaw, timeSlot, confirmed: false });
        await saveToCloud();
      }
    }
  });

  socket.on('cancelBooking', async (data) => {
    const { dateRaw, timeSlot } = data;
    if (dateRaw && timeSlot && bookings[dateRaw]) {
      bookings[dateRaw] = bookings[dateRaw].filter(item => (typeof item === 'string' ? item : item.slot) !== timeSlot);
      io.emit('bookingCancelled', { dateRaw, timeSlot });
      await saveToCloud();
    }
  });

  socket.on('updateCatalog', async (catalog) => {
    if (catalog && Array.isArray(catalog.services) && Array.isArray(catalog.packages)) {
      customCatalog = catalog;
      io.emit('catalogUpdated', customCatalog);
      await saveToCloud();
    }
  });

  socket.on('updatePausedDays', async (newPausedDays) => {
    if (Array.isArray(newPausedDays)) {
      pausedDays = newPausedDays;
      io.emit('pausedDaysUpdated', pausedDays);
      await saveToCloud();
    }
  });

  socket.on('updateBankInfo', async (newBankInfo) => {
    if (newBankInfo && typeof newBankInfo === 'object') {
      bankInfo = newBankInfo;
      io.emit('bankInfoUpdated', bankInfo);
      await saveToCloud();
    }
  });
});

loadFromCloud().then(() => {
  server.listen(PORT, () => {
    console.log(`Servidor activo en el puerto ${PORT}`);
  });
});