const express = require('express');
const cors = require('cors');
const QRCode = require('qrcode');
const { Client, LocalAuth } = require('whatsapp-web.js');

const app = express();
const PORT = process.env.PORT || 3001;

// Explicit CORS & preflight handling for Express 5 + Render proxy
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(cors({ origin: '*' }));
app.use(express.json());

let connectionState = 'initializing'; // 'initializing' | 'qr' | 'connected' | 'disconnected'
let latestQrDataUrl = null;
let connectedInfo = null;
let lastError = null;
let isInitializing = false;
let initStartedAt = 0;

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: './.wwebjs_auth' }),
  authTimeoutMs: 60000,
  puppeteer: {
    headless: true,
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-zygote',
      '--no-first-run',
      '--disable-extensions',
      '--disable-software-rasterizer',
      '--disable-background-networking',
      '--disable-default-apps',
      '--mute-audio',
      '--renderer-process-limit=1',
      '--js-flags=--max-old-space-size=256',
    ],
  },
});

client.on('qr', async (qr) => {
  try {
    latestQrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
    connectionState = 'qr';
    connectedInfo = null;
    lastError = null;
    isInitializing = false;
    console.log('📱 New WhatsApp QR generated for browser scan.');
  } catch (err) {
    lastError = 'Failed to generate QR image';
  }
});

client.on('authenticated', () => {
  latestQrDataUrl = null;
  lastError = null;
  console.log('🔐 WhatsApp authenticated.');
});

client.on('ready', () => {
  connectionState = 'connected';
  latestQrDataUrl = null;
  lastError = null;
  isInitializing = false;

  const rawNumber = client.info?.wid?.user || '';
  connectedInfo = {
    phone: rawNumber ? `+${rawNumber}` : 'Linked Number',
    name: client.info?.pushname || 'Shop WhatsApp',
  };
  console.log(`✅ Shop WhatsApp connected: ${connectedInfo.name} (${connectedInfo.phone})`);
});

client.on('auth_failure', (msg) => {
  connectionState = 'disconnected';
  latestQrDataUrl = null;
  connectedInfo = null;
  isInitializing = false;
  lastError = `Authentication failed: ${msg}`;
});

client.on('disconnected', (reason) => {
  connectionState = 'disconnected';
  latestQrDataUrl = null;
  connectedInfo = null;
  isInitializing = false;
  lastError = `Disconnected: ${reason}`;
  console.log('⚠️ WhatsApp disconnected:', reason);
});

const safeInitialize = () => {
  if (connectionState === 'connected') return;
  if (isInitializing && Date.now() - initStartedAt < 50000) return;

  isInitializing = true;
  initStartedAt = Date.now();
  connectionState = 'initializing';
  lastError = null;

  client.initialize().catch((err) => {
    isInitializing = false;
    connectionState = 'disconnected';
    lastError = err.message;
    console.error('❌ WhatsApp initialization error:', err.message);
  });
};

app.get('/', (req, res) => {
  res.json({
    service: 'POS WhatsApp Bridge',
    status: connectionState,
    connectedPhone: connectedInfo?.phone || null,
  });
});

app.get('/api/whatsapp/status', (req, res) => {
  if (connectionState === 'initializing' && Date.now() - initStartedAt > 55000) {
    isInitializing = false;
    safeInitialize();
  }
  res.json({
    status: connectionState,
    qrCode: latestQrDataUrl,
    phone: connectedInfo?.phone || null,
    name: connectedInfo?.name || null,
    error: lastError,
  });
});

app.post('/api/whatsapp/connect', (req, res) => {
  if (connectionState === 'disconnected' || Date.now() - initStartedAt > 50000) {
    isInitializing = false;
    safeInitialize();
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
    if (connectionState === 'connected') {
      await client.logout();
    }
    connectionState = 'disconnected';
    connectedInfo = null;
    latestQrDataUrl = null;
    isInitializing = false;

    setTimeout(() => safeInitialize(), 1000);
    res.json({ success: true, message: 'Logged out. Generating new QR code...' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/send', async (req, res) => {
  try {
    if (connectionState !== 'connected') {
      return res.status(503).json({
        error: 'Shop WhatsApp is not connected. Please scan the QR code in the POS first.',
      });
    }

    const { phone, message, name } = req.body;
    if (!phone || !message) {
      return res.status(400).json({ error: 'Phone and message are required.' });
    }

    const cleanDigits = String(phone).replace(/\D/g, '');
    const chatId = `${cleanDigits}@c.us`;

    const isRegistered = await client.isRegisteredUser(chatId);
    if (!isRegistered) {
      return res.status(404).json({ error: `${phone} is not on WhatsApp.` });
    }

    await client.sendMessage(chatId, message);
    console.log(`✅ Sent to ${name || cleanDigits} (${cleanDigits})`);

    await new Promise((resolve) => setTimeout(resolve, 2500));

    return res.json({ success: true, to: cleanDigits });
  } catch (err) {
    console.error('❌ Send failed:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

safeInitialize();

app.listen(PORT, () => {
  console.log(`🚀 Production WhatsApp Bridge running on port ${PORT}`);
});