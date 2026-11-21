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

  async start() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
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

    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch {
      version = undefined;
    }

    const logger = pino({ level: 'silent' });

    this.sock = makeWASocket({
      version,
      auth: state,
      logger,
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    this.sock.ev.on('creds.update', saveCreds);

    this.sock.ev.on('connection.update', async (update) => {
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

        console.log('\n[WhatsApp] Scan this QR code in WhatsApp -> Linked Devices -> Link a Device:');
        qrcodeTerminal.generate(qr, { small: true });
        console.log('[WhatsApp] Or open the web dashboard in your browser to scan the QR image.\n');
      }

      if (connection === 'open') {
        this.status = 'connected';
        this.qrRaw = null;
        this.qrDataUrl = null;
        this.lastError = null;
        this.connectedUser = {
          id: this.sock.user?.id || null,
          name: this.sock.user?.name || 'Linked WhatsApp Account',
        };
        console.log(`[WhatsApp] Connected successfully as ${this.connectedUser.id}`);

        // Periodic keep-alive heartbeat to prevent idle connection drops
        if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
        this.keepAliveTimer = setInterval(async () => {
          if (this.status === 'connected' && this.sock) {
            try {
              await this.sock.sendPresenceUpdate('available');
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
        this.connectedUser = null;
        this.lastError = lastDisconnect?.error?.message || `Disconnected (code ${statusCode ?? 'unknown'})`;

        if (isLoggedOut) {
          console.log('[WhatsApp] Session logged out. Clearing saved credentials and generating a fresh QR...');
          this.status = 'disconnected';
          if (this.clearAuthFn) {
            await this.clearAuthFn();
          }
          this.scheduleReconnect(2000);
        } else {
          console.log(`[WhatsApp] Connection closed (${this.lastError}). Reconnecting in 5s...`);
          this.status = 'reconnecting';
          this.scheduleReconnect(5000);
        }
      }
    });
  }

  scheduleReconnect(delayMs) {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.start().catch((err) => {
        console.error('[WhatsApp] Reconnect failed:', err.message);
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

    if (!this.sock) {
      await this.start();
      // Give the socket a brief moment to initialize before requesting code
      await new Promise((resolve) => setTimeout(resolve, 1500));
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

  getService(sessionId = 'default') {
    const cleanId =
        String(sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 50) || 'default';
    if (!this.services.has(cleanId)) {
      const service = new WhatsAppService(this.store, cleanId);
      this.services.set(cleanId, service);
      service.start().catch((err) => {
        console.warn(`[WhatsApp] Start error for session ${cleanId}:`, err.message);
      });
    }
    return this.services.get(cleanId);
  }

  async closeAll() {
    for (const service of this.services.values()) {
      try {
        if (service.sock) await service.sock.logout();
      } catch (_) {}
    }
    this.services.clear();
  }
}

