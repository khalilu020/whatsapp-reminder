import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { ReminderStore } from './store.js';
import { WhatsAppManager } from './whatsapp.js';
import { ReminderScheduler } from './scheduler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const API_SECRET = (process.env.REMINDLY_SECRET || '').trim();
const DEFAULT_TIMEZONE = process.env.DEFAULT_TIMEZONE || 'Asia/Karachi';
const MONGO_URI = process.env.MONGO_URI || '';

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Helper to isolate sessions per device / installation
function getSessionId(req) {
  const raw =
      req.headers['x-session-id'] ||
      req.query?.sessionId ||
      req.body?.sessionId ||
      'default';
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 50) || 'default';
}

// Optional API key middleware (only enforced if API_SECRET is set in .env)
function requireAuth(req, res, next) {
  if (!API_SECRET) return next();
  const provided = req.headers['x-api-key'] || req.query.apiKey;
  if (provided !== API_SECRET) {
    return res.status(401).json({ error: 'Unauthorized: invalid x-api-key' });
  }
  return next();
}

const store = new ReminderStore();
const whatsappManager = new WhatsAppManager(store);
const scheduler = new ReminderScheduler(store, whatsappManager, {
  defaultTimezone: DEFAULT_TIMEZONE,
});

// Built-in pairing & monitoring dashboard
app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'dashboard.html'));
});

// Health endpoint for keep-alive pings
app.get('/health', (req, res) => {
  const sId = getSessionId(req);
  const existing = whatsappManager.services.get(sId);
  const wa = existing ? existing.getStatus() : { status: 'disconnected', connected: false };
  res.json({
    ok: true,
    sessionId: sId,
    activeSessions: whatsappManager.services.size,
    uptimeSeconds: Math.floor(process.uptime()),
    whatsappStatus: wa.status,
    whatsappConnected: wa.connected,
  });
});

// WhatsApp connection status & QR data URL for this device session
app.get('/api/whatsapp/status', (req, res) => {
  const sId = getSessionId(req);
  const wa = whatsappManager.getService(sId);
  res.json(wa.getStatus());
});

// Disconnect WhatsApp session and regenerate QR for this device session
app.post('/api/whatsapp/logout', async (req, res) => {
  const sId = getSessionId(req);
  const wa = whatsappManager.getService(sId);
  await wa.logout();
  res.json({ ok: true, message: 'Logged out; new QR code will be generated shortly.' });
});

// Request an 8-digit pairing code so mobile users can link WhatsApp from one phone
app.post('/api/whatsapp/pair-code', async (req, res) => {
  const { phoneNumber } = req.body || {};
  if (!phoneNumber) {
    return res.status(400).json({ error: 'phoneNumber is required.' });
  }
  try {
    const sId = getSessionId(req);
    const wa = whatsappManager.getService(sId);
    const result = await wa.requestPairingCode(phoneNumber);
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

// Immediate one-off WhatsApp send (used for testing & instant triggers)
app.post('/api/whatsapp/send-now', requireAuth, async (req, res) => {
  const { phoneNumber, message, title } = req.body || {};
  if (!phoneNumber || !message) {
    return res.status(400).json({ error: 'phoneNumber and message are required.' });
  }

  const sId = getSessionId(req);
  try {
    const wa = whatsappManager.getService(sId);
    const result = await wa.sendMessage(phoneNumber, message);
    await store.addLog({
      sessionId: sId,
      title: title || 'Manual / Instant Send',
      phoneNumber,
      status: 'sent',
      messageId: result.messageId,
    });
    return res.json({ ok: true, ...result });
  } catch (err) {
    await store.addLog({
      sessionId: sId,
      title: title || 'Manual / Instant Send',
      phoneNumber,
      status: 'failed',
      error: err.message,
    });
    return res.status(400).json({ error: err.message });
  }
});

// List synced WhatsApp schedules for this device session
app.get('/api/schedules', requireAuth, async (req, res) => {
  const sId = getSessionId(req);
  const allSchedules = await store.getAllSchedules();
  const schedules = allSchedules.filter((s) => (s.sessionId || 'default') === sId);
  res.json({ schedules });
});

// Create or update a schedule from the Flutter app for this device session
app.post('/api/schedules', requireAuth, async (req, res) => {
  const body = req.body || {};
  if (!body.id || !body.title || !body.time) {
    return res.status(400).json({ error: 'id, title, and time (HH:mm) are required.' });
  }

  const sId = getSessionId(req);
  const normalized = {
    id: String(body.id),
    sessionId: sId,
    title: String(body.title).trim(),
    note: String(body.note || '').trim(),
    category: String(body.category || 'General').trim(),
    time: String(body.time).trim(), // "HH:mm"
    date: body.date ? String(body.date).trim() : null, // "YYYY-MM-DD" for one-time
    daysOfWeek: Array.isArray(body.daysOfWeek) ? body.daysOfWeek.map(Number) : [],
    timezone: String(body.timezone || DEFAULT_TIMEZONE),
    phoneNumber: String(body.phoneNumber || '').trim(),
    customMessage: String(body.customMessage || '').trim(),
    whatsappEnabled: Boolean(body.whatsappEnabled),
    enabled: body.enabled !== false,
  };

  const saved = await store.upsertSchedule(normalized);
  res.status(201).json({ ok: true, schedule: saved });
});

// Delete a schedule when removed or WhatsApp option disabled
app.delete('/api/schedules/:id', requireAuth, async (req, res) => {
  const removed = await store.deleteSchedule(req.params.id);
  res.json({ ok: true, removed });
});

// Delivery logs for this device session
app.get('/api/logs', requireAuth, async (req, res) => {
  const sId = getSessionId(req);
  const allLogs = await store.getLogs(50);
  const logs = allLogs.filter((l) => (l.sessionId || 'default') === sId);
  res.json({ logs });
});

async function bootstrap() {
  await store.init(MONGO_URI);
  await whatsappManager.restoreSavedSessions();
  scheduler.start();

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🚀 WhatsApp Reminder Backend running on port ${PORT}`);
    console.log(`📱 Multi-session device isolation enabled.\n`);
  });

  const shutdown = async () => {
    console.log('\nShutting down gracefully...');
    scheduler.stop();
    await whatsappManager.closeAll();
    await store.close();
    server.close(() => process.exit(0));
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
