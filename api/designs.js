'use strict';

/* Playcase · /api/designs — guarda PNGs privados en Google Drive. */
const {
  preflight, checkRequestOrigin, sendJson, fail, methodNotAllowed,
  rateLimit, cleanText, detectImageType, HttpError,
} = require('../lib-security');
const crypto = require('crypto');

const METHODS = ['POST', 'OPTIONS'];
const MAX_DESIGN_BYTES = 4 * 1024 * 1024;
const PENDING_TTL_DAYS = 30;
const REQUEST_ID_RE = /^pc_[A-Za-z0-9_-]{8,80}$/;
let cachedAccessToken = '';
let cachedAccessTokenUntil = 0;
let tokenPromise = null;
let blobSdkPromise = null;

function saveAfterPaymentEnabled() {
  return String(process.env.PLAYCASE_SAVE_AFTER_PAYMENT || '').trim().toLowerCase() === 'true';
}

async function getBlobSdk() {
  if (!blobSdkPromise) blobSdkPromise = import('@vercel/blob');
  return blobSdkPromise;
}

function pendingPath(requestId) {
  if (!REQUEST_ID_RE.test(String(requestId || ''))) {
    throw new HttpError(400, 'La referencia del diseño no es válida.');
  }
  return 'pending-designs/' + requestId + '.png';
}

async function savePendingDesign(meta, png) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    throw new HttpError(503, 'El almacenamiento privado temporal aún no está configurado.');
  }
  try {
    const { put } = await getBlobSdk();
    const common = {
      access: 'private',
      addRandomSuffix: false,
      allowOverwrite: true,
      ttlDays: PENDING_TTL_DAYS,
    };
    await put(pendingPath(meta.requestId), png, { ...common, contentType: 'image/png' });
    await put(pendingPath(meta.requestId).replace(/\.png$/, '.json'), Buffer.from(JSON.stringify(meta)), {
      ...common,
      contentType: 'application/json',
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, 'No se pudo guardar temporalmente el diseño. Inténtalo de nuevo.');
  }
}

async function getPendingDesign(requestId) {
  try {
    const { get } = await getBlobSdk();
    const [imageResult, metadataResult] = await Promise.all([
      get(pendingPath(requestId), { access: 'private', useCache: false }),
      get(pendingPath(requestId).replace(/\.png$/, '.json'), { access: 'private', useCache: false }),
    ]);
    if (!imageResult || imageResult.statusCode !== 200 || !imageResult.stream ||
        !metadataResult || metadataResult.statusCode !== 200 || !metadataResult.stream) return null;
    const [imageBuffer, metadataBuffer] = await Promise.all([
      new Response(imageResult.stream).arrayBuffer(),
      new Response(metadataResult.stream).arrayBuffer(),
    ]);
    const meta = JSON.parse(Buffer.from(metadataBuffer).toString('utf8'));
    if (!meta || meta.requestId !== requestId) return null;
    return { png: Buffer.from(imageBuffer), meta };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, 'No se pudo recuperar el diseño temporal.');
  }
}

async function deletePendingDesign(requestId) {
  try {
    const { del } = await getBlobSdk();
    await del([pendingPath(requestId), pendingPath(requestId).replace(/\.png$/, '.json')]);
  } catch (error) {
    // The automatic 30-day expiration is a backstop if immediate deletion fails.
    console.error('PLAYCASE: no se pudo borrar el diseño temporal', requestId);
  }
}

function driveConfig() {
  const clientId = String(process.env.PLAYCASE_DRIVE_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.PLAYCASE_DRIVE_CLIENT_SECRET || '').trim();
  const refreshToken = String(process.env.PLAYCASE_DRIVE_REFRESH_TOKEN || '').trim();
  const folderId = String(process.env.PLAYCASE_DRIVE_DESIGNS_FOLDER_ID || '').trim();
  if (!clientId || !clientSecret || !refreshToken || !/^[A-Za-z0-9_-]{10,200}$/.test(folderId)) {
    throw new HttpError(503, 'El guardado en Google Drive aún no está configurado.');
  }
  return { clientId, clientSecret, refreshToken, folderId };
}

function decodeHeader(value, maxLength) {
  try {
    return cleanText(decodeURIComponent(String(value || '')), maxLength);
  } catch (error) {
    return '';
  }
}

function readMetadata(req) {
  const headers = req.headers || {};
  const requestId = String(headers['x-playcase-request-id'] || '');
  if (!REQUEST_ID_RE.test(requestId)) throw new HttpError(400, 'La referencia del diseño no es válida.');

  const song = decodeHeader(headers['x-playcase-song'], 160);
  const artist = decodeHeader(headers['x-playcase-artist'], 160);
  const minute = decodeHeader(headers['x-playcase-minute'], 12);
  if (minute && !/^\d{1,3}:\d{2}$/.test(minute)) {
    throw new HttpError(400, 'El minuto de la canción no es válido.');
  }

  return { requestId, song, artist, minute };
}

async function readBody(req) {
  const declaredLength = Number(req.headers && req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_DESIGN_BYTES) {
    throw new HttpError(413, 'El PNG supera el límite de 4 MB.');
  }

  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > MAX_DESIGN_BYTES) throw new HttpError(413, 'El PNG supera el límite de 4 MB.');
    return req.body;
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const part = Buffer.from(chunk);
    total += part.length;
    if (total > MAX_DESIGN_BYTES) throw new HttpError(413, 'El PNG supera el límite de 4 MB.');
    chunks.push(part);
  }
  return Buffer.concat(chunks, total);
}

function readPng(req, buffer) {
  const contentType = String((req.headers || {})['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'image/png' || detectImageType(buffer) !== 'image/png' ||
      buffer.length < 24 || buffer.subarray(12, 16).toString('ascii') !== 'IHDR') {
    throw new HttpError(415, 'El archivo recibido no es un PNG válido.');
  }

  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width < 100 || width > 5000 || height < 100 || height > 5000) {
    throw new HttpError(400, 'Las dimensiones del diseño no son válidas.');
  }
  return { width, height };
}

async function getAccessToken(config, fetchImpl = fetch) {
  if (cachedAccessToken && cachedAccessTokenUntil > Date.now() + 30000) return cachedAccessToken;
  if (tokenPromise) return tokenPromise;

  tokenPromise = (async () => {
    const form = new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: config.refreshToken,
      grant_type: 'refresh_token',
    });
    let response;
    try {
      response = await fetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form,
        signal: AbortSignal.timeout(10000),
      });
    } catch (error) {
      throw new HttpError(502, 'No se pudo conectar con la autenticación de Google.');
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) {
      throw new HttpError(503, 'Las credenciales de Google Drive no son válidas o no tienen permiso de escritura.');
    }
    cachedAccessToken = String(data.access_token);
    cachedAccessTokenUntil = Date.now() + Math.max(60, Number(data.expires_in) || 3600) * 1000;
    return cachedAccessToken;
  })();

  try {
    return await tokenPromise;
  } finally {
    tokenPromise = null;
  }
}

function driveQueryUrl(folderId, requestId, orderId) {
  const clauses = [
    "'" + folderId + "' in parents",
    "appProperties has { key='playcaseRequestId' and value='" + requestId + "' }",
  ];
  if (orderId) clauses.push("appProperties has { key='playcaseOrderId' and value='" + orderId + "' }");
  clauses.push('trashed=false');
  const query = clauses.join(' and ');
  const url = new URL('https://www.googleapis.com/drive/v3/files');
  url.searchParams.set('q', query);
  url.searchParams.set('pageSize', '1');
  url.searchParams.set('fields', 'files(id,name,mimeType,size,createdTime)');
  url.searchParams.set('supportsAllDrives', 'true');
  url.searchParams.set('includeItemsFromAllDrives', 'true');
  return url;
}

async function existingFile(accessToken, config, requestId, fetchImpl = fetch, orderId = '') {
  const response = await fetchImpl(driveQueryUrl(config.folderId, requestId, orderId), {
    headers: { Authorization: 'Bearer ' + accessToken },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new HttpError(502, 'No se pudo comprobar si el diseño ya estaba guardado.');
  const data = await response.json().catch(() => ({}));
  return Array.isArray(data.files) ? data.files[0] || null : null;
}

function fileMetadata(config, meta, image, png, order = null) {
  const description = [
    'PLAYCASE diseño ' + meta.requestId,
    ...(order ? ['Pedido Shopify: ' + order.number, 'ID interno del pedido: ' + order.id] : []),
    'Artista: ' + (meta.artist || 'sin especificar'),
    'Canción: ' + (meta.song || 'sin especificar'),
    'Minuto: ' + (meta.minute || 'sin especificar'),
    'Dimensiones: ' + image.width + ' × ' + image.height,
    'Tamaño: ' + png.length + ' bytes',
  ].join('\n');

  return {
    name: order ? order.fileName : 'playcase-' + meta.requestId + '.png',
    mimeType: 'image/png',
    parents: [config.folderId],
    description,
    appProperties: {
      playcaseRequestId: meta.requestId,
      ...(order ? { playcaseOrderId: order.id } : {}),
    },
  };
}

async function uploadToDrive(meta, image, png, fetchImpl = fetch, order = null) {
  const config = driveConfig();
  const accessToken = await getAccessToken(config, fetchImpl);
  const existing = await existingFile(accessToken, config, meta.requestId, fetchImpl, order && order.id);
  if (existing && typeof existing.id === 'string') return existing;

  const boundary = 'playcase_' + crypto.randomBytes(16).toString('hex');
  const metadata = fileMetadata(config, meta, image, png, order);
  const body = Buffer.concat([
    Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: image/png\r\n\r\n'),
    png,
    Buffer.from('\r\n--' + boundary + '--'),
  ]);

  const url = new URL('https://www.googleapis.com/upload/drive/v3/files');
  url.searchParams.set('uploadType', 'multipart');
  url.searchParams.set('supportsAllDrives', 'true');
  url.searchParams.set('fields', 'id,name,mimeType,size,createdTime');

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        'Content-Type': 'multipart/related; boundary=' + boundary,
        'Content-Length': String(body.length),
      },
      body,
      signal: AbortSignal.timeout(20000),
    });
  } catch (error) {
    throw new HttpError(502, 'No se pudo conectar con Google Drive para guardar el diseño.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || typeof data.id !== 'string' || !/^[A-Za-z0-9_-]{10,200}$/.test(data.id)) {
    throw new HttpError(502, 'Google Drive no pudo guardar el diseño. Inténtalo de nuevo.');
  }
  return data;
}

async function handler(req, res) {
  if (preflight(req, res, METHODS)) return;

  const origin = checkRequestOrigin(req);
  if (!origin.ok || !origin.origin || !origin.sameOrigin) {
    return sendJson(res, 403, { error: 'Origen no permitido para guardar diseños.' });
  }
  if (req.method !== 'POST') return methodNotAllowed(res, METHODS);
  if (!rateLimit(req, res, { name: 'design-save', limit: 12, windowMs: 60000 })) {
    return sendJson(res, 429, { error: 'Se han enviado demasiados diseños. Espera un minuto.' });
  }

  try {
    const meta = readMetadata(req);
    const png = await readBody(req);
    if (!png.length) throw new HttpError(400, 'No se recibió ningún PNG.');
    const image = readPng(req, png);
    const file = saveAfterPaymentEnabled()
      ? await savePendingDesign(meta, png)
      : await uploadToDrive(meta, image, png);
    sendJson(res, 200, {
      saved: true,
      requestId: meta.requestId,
      designId: saveAfterPaymentEnabled() ? meta.requestId : file.id,
      image: { mimeType: 'image/png', size: png.length, width: image.width, height: image.height },
    });
  } catch (error) {
    fail(res, error, 'No se pudo guardar el diseño.');
  }
}

handler.config = { api: { bodyParser: false } };
handler._playcase = {
  readPng,
  driveConfig,
  getAccessToken,
  existingFile,
  uploadToDrive,
  getPendingDesign,
  deletePendingDesign,
};
handler._test = { readBody, readMetadata, readPng, driveConfig, fileMetadata, driveQueryUrl, getAccessToken, existingFile, uploadToDrive, resetTokenCache() { cachedAccessToken = ''; cachedAccessTokenUntil = 0; tokenPromise = null; } };
module.exports = handler;
