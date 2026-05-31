const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

const tabs = {
  requests: 'Requests',
  reviews: 'Reviews',
  servicePrices: 'ServicePrices',
  categoryPrices: 'CategoryPrices',
  payments: 'Payments'
};

const headers = {
  requests: ['id', 'user_id', 'service', 'message', 'form_name', 'form_phone', 'status', 'reply', 'created_at'],
  reviews: ['id', 'author', 'rating', 'text', 'created_at'],
  servicePrices: ['service_key', 'price'],
  categoryPrices: ['category_key', 'item_name', 'price'],
  payments: ['id', 'user_id', 'amount', 'method', 'status', 'customer_name', 'customer_phone', 'created_at']
};

function base64url(value) {
  return Buffer.from(value)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function normalizePrivateKey(value) {
  return value ? value.replace(/\\n/g, '\n') : '';
}

function readJsonFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_error) {
    return {};
  }
}

function createGoogleSheetsSync({ all, run }) {
  const localConfig = readJsonFile(path.join(__dirname, 'google-sheets-config.json'));
  const serviceAccount = readJsonFile(path.join(__dirname, 'google-service-account.json'));
  const config = {
    enabled: process.env.GOOGLE_SHEETS_ENABLED === 'true' || localConfig.enabled === true,
    spreadsheetId: process.env.GOOGLE_SHEETS_SPREADSHEET_ID || localConfig.spreadsheetId || '',
    clientEmail: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || serviceAccount.client_email || '',
    privateKey: normalizePrivateKey(process.env.GOOGLE_PRIVATE_KEY || serviceAccount.private_key || '')
  };

  let tokenCache = null;
  let pushTimer = null;
  let lastError = '';
  let lastSyncAt = '';

  function isConfigured() {
    return Boolean(config.enabled && config.spreadsheetId && config.clientEmail && config.privateKey);
  }

  async function getAccessToken() {
    const now = Math.floor(Date.now() / 1000);
    if (tokenCache && tokenCache.expiresAt - 60 > now) return tokenCache.accessToken;

    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claim = base64url(JSON.stringify({
      iss: config.clientEmail,
      scope: SHEETS_SCOPE,
      aud: TOKEN_URL,
      exp: now + 3600,
      iat: now
    }));
    const unsigned = `${header}.${claim}`;
    const signature = crypto
      .createSign('RSA-SHA256')
      .update(unsigned)
      .sign(config.privateKey, 'base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${signature}`
      })
    });

    const data = await response.json();
    if (!response.ok) throw new Error(data.error_description || data.error || 'Google auth error');

    tokenCache = {
      accessToken: data.access_token,
      expiresAt: now + Number(data.expires_in || 3600)
    };
    return tokenCache.accessToken;
  }

  async function sheetsRequest(method, path, body) {
    if (!isConfigured()) return null;
    const token = await getAccessToken();
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${config.spreadsheetId}${path}`;
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error?.message || 'Google Sheets request failed');
    return data;
  }

  async function ensureSheets() {
    const data = await sheetsRequest('GET', '?fields=sheets.properties.title');
    const existing = new Set((data?.sheets || []).map(sheet => sheet.properties?.title).filter(Boolean));
    const requests = Object.values(tabs)
      .filter(title => !existing.has(title))
      .map(title => ({ addSheet: { properties: { title } } }));

    if (requests.length) {
      await sheetsRequest('POST', ':batchUpdate', { requests });
    }
  }

  function cell(value) {
    if (value == null) return '';
    return String(value);
  }

  async function replaceSheet(tabName, rows) {
    const range = `${tabName}!A1:Z`;
    await sheetsRequest('POST', `/values/${encodeURIComponent(range)}:clear`, {});
    await sheetsRequest(
      'PUT',
      `/values/${encodeURIComponent(range)}?valueInputOption=RAW`,
      { values: rows }
    );
  }

  async function readSheet(tabName) {
    const range = `${tabName}!A1:Z`;
    const data = await sheetsRequest('GET', `/values/${encodeURIComponent(range)}`);
    return data?.values || [];
  }

  function mapRows(values) {
    const [head = [], ...rows] = values;
    return rows
      .filter(row => row.some(Boolean))
      .map(row => Object.fromEntries(head.map((name, index) => [name, row[index] || ''])));
  }

  async function pushAll() {
    if (!isConfigured()) return status();
    await ensureSheets();

    const [requestRows, reviewRows, serviceRows, categoryRows, paymentRows] = await Promise.all([
      all(`SELECT id, user_id, service, message, form_name, form_phone, status, reply, created_at FROM requests ORDER BY id DESC`),
      all(`SELECT id, author, rating, text, created_at FROM reviews ORDER BY id DESC`),
      all(`SELECT service_key, price FROM service_prices ORDER BY service_key`),
      all(`SELECT category_key, item_name, price FROM category_prices ORDER BY category_key, item_name`),
      all(`SELECT id, user_id, amount, method, status, customer_name, customer_phone, created_at FROM payments ORDER BY id DESC`)
    ]);

    await replaceSheet(tabs.requests, [headers.requests, ...requestRows.map(row => headers.requests.map(key => cell(row[key])))]);
    await replaceSheet(tabs.reviews, [headers.reviews, ...reviewRows.map(row => headers.reviews.map(key => cell(row[key])))]);
    await replaceSheet(tabs.servicePrices, [headers.servicePrices, ...serviceRows.map(row => headers.servicePrices.map(key => cell(row[key])))]);
    await replaceSheet(tabs.categoryPrices, [headers.categoryPrices, ...categoryRows.map(row => headers.categoryPrices.map(key => cell(row[key])))]);
    await replaceSheet(tabs.payments, [headers.payments, ...paymentRows.map(row => headers.payments.map(key => cell(row[key])))]);

    lastError = '';
    lastSyncAt = new Date().toISOString();
    return status();
  }

  async function pullIntoDb() {
    if (!isConfigured()) return status();
    await ensureSheets();

    const [requestValues, reviewValues, serviceValues, categoryValues] = await Promise.all([
      readSheet(tabs.requests),
      readSheet(tabs.reviews),
      readSheet(tabs.servicePrices),
      readSheet(tabs.categoryPrices)
    ]);

    for (const row of mapRows(serviceValues)) {
      const price = Number(row.price);
      if (row.service_key && Number.isFinite(price) && price > 0) {
        await run(`INSERT INTO service_prices (service_key, price) VALUES (?, ?)
          ON CONFLICT(service_key) DO UPDATE SET price = excluded.price`, [row.service_key, price]);
      }
    }

    for (const row of mapRows(categoryValues)) {
      const price = Number(row.price);
      if (row.category_key && row.item_name && Number.isFinite(price) && price > 0) {
        await run(`INSERT INTO category_prices (category_key, item_name, price) VALUES (?, ?, ?)
          ON CONFLICT(category_key, item_name) DO UPDATE SET price = excluded.price`, [row.category_key, row.item_name, price]);
      }
    }

    for (const row of mapRows(requestValues)) {
      const id = Number(row.id);
      if (Number.isInteger(id) && id > 0) {
        await run(`UPDATE requests SET status = ?, reply = ? WHERE id = ?`, [row.status || 'Новая', row.reply || '', id]);
      }
    }

    for (const row of mapRows(reviewValues)) {
      const id = Number(row.id);
      const rating = Math.min(5, Math.max(1, Number(row.rating) || 5));
      if (Number.isInteger(id) && id > 0) {
        await run(`UPDATE reviews SET rating = ?, text = ? WHERE id = ?`, [rating, row.text || '', id]);
      }
    }

    lastError = '';
    lastSyncAt = new Date().toISOString();
    return status();
  }

  function schedulePush() {
    if (!isConfigured()) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      pushAll().catch(error => {
        lastError = error.message;
      });
    }, 1200);
  }

  async function tryPullOnBoot() {
    if (!isConfigured()) return status();
    try {
      return await pullIntoDb();
    } catch (error) {
      lastError = error.message;
      return status();
    }
  }

  function status() {
    return {
      enabled: config.enabled,
      configured: isConfigured(),
      spreadsheetId: config.spreadsheetId ? `${config.spreadsheetId.slice(0, 6)}...` : '',
      tabs,
      lastSyncAt,
      lastError
    };
  }

  return {
    status,
    pushAll,
    pullIntoDb,
    schedulePush,
    tryPullOnBoot
  };
}

module.exports = { createGoogleSheetsSync };
