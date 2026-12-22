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
import { randomInt, createHash } from 'node:crypto';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { registerFinanceRoutes } from './finance.js';

const app = express();
app.set('trust proxy', 1); // Render terminates TLS and forwards the original client IP.
const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET;
const allowedOrigins = (process.env.CORS_ORIGINS || process.env.FRONTEND_URL || 'http://localhost:5173').split(',').map(s => s.trim());
let db;
let client;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 }, fileFilter: (_req, file, cb) => {
  const ok = ['application/pdf','image/jpeg','image/png','image/webp'].includes(file.mimetype);
  cb(ok ? null : new Error('Only PDF, JPG, PNG and WEBP files are accepted.'), ok);
}});
function validDocumentSignature(file) {
  const b=file?.buffer;if(!b||!b.length)return false;
  if(file.mimetype==='application/pdf')return b.subarray(0,5).toString()==='%PDF-';
  if(file.mimetype==='image/jpeg')return b[0]===0xff&&b[1]===0xd8&&b[2]===0xff;
  if(file.mimetype==='image/png')return b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if(file.mimetype==='image/webp')return b.subarray(0,4).toString()==='RIFF'&&b.subarray(8,12).toString()==='WEBP';
  return false;
}
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin(origin, cb) { if (!origin || allowedOrigins.includes(origin)) return cb(null, true); cb(new Error('Origin not allowed')); }, credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use('/api', rateLimit({ windowMs: 15 * 60 * 1000, limit: 250, standardHeaders: true, legacyHeaders: false }));

const users = () => db.collection('users');
const loans = () => db.collection('loans');
const documents = () => db.collection('documents');
const audits = () => db.collection('audit_logs');
const settings = () => db.collection('system_settings');
const pendingRegistrations = () => db.collection('pending_registrations');
const cleanUser = u => ({ id: u._id.toString(), name: u.name, email: u.email, role: u.role, phone: u.phone || '' });

function escapeHtml(value='') {
  return String(value).replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
}
async function sendMailjetEmail({ to, name='', subject, text, html }) {
  const { MAILJET_API_KEY, MAILJET_API_SECRET, MAILJET_FROM_EMAIL } = process.env;
  if (!MAILJET_API_KEY || !MAILJET_API_SECRET || !MAILJET_FROM_EMAIL) {
    console.warn('Mailjet email skipped: configure MAILJET_API_KEY, MAILJET_API_SECRET and MAILJET_FROM_EMAIL.');
    return false;
  }
  try {
    const authHeader = Buffer.from(`${MAILJET_API_KEY}:${MAILJET_API_SECRET}`).toString('base64');
    const response = await fetch('https://api.mailjet.com/v3.1/send', {
      method: 'POST',
      headers: { Authorization: `Basic ${authHeader}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ Messages: [{
        From: { Email: MAILJET_FROM_EMAIL, Name: process.env.MAILJET_FROM_NAME || 'Kredia' },
        To: [{ Email: to, Name: name || to }],
        Subject: subject, TextPart: text, HTMLPart: html
      }] })
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('Mailjet send failed:', response.status, JSON.stringify(payload).slice(0, 1200));
      return false;
    }
    console.log('Mailjet email accepted for delivery:', to);
    return true;
  } catch (error) {
    console.error('Mailjet request failed:', error.message);
    return false;
  }
}
async function sendWelcomeEmail(user) {
  const name = escapeHtml(user.name || 'Customer');
  const text = `Hello ${user.name || 'Customer'}, your Kredia account has been created. You can sign in to submit and track a loan request. Submitting a request does not guarantee approval; applications are reviewed by authorized bank staff.`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#17233d"><h2>Welcome to Kredia, ${name}</h2><p>Your account has been created successfully.</p><p>You can now sign in, submit a loan request and follow its review status from your dashboard.</p><p><strong>Important:</strong> Submitting a request does not guarantee approval. Every application is reviewed by authorized bank staff.</p><p>Thank you,<br/>Kredia</p></div>`;
  return sendMailjetEmail({to:user.email,name:user.name,subject:'Welcome to Kredia',text,html});
}
async function sendLoanStatusEmail(loan, status, note='') {
  const to = loan.applicantEmail;
  if (!to) return false;
  const name = escapeHtml(loan.applicantName || 'Customer');
  const safeNote = escapeHtml(note);
  let subject = 'Update on your Kredia loan request';
  let message = 'Your loan request status has been updated. Sign in to Kredia to review the latest information.';
  if (status === 'approved') {
    subject = 'Your Kredia loan request has been approved';
    message = 'Your request has been approved for the next in-person bank process. Please visit the bank branch and speak with an authorized bank officer to complete the required identity checks, review and signing of loan documents, and collection arrangements. This notification is not a cash disbursement or a request to pay an individual.';
  } else if (status === 'rejected') {
    subject = 'An update on your Kredia loan request';
    message = 'After review, the bank is unable to approve your loan request at this time. Please sign in to Kredia or contact the bank through its official channels if you need clarification.';
  } else if (status === 'more_information') {
    subject = 'More information is needed for your Kredia request';
    message = 'The bank team needs additional information or documents before it can continue reviewing your request. Please sign in to Kredia to check the review note and submit the requested information.';
  }
  const text = `Hello ${loan.applicantName || 'Customer'},\n\n${message}${note ? `\n\nBank review note: ${note}` : ''}\n\nKredia`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#17233d"><h2>Hello ${name},</h2><p>${escapeHtml(message)}</p>${safeNote ? `<p><strong>Bank review note:</strong> ${safeNote}</p>` : ''}<p>For your safety, use only the bank's official branch and contact channels. Never send fees or passwords to an individual.</p><p>Regards,<br/>Kredia</p></div>`;
  const emailSent=await sendMailjetEmail({to,name:loan.applicantName,subject,text,html});
  if(process.env.TWILIO_ACCOUNT_SID&&process.env.TWILIO_AUTH_TOKEN&&process.env.TWILIO_FROM_NUMBER&&loan.applicantPhone){
    try{const body=new URLSearchParams({To:loan.applicantPhone,From:process.env.TWILIO_FROM_NUMBER,Body:`Kredia: ${message}`});const auth=Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');const response=await fetch(`https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`,{method:'POST',headers:{Authorization:`Basic ${auth}`,'Content-Type':'application/x-www-form-urlencoded'},body});if(!response.ok)console.error('Twilio SMS failed:',response.status,await response.text());}catch(error){console.error('Twilio SMS request failed:',error.message)}
  }
  return emailSent;
}

async function audit(actor, action, targetType, targetId, details = {}) {
  await audits().insertOne({ actorId: actor?._id || null, actorEmail: actor?.email || 'system', action, targetType, targetId: String(targetId || ''), details, createdAt: new Date() });
}
function auth(req, res, next) {
  const token = req.cookies.kredia_session || (req.headers.authorization || '').replace(/^Bearer /, '');
  try { if (!token || !JWT_SECRET) throw new Error(); req.user = jwt.verify(token, JWT_SECRET); next(); }
  catch { res.status(401).json({ error: 'Please sign in to continue.' }); }
}
function roles(...allowed) { return (req, res, next) => allowed.includes(req.user.role) ? next() : res.status(403).json({ error: 'You do not have permission to do that.' }); }
async function generateKrediaGeminiText(prompt, systemInstruction) {
  if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not configured on the Kredia backend.');
  const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  const configured = String(process.env.GEMINI_MODEL || '').trim();
  // Try several currently supported Gemini 3 models. Temporary 503/429 capacity
  // errors are retried briefly before moving to the next model.
  const models = [...new Set([configured, 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'].filter(Boolean))];
  let lastError;
  for (const modelName of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const model = genAI.getGenerativeModel({ model: modelName, systemInstruction });
        const result = await model.generateContent(prompt);
        const responseText = result.response.text().trim();
        if (!responseText) throw new Error('Gemini returned an empty response.');
        console.log('Kredia Gemini response generated:', modelName);
        return { text: responseText, model: modelName };
      } catch (error) {
        lastError = error;
        const message = String(error?.message || error);
        console.error('Kredia Gemini model failed:', modelName, 'attempt', attempt + 1, message);
        const transient = /503|429|high demand|temporar|rate.?limit|unavailable/i.test(message);
        if (!transient || attempt === 1) break;
        await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)));
      }
    }
  }
  throw lastError || new Error('No Gemini model was available.');
}

async function currentUser(req) { return users().findOne({ _id: new ObjectId(req.user.id) }); }
registerFinanceRoutes({ app, getDb: () => db, auth, roles, audit, currentUser });
function session(res, user) {
  const token = jwt.sign({ id: user._id.toString(), role: user.role, email: user.email }, JWT_SECRET, { expiresIn: '12h' });
  res.cookie('kredia_session', token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax', maxAge: 12 * 60 * 60 * 1000 });
}
app.get('/api/health', (_req, res) => res.status(200).json({ status: 'ok', service: 'Kredia API', database: db ? 'connected' : 'not_configured', integrations: { gemini: Boolean(process.env.GEMINI_API_KEY), mailjet: Boolean(process.env.MAILJET_API_KEY && process.env.MAILJET_API_SECRET && process.env.MAILJET_FROM_EMAIL) } }));
app.use('/api', (req, res, next) => {
  if (req.path === '/health' || db) return next();
  return res.status(503).json({ error: 'Kredia database is not connected. Configure MONGODB_URI in the backend environment.' });
});

app.post('/api/auth/register', rateLimit({ windowMs: 60 * 60 * 1000, limit: 8 }), async (req, res) => {
  const { name, email, password, phone } = req.body || {};
  const phoneValue = String(phone || '').trim();
  const phoneDigits = phoneValue.replace(/\D/g, '');
  if (!name?.trim() || !/^\S+@\S+\.\S+$/.test(email || '') || (password || '').length < 10 || phoneDigits.length < 9 || phoneDigits.length > 15) return res.status(400).json({ error: 'Enter your full name, a valid email, a phone number and a password of at least 10 characters.' });
  const normalized = email.toLowerCase().trim();
  if (await users().findOne({ email: normalized })) return res.status(409).json({ error: 'An account with this email already exists.' });
  const code = String(randomInt(100000, 1000000));
  const pending = { name: name.trim(), email: normalized, phone: phoneValue.slice(0, 30), passwordHash: await bcrypt.hash(password, 12), codeHash: createHash('sha256').update(code).digest('hex'), expiresAt: new Date(Date.now()+10*60*1000), attempts: 0, createdAt: new Date() };
  await pendingRegistrations().updateOne({ email: normalized }, { $set: pending }, { upsert: true });
  const sent = await sendMailjetEmail({ to: normalized, name: pending.name, subject: 'Verify your Kredia email', text: `Your Kredia verification code is ${code}. It expires in 10 minutes. If you did not request this, ignore this email.`, html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto"><h2>Verify your email</h2><p>Use this one-time code to finish creating your Kredia account:</p><p style="font-size:30px;font-weight:800;letter-spacing:8px">${code}</p><p>This code expires in 10 minutes. Never share it with anyone.</p></div>` });
  if (!sent) { await pendingRegistrations().deleteOne({ email: normalized }); return res.status(503).json({ error: 'We could not send the verification email. Please check the bank email service or try again later.' }); }
  res.status(202).json({ verificationRequired: true, email: normalized, message: 'A verification code has been sent to your email.' });
});
app.post('/api/auth/register/verify', rateLimit({ windowMs: 15 * 60 * 1000, limit: 12 }), async (req, res) => {
  const email = String(req.body?.email || '').toLowerCase().trim(), code = String(req.body?.code || '').trim();
  if (!/^\S+@\S+\.\S+$/.test(email) || !/^\d{6}$/.test(code)) return res.status(400).json({ error: 'Enter the email address and six-digit verification code.' });
  const pending = await pendingRegistrations().findOne({ email });
  if (!pending || pending.expiresAt < new Date()) return res.status(400).json({ error: 'This verification code has expired. Start registration again.' });
  if (pending.attempts >= 5) return res.status(429).json({ error: 'Too many incorrect codes. Start registration again.' });
  const hash = createHash('sha256').update(code).digest('hex');
  if (hash !== pending.codeHash) { await pendingRegistrations().updateOne({ _id: pending._id }, { $inc: { attempts: 1 } }); return res.status(400).json({ error: 'That verification code is incorrect.' }); }
  if (await users().findOne({ email })) { await pendingRegistrations().deleteOne({ _id: pending._id }); return res.status(409).json({ error: 'An account with this email already exists.' }); }
  const user = { name: pending.name, email: pending.email, phone: pending.phone, passwordHash: pending.passwordHash, role: 'customer', emailVerified: true, emailVerifiedAt: new Date(), createdAt: new Date() };
  const result = await users().insertOne(user); user._id = result.insertedId;
  await pendingRegistrations().deleteOne({ _id: pending._id }); session(res, user); await audit(user, 'account.registered', 'user', user._id);
  void sendWelcomeEmail(user); res.status(201).json({ user: cleanUser(user) });
});
app.post('/api/auth/login', rateLimit({ windowMs: 15 * 60 * 1000, limit: 10 }), async (req, res) => {
  const email = String(req.body?.email || '').toLowerCase().trim();
  const user = await users().findOne({ email });
  if (!user || !await bcrypt.compare(req.body?.password || '', user.passwordHash)) return res.status(401).json({ error: 'Email or password is incorrect.' });
  session(res, user); await audit(user, 'auth.login', 'user', user._id); res.json({ user: cleanUser(user) });
});
app.post('/api/auth/logout', (_req, res) => { res.clearCookie('kredia_session'); res.json({ ok: true }); });
app.get('/api/auth/me', auth, async (req, res) => { const user = await currentUser(req); if (!user) return res.status(401).json({ error: 'Account not found.' }); res.json({ user: cleanUser(user) }); });


app.get('/api/notifications', auth, async (req, res) => {
  const rows=await notifications().find({userId:req.user.id}).sort({createdAt:-1}).limit(100).toArray();
  res.json({notifications:rows.map(n=>({...n,id:n._id.toString(),_id:undefined})),unread:rows.filter(n=>!n.readAt).length});
});
app.patch('/api/notifications/:id/read', auth, async (req,res) => {
  if(!ObjectId.isValid(req.params.id))return res.status(400).json({error:'Invalid notification.'});
  const result=await notifications().updateOne({_id:new ObjectId(req.params.id),userId:req.user.id,readAt:null},{$set:{readAt:new Date()}});
  res.json({ok:true,modified:result.modifiedCount});
});
app.get('/api/branding', async (_req, res) => {
  const saved = await settings().findOne({ _id: 'global_branding' });
  res.json({ name: saved?.name || 'Kredia', logo: saved?.logoDataUrl || '' });
});
app.put('/api/branding', auth, roles('manager'), async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const logo = String(req.body?.logo || '');
  if (name.length < 2 || name.length > 48) return res.status(400).json({ error: 'System name must contain 2 to 48 characters.' });
  if (logo && (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(logo) || logo.length > 1700000)) return res.status(400).json({ error: 'Logo must be a PNG, JPG or WEBP image no larger than 1.2 MB.' });
  const update = { name, logoDataUrl: logo, updatedAt: new Date(), updatedBy: req.user.email };
  await settings().updateOne({ _id: 'global_branding' }, { $set: update }, { upsert: true });
  await audit(await currentUser(req), 'system.branding_updated', 'system', 'global_branding', { name, logoChanged: Boolean(logo) });
  res.json({ name, logo });
});


const announcements = () => db.collection('announcements');
const supportChats = () => db.collection('support_chats');
const notifications = () => db.collection('notifications');

app.get('/api/announcements', async (_req, res) => {
  const list = await announcements().find({}).sort({ pinned: -1, publishedAt: -1 }).limit(100).toArray();
  res.json({ announcements: list.map(a => ({ id: a._id.toString(), title: a.title, body: a.body, imageUrl: a.imageDataUrl || '', author: a.author, publishedAt: a.publishedAt, updatedAt: a.updatedAt })) });
});
app.post('/api/announcements', auth, roles('manager'), upload.single('image'), async (req, res) => {
  const title = String(req.body?.title || '').trim(), body = String(req.body?.body || '').trim();
  if (title.length < 3 || title.length > 140 || body.length < 3 || body.length > 5000) return res.status(400).json({ error: 'Enter a title (3–140 characters) and announcement text (3–5,000 characters).' });
  if (req.file && !req.file.mimetype.startsWith('image/')) return res.status(400).json({ error: 'Announcement attachments must be images.' });
  if (req.file && req.file.size > 4 * 1024 * 1024) return res.status(400).json({ error: 'Announcement images must be 4 MB or smaller.' });
  const doc = { title, body, imageDataUrl: req.file ? 'data:' + req.file.mimetype + ';base64,' + req.file.buffer.toString('base64') : '', author: req.user.email, publishedAt: new Date(), updatedAt: new Date() };
  const result = await announcements().insertOne(doc);
  await audit(await currentUser(req), 'announcement.published', 'announcement', result.insertedId, { title, imageAttached: Boolean(req.file) });
  res.status(201).json({ announcement: { id: result.insertedId.toString(), title, body, imageUrl: doc.imageDataUrl, author: doc.author, publishedAt: doc.publishedAt } });
});
app.put('/api/announcements/:id', auth, roles('manager'), upload.single('image'), async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid announcement.' });
  const title = String(req.body?.title || '').trim(), body = String(req.body?.body || '').trim();
  if (title.length < 3 || title.length > 140 || body.length < 3 || body.length > 5000) return res.status(400).json({ error: 'Enter a title (3–140 characters) and announcement text (3–5,000 characters).' });
  if (req.file && (!req.file.mimetype.startsWith('image/') || req.file.size > 4 * 1024 * 1024)) return res.status(400).json({ error: 'Choose an image no larger than 4 MB.' });
  const update = { title, body, updatedAt: new Date() };
  if (req.file) update.imageDataUrl = 'data:' + req.file.mimetype + ';base64,' + req.file.buffer.toString('base64');
  const result = await announcements().findOneAndUpdate({ _id: new ObjectId(req.params.id) }, { $set: update }, { returnDocument: 'after' });
  if (!result) return res.status(404).json({ error: 'Announcement not found.' });
  await audit(await currentUser(req), 'announcement.updated', 'announcement', req.params.id, { title });
  res.json({ announcement: { id: result._id.toString(), title: result.title, body: result.body, imageUrl: result.imageDataUrl || '', author: result.author, publishedAt: result.publishedAt, updatedAt: result.updatedAt } });
});
app.delete('/api/announcements/:id', auth, roles('manager'), async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid announcement.' });
  const result = await announcements().deleteOne({ _id: new ObjectId(req.params.id) });
  if (!result.deletedCount) return res.status(404).json({ error: 'Announcement not found.' });
  await audit(await currentUser(req), 'announcement.deleted', 'announcement', req.params.id);
  res.json({ ok: true });
});

app.get('/api/support/chat', auth, async (req, res) => {
  if (req.user.role !== 'customer') return res.status(403).json({ error: 'This view is for customer accounts.' });
  const thread = await supportChats().findOne({ _id: req.user.id });
  res.json({ thread: thread || { customerId: req.user.id, messages: [] } });
});
app.get('/api/support/chats', auth, roles('staff','manager'), async (req, res) => {
  const list = await supportChats().find({}).sort({ updatedAt: -1 }).limit(300).toArray();
  res.json({ chats: list.map(t => ({ customerId: t.customerId, customerName: t.customerName, customerEmail: t.customerEmail, updatedAt: t.updatedAt, lastMessage: t.lastMessage, unreadForManager: Boolean(t.unreadForManager) })) });
});
app.get('/api/support/chats/:customerId', auth, roles('staff','manager'), async (req, res) => {
  const thread = await supportChats().findOne({ _id: req.params.customerId });
  if (!thread) return res.json({ thread: { customerId: req.params.customerId, messages: [] } });
  await supportChats().updateOne({ _id: req.params.customerId }, { $set: { unreadForManager: false } });
  res.json({ thread });
});
app.post('/api/support/chat', auth, async (req, res) => {
  const message = String(req.body?.message || '').trim();
  if (!message || message.length > 2000) return res.status(400).json({ error: 'Write a message of up to 2,000 characters.' });
  let customerId = req.user.id, customer;
  if (['manager','staff'].includes(req.user.role)) {
    customerId = String(req.body?.customerId || '');
    if (!ObjectId.isValid(customerId)) return res.status(400).json({ error: 'Select a customer conversation first.' });
    customer = await users().findOne({ _id: new ObjectId(customerId), role: 'customer' });
  } else if (req.user.role === 'customer') {
    customer = await currentUser(req);
  } else return res.status(403).json({ error: 'Only customers and bank staff can use customer support chat.' });
  if (!customer) return res.status(404).json({ error: 'Customer account not found.' });
  const item = { id: new ObjectId().toString(), senderId: req.user.id, senderName: (await currentUser(req))?.name || (req.user.role === 'customer' ? customer.name : 'Bank team'), senderRole: req.user.role, text: message, sentAt: new Date() };
  await supportChats().updateOne(
    { _id: customerId },
    { $setOnInsert: { customerId, customerName: customer.name, customerEmail: customer.email, createdAt: new Date() }, $set: { updatedAt: new Date(), lastMessage: message, unreadForManager: req.user.role === 'customer', unreadForCustomer: req.user.role === 'manager' }, $push: { messages: item } },
    { upsert: true }
  );
  await audit(await currentUser(req), 'support.message_sent', 'support_chat', customerId, { senderRole: req.user.role });
  const thread = await supportChats().findOne({ _id: customerId });
  res.status(201).json({ thread });
});

app.post('/api/support/chats/:customerId/ai-answer', auth, roles('manager'), rateLimit({ windowMs: 60 * 1000, limit: 20 }), async (req, res) => {
  const customerId = String(req.params.customerId || '');
  if (!ObjectId.isValid(customerId)) return res.status(400).json({ error: 'Select a valid customer conversation.' });
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Gemini is not configured. Add GEMINI_API_KEY to the kredia-api environment in Render, then redeploy the backend.' });
  const customer = await users().findOne({ _id: new ObjectId(customerId), role: 'customer' });
  if (!customer) return res.status(404).json({ error: 'Customer account not found.' });
  const thread = await supportChats().findOne({ _id: customerId });
  if (!thread?.messages?.length) return res.status(400).json({ error: 'There are no customer messages to answer yet.' });
  try {
    const history = thread.messages.slice(-16).map(m => `${m.senderRole === 'customer' ? 'Customer' : 'Kredia support'}: ${String(m.text || '').slice(0, 2000)}`).join('\n');
    const generated = await generateKrediaGeminiText('Write the next support reply to this conversation.\\n\\n' + history, 'You are a Kredia customer-support assistant writing on behalf of the Kredia support team. Answer politely and clearly using only the conversation context. Use RWF where relevant. Never promise loan approval, disbursement or guaranteed rates. Never ask for passwords, PINs, full card numbers or one-time codes. For account-specific or regulated decisions, say authorized staff must confirm. Do not invent account data or policies. Do not mention AI, Gemini, automation or that this reply was generated.');
    const reply = generated.text;
    if (!reply) throw new Error('Gemini returned an empty response.');
    const item = { id: new ObjectId().toString(), senderId: req.user.id, senderName: 'Kredia Support', senderRole: 'manager', text: reply.slice(0, 4000), sentAt: new Date(), aiAssisted: true };
    await supportChats().updateOne({ _id: customerId }, { $set: { updatedAt: new Date(), lastMessage: item.text, unreadForCustomer: true, unreadForManager: false }, $push: { messages: item } });
    await audit(await currentUser(req), 'support.ai_reply_sent', 'support_chat', customerId, { model: generated.model });
    res.status(201).json({ thread: await supportChats().findOne({ _id: customerId }), message: 'Reply sent.' });
  } catch (error) { console.error('Kredia support Gemini error:', error.message); res.status(502).json({ error: 'Gemini could not prepare a reply. Please try again or respond manually.' }); }
});

app.get('/api/support/chats/:customerId/voice', auth, roles('staff','manager'), async (req, res) => {
  const thread = await supportChats().findOne({ _id: req.params.customerId }, { projection: { voiceEvents: 1 } });
  res.json({ events: thread?.voiceEvents || [] });
});
app.get('/api/support/chat/voice', auth, roles('customer'), async (req, res) => {
  const thread = await supportChats().findOne({ _id: req.user.id }, { projection: { voiceEvents: 1 } });
  res.json({ events: thread?.voiceEvents || [] });
});
app.post('/api/support/voice', auth, async (req, res) => {
  const customerId = ['staff','manager'].includes(req.user.role) ? String(req.body?.customerId || '') : req.user.id;
  if (req.user.role === 'customer' && customerId !== req.user.id) return res.sendStatus(403);
  if (!ObjectId.isValid(customerId)) return res.status(400).json({ error: 'Invalid support conversation.' });
  const customer = await users().findOne({ _id: new ObjectId(customerId), role: 'customer' });
  if (!customer) return res.status(404).json({ error: 'Customer not found.' });
  const type = String(req.body?.type || '');
  if (!['offer','answer','ice-candidate','hangup','call-start'].includes(type)) return res.status(400).json({ error: 'Invalid voice-call signal.' });
  const payload = req.body?.payload ?? null;
  if (JSON.stringify(payload).length > 12000) return res.status(413).json({ error: 'Voice signal is too large.' });
  const event = { id: new ObjectId().toString(), senderId: req.user.id, senderRole: req.user.role, type, payload, createdAt: new Date() };
  await supportChats().updateOne({ _id: customerId }, { $push: { voiceEvents: { $each: [event], $slice: -100 } }, $set: { updatedAt: new Date() }, $setOnInsert: { customerId, customerName: customer.name, customerEmail: customer.email, createdAt: new Date(), messages: [] } }, { upsert: true });
  res.status(201).json({ event });
});
app.get('/api/support/chat/voice', auth, roles('customer'), async (req, res) => {
  const thread = await supportChats().findOne({ _id: req.user.id }, { projection: { voiceEvents: 1 } });
  res.json({ events: thread?.voiceEvents || [] });
});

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
app.post('/api/loans', auth, upload.array('documents', 5), async (req, res) => {
  const { type, amount, purpose, termMonths, monthlyIncome, businessName, neededBy } = req.body || {};
  const n = Number(amount), term = Number(termMonths), income = Number(monthlyIncome);
  const requestedDateText = String(neededBy || '').trim();
  const requestedDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDateText) ? new Date(requestedDateText + 'T00:00:00.000Z') : null;
  const todayUtc = new Date(); todayUtc.setUTCHours(0, 0, 0, 0);
  if (!['personal','business','education','emergency'].includes(type) || !Number.isFinite(n) || n < 50000 || n > 100000000 || !Number.isInteger(term) || term < 1 || term > 60 || !purpose?.trim() || !Number.isFinite(income) || income < 0 || !requestedDate || Number.isNaN(requestedDate.getTime()) || requestedDate.toISOString().slice(0, 10) !== requestedDateText || requestedDate < todayUtc) return res.status(400).json({ error: 'Check the loan details and choose a valid date when you need the funds.' });
  const applicant = await currentUser(req), files = req.files || [];
  if (files.some(file => !validDocumentSignature(file))) return res.status(400).json({ error: 'One of the uploaded files is not a valid PDF, JPG, PNG or WEBP document.' });
  const doc = { userId: req.user.id, applicantName: applicant?.name || '', applicantEmail: applicant?.email || req.user.email, applicantPhone: applicant?.phone || '', neededBy: requestedDate, type, amount: n, purpose: purpose.trim().slice(0, 1000), termMonths: term, monthlyIncome: income, businessName: String(businessName || '').slice(0, 120), status: 'submitted', staffNote: '', documentIds: [], createdAt: new Date(), updatedAt: new Date() };
  const result = await loans().insertOne(doc);
  if (files.length) { const records = files.map(file => ({ userId: req.user.id, ownerEmail: req.user.email, loanId: result.insertedId.toString(), kind: String(req.body.documentKind || 'loan_supporting').slice(0,50), originalName: file.originalname.replace(/[\\/]/g, '_').slice(0, 160), mimeType: file.mimetype, size: file.size, data: file.buffer, status: 'pending', uploadedAt: new Date(), reviewedAt: null, reviewer: null, reviewNote: '' })); const inserted = await documents().insertMany(records); doc.documentIds = Object.values(inserted.insertedIds).map(id => id.toString()); await loans().updateOne({ _id: result.insertedId }, { $set: { documentIds: doc.documentIds } }); }
  await audit(applicant, 'loan.submitted', 'loan', result.insertedId, { documents: files.length });
  res.status(201).json({ loan: { ...doc, id: result.insertedId.toString() }, uploadedDocuments: files.length });
});
app.patch('/api/loans/:id/terms', auth, roles('manager'), async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid loan ID.' });
  const rate = Number(req.body?.annualInterestRate), term = Number(req.body?.termMonths);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100 || !Number.isInteger(term) || term < 1 || term > 60) return res.status(400).json({ error: 'Enter a valid annual interest rate (0–100%) and repayment period (1–60 months).' });
  const existing = await loans().findOne({ _id: new ObjectId(req.params.id) });
  if (!existing) return res.status(404).json({ error: 'Loan not found.' });
  const update = { annualInterestRate: rate, termMonths: term, termsSetBy: req.user.email, termsSetAt: new Date(), updatedAt: new Date() };
  const result = await loans().findOneAndUpdate({ _id: new ObjectId(req.params.id) }, { $set: update }, { returnDocument: 'after' });
  await audit(await currentUser(req), 'loan.terms_set', 'loan', req.params.id, { annualInterestRate: rate, termMonths: term });
  res.json({ loan: result });
});

app.patch('/api/loans/:id/status', auth, roles('staff','manager'), async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid loan ID.' });
  const { status, staffNote } = req.body || {};
  const staffAllowed = ['under_review','more_information','recommended_for_approval'];
  const managerAllowed = ['under_review','more_information','approved','rejected','closed'];
  if (!(req.user.role === 'manager' ? managerAllowed : staffAllowed).includes(status)) {
    return res.status(403).json({ error: req.user.role === 'manager' ? 'Invalid loan workflow status.' : 'Staff may review or recommend an application. Only an authorized manager can make the final approval or rejection.' });
  }
  const existingLoan = await loans().findOne({ _id: new ObjectId(req.params.id) });
  if (!existingLoan) return res.status(404).json({ error: 'Loan not found.' });
  if (status === 'approved' && (!Number.isFinite(Number(existingLoan.annualInterestRate)) || Number(existingLoan.annualInterestRate) < 0 || !Number.isInteger(Number(existingLoan.termMonths)) || Number(existingLoan.termMonths) < 1 || Number(existingLoan.termMonths) > 60)) return res.status(409).json({ error: 'Set the bank-confirmed interest rate and repayment period before approving this loan.' });
  if (['approved','rejected','closed'].includes(existingLoan.status)) {
    return res.status(409).json({ error: 'This application has a final decision and cannot be changed from this screen.' });
  }
  const note = String(staffNote || '').slice(0, 1500);
  const result = await loans().findOneAndUpdate({ _id: new ObjectId(req.params.id) }, { $set: { status, staffNote: note, updatedAt: new Date(), reviewedBy: req.user.email, finalDecisionBy: ['approved','rejected'].includes(status) ? req.user.email : null } }, { returnDocument: 'after' });
  if (!result) return res.status(404).json({ error: 'Loan not found.' });
  await db.collection('loan_reviews').insertOne({ loanId: req.params.id, actorId: req.user.id, actorEmail: req.user.email, actorRole: req.user.role, status, note, createdAt: new Date() });
  await audit(await currentUser(req), 'loan.status_changed', 'loan', req.params.id, { status });
  await notifications().insertOne({ userId: existingLoan.userId, title: 'Loan application update', message: `Your ${existingLoan.type} loan application status is now ${status.replaceAll('_',' ')}.${note ? ' Bank note: '+note : ''}`, type: 'loan', targetId: req.params.id, readAt: null, createdAt: new Date() });
  if (existingLoan.status !== status && ['approved','rejected','more_information'].includes(status)) {
    const applicant = await users().findOne({ _id: new ObjectId(existingLoan.userId) }, { projection: { name: 1, email: 1, phone: 1 } });
    void sendLoanStatusEmail({ ...existingLoan, applicantEmail: applicant?.email || existingLoan.applicantEmail, applicantName: applicant?.name || '', applicantPhone: applicant?.phone || '' }, status, note);
  }
  res.json({ loan: result });
});

app.post('/api/documents', auth, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a document to upload.' });
  if (!validDocumentSignature(req.file)) return res.status(400).json({ error: 'The file contents do not match its declared PDF or image type. Please choose a valid document.' });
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
  await audit(await currentUser(req), 'document.reviewed', 'document', req.params.id, { status });
  await notifications().insertOne({ userId: result.userId, title: 'Document review update', message: `Your ${result.kind || 'supporting'} document was marked ${status.replaceAll('_',' ')}.${update.reviewNote ? ' Review note: '+update.reviewNote : ''}`, type: 'document', targetId: req.params.id, readAt: null, createdAt: new Date() });
  res.json({ document: result });
});

app.get('/api/staff/users', auth, roles('staff','manager'), async (_req, res) => {
  const list = await users().find({}, { projection: { passwordHash: 0 } }).sort({ createdAt: -1 }).limit(500).toArray();
  res.json({ users: list.map(cleanUser) });
});
app.post('/api/staff/users', auth, roles('manager'), async (req, res) => {
  const { name, email, password, phone } = req.body || {};
  if (!name?.trim() || !/^\S+@\S+\.\S+$/.test(email || '') || (password || '').length < 12) {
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

app.post('/api/finance/credit-assessments/:loanId/ai-review', auth, roles('staff','manager'), rateLimit({windowMs:60*1000,limit:10}), async (req,res) => {
  if(!ObjectId.isValid(req.params.loanId))return res.status(400).json({error:'Invalid loan ID.'});
  if(!process.env.GEMINI_API_KEY)return res.status(503).json({error:'Gemini is not configured.'});
  const loan=await loans().findOne({_id:new ObjectId(req.params.loanId)});
  if(!loan)return res.sendStatus(404);
  const [docs,history,latest]=await Promise.all([
    documents().find({userId:loan.userId},{projection:{kind:1,status:1,reviewNote:1}}).toArray(),
    loans().find({userId:loan.userId,_id:{$ne:loan._id}},{projection:{status:1,amount:1,paidPrincipal:1,createdAt:1}}).toArray(),
    db.collection('credit_assessments').find({loanId:req.params.loanId}).sort({createdAt:-1}).limit(1).next()
  ]);
  if(!latest)return res.status(409).json({error:'Run the existing credit assessment first so Gemini can explain its evidence.'});
  try{
    const model=new GoogleGenerativeAI(process.env.GEMINI_API_KEY).getGenerativeModel({model:process.env.GEMINI_MODEL||'gemini-3.8-flash',systemInstruction:'You are an internal loan-file review assistant. Summarize only the supplied facts, identify missing evidence and questions for a qualified human underwriter. Do not make an approval, rejection, eligibility, creditworthiness or pricing decision. Do not infer sensitive personal characteristics. Never invent facts, legal rules or bureau data. Clearly label unknown information. Return concise JSON with summary, strengths (array), concerns (array), missingDocuments (array), questionsForOfficer (array), limitations.'});
    const evidence={loan:{type:loan.type,amount:loan.amount,termMonths:loan.termMonths,monthlyIncome:loan.monthlyIncome,purpose:loan.purpose,businessName:loan.businessName||''},documentStatuses:docs.map(d=>({kind:d.kind,status:d.status,reviewNote:d.reviewNote||''})),priorLoanStatuses:history.map(h=>h.status),rulesBasedAssessment:{score:latest.score,riskBand:latest.riskBand,debtToIncomeRatio:latest.debtToIncomeRatio,estimatedMonthlyPayment:latest.estimatedMonthlyPayment,factors:latest.factors,limitations:latest.limitations}};
    const result=await model.generateContent(JSON.stringify(evidence));
    const raw=result.response.text().replace(/^\s*```json\s*/i,'').replace(/\s*```\s*$/,'');
    let review;try{review=JSON.parse(raw)}catch{review={summary:raw.slice(0,5000),strengths:[],concerns:[],missingDocuments:[],questionsForOfficer:[],limitations:'AI output could not be parsed as structured JSON. Human review is required.'}}
    const saved={loanId:req.params.loanId,assessmentId:latest._id.toString(),review,createdBy:req.user.email,createdAt:new Date(),model:process.env.GEMINI_MODEL||'gemini-3.8-flash',disclaimer:'AI-generated decision support only. Not a credit decision. Authorized staff must independently verify evidence and decide.'};
    const inserted=await db.collection('ai_loan_reviews').insertOne(saved);
    await audit(await currentUser(req),'finance.ai_loan_review_created','loan',req.params.loanId,{assessmentId:saved.assessmentId,reviewId:inserted.insertedId.toString()});
    res.status(201).json({review:{...saved,id:inserted.insertedId.toString()}});
  }catch(error){console.error('AI loan review failed:',error.message);res.status(502).json({error:'Gemini could not review this file. Please try again.'})}
});

const customerProjects = () => db.collection('customer_projects');
app.get('/api/projects', auth, roles('customer'), async (req,res) => {
  const projects=await customerProjects().find({userId:req.user.id}).sort({updatedAt:-1}).limit(100).toArray();
  res.json({projects:projects.map(p=>({...p,id:p._id.toString(),_id:undefined}))});
});
app.post('/api/projects', auth, roles('customer'), async (req,res) => {
  const name=String(req.body?.name||'').trim(),businessType=String(req.body?.businessType||'').trim(),description=String(req.body?.description||'').trim();
  if(name.length<3||name.length>100||businessType.length<2||businessType.length>80||description.length<10||description.length>3000)return res.status(400).json({error:'Enter a project name, business type and a description of at least 10 characters.'});
  const now=new Date();
  const project={userId:req.user.id,name,businessType,description,stage:'idea',goals:String(req.body?.goals||'').slice(0,2000),budget:Number(req.body?.budget)||0,location:String(req.body?.location||'Rwanda').slice(0,100),status:'active',milestones:[],tasks:[],activity:[],createdAt:now,updatedAt:now};
  const result=await customerProjects().insertOne(project);
  await audit(await currentUser(req),'project.created','customer_project',result.insertedId,{name,businessType});
  res.status(201).json({project:{...project,id:result.insertedId.toString()}});
});
app.get('/api/projects/:id', auth, roles('customer'), async (req,res) => {
  if(!ObjectId.isValid(req.params.id))return res.status(400).json({error:'Invalid project.'});
  const project=await customerProjects().findOne({_id:new ObjectId(req.params.id),userId:req.user.id});
  if(!project)return res.status(404).json({error:'Project not found.'});
  res.json({project:{...project,id:project._id.toString(),_id:undefined}});
});
app.patch('/api/projects/:id', auth, roles('customer'), async (req,res) => {
  if(!ObjectId.isValid(req.params.id))return res.status(400).json({error:'Invalid project.'});
  const allowed={name:100,businessType:80,description:3000,goals:2000,location:100,stage:40,status:20};
  const update={updatedAt:new Date()};
  for(const [key,max] of Object.entries(allowed))if(req.body?.[key]!==undefined)update[key]=String(req.body[key]).trim().slice(0,max);
  if(req.body?.budget!==undefined)update.budget=Math.max(0,Number(req.body.budget)||0);
  if(req.body?.activity){const note=String(req.body.activity).trim().slice(0,1500);const project=await customerProjects().findOne({_id:new ObjectId(req.params.id),userId:req.user.id});if(!project)return res.status(404).json({error:'Project not found.'});await customerProjects().updateOne({_id:project._id,userId:req.user.id},{$set:{...update,updatedAt:new Date()},$push:{activity:{$each:[{note,createdAt:new Date()}],$slice:-100}}});}
  else {const result=await customerProjects().findOneAndUpdate({_id:new ObjectId(req.params.id),userId:req.user.id},{$set:update},{returnDocument:'after'});if(!result)return res.status(404).json({error:'Project not found.'});}
  const saved=await customerProjects().findOne({_id:new ObjectId(req.params.id),userId:req.user.id});
  res.json({project:{...saved,id:saved._id.toString(),_id:undefined}});
});
app.post('/api/projects/:id/ai-guide', auth, roles('customer'), rateLimit({windowMs:60*1000,limit:15}), async (req,res) => {
  if(!ObjectId.isValid(req.params.id))return res.status(400).json({error:'Invalid project.'});
  if(!process.env.GEMINI_API_KEY)return res.status(503).json({error:'Kredia AI is not configured. The administrator must add GEMINI_API_KEY to the backend environment.'});
  const project=await customerProjects().findOne({_id:new ObjectId(req.params.id),userId:req.user.id});
  if(!project)return res.status(404).json({error:'Project not found.'});
  const question=String(req.body?.message||"Give me today's practical action plan.").trim().slice(0,3000);
  const history=(project.aiHistory||[]).slice(-12).map(m=>(m.role==='user'?'Customer':'Kredia AI')+': '+String(m.text||'').slice(0,1800)).join('\n');
  try{
    const generated=await generateKrediaGeminiText('PROJECT DETAILS\n'+JSON.stringify({name:project.name,businessType:project.businessType,description:project.description,goals:project.goals,budget:project.budget,location:project.location,stage:project.stage,recentHistory:history})+'\n\nCUSTOMER REQUEST\n'+question,'You are Kredia Project Coach, an encouraging and practical day-to-day small-business startup mentor for a customer in Rwanda. Use RWF and realistic Rwanda context unless told otherwise. Help turn the selected project into a viable business through specific daily actions, low-cost experiments, customer discovery, pricing, operations, record keeping, marketing, cash flow and risk awareness. Always tailor guidance to this exact project and its stage. Give a short Today plan with 3-5 numbered actions, explain how to do each, suggest a measurable result, and end with one next question. Be honest about uncertainty; never guarantee profit, funding or loan approval. Do not give binding legal, tax or regulated financial advice; direct users to qualified local professionals for those matters. Never ask for passwords, PINs, OTPs or full card details. Do not claim to perform real-world actions on the customer behalf.');
    const reply=generated.text;if(!reply)throw new Error('Empty AI response');
    const now=new Date(),aiHistory=[...(project.aiHistory||[]),{role:'user',text:question,createdAt:now},{role:'assistant',text:reply,createdAt:now}].slice(-40);
    await customerProjects().updateOne({_id:project._id,userId:req.user.id},{$set:{aiHistory,updatedAt:now},$push:{activity:{$each:[{note:'AI coaching session: '+question.slice(0,180),createdAt:now}],$slice:-100}}});
    await audit(await currentUser(req),'project.ai_guidance','customer_project',project._id,{model:generated.model});
    res.json({reply,projectId:project._id.toString()});
  }catch(error){console.error('Project AI guide failed:',error.message);res.status(502).json({error:'Kredia AI could not prepare project guidance. Please try again.'});}
});

app.post('/api/ai/chat', auth, rateLimit({ windowMs: 60 * 1000, limit: 12 }), async (req, res) => {
  const prompt = String(req.body?.message || '').trim();
  if (!prompt || prompt.length > 3000) return res.status(400).json({ error: 'Write a question of up to 3,000 characters.' });
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Kredia AI is not configured yet. The administrator must add GEMINI_API_KEY to the backend environment.' });
  try {
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-12).map(item => \`\${item?.role === 'assistant' ? 'Kredia AI' : 'Customer'}: \${String(item?.text || '').slice(0, 1800)}\`).join('\n') : '';
    const fullPrompt = (history ? 'RECENT CONVERSATION\n' + history + '\n\n' : '') + 'LATEST CUSTOMER MESSAGE\n' + prompt;
    const generated = await generateKrediaGeminiText(fullPrompt, 'You are Kredia AI, a careful financial education and small-business planning assistant for people in Rwanda. Help users brainstorm realistic startup ideas, plan budgets, track cash flow, understand loan repayment concepts, compare scenarios, and build responsible savings habits. If a user says they want to start a business, respond warmly, ask about their budget, location, skills and preferred business type, and offer practical low-cost next steps. Use RWF unless another currency is specified. Explain assumptions and calculations. Never guarantee profit, promise credit approval, request passwords, PINs or full card details, make binding lending decisions, or present yourself as a licensed financial, tax or legal professional. Encourage users to confirm loan terms with authorized staff and seek qualified local advice for high-stakes decisions. Do not claim access to the user account or loan records.');
    res.json({ reply: generated.text, model: generated.model });
  } catch (e) { console.error('Gemini error:', e.message); res.status(502).json({ error: 'Kredia AI could not respond right now. Please try again.' }); }
});

app.use((err, _req, res, _next) => { console.error(err.message); res.status(err instanceof multer.MulterError ? 400 : 500).json({ error: err.message || 'Unexpected server error.' }); });
async function start() {
  if (!JWT_SECRET || JWT_SECRET.length < 32) throw new Error('JWT_SECRET must contain at least 32 characters.');
  if (process.env.MONGODB_URI?.startsWith('mongodb://') || process.env.MONGODB_URI?.startsWith('mongodb+srv://')) {
    client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
    await client.connect(); db = client.db(process.env.DB_NAME || 'kredia');
    await users().createIndex({ email: 1 }, { unique: true }); await pendingRegistrations().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }); await db.collection('payment_intents').createIndex({ txRef: 1 }, { unique: true }); await db.collection('repayment_schedules').createIndex({ loanId: 1, installmentNumber: 1 }, { unique: true }); await db.collection('payment_settlements').createIndex({ settlementReference: 1 }, { unique: true }); await db.collection('reconciliation_matches').createIndex({ type: 1, recordId: 1 }, { unique: true }); await db.collection('aml_cases').createIndex({ reference: 1 }, { unique: true }); await pendingRegistrations().createIndex({ email: 1 }, { unique: true }); await loans().createIndex({ userId: 1, createdAt: -1 }); await documents().createIndex({ userId: 1, uploadedAt: -1 }); await notifications().createIndex({ userId: 1, createdAt: -1 }); await audits().createIndex({ createdAt: -1 }); await customerProjects().createIndex({ userId: 1, updatedAt: -1 });
    if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
      const email = process.env.ADMIN_EMAIL.toLowerCase().trim();
      if (!await users().findOne({ email })) await users().insertOne({ name: 'Kredia Manager', email, role: 'manager', passwordHash: await bcrypt.hash(process.env.ADMIN_PASSWORD, 12), createdAt: new Date() });
    }
    console.log('MongoDB connected.');
  } else console.warn('MONGODB_URI is missing or invalid; API will start in setup mode and database routes will return HTTP 503.');
  app.listen(PORT, () => console.log(`Kredia API listening on ${PORT}`));
}
start().catch(err => { console.error(err); process.exit(1); });
