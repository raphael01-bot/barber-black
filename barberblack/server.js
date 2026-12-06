const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" }
});

app.use(express.json());

const PORT = process.env.PORT || 3000;

// ✅ CREDENCIALES DE JSONBIN.IO CONFIGURADAS
const JSONBIN_BIN_ID = process.env.JSONBIN_BIN_ID || "6af74e00ffd5d16053bf473b";
const JSONBIN_API_KEY = process.env.JSONBIN_API_KEY || "$2a$10$17Ob.9aN2Q6NU4oIEVWZm.aoAUi5qHZMco1EUEhizSZULxyLoPE0K";

const CHANCES_RESET_MS = 4 * 60 * 60 * 1000; // 4 horas en milisegundos

let bookings = {};
let customCatalog = null;
let pausedDays = [];
let bankInfo = null;
let customTimeSlots = null;
let dailyTimeSlots = {}; // Horarios personalizados por fecha específica { "YYYY-MM-DD": ["12:00 PM", ...] }
let phoneAttempts = {}; // Controla máximo 2 chances por número de teléfono cada 4 horas
let isLoaded = false;

// Limpia registros de intentos por teléfono que ya cumplieron 4 horas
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

// Helper para convertir fecha YYYY-MM-DD y hora "01:00 PM" a timestamp en zona horaria CDMX (UTC-6)
function parseMexicoDateTimeMs(dateRaw, timeSlot) {
  try {
    const [year, month, day] = String(dateRaw).split('-').map(Number);
    const [timePart, modifier] = String(timeSlot).split(' ');
    let [hours, minutes] = timePart.split(':').map(Number);

    if (modifier === 'PM' && hours !== 12) hours += 12;
    if (modifier === 'AM' && hours === 12) hours = 0;

    // CDMX es UTC-6 todo el año
    return Date.UTC(year, month - 1, day, hours + 6, minutes || 0, 0);
  } catch (e) {
    return Date.now() + 86400000;
  }
}

// Limpia automáticamente citas no confirmadas después de pasar su ventana de confirmación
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
      const apptMs = parseMexicoDateTimeMs(dateRaw, slot);

      const deadlineMs = isLastMinute
        ? Math.min(apptMs, createdAt + 10 * 60 * 1000) // 10 min para reservas de última hora
        : apptMs - 45 * 60 * 1000; // 1h antes + 15 min de tolerancia = 45 min antes

      if (!confirmed && nowMs >= deadlineMs && nowMs < apptMs + 2 * 60 * 60 * 1000) {
        changed = true;
        io.emit('bookingCancelled', { dateRaw, timeSlot: slot, reason: 'timeout' });
        console.log(`⏰ Cita liberada automáticamente por falta de confirmación: ${dateRaw} ${slot}`);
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

setInterval(sweepUnconfirmedExpiredBookings, 30000);

// Helper HTTPS compatible con cualquier versión de Node.js en Render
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
          reject(new Error('Respuesta inválida de JSONBin'));
        }
      });
    });

    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Función para leer los datos guardados en la nube al despertar Render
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
      cleanupExpiredPhoneAttempts();
      console.log("✅ Datos cargados desde JSONBin correctamente:", Object.keys(bookings).length, "días con citas");
    } else {
      console.warn("⚠️ Respuesta inesperada de JSONBin al cargar:", JSON.stringify(data));
    }
  } catch (err) {
    console.error("❌ Error al cargar de JSONBin:", err.message);
  } finally {
    isLoaded = true;
  }
}

// Función para guardar cualquier cambio en la nube esperando confirmación real
async function saveToCloud() {
  try {
    const res = await jsonBinRequest('PUT', `/v3/b/${JSONBIN_BIN_ID}`, {
      bookings: bookings,
      catalog: customCatalog,
      pausedDays: pausedDays,
      bankInfo: bankInfo,
      timeSlots: customTimeSlots,
      dailyTimeSlots: dailyTimeSlots,
      phoneAttempts: phoneAttempts
    });
    if (res && res.record) {
      console.log("☁️ Cambios respaldados en JSONBin con éxito");
    } else {
      console.error("⚠️ JSONBin no confirmó el guardado:", JSON.stringify(res));
    }
  } catch (err) {
    console.error("❌ Error al guardar en JSONBin:", err.message);
  }
}

// Ruta ligera para mantener despierto Render con UptimeRobot / Cron-job
app.get('/ping', (req, res) => {
  res.status(200).send('OK');
});

// Rutas explícitas para PWA (manifest.json y sw.js sin caché agresivo)
app.get('/manifest.json', (req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json');
  res.sendFile(path.join(__dirname, 'manifest.json'));
});

app.get('/sw.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'sw.js'));
});

// Servir la página web HTML
app.use(express.static(__dirname));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Ruta HTTP para obtener el estado actual al instante
app.get('/api/state', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  await sweepUnconfirmedExpiredBookings();
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.json({
    bookings,
    catalog: customCatalog,
    pausedDays,
    bankInfo,
    timeSlots: customTimeSlots,
    dailyTimeSlots
  });
});

// Ruta HTTP atómica para reservar cita al instante (máximo 2 chances cada 4 horas)
app.post('/api/book', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  cleanupExpiredPhoneAttempts();

  const { dateRaw, timeSlot, clientName, clientPhone } = req.body || {};

  if (!dateRaw || !timeSlot) {
    return res.status(400).json({ error: 'Datos de cita incompletos.' });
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
      error: `Has agotado tus 2 oportunidades para agendar cita. Se restablecerán automáticamente en aproximadamente ${remHours} hora(s).`
    });
  }

  if (pausedDays.includes(dateRaw)) {
    return res.status(409).json({ error: 'Este día se encuentra cerrado por la barbería.' });
  }

  const apptMs = parseMexicoDateTimeMs(dateRaw, timeSlot);
  if (now >= apptMs) {
    return res.status(409).json({ error: 'Este horario ya pasó y se cerró automáticamente.' });
  }

  const isLastMinute = (apptMs - now) < 60 * 60 * 1000;

  if (!bookings[dateRaw]) {
    bookings[dateRaw] = [];
  }

  const alreadyBooked = bookings[dateRaw].some(item => (typeof item === 'string' ? item : item.slot) === timeSlot);
  if (alreadyBooked) {
    return res.status(409).json({ error: 'Otro cliente acaba de reservar este horario.' });
  }

  bookings[dateRaw].push({
    slot: timeSlot,
    clientName: clientName || 'Cliente',
    clientPhone: cleanPhone,
    confirmed: false,
    isLastMinute: isLastMinute,
    createdAt: now
  });

  if (cleanPhone) {
    const existingFirstAt = (phoneRecord && typeof phoneRecord === 'object' && phoneRecord.firstAttemptAt) ? phoneRecord.firstAttemptAt : now;
    phoneAttempts[cleanPhone] = {
      count: currentCount + 1,
      firstAttemptAt: existingFirstAt
    };
  }

  io.emit('bookingUpdated', { dateRaw, timeSlot, confirmed: false });
  await saveToCloud();

  return res.json({ success: true, bookings });
});

// Ruta HTTP para confirmar asistencia 1 hora antes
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
      await saveToCloud();
    }
  }
  return res.json({ success: true });
});

// Ruta HTTP para cancelar y liberar horario al instante
app.post('/api/cancel', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  const { dateRaw, timeSlot, reason } = req.body || {};
  if (dateRaw && timeSlot && bookings[dateRaw]) {
    bookings[dateRaw] = bookings[dateRaw].filter(item => (typeof item === 'string' ? item : item.slot) !== timeSlot);
    io.emit('bookingCancelled', { dateRaw, timeSlot, reason });
    await saveToCloud();
  }
  return res.json({ success: true, bookings });
});

// Ruta HTTP para guardar configuración del dueño
app.post('/api/admin/save', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  const { catalog, pausedDays: newPaused, bankInfo: newBank, timeSlots: newTimeSlots, dailyTimeSlots: newDailySlots } = req.body || {};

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

  await saveToCloud();
  return res.json({ success: true });
});

// Manejo de conexiones en tiempo real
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

// Arrancar servidor cargando primero la memoria en la nube
loadFromCloud().then(() => {
  server.listen(PORT, () => {
    console.log(`Servidor activo en el puerto ${PORT}`);
  });
});