require('dotenv').config();
const express     = require('express');
const cors        = require('cors');
const helmet      = require('helmet');
const compression = require('compression');
const morgan      = require('morgan');
const rateLimit   = require('express-rate-limit');
const { v4: uuidv4 } = require('uuid');
const axios       = require('axios');

const app      = express();
const PORT     = process.env.PORT || 3000;
const START_AT = Date.now();
const VERSION  = require('./package.json').version;

// ─── Global process guards ────────────────────────────────────────────────────
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err.message);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});

// ─── In-memory transaction log (capped at 100) ────────────────────────────────
const txnLog = [];
function logTransaction(entry) {
  txnLog.unshift(entry);
  if (txnLog.length > 100) txnLog.pop();
}

// ─── Vendor registry ─────────────────────────────────────────────────────────
const VENDORS = {
  paytm    : { name: 'Paytm',       vpaSuffix: '@paytm',   color: '#0066CC' },
  phonepe  : { name: 'PhonePe',     vpaSuffix: '@ybl',     color: '#5F259F' },
  gpay     : { name: 'Google Pay',  vpaSuffix: '@okicici', color: '#4285F4' },
  bharatpe : { name: 'BharatPe',    vpaSuffix: '@upi',     color: '#00C853' },
  generic  : { name: 'Generic UPI', vpaSuffix: '@upi',     color: '#607D8B' },
};

// ─── Rate limiters ────────────────────────────────────────────────────────────
const pingLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please slow down' },
});
const generateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please slow down' },
});
const injectLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many inject requests, please slow down' },
});

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(helmet());
app.use(compression());
app.use(cors({ origin: '*' }));
app.use(morgan('[:date[iso]] :method :url :status :response-time ms'));
app.use(express.json({ limit: '1mb' }));

// ─── Helpers ──────────────────────────────────────────────────────────────────
function reqId() {
  return uuidv4().replace(/-/g, '').slice(0, 12).toUpperCase();
}

function sendError(res, status, message, extra = {}) {
  return res.status(status).json({
    error    : message,
    requestId: reqId(),
    ...extra,
  });
}

function isPrivateOrLoopback(target) {
  const host = target.replace(/https?:\/\//, '').split(':')[0].split('/')[0];
  return (
    /^(localhost)$/i.test(host) ||
    /^127\./.test(host)         ||
    /^0\.0\.0\.0$/.test(host)   ||
    /^::1$/.test(host)
  );
}

function networkErrorMessage(code, fallback) {
  const map = {
    ECONNREFUSED : 'Connection refused — device is offline or port is closed',
    ETIMEDOUT    : 'Connection timed out — device not responding',
    ENOTFOUND    : 'Host not found — check the IP address',
    ECONNRESET   : 'Connection reset by target device',
    EHOSTUNREACH : 'Host unreachable — not on same network',
  };
  return map[code] || fallback || 'Network error';
}

function buildPayload(vendor, amount, txnId, timestamp) {
  const vpaSuffix = txnId.slice(-8).toLowerCase();
  const meta      = VENDORS[vendor] || VENDORS.generic;

  const base = {
    transactionId: txnId,
    amount       : amount,
    amountDisplay: amount.toFixed(2),
    currency     : 'INR',
    timestamp,
    status       : 'SUCCESS',
    statusCode   : '00',
  };

  const specific = {
    source    : vendor.toUpperCase(),
    merchantId: `${vendor.toUpperCase()}_MERCHANT`,
    payerVpa  : `user${vpaSuffix}${meta.vpaSuffix}`,
    message   : `Payment of Rs.${amount.toFixed(2)} successful via ${meta.name}`,
  };

  return { ...base, ...specific };
}

// ─── GET /api/ping ────────────────────────────────────────────────────────────
app.get('/api/ping', pingLimiter, (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    success    : true,
    uptime     : parseFloat(((Date.now() - START_AT) / 1000).toFixed(1)),
    timestamp  : new Date().toISOString(),
    version    : VERSION,
    environment: process.env.NODE_ENV || 'development',
    memory     : {
      heapUsed : `${Math.round(mem.heapUsed  / 1024 / 1024)}MB`,
      heapTotal: `${Math.round(mem.heapTotal / 1024 / 1024)}MB`,
    },
  });
});

// ─── GET /api/vendors ─────────────────────────────────────────────────────────
app.get('/api/vendors', pingLimiter, (req, res) => {
  const list = Object.entries(VENDORS).map(([id, v]) => ({
    id   : id,
    name : v.name,
    color: v.color,
  }));
  res.json({ vendors: list });
});

// ─── GET /api/transactions ───────────────────────────────────────────────────
app.get('/api/transactions', pingLimiter, (req, res) => {
  res.json({ count: txnLog.length, transactions: txnLog });
});

// ─── DELETE /api/transactions ────────────────────────────────────────────────
app.delete('/api/transactions', pingLimiter, (req, res) => {
  txnLog.length = 0;
  res.json({ success: true, message: 'Transaction log cleared' });
});

// ─── POST /api/generate-payload ───────────────────────────────────────────────
app.post('/api/generate-payload', generateLimiter, (req, res) => {
  try {
    if (!req.is('application/json')) {
      return sendError(res, 400, 'Content-Type must be application/json');
    }

    const { vendor, amount } = req.body || {};
    const errors = [];

    if (!vendor || typeof vendor !== 'string' || vendor.trim() === '') {
      errors.push({ field: 'vendor', message: 'vendor is required and must be a non-empty string' });
    }
    if (amount === undefined || amount === null || amount === '') {
      errors.push({ field: 'amount', message: 'amount is required' });
    }

    if (errors.length) {
      return sendError(res, 400, 'Validation failed', { errors });
    }

    const parsedAmount = parseFloat(amount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      return sendError(res, 400, 'amount must be a positive number', {
        errors: [{ field: 'amount', message: 'amount must be a positive number' }],
      });
    }
    if (parsedAmount > 1000000) {
      return sendError(res, 400, 'amount cannot exceed 10,00,000', {
        errors: [{ field: 'amount', message: 'amount cannot exceed 10,00,000' }],
      });
    }

    const vendorKey = vendor.trim().toLowerCase();
    if (!VENDORS[vendorKey]) {
      return sendError(res, 400, `Invalid vendor. Allowed: ${Object.keys(VENDORS).join(', ')}`, {
        errors: [{ field: 'vendor', message: `Must be one of: ${Object.keys(VENDORS).join(', ')}` }],
      });
    }

    const transactionId = uuidv4().replace(/-/g, '').toUpperCase();
    const timestamp     = new Date().toISOString();
    const payload       = buildPayload(vendorKey, parsedAmount, transactionId, timestamp);

    logTransaction({ transactionId, vendor: vendorKey, amount: parsedAmount, createdAt: timestamp });

    return res.status(200).json({ vendor: vendorKey, transactionId, payload });

  } catch (err) {
    console.error('[generate-payload]', err.message);
    return sendError(res, 500, 'Internal server error');
  }
});

// ─── POST /api/proxy-inject ───────────────────────────────────────────────────
app.post('/api/proxy-inject', injectLimiter, async (req, res) => {
  try {
    if (!req.is('application/json')) {
      return sendError(res, 400, 'Content-Type must be application/json');
    }

    const { targetIP, payload } = req.body || {};
    const errors = [];

    if (!targetIP || typeof targetIP !== 'string' || targetIP.trim() === '') {
      errors.push({ field: 'targetIP', message: 'targetIP is required' });
    } else if (targetIP.length > 253) {
      errors.push({ field: 'targetIP', message: 'targetIP is too long' });
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      errors.push({ field: 'payload', message: 'payload must be a JSON object' });
    }

    if (errors.length) {
      return sendError(res, 400, 'Validation failed', { errors });
    }

    const target = targetIP.trim();

    if (isPrivateOrLoopback(target)) {
      return sendError(res, 400, 'targetIP cannot be a private or loopback address');
    }

    const baseUrl = target.startsWith('http://') || target.startsWith('https://')
      ? target
      : `http://${target}`;

    let response;
    try {
      response = await axios.post(`${baseUrl}/upi/payment`, payload, {
        timeout       : 8000,
        headers       : { 'Content-Type': 'application/json' },
        validateStatus: () => true,
      });
    } catch (axiosErr) {
      const code    = axiosErr.code || 'NETWORK_ERROR';
      const message = networkErrorMessage(code, axiosErr.message);
      return res.status(200).json({
        success   : false,
        targetIP  : target,
        statusCode: null,
        error     : message,
        code,
        requestId : reqId(),
      });
    }

    const isSuccess = response.status >= 200 && response.status < 300;
    return res.status(200).json({
      success   : isSuccess,
      targetIP  : target,
      statusCode: response.status,
      response  : response.data,
      error     : isSuccess ? null : `Target returned HTTP ${response.status}`,
      requestId : reqId(),
    });

  } catch (err) {
    console.error('[proxy-inject]', err.message);
    return sendError(res, 500, 'Internal server error');
  }
});

// ─── POST /api/soundbox-trigger ──────────────────────────────────────────────
// Body: { targetIP, vendor, amount, transactionId }
app.post('/api/soundbox-trigger', injectLimiter, async (req, res) => {
  try {
    if (!req.is('application/json')) {
      return sendError(res, 400, 'Content-Type must be application/json');
    }

    const { targetIP, vendor, amount, transactionId } = req.body || {};
    const errors = [];

    if (!targetIP || typeof targetIP !== 'string' || targetIP.trim() === '') {
      errors.push({ field: 'targetIP', message: 'targetIP is required' });
    }
    if (!vendor || !VENDORS[vendor?.toLowerCase()]) {
      errors.push({ field: 'vendor', message: `vendor must be one of: ${Object.keys(VENDORS).join(', ')}` });
    }
    if (!amount || isNaN(parseFloat(amount)) || parseFloat(amount) <= 0) {
      errors.push({ field: 'amount', message: 'amount must be a positive number' });
    }

    if (errors.length) {
      return sendError(res, 400, 'Validation failed', { errors });
    }

    const target      = targetIP.trim();
    const parsedAmt   = parseFloat(amount);
    const vendorKey   = vendor.toLowerCase();
    const txnId       = transactionId || uuidv4().replace(/-/g, '').toUpperCase();
    const timestamp   = new Date().toISOString();
    const vendorMeta  = VENDORS[vendorKey];

    if (isPrivateOrLoopback(target)) {
      return sendError(res, 400, 'targetIP cannot be a private or loopback address');
    }

    const baseUrl = target.startsWith('http://') || target.startsWith('https://')
      ? target
      : `http://${target}`;

    const audioPayload = {
      event        : 'PAYMENT_RECEIVED',
      transactionId: txnId,
      amount       : parsedAmt,
      amountDisplay: `Rs. ${parsedAmt.toFixed(2)}`,
      currency     : 'INR',
      vendor       : vendorKey,
      vendorName   : vendorMeta.name,
      timestamp,
      audio        : {
        play   : true,
        message: `${vendorMeta.name} se ${parsedAmt.toFixed(2)} rupaye mile`,
        lang   : 'hi-IN',
      },
    };

    let response;
    try {
      response = await axios.post(`${baseUrl}/soundbox/trigger`, audioPayload, {
        timeout       : 8000,
        headers       : { 'Content-Type': 'application/json' },
        validateStatus: () => true,
      });
    } catch (axiosErr) {
      const code    = axiosErr.code || 'NETWORK_ERROR';
      const message = networkErrorMessage(code, axiosErr.message);
      return res.status(200).json({
        success   : false,
        targetIP  : target,
        statusCode: null,
        error     : message,
        code,
        requestId : reqId(),
      });
    }

    const isSuccess = response.status >= 200 && response.status < 300;
    return res.status(200).json({
      success       : isSuccess,
      targetIP      : target,
      statusCode    : response.status,
      transactionId : txnId,
      response      : response.data,
      error         : isSuccess ? null : `Soundbox returned HTTP ${response.status}`,
      requestId     : reqId(),
    });

  } catch (err) {
    console.error('[soundbox-trigger]', err.message);
    return sendError(res, 500, 'Internal server error');
  }
});

// ─── 404 handler ─────────────────────────────────────────────────────────────
app.use((req, res) => {
  sendError(res, 404, `Route ${req.method} ${req.path} not found`);
});

// ─── JSON parse error + global error handler ──────────────────────────────────
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') {
    return sendError(res, 400, 'Invalid JSON in request body');
  }
  console.error('[Global Error]', err.message);
  sendError(res, 500, 'Internal server error');
});

// ─── Render.com keepalive (self-ping every 14 min) ────────────────────────────
function startKeepalive(url) {
  setInterval(async () => {
    try {
      await axios.get(`${url}/api/ping`, { timeout: 10000 });
      console.log('[Keepalive] Self-ping OK');
    } catch (err) {
      console.warn('[Keepalive] Self-ping failed:', err.message);
    }
  }, 14 * 60 * 1000);
  console.log(`[Keepalive] Scheduled every 14 min → ${url}/api/ping`);
}

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`[Server] v${VERSION} running on port ${PORT}`);
  const RENDER_URL = process.env.RENDER_EXTERNAL_URL;
  if (RENDER_URL) startKeepalive(RENDER_URL);
}).on('error', (err) => {
  console.error('[Server] Failed to start:', err.message);
  process.exit(1);
});

module.exports = app;
