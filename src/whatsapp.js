import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import { useMongoAuthState } from './mongoAuth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.resolve(__dirname, '../auth_info_baileys');

/**
 * Strips formatting from a phone number and converts it to a WhatsApp JID.
 * Example: "+92 300-1234567" -> "923001234567@s.whatsapp.net"
 */
export function formatPhoneToJid(phoneNumber) {
  const digits = String(phoneNumber || '').replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    throw new Error('Invalid phone number. Include country code without leading 0 (e.g., 923001234567).');
  }
  return `${digits}@s.whatsapp.net`;
}

export class WhatsAppService {
  constructor(store, sessionId = 'default') {
    this.store = store;
    this.sessionId =
        String(sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 50) || 'default';
    this.sock = null;
    this.status = 'initializing'; // initializing | waiting_qr | connected | reconnecting | disconnected
    this.qrRaw = null;
    this.qrDataUrl = null;
    this.connectedUser = null;
    this.lastError = null;
    this.reconnectTimer = null;
    this.clearAuthFn = null;
    this.keepAliveTimer = null;
    this.startPromise = null;
    this.hasLinkedCreds = false;
    this.isStopping = false;
  }

  getStatus() {
    return {
      sessionId: this.sessionId,
      status: this.status,
      connected: this.status === 'connected',
      user: this.connectedUser,
      hasQr: Boolean(this.qrDataUrl),
      qrDataUrl: this.qrDataUrl,
      lastError: this.lastError,
    };
  }

  async waitUntilConnected(timeoutMs = 5000) {
    if (this.status === 'connected') return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.status === 'connected') return true;
      if (this.status === 'disconnected' || this.status === 'waiting_qr') return false;
      await new Promise((r) => setTimeout(r, 250));
    }
    return this.status === 'connected';
  }

  async start() {
    if (this.startPromise) {
      return this.startPromise;
    }

    this.isStopping = false;
    this.startPromise = this._doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async _doStart() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }

    // Close any prior socket cleanly before creating a new one (never logout)
    if (this.sock) {
      try {
        this.sock.ev?.removeAllListeners?.();
        this.sock.end?.(undefined);
      } catch (_) {}
      this.sock = null;
    }

    this.status = 'initializing';
    this.lastError = null;

    let state;
    let saveCreds;

    const collectionName =
        this.sessionId === 'default' ? 'wa_auth_state' : `wa_auth_${this.sessionId}`;
    const authDir =
        this.sessionId === 'default' ? AUTH_DIR : `${AUTH_DIR}_${this.sessionId}`;

    const mongoDb = this.store?.getMongoDb?.();
    if (mongoDb) {
      const mongoAuth = await useMongoAuthState(mongoDb, collectionName);
      state = mongoAuth.state;
      saveCreds = mongoAuth.saveCreds;
      this.clearAuthFn = mongoAuth.clearAll;
    } else {
      await fs.mkdir(authDir, { recursive: true });
      const fileAuth = await useMultiFileAuthState(authDir);
      state = fileAuth.state;
      saveCreds = fileAuth.saveCreds;
      this.clearAuthFn = async () => {
        await fs.rm(authDir, { recursive: true, force: true });
      };
    }

    this.hasLinkedCreds = Boolean(state?.creds?.registered || state?.creds?.me?.id);

    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch {
      version = undefined;
    }

    const logger = pino({ level: 'silent' });

    const sock = makeWASocket({
      version,
      auth: state,
      logger,
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    this.sock = sock;

    sock.ev.on('creds.update', async () => {
      this.hasLinkedCreds = Boolean(state?.creds?.registered || state?.creds?.me?.id);
      await saveCreds();
    });

    sock.ev.on('connection.update', async (update) => {
      if (this.sock !== sock || this.isStopping) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.status = 'waiting_qr';
        this.qrRaw = qr;
        this.connectedUser = null;
        try {
          this.qrDataUrl = await QRCode.toDataURL(qr, { margin: 2, width: 320 });
        } catch (err) {
          console.error('[WhatsApp] Failed to encode QR image:', err.message);
        }

        console.log(`\n[WhatsApp:${this.sessionId}] QR ready for linking.`);
        if (this.sessionId === 'default') {
          qrcodeTerminal.generate(qr, { small: true });
        }
      }

      if (connection === 'open') {
        this.status = 'connected';
        this.hasLinkedCreds = true;
        this.qrRaw = null;
        this.qrDataUrl = null;
        this.lastError = null;
        this.connectedUser = {
          id: sock.user?.id || null,
          name: sock.user?.name || 'Linked WhatsApp Account',
        };
        console.log(`[WhatsApp:${this.sessionId}] Connected successfully as ${this.connectedUser.id}`);

        // Periodic keep-alive heartbeat to prevent idle connection drops
        if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
        this.keepAliveTimer = setInterval(async () => {
          if (this.status === 'connected' && this.sock === sock) {
            try {
              await sock.sendPresenceUpdate('available');
            } catch (_) {}
          }
        }, 25000);
      }

      if (connection === 'close') {
        if (this.keepAliveTimer) {
          clearInterval(this.keepAliveTimer);
          this.keepAliveTimer = null;
        }
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isQrTimeout =
          statusCode === DisconnectReason.timedOut ||
          statusCode === 408 ||
          String(lastDisconnect?.error?.message || '').toLowerCase().includes('qr');

        this.connectedUser = null;
        this.qrRaw = null;
        this.qrDataUrl = null;
        this.lastError = lastDisconnect?.error?.message || `Disconnected (code ${statusCode ?? 'unknown'})`;

        if (isLoggedOut) {
          console.log(`[WhatsApp:${this.sessionId}] Session logged out. Clearing saved credentials...`);
          this.hasLinkedCreds = false;
          this.status = 'disconnected';
          if (this.clearAuthFn) {
            await this.clearAuthFn();
          }
          this.scheduleReconnect(2000);
        } else if (!this.hasLinkedCreds && isQrTimeout) {
          // Avoid endless background QR regeneration loops for abandoned unlinked sessions
          console.log(`[WhatsApp:${this.sessionId}] Idle QR timed out; pausing until client reconnects.`);
          this.status = 'disconnected';
        } else {
          console.log(`[WhatsApp:${this.sessionId}] Connection closed (${this.lastError}). Reconnecting in 5s...`);
          this.status = 'reconnecting';
          this.scheduleReconnect(5000);
        }
      }
    });
  }

  stop() {
    this.isStopping = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.sock) {
      try {
        this.sock.ev?.removeAllListeners?.();
        this.sock.end?.(undefined);
      } catch (_) {}
      this.sock = null;
    }
  }

  scheduleReconnect(delayMs) {
    if (this.isStopping) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.start().catch((err) => {
        console.error(`[WhatsApp:${this.sessionId}] Reconnect failed:`, err.message);
        this.lastError = err.message;
        this.scheduleReconnect(10000);
      });
    }, delayMs);
  }

  async logout() {
    try {
      if (this.sock) {
        await this.sock.logout();
      }
    } catch {
      // Ignore logout errors if already closed
    }
    if (this.clearAuthFn) {
      await this.clearAuthFn();
    }
    this.hasLinkedCreds = false;
    this.qrRaw = null;
    this.qrDataUrl = null;
    this.connectedUser = null;
    this.status = 'disconnected';
    this.scheduleReconnect(1500);
  }

  async requestPairingCode(phoneNumber) {
    if (this.status === 'connected') {
      throw new Error('WhatsApp is already connected.');
    }

    const digits = String(phoneNumber || '').replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) {
      throw new Error(
        'Enter a valid WhatsApp number with country code (e.g. 923001234567).'
      );
    }

    if (!this.sock || this.status === 'disconnected') {
      await this.start();
    } else if (this.startPromise) {
      await this.startPromise;
    }

    // Wait briefly until Baileys socket finishes handshake and enters waiting_qr
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (this.status === 'connected') {
        throw new Error('WhatsApp is already connected.');
      }
      if (this.sock && (this.qrRaw || this.status === 'waiting_qr')) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    if (!this.sock) {
      throw new Error('WhatsApp service is still starting. Try again in a moment.');
    }

    const rawCode = await this.sock.requestPairingCode(digits);
    const formatted =
      rawCode && rawCode.length === 8
        ? `${rawCode.slice(0, 4)}-${rawCode.slice(4)}`
        : rawCode;

    return {
      code: formatted,
      rawCode,
      phoneNumber: digits,
    };
  }

  async sendMessage(phoneNumber, message) {
    if (this.status !== 'connected' || !this.sock) {
      throw new Error('WhatsApp is not connected yet. Scan the QR code on the server dashboard first.');
    }

    const jid = formatPhoneToJid(phoneNumber);
    const trimmedMessage = String(message || '').trim();
    if (!trimmedMessage) {
      throw new Error('Message text cannot be empty.');
    }

    // 1. Resolve canonical JID via onWhatsApp to initialize session pre-keys
    let targetJid = jid;
    try {
      const results = await this.sock.onWhatsApp(jid);
      if (Array.isArray(results) && results.length > 0 && results[0]?.exists && results[0]?.jid) {
        targetJid = results[0].jid;
      }
    } catch (checkErr) {
      console.warn(`[WhatsApp] onWhatsApp check warning for ${jid}:`, checkErr.message);
    }

    // 2. Automatic retry up to 3 attempts with backoff to eliminate transient "not-acceptable" socket errors
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const result = await this.sock.sendMessage(targetJid, { text: trimmedMessage });
        return {
          jid: targetJid,
          messageId: result?.key?.id || null,
          sentAt: new Date().toISOString(),
        };
      } catch (err) {
        lastError = err;
        console.warn(`[WhatsApp] Send attempt ${attempt}/3 to ${targetJid} failed (${err.message}). Retrying...`);
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 1500 * attempt));
        }
      }
    }

    throw lastError || new Error(`Failed to send WhatsApp message to ${targetJid}`);
  }
}

export class WhatsAppManager {
  constructor(store) {
    this.store = store;
    this.services = new Map();
  }

  normalizeSessionId(sessionId = 'default') {
    return (
      String(sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 50) || 'default'
    );
  }

  getService(sessionId = 'default') {
    const cleanId = this.normalizeSessionId(sessionId);
    let service = this.services.get(cleanId);
    if (!service) {
      service = new WhatsAppService(this.store, cleanId);
      this.services.set(cleanId, service);
      service.start().catch((err) => {
        console.warn(`[WhatsApp] Start error for session ${cleanId}:`, err.message);
      });
    } else if (service.status === 'disconnected' && !service.isStopping) {
      service.start().catch((err) => {
        console.warn(`[WhatsApp] Restart error for session ${cleanId}:`, err.message);
      });
    }
    return service;
  }

  /**
   * Restores all previously linked WhatsApp sessions from MongoDB or local auth folders
   * on server boot so every user's automated reminders continue running across restarts.
   */
  async restoreSavedSessions() {
    const restoredIds = new Set();
    const mongoDb = this.store?.getMongoDb?.();

    if (mongoDb) {
      try {
        const collections = await mongoDb.listCollections({ name: /^wa_auth_/ }).toArray();
        for (const colInfo of collections) {
          const name = colInfo.name;
          const credsDoc = await mongoDb.collection(name).findOne({ _id: 'creds' });
          if (!credsDoc?.value) continue;
          try {
            const parsed = JSON.parse(credsDoc.value);
            if (!parsed?.registered && !parsed?.me?.id) continue;
          } catch {
            continue;
          }
          const sessionId = name === 'wa_auth_state' ? 'default' : name.slice('wa_auth_'.length);
          if (sessionId) restoredIds.add(sessionId);
        }
      } catch (err) {
        console.warn('[WhatsAppManager] Failed to scan MongoDB sessions:', err.message);
      }
    } else {
      try {
        const parentDir = path.dirname(AUTH_DIR);
        const baseName = path.basename(AUTH_DIR);
        const entries = await fs.readdir(parentDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          if (entry.name !== baseName && !entry.name.startsWith(`${baseName}_`)) continue;
          const credsPath = path.join(parentDir, entry.name, 'creds.json');
          try {
            const raw = await fs.readFile(credsPath, 'utf8');
            const parsed = JSON.parse(raw);
            if (!parsed?.registered && !parsed?.me?.id) continue;
            const sessionId =
              entry.name === baseName ? 'default' : entry.name.slice(baseName.length + 1);
            if (sessionId) restoredIds.add(sessionId);
          } catch {
            // Skip unlinked / unreadable folders
          }
        }
      } catch (err) {
        console.warn('[WhatsAppManager] Failed to scan local auth dirs:', err.message);
      }
    }

    if (restoredIds.size > 0) {
      console.log(`[WhatsAppManager] Restoring ${restoredIds.size} linked session(s): ${[...restoredIds].join(', ')}`);
      await Promise.all(
        [...restoredIds].map((id) =>
          this.getService(id).start().catch((err) => {
            console.warn(`[WhatsAppManager] Failed to restore session ${id}:`, err.message);
          })
        )
      );
    }
  }

  async closeAll() {
    for (const service of this.services.values()) {
      try {
        // Only close the socket cleanly; NEVER call logout() on server shutdown/sleep!
        service.stop();
      } catch (_) {}
    }
    this.services.clear();
  }
}

