const { promisify } = require('node:util');
const {
  createHash,
  randomBytes,
  randomUUID,
  scrypt: scryptCallback
} = require('node:crypto');
const { MongoClient } = require('mongodb');
const seed = require('../api-seed-data.json');

const scrypt = promisify(scryptCallback);
const SESSION_COOKIE = 'construction_connect_session';
const SESSION_DAYS = 30;
const MAX_BODY_BYTES = 64 * 1024;
const loginAttempts = new Map();
let mongoClient;
let dbPromise;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function getDatabase() {
  if (!process.env.MONGODB_URI) {
    throw new HttpError(503, 'The backend is not configured. Set MONGODB_URI in your environment.');
  }

  if (!dbPromise) {
    mongoClient = new MongoClient(process.env.MONGODB_URI, {
      serverSelectionTimeoutMS: 10000,
      maxPoolSize: 10
    });
    dbPromise = mongoClient.connect().then(async () => {
      const database = mongoClient.db(process.env.MONGODB_DB || 'construction_connect');
      await Promise.all([
        database.collection('users').createIndex({ email: 1 }, { unique: true }),
        database.collection('sessions').createIndex({ tokenHash: 1 }, { unique: true }),
        database.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
        database.collection('manufacturers').createIndex({ id: 1 }, { unique: true }),
        database.collection('products').createIndex({ id: 1 }, { unique: true }),
        database.collection('designs').createIndex({ id: 1 }, { unique: true }),
        database.collection('orders').createIndex({ id: 1 }, { unique: true }),
        database.collection('submissions').createIndex({ createdAt: -1 })
      ]);
      await Promise.all([
        database.collection('manufacturers').bulkWrite(seed.manufacturers.map((item) => ({
          updateOne: {
            filter: { id: item.id },
            update: { $setOnInsert: { ...item, isSeed: true } },
            upsert: true
          }
        }))),
        database.collection('products').bulkWrite(seed.products.map((item) => ({
          updateOne: {
            filter: { id: item.id },
            update: { $setOnInsert: { ...item, isSeed: true } },
            upsert: true
          }
        }))),
        database.collection('designs').bulkWrite(seed.designs.map((item) => ({
          updateOne: {
            filter: { id: item.id },
            update: { $setOnInsert: { ...item, isSeed: true } },
            upsert: true
          }
        })))
      ]);
      return database;
    }).catch((error) => {
      dbPromise = null;
      mongoClient = null;
      throw error;
    });
  }

  return dbPromise;
}

function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  });
  res.end(JSON.stringify(payload));
}

function cookieValue(req, name) {
  const cookies = req.headers.cookie || '';
  for (const part of cookies.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      return decodeURIComponent(part.slice(separator + 1).trim());
    }
  }
  return null;
}

function sessionCookie(token, maxAge) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`
  ];
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL) parts.push('Secure');
  return parts.join('; ');
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function publicUser(user, manufacturer) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    manufacturerId: user.manufacturerId || null,
    manufacturerName: manufacturer ? manufacturer.name : null,
    category: user.category || null,
    location: user.location || null
  };
}

async function getUser(req, db) {
  const token = cookieValue(req, SESSION_COOKIE);
  if (!token) return null;
  const session = await db.collection('sessions').findOne({
    tokenHash: hashToken(token),
    expiresAt: { $gt: new Date() }
  });
  if (!session) return null;
  return db.collection('users').findOne({ id: session.userId });
}

async function requireUser(req, db, role) {
  const user = await getUser(req, db);
  if (!user) throw new HttpError(401, 'Please sign in to continue.');
  if (role && user.role !== role) {
    throw new HttpError(403, 'This action is not available for your account type.');
  }
  return user;
}

async function readJson(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    if (Buffer.byteLength(req.body) > MAX_BODY_BYTES) throw new HttpError(413, 'Request is too large.');
    try {
      return JSON.parse(req.body || '{}');
    } catch {
      throw new HttpError(400, 'Request body must be valid JSON.');
    }
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Request is too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON.');
  }
}

function verifySameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return;
  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    throw new HttpError(403, 'Invalid request origin.');
  }
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (parsedOrigin.host !== host) throw new HttpError(403, 'Cross-origin requests are not allowed.');
}

function normalizeText(value, label, maxLength = 200) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
    throw new HttpError(400, `${label} is required and must be at most ${maxLength} characters.`);
  }
  return value.trim();
}

function validEmail(value) {
  const email = normalizeText(value, 'Email', 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Enter a valid email address.');
  return email;
}

function publicManufacturer(manufacturer) {
  const { _id, ownerId, isSeed, ...result } = manufacturer;
  return result;
}

function publicDesign(design) {
  const { _id, userId, email, isSeed, ...result } = design;
  if (Array.isArray(result.bids)) {
    result.bids = result.bids.map(({ bidderId, ...bid }) => bid);
  }
  return result;
}

async function createSession(db, user, res) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  await db.collection('sessions').insertOne({
    tokenHash: hashToken(token),
    userId: user.id,
    createdAt: new Date(),
    expiresAt
  });
  res.setHeader('Set-Cookie', sessionCookie(token, SESSION_DAYS * 24 * 60 * 60));
}

function checkLoginRate(req) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const attempt = loginAttempts.get(ip);
  if (attempt && attempt.until > now && attempt.count >= 10) {
    throw new HttpError(429, 'Too many sign-in attempts. Try again in a few minutes.');
  }
  if (!attempt || attempt.until <= now) loginAttempts.set(ip, { count: 1, until: now + 10 * 60 * 1000 });
  else attempt.count += 1;
}

async function handleAuth(req, res, db, action) {
  if (req.method === 'GET' && action === 'me') {
    const user = await getUser(req, db);
    if (!user) return sendJson(res, 200, { user: null });
    const manufacturer = user.manufacturerId
      ? await db.collection('manufacturers').findOne({ id: user.manufacturerId })
      : null;
    return sendJson(res, 200, { user: publicUser(user, manufacturer) });
  }

  if (req.method === 'POST' && action === 'logout') {
    const token = cookieValue(req, SESSION_COOKIE);
    if (token) await db.collection('sessions').deleteOne({ tokenHash: hashToken(token) });
    return sendJson(res, 200, { success: true }, {
      'Set-Cookie': sessionCookie('', 0)
    });
  }

  if (req.method !== 'POST' || !['signup', 'login'].includes(action)) {
    throw new HttpError(404, 'Route not found.');
  }

  const body = await readJson(req);
  const email = validEmail(body.email);
  const password = typeof body.password === 'string' ? body.password : '';
  if (password.length < 12 || password.length > 128) {
    throw new HttpError(400, 'Password must be between 12 and 128 characters.');
  }
  checkLoginRate(req);

  if (action === 'login') {
    const user = await db.collection('users').findOne({ email });
    const expectedHash = user ? Buffer.from(user.passwordHash, 'hex') : Buffer.alloc(64);
    const salt = user ? user.passwordSalt : 'construction-connect-invalid-account';
    const submittedHash = await scrypt(password, salt, 64);
    const matches = expectedHash.length === submittedHash.length
      && require('node:crypto').timingSafeEqual(expectedHash, submittedHash);
    if (!user || !matches) throw new HttpError(401, 'Email or password is incorrect.');
    if (body.role && body.role !== user.role) {
      throw new HttpError(403, 'Choose the portal that matches your account.');
    }
    const manufacturer = user.manufacturerId
      ? await db.collection('manufacturers').findOne({ id: user.manufacturerId })
      : null;
    await createSession(db, user, res);
    return sendJson(res, 200, { user: publicUser(user, manufacturer) });
  }

  const role = body.role;
  if (!['manufacturer', 'retailer'].includes(role)) throw new HttpError(400, 'Choose a valid account type.');
  const name = normalizeText(body.name, 'Name', 100);
  const userId = randomUUID();
  const salt = randomBytes(16).toString('hex');
  const passwordHash = (await scrypt(password, salt, 64)).toString('hex');
  const user = {
    id: userId,
    name,
    email,
    role,
    passwordSalt: salt,
    passwordHash,
    createdAt: new Date()
  };
  let manufacturer = null;

  if (role === 'manufacturer') {
    user.category = normalizeText(body.category, 'Manufacturing sector', 80);
    user.location = normalizeText(body.location, 'Factory location', 120);
    user.manufacturerId = `mfr-${randomUUID()}`;
    manufacturer = {
      id: user.manufacturerId,
      ownerId: user.id,
      name,
      tagline: 'Zimbabwean manufacturer on Construction Connect',
      category: user.category,
      location: user.location,
      email,
      verified: false,
      about: 'Newly registered manufacturer on Construction Connect.',
      logoText: name.split(/\s+/).map((part) => part[0]).join('').substring(0, 3).toUpperCase(),
      rating: 5,
      reviewsCount: 0,
      isSeed: false,
      createdAt: new Date()
    };
  }

  try {
    await db.collection('users').insertOne(user);
    if (manufacturer) await db.collection('manufacturers').insertOne(manufacturer);
  } catch (error) {
    if (error.code === 11000) throw new HttpError(409, 'An account with this email already exists.');
    if (manufacturer) await db.collection('users').deleteOne({ id: user.id });
    throw error;
  }

  await createSession(db, user, res);
  return sendJson(res, 201, { user: publicUser(user, manufacturer) });
}

async function handleDashboard(req, res, db) {
  if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
  const user = await requireUser(req, db);
  const ordersCollection = db.collection('orders');
  const submissionsCollection = db.collection('submissions');
  let orders;

  if (user.role === 'retailer') {
    orders = await ordersCollection.find({ userId: user.id }).sort({ createdAt: -1 }).toArray();
  } else {
    const ownedProducts = await db.collection('products')
      .find({ ownerId: user.id }, { projection: { id: 1 } }).toArray();
    const productIds = ownedProducts.map((product) => product.id);
    orders = productIds.length
      ? await ordersCollection.find({ 'items.productId': { $in: productIds } }).sort({ createdAt: -1 }).toArray()
      : [];
  }

  const submissionFilter = user.role === 'manufacturer'
    ? { manufacturerId: user.manufacturerId }
    : { userId: user.id };
  const submissions = await submissionsCollection.find(submissionFilter)
    .sort({ createdAt: -1 }).limit(100).toArray();
  return sendJson(res, 200, {
    orders: orders.map(({ _id, userId, ...order }) => order),
    submissions: submissions.map(({ _id, userId, ...submission }) => submission)
  });
}

async function handleCatalog(req, res, db) {
  if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
  const [manufacturers, products, designs] = await Promise.all([
    db.collection('manufacturers').find({ isSeed: { $ne: true } }).toArray(),
    db.collection('products').find({ isSeed: { $ne: true } }).toArray(),
    db.collection('designs').find({ isSeed: { $ne: true } }).sort({ createdAt: -1 }).toArray()
  ]);
  return sendJson(res, 200, {
    manufacturers: manufacturers.map(publicManufacturer),
    products: products.map(({ _id, ownerId, ...product }) => product),
    designs: designs.map(publicDesign)
  });
}

async function handleProducts(req, res, db, segments) {
  const products = db.collection('products');
  if (segments.length === 1 && req.method === 'POST') {
    const user = await requireUser(req, db, 'manufacturer');
    const body = await readJson(req);
    const name = normalizeText(body.name, 'Product name', 120);
    const category = normalizeText(body.category, 'Category', 80);
    const unit = normalizeText(body.unit, 'Unit', 80);
    const price = Number(body.price);
    const moq = Number(body.moq);
    const stockQty = Number(body.stockQty);
    if (!Number.isFinite(price) || price <= 0 || !Number.isInteger(moq) || moq < 1
      || !Number.isInteger(stockQty) || stockQty < 0) {
      throw new HttpError(400, 'Enter a positive price, valid MOQ, and non-negative stock quantity.');
    }
    const manufacturer = await db.collection('manufacturers').findOne({
      id: user.manufacturerId,
      ownerId: user.id
    });
    if (!manufacturer) throw new HttpError(403, 'Your manufacturer profile is not available.');
    const product = {
      id: `prd-${randomUUID()}`,
      ownerId: user.id,
      mfrId: manufacturer.id,
      mfrName: manufacturer.name,
      name,
      category,
      price,
      unit,
      moq,
      stockQty,
      specs: typeof body.specs === 'string' ? body.specs.trim().slice(0, 2000) : '',
      badge: 'Direct Factory Price',
      isSeed: false,
      createdAt: new Date()
    };
    await products.insertOne(product);
    const { _id, ownerId, ...result } = product;
    return sendJson(res, 201, { product: result });
  }

  if (segments.length === 2 && req.method === 'DELETE') {
    const user = await requireUser(req, db, 'manufacturer');
    const result = await products.deleteOne({
      id: segments[1],
      ownerId: user.id,
      isSeed: { $ne: true }
    });
    if (!result.deletedCount) throw new HttpError(404, 'Product not found or you do not own it.');
    return sendJson(res, 200, { success: true });
  }
  throw new HttpError(404, 'Route not found.');
}

async function handleDesigns(req, res, db, segments) {
  const designs = db.collection('designs');
  if (segments.length === 1 && req.method === 'POST') {
    const user = await requireUser(req, db, 'retailer');
    const body = await readJson(req);
    const design = {
      id: `ds-${randomUUID()}`,
      userId: user.id,
      title: normalizeText(body.title, 'Project title', 160),
      clientName: user.name,
      category: normalizeText(body.category, 'Category', 80),
      budget: normalizeText(body.budget, 'Budget', 100),
      quantity: normalizeText(body.quantity, 'Quantity', 100),
      email: user.email,
      location: normalizeText(body.location, 'Location', 160),
      description: normalizeText(body.description, 'Specifications', 4000),
      status: 'Open for Bids',
      createdAt: new Date(),
      bids: [],
      isSeed: false
    };
    await designs.insertOne(design);
    return sendJson(res, 201, { design: publicDesign(design) });
  }

  if (segments.length === 3 && segments[2] === 'bids' && req.method === 'POST') {
    const user = await requireUser(req, db, 'manufacturer');
    const body = await readJson(req);
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new HttpError(400, 'Bid amount must be greater than zero.');
    const manufacturer = await db.collection('manufacturers').findOne({
      id: user.manufacturerId,
      ownerId: user.id
    });
    if (!manufacturer) throw new HttpError(403, 'Your manufacturer profile is not available.');
    const bid = {
      id: `bid-${randomUUID()}`,
      bidderId: user.id,
      mfrName: manufacturer.name,
      amount,
      timeline: normalizeText(body.timeline, 'Timeline', 160),
      notes: normalizeText(body.notes, 'Bid notes', 2000),
      createdAt: new Date()
    };
    const result = await designs.findOneAndUpdate(
      { id: segments[1], 'bids.bidderId': { $ne: user.id } },
      { $push: { bids: bid } },
      { returnDocument: 'after' }
    );
    if (!result) {
      const exists = await designs.findOne({ id: segments[1] }, { projection: { id: 1 } });
      if (!exists) throw new HttpError(404, 'Design request not found.');
      throw new HttpError(409, 'Your company has already submitted a bid for this request.');
    }
    return sendJson(res, 201, { design: publicDesign(result) });
  }
  throw new HttpError(404, 'Route not found.');
}

async function handleOrders(req, res, db) {
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
  const user = await requireUser(req, db, 'retailer');
  const body = await readJson(req);
  const customerName = normalizeText(body.customerName, 'Purchasing officer', 100);
  const company = normalizeText(body.company, 'Company', 160);
  const phone = normalizeText(body.phone, 'Phone number', 40);
  const email = validEmail(body.email);
  const deliveryAddress = normalizeText(body.deliveryAddress, 'Delivery address', 500);
  const paymentMethod = normalizeText(body.paymentMethod, 'Payment method', 100);
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 50) {
    throw new HttpError(400, 'Your cart must contain between 1 and 50 products.');
  }
  const quantities = new Map();
  for (const item of body.items) {
    const productId = normalizeText(item.productId, 'Product', 100);
    const quantity = Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000000) {
      throw new HttpError(400, 'Product quantities must be positive whole numbers.');
    }
    quantities.set(productId, (quantities.get(productId) || 0) + quantity);
  }
  const products = await db.collection('products')
    .find({ id: { $in: [...quantities.keys()] } }).toArray();
  if (products.length !== quantities.size) throw new HttpError(400, 'One or more cart products are unavailable.');
  const items = products.map((product) => {
    const quantity = quantities.get(product.id);
    if (quantity < product.moq) throw new HttpError(400, `${product.name} has a minimum order of ${product.moq}.`);
    if (product.stockQty < quantity) throw new HttpError(400, `${product.name} does not have enough stock for this order.`);
    return {
      productId: product.id,
      name: product.name,
      mfrId: product.mfrId,
      mfrName: product.mfrName,
      price: product.price,
      unit: product.unit,
      quantity
    };
  });
  const totalAmount = items.reduce((total, item) => total + item.price * item.quantity, 0);
  const order = {
    id: `ORD-${randomBytes(4).toString('hex').toUpperCase()}`,
    userId: user.id,
    customerName,
    company,
    phone,
    email,
    deliveryAddress,
    paymentMethod,
    notes: typeof body.notes === 'string' ? body.notes.trim().slice(0, 2000) : '',
    items,
    totalAmount: Number(totalAmount.toFixed(2)),
    status: 'Pending Review',
    createdAt: new Date()
  };
  await db.collection('orders').insertOne(order);
  const { _id, userId, ...result } = order;
  return sendJson(res, 201, { order: result });
}

async function handleSubmissions(req, res, db) {
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
  const body = await readJson(req);
  const formType = normalizeText(body.formType, 'Submission type', 100);
  if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
    throw new HttpError(400, 'Submission data is required.');
  }
  if (Object.keys(body.data).some((key) => /password|secret|token/i.test(key))) {
    throw new HttpError(400, 'Sensitive authentication data cannot be submitted.');
  }
  const user = await getUser(req, db);
  const manufacturerId = typeof body.manufacturerId === 'string' ? body.manufacturerId : null;
  if (manufacturerId && !await db.collection('manufacturers').findOne({ id: manufacturerId })) {
    throw new HttpError(404, 'Manufacturer not found.');
  }
  const submission = {
    id: `sub-${randomUUID()}`,
    formType,
    data: body.data,
    userId: user ? user.id : null,
    manufacturerId,
    createdAt: new Date()
  };
  await db.collection('submissions').insertOne(submission);
  const { _id, userId, ...result } = submission;
  return sendJson(res, 201, { submission: result });
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname.replace(/^\/api\/?/, '');
  const segments = path.split('/').filter(Boolean).map(decodeURIComponent);
  const [root, action] = segments;

  if (req.method === 'OPTIONS') return sendJson(res, 204, {});
  if (!root) return sendJson(res, 200, { service: 'Construction Connect API' });
  if (root === 'health' && req.method === 'GET') {
    await getDatabase();
    return sendJson(res, 200, { status: 'ok', database: 'connected' });
  }

  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) verifySameOrigin(req);
  const db = await getDatabase();

  if (root === 'auth') return handleAuth(req, res, db, action);
  if (root === 'catalog' && segments.length === 1) return handleCatalog(req, res, db);
  if (root === 'dashboard' && segments.length === 1) return handleDashboard(req, res, db);
  if (root === 'products') return handleProducts(req, res, db, segments);
  if (root === 'designs') return handleDesigns(req, res, db, segments);
  if (root === 'orders' && segments.length === 1) return handleOrders(req, res, db);
  if (root === 'submissions' && segments.length === 1) return handleSubmissions(req, res, db);
  throw new HttpError(404, 'Route not found.');
}

module.exports = async function handler(req, res) {
  try {
    await route(req, res);
  } catch (error) {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (error instanceof HttpError) {
      sendJson(res, error.status, { error: error.message });
      return;
    }
    if (error && error.code === 11000) {
      sendJson(res, 409, { error: 'An account with this email already exists.' });
      return;
    }
    console.error('Construction Connect API error:', error.name, error.code || 'unknown');
    sendJson(res, 500, { error: 'The server could not complete this request. Please try again.' });
  }
};
