const express = require('express');
const http = require('http');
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
const JSONBIN_URL = `https://api.jsonbin.io/v3/b/${JSONBIN_BIN_ID}`;

let bookings = {};
let customCatalog = null;
let pausedDays = [];
let bankInfo = null;
let isLoaded = false;

// Función para leer los datos guardados en la nube al despertar Render
async function loadFromCloud() {
  try {
    const res = await fetch(`${JSONBIN_URL}/latest`, {
      headers: { 'X-Master-Key': JSONBIN_API_KEY }
    });
    const data = await res.json();
    if (data && data.record) {
      bookings = data.record.bookings || {};
      customCatalog = data.record.catalog || null;
      pausedDays = Array.isArray(data.record.pausedDays) ? data.record.pausedDays : [];
      bankInfo = data.record.bankInfo || null;
      isLoaded = true;
      console.log("✅ Datos cargados desde JSONBin correctamente");
    }
  } catch (err) {
    console.error("❌ Error al cargar de JSONBin:", err.message);
  }
}

// Función para guardar cualquier cambio en la nube al instante
async function saveToCloud() {
  try {
    await fetch(JSONBIN_URL, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Master-Key': JSONBIN_API_KEY
      },
      body: JSON.stringify({
        bookings: bookings,
        catalog: customCatalog,
        pausedDays: pausedDays,
        bankInfo: bankInfo
      })
    });
    console.log("☁️ Cambios respaldados en la nube");
  } catch (err) {
    console.error("❌ Error al guardar en JSONBin:", err.message);
  }
}

// Servir la página web HTML
app.use(express.static(__dirname));

// Ruta HTTP para obtener el estado actual al instante (evita horarios fantasma)
app.get('/api/state', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.json({
    bookings,
    catalog: customCatalog,
    pausedDays,
    bankInfo
  });
});

// Ruta HTTP atómica para reservar cita y evitar que 2 clientes tomen la misma hora
app.post('/api/book', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  const { dateRaw, timeSlot } = req.body || {};

  if (!dateRaw || !timeSlot) {
    return res.status(400).json({ error: 'Datos de cita incompletos.' });
  }

  if (pausedDays.includes(dateRaw)) {
    return res.status(409).json({ error: 'Este día se encuentra cerrado por la barbería.' });
  }

  if (!bookings[dateRaw]) {
    bookings[dateRaw] = [];
  }

  if (bookings[dateRaw].includes(timeSlot)) {
    return res.status(409).json({ error: 'Otro cliente acaba de reservar este horario.' });
  }

  bookings[dateRaw].push(timeSlot);
  io.emit('bookingUpdated', { dateRaw, timeSlot });
  await saveToCloud();

  return res.json({ success: true, bookings });
});

// Ruta HTTP para cancelar y liberar horario al instante
app.post('/api/cancel', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  const { dateRaw, timeSlot } = req.body || {};
  if (dateRaw && timeSlot && bookings[dateRaw]) {
    bookings[dateRaw] = bookings[dateRaw].filter(slot => slot !== timeSlot);
    io.emit('bookingCancelled', { dateRaw, timeSlot });
    await saveToCloud();
  }
  return res.json({ success: true, bookings });
});

// Ruta HTTP para guardar configuración del dueño (precios, días pausados, cuenta)
app.post('/api/admin/save', async (req, res) => {
  if (!isLoaded) {
    await loadFromCloud();
  }
  const { catalog, pausedDays: newPaused, bankInfo: newBank } = req.body || {};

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

  await saveToCloud();
  return res.json({ success: true });
});

// Manejo de conexiones en tiempo real
io.on('connection', async (socket) => {
  if (!isLoaded) {
    await loadFromCloud();
  }

  // Enviar citas existentes, catálogo, días pausados y datos bancarios al cliente que entra
  socket.emit('initBookings', bookings);
  socket.emit('pausedDaysUpdated', pausedDays);
  if (customCatalog) {
    socket.emit('catalogUpdated', customCatalog);
  }
  if (bankInfo) {
    socket.emit('bankInfoUpdated', bankInfo);
  }

  // 1. Escuchar nueva reservación
  socket.on('newBooking', async (data) => {
    const { dateRaw, timeSlot } = data;
    if (dateRaw && timeSlot && !pausedDays.includes(dateRaw)) {
      if (!bookings[dateRaw]) {
        bookings[dateRaw] = [];
      }
      if (!bookings[dateRaw].includes(timeSlot)) {
        bookings[dateRaw].push(timeSlot);
        io.emit('bookingUpdated', { dateRaw, timeSlot });
        await saveToCloud();
      }
    }
  });

  // 2. Escuchar cuando un cliente o el dueño CANCELA/LIBERA una cita
  socket.on('cancelBooking', async (data) => {
    const { dateRaw, timeSlot } = data;
    if (dateRaw && timeSlot && bookings[dateRaw]) {
      bookings[dateRaw] = bookings[dateRaw].filter(slot => slot !== timeSlot);
      io.emit('bookingCancelled', { dateRaw, timeSlot });
      await saveToCloud();
    }
  });

  // 3. Escuchar cuando el dueño actualiza precios o promociones
  socket.on('updateCatalog', async (catalog) => {
    if (catalog && Array.isArray(catalog.services) && Array.isArray(catalog.packages)) {
      customCatalog = catalog;
      io.emit('catalogUpdated', customCatalog);
      await saveToCloud();
    }
  });

  // 4. Escuchar cuando el dueño pausa o reactiva días de trabajo
  socket.on('updatePausedDays', async (newPausedDays) => {
    if (Array.isArray(newPausedDays)) {
      pausedDays = newPausedDays;
      io.emit('pausedDaysUpdated', pausedDays);
      await saveToCloud();
    }
  });

  // 5. Escuchar cuando el dueño actualiza su cuenta bancaria / tarjeta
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