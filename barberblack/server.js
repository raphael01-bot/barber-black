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

const JSONBIN_BIN_ID = process.env.JSONBIN_BIN_ID || "6af74e00ffd5d16053bf473b";
const JSONBIN_API_KEY = process.env.JSONBIN_API_KEY || "$2a$10$17Ob.9aN2Q6NU4oIEVWZm.aoAUi5qHZMco1EUEhizSZULxyLoPE0K";

const CHANCES_RESET_MS = 4 * 60 * 60 * 1000;

let bookings = {};
let customCatalog = null;
let pausedDays = [];
let bankInfo = null;
let customTimeSlots = null;
let dailyTimeSlots = {};
let phoneAttempts = {};
let isLoaded = false;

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

setInterval(async () => {
  if (!isLoaded) return;
  if (cleanupExpiredPhoneAttempts()) {
    await saveToCloud();
  }
}, 60000);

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
      const loadedCat = data.record.catalog;
      if (
        loadedCat &&
        Array.isArray(loadedCat.services) && loadedCat.services.length > 0 &&
        Array.isArray(loadedCat.packages) && loadedCat.packages.length > 0
      ) {
        customCatalog = loadedCat;
      } else {
        customCatalog = null;
      }
      pausedDays = Array.isArray(data.record.pausedDays) ? data.record.pausedDays : [];
      bankInfo = data.record.bankInfo || null;
      customTimeSlots = Array.isArray(data.record.timeSlots) && data.record.timeSlots.length > 0 ? data.record.timeSlots : null;
      dailyTimeSlots = (data.record.dailyTimeSlots && typeof data.record.dailyTimeSlots === 'object') ? data.record.dailyTimeSlots : {};
      phoneAttempts = data.record.phoneAttempts || {};
      cleanupExpiredPhoneAttempts();
      console.log("Datos cargados desde JSONBin correctamente:", Object.keys(bookings).length, "dias con citas");
    } else {
      console.warn("Respuesta inesperada de JSONBin al cargar:", JSON.stringify(data));
    }
  } catch (err) {
    console.error("Error al cargar de JSONBin:", err.message);
  } finally {
    isLoaded = true;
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
      phoneAttempts: phoneAttempts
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
  if (cleanupExpiredPhoneAttempts()) {
    saveToCloud().catch(() => {});
  }
  res.json({
    bookings,
    catalog: customCatalog,
    pausedDays,
    bankInfo,
    timeSlots: customTimeSlots,
    dailyTimeSlots
  });
});

app.post('/api/book', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }

  const { dateRaw, timeSlot, secondarySlot, clientName, clientPhone, servicesList, paymentMethod, groupBookings } = req.body || {};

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
    confirmed: true,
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
      confirmed: true,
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
      confirmed: true,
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
        confirmed: true,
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
    io.emit('bookingUpdated', { dateRaw, timeSlot: s, confirmed: true });
  });
  await saveToCloud();

  return res.json({ success: true, bookings });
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
  const { catalog, pausedDays: newPaused, bankInfo: newBank, timeSlots: newTimeSlots, dailyTimeSlots: newDailySlots } = req.body || {};

  if (
    catalog &&
    Array.isArray(catalog.services) && catalog.services.length > 0 &&
    Array.isArray(catalog.packages) && catalog.packages.length > 0
  ) {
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
        bookings[dateRaw].push({ slot: timeSlot, confirmed: true, createdAt: Date.now() });
        io.emit('bookingUpdated', { dateRaw, timeSlot, confirmed: true });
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