import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { MongoClient, ObjectId } from 'mongodb';
import { GoogleGenerativeAI } from '@google/generative-ai';

const app = express();
const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET;
const allowedOrigins = (process.env.CORS_ORIGINS || process.env.FRONTEND_URL || 'http://localhost:5173').split(',').map(s => s.trim());
let db;
let client;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 }, fileFilter: (_req, file, cb) => {
  const ok = ['application/pdf','image/jpeg','image/png','image/webp'].includes(file.mimetype);
  cb(ok ? null : new Error('Only PDF, JPG, PNG and WEBP files are accepted.'), ok);
}});
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin(origin, cb) { if (!origin || allowedOrigins.includes(origin)) return cb(null, true); cb(new Error('Origin not allowed')); }, credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use('/api', rateLimit({ windowMs: 15 * 60 * 1000, limit: 250, standardHeaders: true, legacyHeaders: false }));

const users = () => db.collection('users');
const loans = () => db.collection('loans');
const documents = () => db.collection('documents');
const audits = () => db.collection('audit_logs');
const cleanUser = u => ({ id: u._id.toString(), name: u.name, email: u.email, role: u.role, phone: u.phone || '' });
async function audit(actor, action, targetType, targetId, details = {}) {
  await audits().insertOne({ actorId: actor?._id || null, actorEmail: actor?.email || 'system', action, targetType, targetId: String(targetId || ''), details, createdAt: new Date() });
}
function auth(req, res, next) {
  const token = req.cookies.kredia_session || (req.headers.authorization || '').replace(/^Bearer /, '');
  try { if (!token || !JWT_SECRET) throw new Error(); req.user = jwt.verify(token, JWT_SECRET); next(); }
  catch { res.status(401).json({ error: 'Please sign in to continue.' }); }
}
function roles(...allowed) { return (req, res, next) => allowed.includes(req.user.role) ? next() : res.status(403).json({ error: 'You do not have permission to do that.' }); }
async function currentUser(req) { return users().findOne({ _id: new ObjectId(req.user.id) }); }
function session(res, user) {
  const token = jwt.sign({ id: user._id.toString(), role: user.role, email: user.email }, JWT_SECRET, { expiresIn: '12h' });
  res.cookie('kredia_session', token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax', maxAge: 12 * 60 * 60 * 1000 });
}
app.get('/api/health', (_req, res) => res.status(200).json({ status: 'ok', service: 'Kredia API', database: db ? 'connected' : 'not_configured', integrations: { gemini: Boolean(process.env.GEMINI_API_KEY) } }));
app.use('/api', (req, res, next) => {
  if (req.path === '/health' || db) return next();
  return res.status(503).json({ error: 'Kredia database is not connected. Configure MONGODB_URI in the backend environment.' });
});

app.post('/api/auth/register', rateLimit({ windowMs: 60 * 60 * 1000, limit: 8 }), async (req, res) => {
  const { name, email, password, phone } = req.body || {};
  if (!name?.trim() || !/^\S+@\S+\.\S+$/.test(email || '') || (password || '').length < 10) return res.status(400).json({ error: 'Enter your name, a valid email and a password of at least 10 characters.' });
  const normalized = email.toLowerCase().trim();
  if (await users().findOne({ email: normalized })) return res.status(409).json({ error: 'An account with this email already exists.' });
  const user = { name: name.trim(), email: normalized, phone: String(phone || '').slice(0, 30), passwordHash: await bcrypt.hash(password, 12), role: 'customer', createdAt: new Date() };
  const result = await users().insertOne(user); user._id = result.insertedId; session(res, user); await audit(user, 'account.registered', 'user', user._id);
  res.status(201).json({ user: cleanUser(user) });
});
app.post('/api/auth/login', rateLimit({ windowMs: 15 * 60 * 1000, limit: 10 }), async (req, res) => {
  const email = String(req.body?.email || '').toLowerCase().trim();
  const user = await users().findOne({ email });
  if (!user || !await bcrypt.compare(req.body?.password || '', user.passwordHash)) return res.status(401).json({ error: 'Email or password is incorrect.' });
  session(res, user); await audit(user, 'auth.login', 'user', user._id); res.json({ user: cleanUser(user) });
});
app.post('/api/auth/logout', (_req, res) => { res.clearCookie('kredia_session'); res.json({ ok: true }); });
app.get('/api/auth/me', auth, async (req, res) => { const user = await currentUser(req); if (!user) return res.status(401).json({ error: 'Account not found.' }); res.json({ user: cleanUser(user) }); });

app.get('/api/dashboard', auth, async (req, res) => {
  const filter = req.user.role === 'customer' ? { userId: req.user.id } : {};
  const [loanList, docCount, pendingDocs, usersCount] = await Promise.all([
    loans().find(filter).sort({ createdAt: -1 }).limit(30).toArray(),
    documents().countDocuments(req.user.role === 'customer' ? { userId: req.user.id } : {}),
    documents().countDocuments({ status: 'pending' }),
    req.user.role === 'customer' ? Promise.resolve(null) : users().countDocuments({ role: 'customer' })
  ]);
  res.json({ loans: loanList.map(l => ({ ...l, id: l._id.toString(), _id: undefined })), documentCount: docCount, pendingDocuments: pendingDocs, customers: usersCount });
});
app.post('/api/loans', auth, async (req, res) => {
  const { type, amount, purpose, termMonths, monthlyIncome, businessName } = req.body || {};
  const n = Number(amount), term = Number(termMonths), income = Number(monthlyIncome);
  if (!['personal','business','education','emergency'].includes(type) || !Number.isFinite(n) || n < 50000 || n > 100000000 || !Number.isInteger(term) || term < 1 || term > 60 || !purpose?.trim() || !Number.isFinite(income) || income < 0) return res.status(400).json({ error: 'Check the loan details and try again.' });
  const doc = { userId: req.user.id, applicantEmail: req.user.email, type, amount: n, purpose: purpose.trim().slice(0, 1000), termMonths: term, monthlyIncome: income, businessName: String(businessName || '').slice(0, 120), status: 'submitted', staffNote: '', createdAt: new Date(), updatedAt: new Date() };
  const result = await loans().insertOne(doc); await audit(await currentUser(req), 'loan.submitted', 'loan', result.insertedId);
  res.status(201).json({ loan: { ...doc, id: result.insertedId.toString() } });
});
app.patch('/api/loans/:id/status', auth, roles('staff','manager'), async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid loan ID.' });
  const { status, staffNote } = req.body || {};
  if (!['under_review','more_information','approved','rejected','disbursed','repaying','closed'].includes(status)) return res.status(400).json({ error: 'Invalid status.' });
  const result = await loans().findOneAndUpdate({ _id: new ObjectId(req.params.id) }, { $set: { status, staffNote: String(staffNote || '').slice(0, 1500), updatedAt: new Date(), reviewedBy: req.user.email } }, { returnDocument: 'after' });
  if (!result) return res.status(404).json({ error: 'Loan not found.' });
  await audit(await currentUser(req), 'loan.status_changed', 'loan', req.params.id, { status }); res.json({ loan: result });
});

app.post('/api/documents', auth, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a document to upload.' });
  const kind = String(req.body.kind || 'supporting').slice(0, 50);
  const record = { userId: req.user.id, ownerEmail: req.user.email, kind, originalName: req.file.originalname.replace(/[\\/]/g, '_').slice(0, 160), mimeType: req.file.mimetype, size: req.file.size, data: req.file.buffer, status: 'pending', uploadedAt: new Date(), reviewedAt: null, reviewer: null, reviewNote: '' };
  const result = await documents().insertOne(record); await audit(await currentUser(req), 'document.uploaded', 'document', result.insertedId, { kind, size: record.size });
  res.status(201).json({ document: { id: result.insertedId.toString(), originalName: record.originalName, kind, status: record.status, uploadedAt: record.uploadedAt } });
});
app.get('/api/documents', auth, async (req, res) => {
  const filter = req.user.role === 'customer' ? { userId: req.user.id } : {};
  const list = await documents().find(filter, { projection: { data: 0 } }).sort({ uploadedAt: -1 }).limit(200).toArray();
  res.json({ documents: list.map(d => ({ ...d, id: d._id.toString(), _id: undefined })) });
});
app.get('/api/documents/:id/download', auth, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.sendStatus(404);
  const d = await documents().findOne({ _id: new ObjectId(req.params.id) });
  if (!d || (req.user.role === 'customer' && d.userId !== req.user.id)) return res.sendStatus(404);
  res.setHeader('Content-Type', d.mimeType); res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(d.originalName)}`); res.setHeader('Cache-Control', 'private, no-store'); res.send(d.data.buffer || d.data);
});
app.patch('/api/documents/:id/review', auth, roles('staff','manager'), async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid document ID.' });
  const { status, reviewNote } = req.body || {};
  if (!['verified','rejected','more_information'].includes(status)) return res.status(400).json({ error: 'Invalid review status.' });
  const update = { status, reviewNote: String(reviewNote || '').slice(0, 1500), reviewer: req.user.email, reviewedAt: new Date() };
  const result = await documents().findOneAndUpdate({ _id: new ObjectId(req.params.id) }, { $set: update }, { returnDocument: 'after', projection: { data: 0 } });
  if (!result) return res.status(404).json({ error: 'Document not found.' });
  await audit(await currentUser(req), 'document.reviewed', 'document', req.params.id, { status }); res.json({ document: result });
});

app.get('/api/staff/users', auth, roles('staff','manager'), async (_req, res) => {
  const list = await users().find({}, { projection: { passwordHash: 0 } }).sort({ createdAt: -1 }).limit(500).toArray();
  res.json({ users: list.map(cleanUser) });
});
app.post('/api/staff/users', auth, roles('manager'), async (req, res) => {
  const { name, email, password, phone } = req.body || {};
  if (!name?.trim() || !/^\\S+@\\S+\\.\\S+$/.test(email || '') || (password || '').length < 12) {
    return res.status(400).json({ error: 'Enter a name, valid email and a staff password of at least 12 characters.' });
  }
  const normalized = email.toLowerCase().trim();
  if (await users().findOne({ email: normalized })) return res.status(409).json({ error: 'An account with this email already exists.' });
  const staffUser = { name: name.trim(), email: normalized, phone: String(phone || '').slice(0, 30), role: 'staff', passwordHash: await bcrypt.hash(password, 12), createdAt: new Date(), createdBy: req.user.email };
  const result = await users().insertOne(staffUser);
  await audit(await currentUser(req), 'staff.created', 'user', result.insertedId, { email: normalized });
  res.status(201).json({ user: cleanUser({ ...staffUser, _id: result.insertedId }) });
});

app.get('/api/staff/audit', auth, roles('manager'), async (_req, res) => {
  const list = await audits().find({}).sort({ createdAt: -1 }).limit(250).toArray();
  res.json({ logs: list.map(a => ({ ...a, id: a._id.toString(), _id: undefined })) });
});

app.post('/api/ai/chat', auth, rateLimit({ windowMs: 60 * 1000, limit: 12 }), async (req, res) => {
  const prompt = String(req.body?.message || '').trim();
  if (!prompt || prompt.length > 3000) return res.status(400).json({ error: 'Write a question of up to 3,000 characters.' });
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Kredia AI is not configured yet. The administrator must add GEMINI_API_KEY to the backend environment.' });
  try {
    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    const model = genAI.getGenerativeModel({ model: process.env.GEMINI_MODEL || 'gemini-2.0-flash', systemInstruction: 'You are Kredia AI, a careful financial education and small-business planning assistant. Help users brainstorm realistic startup ideas, plan budgets, track cash flow, understand loan repayment concepts, compare scenarios, and build responsible savings habits. Ask clarifying questions when needed. Use RWF when the user is in Rwanda unless they specify another currency. Explain assumptions and calculations. Never guarantee profit, promise credit approval, request passwords, PINs or full card details, make binding lending decisions, or present yourself as a licensed financial, tax or legal professional. Encourage users to confirm loan terms with authorized staff and seek qualified local advice for high-stakes decisions. Do not claim access to the user account or loan records.' });
    const result = await model.generateContent(prompt);
    res.json({ reply: result.response.text() });
  } catch (e) { console.error('Gemini error:', e.message); res.status(502).json({ error: 'Kredia AI could not respond right now. Please try again.' }); }
});

app.use((err, _req, res, _next) => { console.error(err.message); res.status(err instanceof multer.MulterError ? 400 : 500).json({ error: err.message || 'Unexpected server error.' }); });
async function start() {
  if (!JWT_SECRET || JWT_SECRET.length < 32) throw new Error('JWT_SECRET must contain at least 32 characters.');
  if (process.env.MONGODB_URI?.startsWith('mongodb://') || process.env.MONGODB_URI?.startsWith('mongodb+srv://')) {
    client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
    await client.connect(); db = client.db(process.env.DB_NAME || 'kredia');
    await users().createIndex({ email: 1 }, { unique: true }); await loans().createIndex({ userId: 1, createdAt: -1 }); await documents().createIndex({ userId: 1, uploadedAt: -1 });
    if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
      const email = process.env.ADMIN_EMAIL.toLowerCase().trim();
      if (!await users().findOne({ email })) await users().insertOne({ name: 'Kredia Manager', email, role: 'manager', passwordHash: await bcrypt.hash(process.env.ADMIN_PASSWORD, 12), createdAt: new Date() });
    }
    console.log('MongoDB connected.');
  } else console.warn('MONGODB_URI is missing or invalid; API will start in setup mode and database routes will return HTTP 503.');
  app.listen(PORT, () => console.log(`Kredia API listening on ${PORT}`));
}
start().catch(err => { console.error(err); process.exit(1); });
