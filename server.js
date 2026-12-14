const express = require('express');
const cors = require('cors');
const QRCode = require('qrcode');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3001;
const AUTH_DIR = path.join(__dirname, 'baileys_auth');
const API_SECRET = process.env.WA_API_SECRET || 'ccs-pos-wa-secret-2026';

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(cors({ origin: '*' }));
app.use(express.json());

// Block any request to /api/whatsapp/* that does not include the valid x-api-key
app.use('/api/whatsapp', (req, res, next) => {
  const clientKey = req.headers['x-api-key'];
  if (!clientKey || clientKey !== API_SECRET) {
    return res.status(401).json({ error: 'Unauthorized request' });
  }
  next();
});

let sock = null;
let connectionState = 'initializing'; // 'initializing' | 'qr' | 'connected' | 'disconnected'
let latestQrDataUrl = null;
let connectedInfo = null;
let lastError = null;
let isStarting = false;
let qrTimeoutRetries = 0;

async function startWhatsApp() {
  if (isStarting || connectionState === 'connected') return;
  isStarting = true;
  connectionState = 'initializing';
  lastError = null;

  try {
    const baileys = await import('@whiskeysockets/baileys');
    const makeWASocket =
      baileys.default?.default || baileys.default || baileys.makeWASocket;
    const {
      useMultiFileAuthState,
      DisconnectReason,
      fetchLatestBaileysVersion,
      Browsers,
    } = baileys;

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch {
      version = [2, 3000, 1015901307];
    }

    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: Browsers.macOS('Chrome'),
      printQRInTerminal: false,
      syncFullHistory: false,
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        latestQrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
        connectionState = 'qr';
        connectedInfo = null;
        lastError = null;
        console.log('📱 New WhatsApp QR generated.');
      }

      if (connection === 'open') {
        connectionState = 'connected';
        latestQrDataUrl = null;
        lastError = null;
        qrTimeoutRetries = 0;
        const rawJid = sock.user?.id || '';
        const phoneDigits = rawJid.split(':')[0].split('@')[0];
        connectedInfo = {
          phone: phoneDigits ? `+${phoneDigits}` : 'Linked Number',
          name: sock.user?.name || 'Shop WhatsApp',
        };
        console.log(`✅ Shop WhatsApp connected: ${connectedInfo.name} (${connectedInfo.phone})`);
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        const qrTimedOut = statusCode === DisconnectReason.timedOut || statusCode === 408;

        latestQrDataUrl = null;
        connectedInfo = null;
        sock = null;

        if (loggedOut) {
          connectionState = 'disconnected';
          lastError = 'Logged out from phone. Click Generate QR Code to link again.';
          if (fs.existsSync(AUTH_DIR)) {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          }
        } else if (qrTimedOut && qrTimeoutRetries >= 3) {
          connectionState = 'disconnected';
          lastError = 'QR code expired. Click Generate QR Code when ready to scan.';
        } else {
          if (qrTimedOut) qrTimeoutRetries += 1;
          connectionState = 'initializing';
          setTimeout(() => startWhatsApp(), 2000);
        }
      }
    });
  } catch (err) {
    connectionState = 'disconnected';
    lastError = err.message;
    console.error('❌ WhatsApp initialization error:', err.message);
  } finally {
    isStarting = false;
  }
}

app.get('/', (req, res) => {
  res.json({
    service: 'POS WhatsApp Bridge',
    status: 'online',
  });
});

app.get('/api/whatsapp/status', (req, res) => {
  res.json({
    status: connectionState,
    qrCode: latestQrDataUrl,
    phone: connectedInfo?.phone || null,
    name: connectedInfo?.name || null,
    error: lastError,
  });
});

app.post('/api/whatsapp/connect', (req, res) => {
  qrTimeoutRetries = 0;
  if (connectionState === 'disconnected') {
    startWhatsApp();
  }
  res.json({
    status: connectionState,
    qrCode: latestQrDataUrl,
    phone: connectedInfo?.phone || null,
    name: connectedInfo?.name || null,
  });
});

app.post('/api/whatsapp/disconnect', async (req, res) => {
  try {
    if (sock) {
      await sock.logout().catch(() => {});
      sock = null;
    }
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
    qrTimeoutRetries = 0;
    connectionState = 'initializing';
    connectedInfo = null;
    latestQrDataUrl = null;

    setTimeout(() => startWhatsApp(), 1000);
    res.json({ success: true, message: 'Logged out. Generating new QR code...' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/send', async (req, res) => {
  try {
    if (connectionState !== 'connected' || !sock) {
      return res.status(503).json({
        error: 'Shop WhatsApp is not connected. Please scan the QR code in the POS first.',
      });
    }

    const { phone, message, name } = req.body;
    if (!phone || !message) {
      return res.status(400).json({ error: 'Phone and message are required.' });
    }

    const cleanDigits = String(phone).replace(/\D/g, '');
    const jid = `${cleanDigits}@s.whatsapp.net`;

    const [result] = await sock.onWhatsApp(jid);
    if (!result || !result.exists) {
      return res.status(404).json({ error: `${phone} is not on WhatsApp.` });
    }

    await sock.sendMessage(result.jid || jid, { text: message });
    console.log(`✅ Sent to ${name || cleanDigits} (${cleanDigits})`);

    await new Promise((resolve) => setTimeout(resolve, 2500));

    return res.json({ success: true, to: cleanDigits });
  } catch (err) {
    console.error('❌ Send failed:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

startWhatsApp();

app.listen(PORT, () => {
  console.log(`🚀 Lightweight WhatsApp Bridge running on port ${PORT}`);
});