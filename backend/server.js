const express = require('express');
const bodyParser = require('body-parser');
const axios = require('axios');
const crypto = require('crypto');
const cors = require('cors');
const multer = require('multer');
const { Webhook } = require('standardwebhooks');
const { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { createClient } = require('@supabase/supabase-js');

// Fallback for environments that start the server without `node --env-file=.env`.
// Existing values are kept because dotenv does not override by default.
const dotenv = require('dotenv');
dotenv.config({ path: '.env' });
// Optional local fallback (common in this repo): pick up SUPABASE_URL/VITE_SUPABASE_URL
// if the backend .env doesn't define it. Never overrides real env vars.
dotenv.config({ path: '../.env.local', override: false });

const app = express();

const TEXTBEE_API_KEY = process.env.TEXTBEE_API_KEY;
const TEXTBEE_DEVICE_ID = process.env.TEXTBEE_DEVICE_ID;
const SUPABASE_HOOK_SECRET = process.env.SUPABASE_HOOK_SECRET;

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

function missingFlyerEnv() {
  const missing = [];
  if (!SUPABASE_URL) missing.push('SUPABASE_URL (or VITE_SUPABASE_URL)');
  if (!SUPABASE_SERVICE_ROLE_KEY) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  if (!FILEBASE_ACCESS_KEY) missing.push('FILEBASE_ACCESS_KEY');
  if (!FILEBASE_SECRET_KEY) missing.push('FILEBASE_SECRET_KEY');
  if (!FILEBASE_BUCKET) missing.push('FILEBASE_BUCKET');
  return missing;
}

const FILEBASE_ACCESS_KEY = process.env.FILEBASE_ACCESS_KEY;
const FILEBASE_SECRET_KEY = process.env.FILEBASE_SECRET_KEY;
const FILEBASE_BUCKET = process.env.FILEBASE_BUCKET;
const FILEBASE_ENDPOINT = process.env.FILEBASE_ENDPOINT || 'https://s3.filebase.com';
const FILEBASE_REGION = process.env.FILEBASE_REGION || 'us-east-1';
const FILEBASE_PUBLIC_BASE_URL = (process.env.FILEBASE_PUBLIC_BASE_URL || '').replace(/\/$/, '');

const APP_ORIGINS = (process.env.APP_ORIGINS || 'http://localhost:5173,http://localhost:4173,http://127.0.0.1:5173,http://127.0.0.1:4173')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const MAX_FLYER_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

const supabaseAdmin = (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY)
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
  : null;

const s3 = (FILEBASE_ACCESS_KEY && FILEBASE_SECRET_KEY)
  ? new S3Client({
      endpoint: FILEBASE_ENDPOINT,
      region: FILEBASE_REGION,
      credentials: {
        accessKeyId: FILEBASE_ACCESS_KEY,
        secretAccessKey: FILEBASE_SECRET_KEY,
      },
      forcePathStyle: true,
    })
  : null;

app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    if (APP_ORIGINS.includes(origin)) return cb(null, true);
    // Allow local dev network origins (Vite) when explicitly configured by wildcard is not used; keep safe default.
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return cb(null, true);
    return cb(null, false);
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

// Webhook needs the raw body for signature verification.
app.use('/hooks', bodyParser.text({ type: '*/*' }));
app.use(express.json({ limit: '1mb' }));

// Health check
app.get('/', (req, res) => {
  res.send('Hephzibah SMS Hook is running');
});

// Env check (no secrets exposed)
app.get('/env-check', (req, res) => {
  res.json({
    textbee_key_loaded: !!TEXTBEE_API_KEY,
    textbee_device_loaded: !!TEXTBEE_DEVICE_ID,
    supabase_secret_loaded: !!SUPABASE_HOOK_SECRET,
    textbee_key_preview: TEXTBEE_API_KEY ? TEXTBEE_API_KEY.slice(0, 8) + '...' : 'missing',
    device_preview: TEXTBEE_DEVICE_ID ? TEXTBEE_DEVICE_ID.slice(0, 8) + '...' : 'missing'
  });
});

/* ------------------------------------------------------------------
   Event flyer API (Filebase S3-compatible storage)
   ------------------------------------------------------------------ */

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function getBearerToken(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  // Fallback for image requests where browsers cannot set Authorization headers.
  // Token is still validated server-side via Supabase.
  const queryToken = typeof req.query?.token === 'string' ? req.query.token.trim() : '';
  return queryToken || null;
}

async function requireUser(req) {
  const missing = missingFlyerEnv().filter((name) =>
    name.startsWith('SUPABASE_URL') || name === 'SUPABASE_SERVICE_ROLE_KEY'
  );
  if (!supabaseAdmin) {
    const detail = missing.length ? ` Missing: ${missing.join(', ')}.` : '';
    throw httpError(500, `Server auth is not configured.${detail}`);
  }

  const token = getBearerToken(req);
  if (!token) throw httpError(401, 'Missing authorization token. Please sign in again.');

  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !data?.user) throw httpError(401, 'Invalid or expired session. Please sign in again.');

  const { data: profile, error: profileError } = await supabaseAdmin
    .from('profiles')
    .select('id, role')
    .eq('id', data.user.id)
    .maybeSingle();

  if (profileError) {
    console.error('Profile lookup failed:', profileError.message);
    throw httpError(500, 'Could not verify user access.');
  }

  return { user: data.user, profile: profile || null };
}

async function requireAdmin(req) {
  const { user, profile } = await requireUser(req);
  if (!profile || profile.role !== 'admin') {
    throw httpError(403, 'Only administrators can manage event flyers.');
  }
  return user;
}

function normaliseEventScope(eventId) {
  if (typeof eventId === 'string' && /^[0-9a-f-]{20,40}$/i.test(eventId)) {
    return eventId;
  }
  return 'new';
}

app.get('/api/health', (_req, res) => {
  const missing = missingFlyerEnv();
  res.json({
    ok: true,
    storageConfigured: Boolean(s3 && FILEBASE_BUCKET),
    authConfigured: Boolean(supabaseAdmin),
    flyerUploadConfigured: missing.length === 0,
    missingEnv: missing,
  });
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FLYER_BYTES, files: 1 },
});

function multerUploadSingle(req, res) {
  return new Promise((resolve, reject) => {
    upload.single('file')(req, res, (err) => {
      if (!err) return resolve();
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return reject(httpError(400, 'Image is too large. Maximum size is 5 MB.'));
        }
        return reject(httpError(400, `Upload error: ${err.message}`));
      }
      return reject(err);
    });
  });
}

function extensionForUpload(file) {
  const ext = ALLOWED_IMAGE_TYPES[file.mimetype];
  if (ext) return ext;
  const name = String(file.originalname || '').toLowerCase();
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'jpg';
  if (name.endsWith('.png')) return 'png';
  if (name.endsWith('.webp')) return 'webp';
  return null;
}

function contentTypeForExt(ext) {
  if (ext === 'jpg') return 'image/jpeg';
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  return 'application/octet-stream';
}

function isSafeFlyerPath(filePath) {
  return typeof filePath === 'string'
    && filePath.length > 0
    && filePath.length <= 300
    && filePath.startsWith('events/')
    && !filePath.includes('..')
    && !filePath.includes('\\')
    && !filePath.includes('\0');
}

async function streamToBuffer(body) {
  if (!body) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (typeof body.transformToByteArray === 'function') {
    const arr = await body.transformToByteArray();
    return Buffer.from(arr);
  }
  // Node readable stream
  const chunks = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

// Upload flyer server-side to Filebase (no browser-to-Filebase request, no presigned URL).
app.post('/api/events/upload-flyer', async (req, res, next) => {
  try {
    await requireAdmin(req);

    if (!s3 || !FILEBASE_BUCKET) {
      const missing = missingFlyerEnv().filter((name) => name.startsWith('FILEBASE_'));
      const detail = missing.length ? ` Missing: ${missing.join(', ')}.` : '';
      throw httpError(500, `Filebase storage is not configured.${detail}`);
    }

    await multerUploadSingle(req, res);

    const file = req.file;
    if (!file) throw httpError(400, 'No image file was provided.');
    if (!Number.isFinite(file.size) || file.size <= 0) throw httpError(400, 'The selected file is empty.');
    if (file.size > MAX_FLYER_BYTES) throw httpError(400, 'Image is too large. Maximum size is 5 MB.');

    const extension = extensionForUpload(file);
    if (!extension) {
      throw httpError(400, 'Unsupported image type. Please upload a JPG, PNG or WebP file.');
    }

    const safeBase = String(file.originalname || 'flyer')
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-z0-9-_]+/gi, '-')
      .slice(0, 40)
      .toLowerCase() || 'flyer';

    const eventId = typeof req.body?.eventId === 'string' ? req.body.eventId : '';
    const key = `events/${normaliseEventScope(eventId)}/${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${safeBase}.${extension}`;
    const contentType = ALLOWED_IMAGE_TYPES[file.mimetype] ? file.mimetype : contentTypeForExt(extension);

    try {
      await s3.send(new PutObjectCommand({
        Bucket: FILEBASE_BUCKET,
        Key: key,
        Body: file.buffer,
        ContentType: contentType,
        ContentLength: file.size,
      }));
    } catch (storageError) {
      console.error('Filebase upload failed:', {
        name: storageError?.name,
        message: storageError?.message,
        code: storageError?.Code || storageError?.code,
        httpStatusCode: storageError?.$metadata?.httpStatusCode,
      });
      throw httpError(502, 'The flyer could not be uploaded to storage. Please try again.');
    }

    const publicBase = FILEBASE_PUBLIC_BASE_URL || `${FILEBASE_ENDPOINT}/${FILEBASE_BUCKET}`;
    const fileUrl = `${publicBase}/${key}`;

    res.json({ fileUrl, filePath: key });
  } catch (error) {
    next(error);
  }
});

// Delete a flyer that belongs to the events/ prefix. Idempotent.
app.post('/api/events/delete-flyer', async (req, res, next) => {
  try {
    await requireAdmin(req);

    if (!s3 || !FILEBASE_BUCKET) {
      const missing = missingFlyerEnv().filter((name) => name.startsWith('FILEBASE_'));
      const detail = missing.length ? ` Missing: ${missing.join(', ')}.` : '';
      throw httpError(500, `Filebase storage is not configured.${detail}`);
    }

    const { filePath } = req.body || {};

    if (!isSafeFlyerPath(filePath)) {
      throw httpError(400, 'Invalid flyer path.');
    }

    try {
      await s3.send(new DeleteObjectCommand({ Bucket: FILEBASE_BUCKET, Key: filePath }));
    } catch (error) {
      if (error?.name !== 'NoSuchKey' && error?.$metadata?.httpStatusCode !== 404) {
        console.error('Filebase delete failed:', { name: error?.name, message: error?.message, code: error?.Code || error?.code, httpStatusCode: error?.$metadata?.httpStatusCode });
        throw httpError(502, 'The flyer could not be removed from storage. Please try again.');
      }
    }

    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// Secure private flyer delivery. No redirect to Filebase, no public bucket URL.
// AuthZ: published event flyer -> any signed-in member; unpublished -> admin only.
app.get('/api/events/flyer', async (req, res, next) => {
  try {
    const { user, profile } = await requireUser(req);

    if (!s3 || !FILEBASE_BUCKET) {
      const missing = missingFlyerEnv().filter((name) => name.startsWith('FILEBASE_'));
      const detail = missing.length ? ` Missing: ${missing.join(', ')}.` : '';
      throw httpError(500, `Filebase storage is not configured.${detail}`);
    }

    const filePath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!isSafeFlyerPath(filePath)) {
      throw httpError(400, 'Invalid flyer path.');
    }

    // Source of truth: event record tied to this object path.
    const { data: eventRow, error: eventError } = await supabaseAdmin
      .from('events')
      .select('id, is_published')
      .eq('flyer_path', filePath)
      .limit(1)
      .maybeSingle();

    if (eventError) {
      console.error('Flyer access lookup failed:', eventError.message);
      throw httpError(500, 'Could not verify flyer access.');
    }
    if (!eventRow) {
      throw httpError(404, 'Flyer not found.');
    }

    const isAdmin = profile?.role === 'admin';
    if (!eventRow.is_published && !isAdmin) {
      throw httpError(403, 'You do not have access to this flyer.');
    }

    let object;
    try {
      object = await s3.send(new GetObjectCommand({ Bucket: FILEBASE_BUCKET, Key: filePath }));
    } catch (storageError) {
      const status = storageError?.$metadata?.httpStatusCode;
      const code = storageError?.Code || storageError?.code || storageError?.name;
      if (status === 404 || code === 'NoSuchKey' || code === 'NotFound' || storageError?.name === 'NoSuchKey') {
        throw httpError(404, 'Flyer not found.');
      }
      console.error('Filebase get failed:', { name: storageError?.name, message: storageError?.message, code, httpStatusCode: status });
      throw httpError(502, 'The flyer could not be loaded from storage. Please try again.');
    }

    const ext = filePath.split('.').pop()?.toLowerCase();
    const contentType = object.ContentType || contentTypeForExt(ext) || 'application/octet-stream';
    res.setHeader('Content-Type', contentType);
    if (object.ContentLength != null) res.setHeader('Content-Length', String(object.ContentLength));
    // Private/auth-gated resource. Cache in browser to avoid refetching, but
    // keep private (never shared caches) since access is authorization-based.
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const body = object.Body;
    if (body && typeof body.pipe === 'function') {
      body.on('error', (streamErr) => {
        console.error('Flyer stream error:', streamErr?.message);
        if (!res.headersSent) res.status(502).json({ error: 'The flyer could not be loaded from storage. Please try again.' });
        else res.destroy(streamErr);
      });
      body.pipe(res);
      return;
    }

    const buffer = await streamToBuffer(body);
    res.end(buffer);
  } catch (error) {
    next(error);
  }
});

// Hook Supabase calls
app.post('/hooks/send-sms', async (req, res) => {
  try {
    console.log('=== Hook received ===');
    console.log('Headers:', JSON.stringify(req.headers, null, 2));

    const payload = req.body;
    const headers = req.headers;

    const secret = SUPABASE_HOOK_SECRET.replace('v1,whsec_', '');
    const wh = new Webhook(secret);
    const { user, sms } = wh.verify(payload, headers);

    const phone = user.phone;
    const otp = sms.otp;

    console.log(`Sending OTP ${otp} to ${phone}`);

    const response = await axios.post(
      'https://api.textbee.dev/api/v1/gateway/send-sms',
      {
        recipients: [phone],
        message: `Your Hephzibah code is: ${otp}`,
        deviceId: TEXTBEE_DEVICE_ID,
      },
      {
        headers: {
          'x-api-key': TEXTBEE_API_KEY,
          'Content-Type': 'application/json',
        },
      }
    );

    console.log('TextBee response:', response.data);

    // Fix the Content-Type error Supabase was complaining about
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error('SMS Hook Error:', error.message);
    return res.status(500).json({ error: error.message });
  }
});

// Clear API 404 (helps distinguish "wrong server/port" from auth/storage errors).
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API route not found. Check the backend URL and route path.' });
});

app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) console.error('API error:', err.message);
  res.status(status).json({ error: err.message || 'Unexpected server error' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Hephzibah backend running on port ${PORT}`));