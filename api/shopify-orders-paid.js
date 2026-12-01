'use strict';

/* Shopify orders/paid webhook: copies staged private designs to Google Drive. */
const crypto = require('crypto');
const { HttpError, sendJson, fail, methodNotAllowed } = require('../lib-security');
const designStorage = require('./designs')._playcase;

const MAX_WEBHOOK_BYTES = 2 * 1024 * 1024;
const REQUEST_ID_RE = /^pc_[A-Za-z0-9_-]{8,80}$/;

async function readRawBody(req) {
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > MAX_WEBHOOK_BYTES) throw new HttpError(413, 'La notificación supera el tamaño permitido.');
    return req.body;
  }
  if (typeof req.body === 'string') {
    const body = Buffer.from(req.body, 'utf8');
    if (body.length > MAX_WEBHOOK_BYTES) throw new HttpError(413, 'La notificación supera el tamaño permitido.');
    return body;
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const part = Buffer.from(chunk);
    total += part.length;
    if (total > MAX_WEBHOOK_BYTES) throw new HttpError(413, 'La notificación supera el tamaño permitido.');
    chunks.push(part);
  }
  return Buffer.concat(chunks, total);
}

function validSignature(rawBody, signature, secret) {
  if (!secret || typeof signature !== 'string') return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  const received = Buffer.from(signature, 'base64');
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

function orderNumber(order) {
  const name = String(order && order.name || '');
  const match = name.match(/#?(\d{1,20})$/);
  if (match) return match[1];
  const fallback = String(order && order.order_number || '');
  return /^\d{1,20}$/.test(fallback) ? fallback : '';
}

function designIdsFromOrder(order) {
  const ids = [];
  const seen = new Set();
  for (const item of Array.isArray(order && order.line_items) ? order.line_items : []) {
    for (const property of Array.isArray(item && item.properties) ? item.properties : []) {
      if (!property || property.name !== '_playcase_design_id') continue;
      const requestId = String(property.value || '');
      if (REQUEST_ID_RE.test(requestId) && !seen.has(requestId)) {
        ids.push(requestId);
        seen.add(requestId);
      }
    }
  }
  return ids;
}

async function processPaidOrder(order) {
  const orderId = String(order && order.id || '');
  const number = orderNumber(order);
  if (!/^\d{1,30}$/.test(orderId) || !number) {
    throw new HttpError(400, 'La notificación no contiene un número de pedido válido.');
  }

  const requestIds = designIdsFromOrder(order);
  if (!requestIds.length) return { processed: 0 };

  const config = designStorage.driveConfig();
  const accessToken = await designStorage.getAccessToken(config);
  let processed = 0;

  for (let index = 0; index < requestIds.length; index += 1) {
    const requestId = requestIds[index];
    const existing = await designStorage.existingFile(accessToken, config, requestId, fetch, orderId);
    if (existing && typeof existing.id === 'string') {
      await designStorage.deletePendingDesign(requestId);
      processed += 1;
      continue;
    }

    const staged = await designStorage.getPendingDesign(requestId);
    if (!staged) throw new HttpError(503, 'No se encontró un diseño temporal para un pedido pagado.');

    const image = designStorage.readPng({ headers: { 'content-type': 'image/png' } }, staged.png);
    const fileName = requestIds.length === 1
      ? 'Pedido ' + number + '.png'
      : 'Pedido ' + number + ' - ' + (index + 1) + '.png';
    await designStorage.uploadToDrive(staged.meta, image, staged.png, fetch, {
      id: orderId,
      number,
      fileName,
    });
    await designStorage.deletePendingDesign(requestId);
    processed += 1;
  }

  return { processed };
}

async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

  const secret = String(process.env.SHOPIFY_WEBHOOK_SECRET || '').trim();
  if (!secret) return sendJson(res, 503, { error: 'El webhook de Shopify aún no está configurado.' });

  try {
    const rawBody = await readRawBody(req);
    const signature = req.headers && req.headers['x-shopify-hmac-sha256'];
    if (!validSignature(rawBody, signature, secret)) {
      return sendJson(res, 401, { error: 'Firma del webhook no válida.' });
    }
    const topic = String(req.headers && req.headers['x-shopify-topic'] || '').toLowerCase();
    if (topic !== 'orders/paid') return sendJson(res, 400, { error: 'Evento de Shopify no admitido.' });

    const order = JSON.parse(rawBody.toString('utf8'));
    const result = await processPaidOrder(order);
    return sendJson(res, 200, { ok: true, processed: result.processed });
  } catch (error) {
    return fail(res, error, 'No se pudo procesar el pedido pagado.');
  }
}

handler.config = { api: { bodyParser: false } };
handler._test = { readRawBody, validSignature, orderNumber, designIdsFromOrder, processPaidOrder };

module.exports = handler;
