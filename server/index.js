import { promisify } from 'node:util'
import { randomBytes, randomUUID, scrypt as scryptCallback, createHmac, timingSafeEqual } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'
import express from 'express'
import nodemailer from 'nodemailer'
import { MongoClient } from 'mongodb'

const serverDirectory = dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: process.env.ENV_FILE ?? resolve(serverDirectory, '.env.local') })

const app = express()
const port = Number(process.env.PORT ?? process.env.API_PORT ?? 3001)
const maxImageUploadBytes = 10 * 1024 * 1024
const cookieName = 'horus_admin_session'
const sessionDurationSeconds = 60 * 60 * 8
const cookieSameSite = process.env.COOKIE_SAME_SITE?.toLowerCase() === 'none' ? 'None' : 'Lax'
const secureCookie = process.env.NODE_ENV === 'production' || cookieSameSite === 'None'
const allowedOrigins = (process.env.CLIENT_ORIGIN ?? '').split(',').map((origin) => origin.trim()).filter(Boolean)
const scrypt = promisify(scryptCallback)
if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is required. Add it to .env.local.')
if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
  throw new Error('SESSION_SECRET must contain at least 32 characters. Add it to .env.local.')
}
if (process.env.NODE_ENV === 'production' && (!process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD.length < 12)) {
  throw new Error('Production requires ADMIN_EMAIL and an ADMIN_PASSWORD of at least 12 characters.')
}

const mongo = new MongoClient(process.env.MONGODB_URI)
await mongo.connect()
const db = mongo.db(process.env.MONGODB_DB ?? 'legacy_of_horus')
const donations = db.collection('donations')
const admins = db.collection('admins')
const settings = db.collection('settings')
const sponsors = db.collection('sponsors')
const expenses = db.collection('expenses')
const supportContacts = db.collection('support_contacts')
const passwordOtps = db.collection('password_otps')

await Promise.all([
  donations.createIndexes([
    { key: { createdAt: -1 }, name: 'createdAt_desc' },
    { key: { status: 1, showPublicly: 1 }, name: 'status_public' },
    { key: { referenceKey: 1 }, name: 'reference_unique', unique: true, sparse: true },
  ]),
  admins.createIndex({ email: 1 }, { unique: true }),
])
await settings.updateOne(
  { _id: 'campaign' },
  { $setOnInsert: { bankAccounts: [], showCampaignSection: true, fundraisingGoal: 1000000, sponsorThreshold: 3000, showExpensesSection: true, updatedAt: new Date() } },
  { upsert: true },
)
const supportContactCount = await supportContacts.countDocuments()
if (supportContactCount === 0) {
  await supportContacts.insertMany([
    { id: randomUUID(), name: 'IMASHA DESHAN', phone: '0777447517', role: 'Walk contact', imageName: 'organizer-01.jpg', imageData: '/organizer-01.jpg', visible: true, createdAt: new Date(), updatedAt: new Date() },
    { id: randomUUID(), name: 'Nimash Kithmal', phone: '0760579023', role: 'Walk contact', imageName: 'organizer-02.jpg', imageData: '/organizer-02.jpg', visible: true, createdAt: new Date(), updatedAt: new Date() },
    { id: randomUUID(), name: 'Prabodha Rathnayaka', phone: '0779283450', role: 'Walk contact', imageName: 'organizer-03.jpg', imageData: '/organizer-03.jpg', visible: true, createdAt: new Date(), updatedAt: new Date() },
  ])
}
const campaignSettings = await settings.findOne({ _id: 'campaign' })
if (!Array.isArray(campaignSettings?.bankAccounts)) {
  const legacyBank = campaignSettings?.bankDetails
  const containsPlaceholderText = legacyBank && Object.values(legacyBank).some((value) => /demo|dummy|sample/i.test(String(value)))
  const bankAccounts = validBankDetails(legacyBank) && !containsPlaceholderText ? [sanitizeBankDetails(legacyBank)] : []
  await settings.updateOne({ _id: 'campaign' }, { $set: { bankAccounts, updatedAt: new Date() }, $unset: { bankDetails: '' } })
}
await donations.deleteMany({ isSample: true })

const adminCount = await admins.countDocuments()
if (adminCount === 0) {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase() ?? ''
  const password = process.env.ADMIN_PASSWORD ?? ''
  if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 12) {
    throw new Error('An empty database requires ADMIN_EMAIL and an ADMIN_PASSWORD of at least 12 characters in .env.local.')
  }
  await admins.insertOne({
    id: randomUUID(),
    name: 'Campaign Admin',
    email,
    passwordHash: await hashPassword(password),
    role: 'Admin',
    status: 'active',
    createdAt: new Date(),
  })
  console.log(`Seeded initial admin account: ${email}`)
}

app.disable('x-powered-by')
app.use(express.json({ limit: '25mb' }))
app.use((request, response, next) => {
  const origin = request.headers.origin
  if (origin && allowedOrigins.includes(origin)) {
    response.setHeader('Access-Control-Allow-Origin', origin)
    response.setHeader('Access-Control-Allow-Credentials', 'true')
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    response.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS')
    response.setHeader('Vary', 'Origin')
  }
  if (request.method === 'OPTIONS') return response.status(204).end()
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  next()
})

function signSession(payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signature = createHmac('sha256', process.env.SESSION_SECRET).update(encoded).digest('base64url')
  return `${encoded}.${signature}`
}

function verifySession(token) {
  if (!token) return null
  const [encoded, suppliedSignature] = token.split('.')
  if (!encoded || !suppliedSignature) return null
  const expectedSignature = createHmac('sha256', process.env.SESSION_SECRET).update(encoded).digest()
  let receivedSignature
  try {
    receivedSignature = Buffer.from(suppliedSignature, 'base64url')
  } catch {
    return null
  }
  if (receivedSignature.length !== expectedSignature.length || !timingSafeEqual(receivedSignature, expectedSignature)) return null
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString())
    return payload.exp > Math.floor(Date.now() / 1000) ? payload : null
  } catch {
    return null
  }
}

function setSessionCookie(response, token) {
  const attributes = [
    `${cookieName}=${token}`,
    'HttpOnly',
    `SameSite=${cookieSameSite}`,
    'Path=/api',
    `Max-Age=${sessionDurationSeconds}`,
  ]
  if (secureCookie) attributes.push('Secure')
  response.setHeader('Set-Cookie', attributes.join('; '))
}

function clearSessionCookie(response) {
  response.setHeader('Set-Cookie', `${cookieName}=; HttpOnly; SameSite=${cookieSameSite}; Path=/api; Max-Age=0${secureCookie ? '; Secure' : ''}`)
}

async function requireUser(request, response, next) {
  const token = request.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1)
  const payload = verifySession(token)
  if (!payload) return response.status(401).json({ error: 'Please sign in again.' })
  const user = await admins.findOne({ email: payload.email, status: 'active' })
  if (!user) return response.status(401).json({ error: 'This account is inactive.' })
  request.user = user
  return next()
}

function requireAdmin(request, response, next) {
  if (request.user.role !== 'Admin') return response.status(403).json({ error: 'Admin access required.' })
  return next()
}

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email, role: user.role, status: user.status, createdAt: user.createdAt, profileImageData: user.profileImageData ?? '' }
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex')
  const hash = await scrypt(password, salt, 64)
  return `${salt}:${Buffer.from(hash).toString('hex')}`
}

async function verifyPassword(password, storedHash) {
  const [salt, expectedHex] = storedHash.split(':')
  if (!salt || !expectedHex) return false
  const actual = Buffer.from(await scrypt(password, salt, 64))
  const expected = Buffer.from(expectedHex, 'hex')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function otpHash(email, otp) {
  return createHmac('sha256', process.env.SESSION_SECRET).update(`${email}:${otp}`).digest('hex')
}

async function sendOtpEmail(email, otp, purpose) {
  if (!process.env.SMTP_EMAIL || !process.env.SMTP_APP_PASSWORD) {
    throw new Error('Email OTP is not configured. Set SMTP_EMAIL and SMTP_APP_PASSWORD in .env.local.')
  }
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST ?? 'smtp.gmail.com',
    port: Number(process.env.SMTP_PORT ?? 465),
    secure: (process.env.SMTP_SECURE ?? 'true').toLowerCase() !== 'false',
    auth: { user: process.env.SMTP_EMAIL, pass: process.env.SMTP_APP_PASSWORD },
  })
  await transporter.sendMail({
    from: process.env.SMTP_FROM ?? `Legacy of Horus <${process.env.SMTP_EMAIL}>`,
    to: email,
    subject: `Legacy of Horus - ${purpose}`,
    text: `Your verification code is ${otp}. It expires in 15 minutes.`,
  })
}

function validBankDetails(value) {
  return value && ['bankName', 'accountName', 'accountNumber', 'branch'].every((key) => typeof value[key] === 'string' && value[key].trim().length > 0) && (value.transferNote === undefined || typeof value.transferNote === 'string')
}

function sanitizeBankDetails(value) {
  return Object.fromEntries(['bankName', 'accountName', 'accountNumber', 'branch', 'transferNote'].map((key) => [key, typeof value[key] === 'string' ? value[key].trim().slice(0, 300) : '']))
}

function normalizeReference(value) {
  return value.toUpperCase().replace(/\s+/g, '')
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

app.get('/api/health', async (_request, response) => {
  await db.command({ ping: 1 })
  response.json({ ok: true })
})

app.get('/api/public/bootstrap', async (_request, response) => {
  const [campaign, approvedTotal, supporters, approvedCount, publicSponsors, publicExpenses, publicSupportContacts] = await Promise.all([
    settings.findOne({ _id: 'campaign' }),
    donations.aggregate([{ $match: { status: 'approved' } }, { $group: { _id: null, amount: { $sum: '$amount' } } }]).next(),
    donations.find({ status: 'approved', showPublicly: true }, { projection: { name: 1, amount: 1, createdAt: 1, donorPhotoData: 1 } }).sort({ createdAt: -1 }).toArray(),
    donations.countDocuments({ status: 'approved' }),
    sponsors.find({ visible: true }).sort({ amount: -1, createdAt: -1 }).toArray(),
    expenses.find({ visible: true }).sort({ createdAt: -1 }).toArray(),
    supportContacts.find({ visible: true }).sort({ createdAt: 1 }).toArray(),
  ])
  const sponsorThreshold = Number.isSafeInteger(campaign?.sponsorThreshold) && campaign.sponsorThreshold >= 0 ? campaign.sponsorThreshold : 0
  const fundraisingGoal = Number.isSafeInteger(campaign?.fundraisingGoal) && campaign.fundraisingGoal > 0 ? campaign.fundraisingGoal : 1000000
  response.json({
    bankAccounts: Array.isArray(campaign.bankAccounts) ? campaign.bankAccounts : [],
    showCampaignSection: campaign.showCampaignSection,
    sponsorThreshold,
    fundraisingGoal,
    showExpensesSection: campaign.showExpensesSection !== false,
    raised: approvedTotal?.amount ?? 0,
    approvedCount,
    supporters: supporters.map(({ _id, name, amount, createdAt, donorPhotoData }) => ({ id: String(_id), name, amount, createdAt, donorPhotoData: donorPhotoData ?? '' })),
    sponsors: publicSponsors.filter((sponsor) => sponsor.supportDescription || sponsor.amount >= sponsorThreshold).map(({ _id, nic, ...sponsor }) => ({ ...sponsor, id: String(_id) })),
    expenses: publicExpenses.map(({ _id, nic, receiptData, ...expense }) => ({ ...expense, id: String(_id) })),
    supportContacts: publicSupportContacts.map(({ _id, ...contact }) => ({ ...contact, id: String(_id) })),
  })
})

app.post('/api/public/donations', async (request, response) => {
  const { name, nic, reference, amount, phone, email = '', receiptName, receiptData, donorPhotoName = '', donorPhotoData = '', showPublicly = false } = request.body ?? {}
  const cleanName = typeof name === 'string' ? name.trim() : ''
  const cleanNic = typeof nic === 'string' ? nic.trim() : ''
  const cleanReference = typeof reference === 'string' ? reference.trim().slice(0, 120) : ''
  const cleanPhone = typeof phone === 'string' ? phone.trim() : ''
  const numericAmount = Number(amount)
  const validNic = /^(?:\d{9}[vVxX]|\d{12})$/.test(cleanNic)
  const validReceipt = typeof receiptData === 'string' && /^data:image\/(?:png|jpeg|webp|gif);base64,/.test(receiptData)
  const validDonorPhoto = donorPhotoData === '' || (typeof donorPhotoData === 'string' && /^data:image\/(?:png|jpeg|webp);base64,/.test(donorPhotoData))
  if (!cleanName || !validNic || !cleanReference || !cleanPhone || !Number.isSafeInteger(numericAmount) || numericAmount < 1000 || !validReceipt || !validDonorPhoto) {
    return response.status(400).json({ error: 'Please check the required donation details and receipt image.' })
  }
  if (Buffer.byteLength(receiptData, 'utf8') > maxImageUploadBytes) return response.status(413).json({ error: 'Receipt image exceeds the 10 MB upload limit.' })
  if (Buffer.byteLength(donorPhotoData, 'utf8') > maxImageUploadBytes) return response.status(413).json({ error: 'Supporter photo exceeds the 10 MB upload limit.' })
  const referenceKey = normalizeReference(cleanReference)
  const existingReference = await donations.findOne({ $or: [{ referenceKey }, { reference: { $regex: `^${escapeRegExp(cleanReference)}$`, $options: 'i' } }] }, { projection: { _id: 1 } })
  if (existingReference) return response.status(409).json({ error: 'This payment reference has already been submitted.' })

  const donation = {
    id: `HOR-${randomBytes(3).toString('hex').toUpperCase()}`,
    name: cleanName.slice(0, 100),
    nic: cleanNic,
    reference: cleanReference,
    referenceKey,
    amount: numericAmount,
    phone: cleanPhone.slice(0, 32),
    email: typeof email === 'string' ? email.trim().slice(0, 160) : '',
    receiptName: typeof receiptName === 'string' ? receiptName.slice(0, 180) : 'receipt',
    receiptData,
    donorPhotoName: donorPhotoData && typeof donorPhotoName === 'string' ? donorPhotoName.slice(0, 180) : '',
    donorPhotoData,
    status: 'pending',
    showPublicly: showPublicly === true,
    createdAt: new Date(),
  }
  try {
    await donations.insertOne(donation)
  } catch (error) {
    if (error?.code === 11000) return response.status(409).json({ error: 'This payment reference has already been submitted.' })
    throw error
  }
  response.status(201).json({
    donation: {
      id: donation.id,
      name: donation.name,
      amount: donation.amount,
      status: donation.status,
      showPublicly: donation.showPublicly,
      createdAt: donation.createdAt,
    },
  })
})

app.post('/api/admin/login', async (request, response) => {
  const email = typeof request.body?.email === 'string' ? request.body.email.trim().toLowerCase() : ''
  const password = typeof request.body?.password === 'string' ? request.body.password : ''
  const user = await admins.findOne({ email, status: 'active' })
  if (!user || !(await verifyPassword(password, user.passwordHash))) return response.status(401).json({ error: 'Email or password is incorrect.' })
  const expiresAt = Math.floor(Date.now() / 1000) + sessionDurationSeconds
  setSessionCookie(response, signSession({ email: user.email, exp: expiresAt }))
  response.json({ user: publicUser(user) })
})

app.post('/api/admin/logout', (_request, response) => {
  clearSessionCookie(response)
  response.status(204).end()
})

app.get('/api/admin/session', requireUser, (request, response) => {
  response.json({ user: publicUser(request.user) })
})

app.get('/api/admin/donations', requireUser, async (_request, response) => {
  const rows = await donations.find({}).sort({ createdAt: -1 }).toArray()
  response.json(rows.map(({ _id, ...donation }) => donation))
})

app.patch('/api/admin/donations/:id/status', requireUser, requireAdmin, async (request, response) => {
  const { status } = request.body ?? {}
  if (!['approved', 'rejected'].includes(status)) return response.status(400).json({ error: 'Invalid contribution status.' })
  const result = await donations.updateOne({ id: request.params.id }, { $set: { status, reviewedAt: new Date(), reviewedBy: request.user.email } })
  if (!result.matchedCount) return response.status(404).json({ error: 'Contribution not found.' })
  response.json({ ok: true })
})

app.delete('/api/admin/donations/:id', requireUser, requireAdmin, async (request, response) => {
  const result = await donations.deleteOne({ id: request.params.id, status: 'rejected' })
  if (!result.deletedCount) return response.status(404).json({ error: 'Rejected contribution not found. Only rejected contributions can be deleted.' })
  response.status(204).end()
})

app.get('/api/admin/users', requireUser, requireAdmin, async (_request, response) => {
  const users = await admins.find({}).sort({ createdAt: 1 }).toArray()
  response.json(users.map(publicUser))
})

app.post('/api/admin/users', requireUser, requireAdmin, async (request, response) => {
  const { name, email, password, role } = request.body ?? {}
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : ''
  const cleanName = typeof name === 'string' ? name.trim() : ''
  if (!cleanName || !/^\S+@\S+\.\S+$/.test(cleanEmail) || typeof password !== 'string' || password.length < 12 || !['Admin', 'Reviewer'].includes(role)) {
    return response.status(400).json({ error: 'Enter a name, valid email, role, and password with at least 12 characters.' })
  }
  if (await admins.findOne({ email: cleanEmail })) return response.status(409).json({ error: 'An account with this email already exists.' })
  const user = { id: randomUUID(), name: cleanName.slice(0, 100), email: cleanEmail, passwordHash: await hashPassword(password), role, status: 'active', createdAt: new Date() }
  await admins.insertOne(user)
  response.status(201).json({ user: publicUser(user) })
})

app.patch('/api/admin/users/:id/status', requireUser, requireAdmin, async (request, response) => {
  const { status } = request.body ?? {}
  if (!['active', 'inactive'].includes(status)) return response.status(400).json({ error: 'Invalid account status.' })
  const target = await admins.findOne({ id: request.params.id })
  if (!target) return response.status(404).json({ error: 'Account not found.' })
  if (target.email === request.user.email && status === 'inactive') return response.status(400).json({ error: 'You cannot deactivate the account you are using.' })
  if (target.role === 'Admin' && target.status === 'active' && status === 'inactive' && await admins.countDocuments({ role: 'Admin', status: 'active' }) <= 1) {
    return response.status(400).json({ error: 'At least one active admin must remain.' })
  }
  await admins.updateOne({ id: target.id }, { $set: { status } })
  response.json({ ok: true })
})

app.delete('/api/admin/users/:id', requireUser, requireAdmin, async (request, response) => {
  const target = await admins.findOne({ id: request.params.id })
  if (!target) return response.status(404).json({ error: 'Account not found.' })
  if (target.email === request.user.email) return response.status(400).json({ error: 'You cannot delete the account you are using.' })
  if (target.role === 'Admin' && target.status === 'active' && await admins.countDocuments({ role: 'Admin', status: 'active' }) <= 1) {
    return response.status(400).json({ error: 'At least one active admin must remain.' })
  }
  await admins.deleteOne({ id: target.id })
  response.status(204).end()
})

app.patch('/api/admin/profile', requireUser, async (request, response) => {
  const name = typeof request.body?.name === 'string' ? request.body.name.trim() : ''
  const profileImageData = typeof request.body?.profileImageData === 'string' ? request.body.profileImageData : ''
  if (!name) return response.status(400).json({ error: 'A profile name is required.' })
  if (profileImageData && !/^data:image\/(?:png|jpeg|webp);base64,/.test(profileImageData)) {
    return response.status(400).json({ error: 'Profile image is invalid.' })
  }
  await admins.updateOne({ id: request.user.id }, { $set: { name: name.slice(0, 100), profileImageData } })
  response.json({ user: publicUser(await admins.findOne({ id: request.user.id })) })
})

app.post('/api/admin/profile/password/request', requireUser, async (request, response) => {
  const email = request.user.email
  const otp = String(randomBytes(3).readUIntBE(0, 3) % 900000 + 100000)
  await passwordOtps.deleteMany({ email, purpose: 'password-change' })
  await passwordOtps.insertOne({ email, purpose: 'password-change', codeHash: otpHash(email, otp), expiresAt: new Date(Date.now() + 15 * 60 * 1000), createdAt: new Date() })
  await sendOtpEmail(email, otp, 'password change verification code')
  response.json({ ok: true })
})

app.post('/api/admin/profile/password/verify-otp', requireUser, async (request, response) => {
  const otp = typeof request.body?.otp === 'string' ? request.body.otp.trim() : ''
  const reset = await passwordOtps.findOne({ email: request.user.email, purpose: 'password-change', expiresAt: { $gt: new Date() } })
  if (!reset || reset.codeHash !== otpHash(request.user.email, otp)) return response.status(400).json({ error: 'The verification code is invalid or expired.' })
  response.json({ ok: true })
})

app.post('/api/admin/profile/password', requireUser, async (request, response) => {
  const otp = typeof request.body?.otp === 'string' ? request.body.otp.trim() : ''
  const newPassword = typeof request.body?.newPassword === 'string' ? request.body.newPassword : ''
  if (newPassword.length < 12) return response.status(400).json({ error: 'New password must be at least 12 characters.' })
  const reset = await passwordOtps.findOne({ email: request.user.email, purpose: 'password-change', expiresAt: { $gt: new Date() } })
  if (!reset || reset.codeHash !== otpHash(request.user.email, otp)) return response.status(400).json({ error: 'The verification code is invalid or expired.' })
  await admins.updateOne({ id: request.user.id }, { $set: { passwordHash: await hashPassword(newPassword), passwordChangedAt: new Date() } })
  await passwordOtps.deleteMany({ email: request.user.email, purpose: 'password-change' })
  response.json({ ok: true })
})

app.post('/api/admin/password/forgot', async (request, response) => {
  const email = typeof request.body?.email === 'string' ? request.body.email.trim().toLowerCase() : ''
  const user = await admins.findOne({ email, status: 'active' })
  if (user) {
    const otp = String(randomBytes(3).readUIntBE(0, 3) % 900000 + 100000)
    await passwordOtps.deleteMany({ email, purpose: 'password-reset' })
    await passwordOtps.insertOne({ email, purpose: 'password-reset', codeHash: otpHash(email, otp), expiresAt: new Date(Date.now() + 15 * 60 * 1000), createdAt: new Date() })
    await sendOtpEmail(email, otp, 'password reset verification code')
  }
  response.json({ ok: true, message: 'If the account exists, a verification code has been sent to its email address.' })
})

app.post('/api/admin/password/verify-otp', async (request, response) => {
  const email = typeof request.body?.email === 'string' ? request.body.email.trim().toLowerCase() : ''
  const otp = typeof request.body?.otp === 'string' ? request.body.otp.trim() : ''
  const reset = await passwordOtps.findOne({ email, purpose: 'password-reset', expiresAt: { $gt: new Date() } })
  if (!reset || reset.codeHash !== otpHash(email, otp)) return response.status(400).json({ error: 'The verification code is invalid or expired.' })
  response.json({ ok: true })
})

app.post('/api/admin/password/reset', async (request, response) => {
  const email = typeof request.body?.email === 'string' ? request.body.email.trim().toLowerCase() : ''
  const otp = typeof request.body?.otp === 'string' ? request.body.otp.trim() : ''
  const newPassword = typeof request.body?.newPassword === 'string' ? request.body.newPassword : ''
  if (newPassword.length < 12) return response.status(400).json({ error: 'New password must be at least 12 characters.' })
  const reset = await passwordOtps.findOne({ email, purpose: 'password-reset', expiresAt: { $gt: new Date() } })
  if (!reset || reset.codeHash !== otpHash(email, otp)) return response.status(400).json({ error: 'The verification code is invalid or expired.' })
  const user = await admins.findOne({ email, status: 'active' })
  if (!user) return response.status(404).json({ error: 'Account not found.' })
  await admins.updateOne({ id: user.id }, { $set: { passwordHash: await hashPassword(newPassword), passwordChangedAt: new Date() } })
  await passwordOtps.deleteMany({ email, purpose: 'password-reset' })
  response.json({ ok: true })
})

app.post('/api/admin/profile/email/request', requireUser, async (request, response) => {
  const email = typeof request.body?.email === 'string' ? request.body.email.trim().toLowerCase() : ''
  if (!/^\S+@\S+\.\S+$/.test(email)) return response.status(400).json({ error: 'Enter a valid email address.' })
  if (await admins.findOne({ email })) return response.status(409).json({ error: 'This email is already in use.' })
  const otp = String(randomBytes(3).readUIntBE(0, 3) % 900000 + 100000)
  await passwordOtps.deleteMany({ email: request.user.email, purpose: 'email-change' })
  await passwordOtps.insertOne({ email: request.user.email, purpose: 'email-change', newEmail: email, codeHash: otpHash(email, otp), expiresAt: new Date(Date.now() + 15 * 60 * 1000), createdAt: new Date() })
  await sendOtpEmail(email, otp, 'email change verification code')
  response.json({ ok: true })
})

app.post('/api/admin/profile/email/confirm', requireUser, async (request, response) => {
  const otp = typeof request.body?.otp === 'string' ? request.body.otp.trim() : ''
  const change = await passwordOtps.findOne({ email: request.user.email, purpose: 'email-change', expiresAt: { $gt: new Date() } })
  if (!change || change.codeHash !== otpHash(change.newEmail, otp)) return response.status(400).json({ error: 'The verification code is invalid or expired.' })
  if (await admins.findOne({ email: change.newEmail })) return response.status(409).json({ error: 'This email is already in use.' })
  await admins.updateOne({ id: request.user.id }, { $set: { email: change.newEmail } })
  await passwordOtps.deleteMany({ email: request.user.email, purpose: 'email-change' })
  response.json({ user: publicUser(await admins.findOne({ id: request.user.id })) })
})

app.get('/api/admin/sponsors', requireUser, requireAdmin, async (_request, response) => {
  const rows = await sponsors.find({}).sort({ createdAt: -1 }).toArray()
  response.json(rows.map(({ _id, ...sponsor }) => ({ ...sponsor, id: sponsor.id ?? String(_id) })))
})

app.post('/api/admin/sponsors', requireUser, requireAdmin, async (request, response) => {
  const { name, nic, amount = 0, supportDescription = '', imageData = '', imageName = '' } = request.body ?? {}
  const cleanName = typeof name === 'string' ? name.trim() : ''
  const cleanNic = typeof nic === 'string' ? nic.trim() : ''
  const numericAmount = Number(amount)
  if (!cleanName || !/^(?:\d{9}[vVxX]|\d{12})$/.test(cleanNic) || !Number.isSafeInteger(numericAmount) || numericAmount < 0) return response.status(400).json({ error: 'Enter a sponsor name, valid NIC, and amount.' })
  if (imageData && (typeof imageData !== 'string' || !/^data:image\/(?:png|jpeg|webp|gif);base64,/.test(imageData))) return response.status(400).json({ error: 'Sponsor image is invalid.' })
  const cleanSupportDescription = typeof supportDescription === 'string' ? supportDescription.trim().slice(0, 240) : ''
  const sponsor = { id: randomUUID(), name: cleanName.slice(0, 100), nic: cleanNic, amount: numericAmount, supportDescription: cleanSupportDescription, imageName: typeof imageName === 'string' ? imageName.slice(0, 180) : '', imageData: typeof imageData === 'string' ? imageData : '', visible: true, createdAt: new Date(), updatedAt: new Date() }
  await sponsors.insertOne(sponsor)
  response.status(201).json({ sponsor })
})

app.patch('/api/admin/sponsors/:id', requireUser, requireAdmin, async (request, response) => {
  const sponsor = await sponsors.findOne({ id: request.params.id })
  if (!sponsor) return response.status(404).json({ error: 'Sponsor not found.' })
  const updates = { updatedAt: new Date() }
  if (typeof request.body?.visible === 'boolean') updates.visible = request.body.visible
  if (typeof request.body?.name === 'string' && request.body.name.trim()) updates.name = request.body.name.trim().slice(0, 100)
  if (typeof request.body?.nic === 'string') updates.nic = request.body.nic.trim()
  if (request.body?.amount !== undefined) {
    const amount = Number(request.body.amount)
    if (!Number.isSafeInteger(amount) || amount < 0) return response.status(400).json({ error: 'Sponsor amount is invalid.' })
    updates.amount = amount
  }
  if (typeof request.body?.supportDescription === 'string') updates.supportDescription = request.body.supportDescription.trim().slice(0, 240)
  await sponsors.updateOne({ id: sponsor.id }, { $set: updates })
  response.json({ sponsor: { ...sponsor, ...updates } })
})

app.delete('/api/admin/sponsors/:id', requireUser, requireAdmin, async (request, response) => {
  const result = await sponsors.deleteOne({ id: request.params.id })
  if (!result.deletedCount) return response.status(404).json({ error: 'Sponsor not found.' })
  response.status(204).end()
})

app.get('/api/admin/expenses', requireUser, async (_request, response) => {
  const rows = await expenses.find({}).sort({ createdAt: -1 }).toArray()
  response.json(rows.map(({ _id, ...expense }) => ({ ...expense, id: expense.id ?? String(_id) })))
})

app.post('/api/admin/expenses', requireUser, requireAdmin, async (request, response) => {
  const { title, amount, category = '', receiptData = '', receiptName = '' } = request.body ?? {}
  const numericAmount = Number(amount)
  if (typeof title !== 'string' || !title.trim() || !Number.isSafeInteger(numericAmount) || numericAmount < 0) return response.status(400).json({ error: 'Enter an expense title and amount.' })
  if (receiptData && (typeof receiptData !== 'string' || !/^data:image\/(?:png|jpeg|webp|gif);base64,/.test(receiptData))) return response.status(400).json({ error: 'Expense receipt is invalid.' })
  const expense = { id: randomUUID(), title: title.trim().slice(0, 160), amount: numericAmount, category: typeof category === 'string' ? category.trim().slice(0, 100) : '', receiptName: typeof receiptName === 'string' ? receiptName.slice(0, 180) : '', receiptData: typeof receiptData === 'string' ? receiptData : '', visible: true, createdAt: new Date(), updatedAt: new Date() }
  await expenses.insertOne(expense)
  response.status(201).json({ expense })
})

app.patch('/api/admin/expenses/:id', requireUser, requireAdmin, async (request, response) => {
  const expense = await expenses.findOne({ id: request.params.id })
  if (!expense) return response.status(404).json({ error: 'Expense not found.' })
  const updates = { updatedAt: new Date() }
  if (typeof request.body?.visible === 'boolean') updates.visible = request.body.visible
  if (typeof request.body?.title === 'string' && request.body.title.trim()) updates.title = request.body.title.trim().slice(0, 160)
  if (typeof request.body?.category === 'string') updates.category = request.body.category.trim().slice(0, 100)
  if (request.body?.amount !== undefined) {
    const amount = Number(request.body.amount)
    if (!Number.isSafeInteger(amount) || amount < 0) return response.status(400).json({ error: 'Expense amount is invalid.' })
    updates.amount = amount
  }
  await expenses.updateOne({ id: expense.id }, { $set: updates })
  response.json({ expense: { ...expense, ...updates } })
})

app.delete('/api/admin/expenses/:id', requireUser, requireAdmin, async (request, response) => {
  const result = await expenses.deleteOne({ id: request.params.id })
  if (!result.deletedCount) return response.status(404).json({ error: 'Expense not found.' })
  response.status(204).end()
})

app.get('/api/admin/support-contacts', requireUser, requireAdmin, async (_request, response) => {
  const rows = await supportContacts.find({}).sort({ createdAt: 1 }).toArray()
  response.json(rows.map(({ _id, ...contact }) => ({ ...contact, id: contact.id ?? String(_id) })))
})

app.post('/api/admin/support-contacts', requireUser, requireAdmin, async (request, response) => {
  const { name, phone, role = '', imageData = '', imageName = '' } = request.body ?? {}
  const cleanName = typeof name === 'string' ? name.trim() : ''
  const cleanPhone = typeof phone === 'string' ? phone.trim() : ''
  if (!cleanName || !/^0\d{9}$/.test(cleanPhone)) return response.status(400).json({ error: 'Enter a support name and valid 10-digit Sri Lankan phone number.' })
  if (imageData && (typeof imageData !== 'string' || !/^data:image\/(?:png|jpeg|webp);base64,/.test(imageData))) return response.status(400).json({ error: 'Support image is invalid.' })
  const contact = { id: randomUUID(), name: cleanName.slice(0, 100), phone: cleanPhone, role: typeof role === 'string' ? role.trim().slice(0, 100) : '', imageName: typeof imageName === 'string' ? imageName.slice(0, 180) : '', imageData: typeof imageData === 'string' ? imageData : '', visible: true, createdAt: new Date(), updatedAt: new Date() }
  await supportContacts.insertOne(contact)
  response.status(201).json({ contact })
})

app.patch('/api/admin/support-contacts/:id', requireUser, requireAdmin, async (request, response) => {
  const contact = await supportContacts.findOne({ id: request.params.id })
  if (!contact) return response.status(404).json({ error: 'Support contact not found.' })
  const updates = { updatedAt: new Date() }
  if (typeof request.body?.name === 'string' && request.body.name.trim()) updates.name = request.body.name.trim().slice(0, 100)
  if (typeof request.body?.phone === 'string') {
    if (!/^0\d{9}$/.test(request.body.phone.trim())) return response.status(400).json({ error: 'Enter a valid 10-digit Sri Lankan phone number.' })
    updates.phone = request.body.phone.trim()
  }
  if (typeof request.body?.role === 'string') updates.role = request.body.role.trim().slice(0, 100)
  if (typeof request.body?.visible === 'boolean') updates.visible = request.body.visible
  await supportContacts.updateOne({ id: contact.id }, { $set: updates })
  response.json({ contact: { ...contact, ...updates } })
})

app.delete('/api/admin/support-contacts/:id', requireUser, requireAdmin, async (request, response) => {
  const result = await supportContacts.deleteOne({ id: request.params.id })
  if (!result.deletedCount) return response.status(404).json({ error: 'Support contact not found.' })
  response.status(204).end()
})

app.put('/api/admin/settings/bank', requireUser, requireAdmin, async (request, response) => {
  const accounts = request.body?.bankAccounts
  if (!Array.isArray(accounts) || accounts.length > 2 || !accounts.every(validBankDetails)) return response.status(400).json({ error: 'Provide up to 2 complete bank accounts.' })
  const bankAccounts = accounts.map(sanitizeBankDetails)
  await settings.updateOne({ _id: 'campaign' }, { $set: { bankAccounts, updatedAt: new Date() }, $unset: { bankDetails: '' } }, { upsert: true })
  response.json({ bankAccounts })
})

app.put('/api/admin/settings/campaign-visibility', requireUser, requireAdmin, async (request, response) => {
  if (typeof request.body?.showCampaignSection !== 'boolean') return response.status(400).json({ error: 'Expected a boolean visibility value.' })
  await settings.updateOne({ _id: 'campaign' }, { $set: { showCampaignSection: request.body.showCampaignSection, updatedAt: new Date() } }, { upsert: true })
  response.json({ showCampaignSection: request.body.showCampaignSection })
})

app.put('/api/admin/settings/fundraising-goal', requireUser, requireAdmin, async (request, response) => {
  const goal = Number(request.body?.fundraisingGoal)
  if (!Number.isSafeInteger(goal) || goal <= 0) return response.status(400).json({ error: 'Fundraising goal must be a valid amount greater than zero.' })
  await settings.updateOne({ _id: 'campaign' }, { $set: { fundraisingGoal: goal, updatedAt: new Date() } }, { upsert: true })
  response.json({ fundraisingGoal: goal })
})

app.put('/api/admin/settings/sponsor', requireUser, requireAdmin, async (request, response) => {
  const threshold = Number(request.body?.sponsorThreshold)
  if (!Number.isSafeInteger(threshold) || threshold < 0) return response.status(400).json({ error: 'Sponsor threshold must be a valid amount.' })
  await settings.updateOne({ _id: 'campaign' }, { $set: { sponsorThreshold: threshold, updatedAt: new Date() } }, { upsert: true })
  response.json({ sponsorThreshold: threshold })
})

app.put('/api/admin/settings/expenses-visibility', requireUser, requireAdmin, async (request, response) => {
  if (typeof request.body?.showExpensesSection !== 'boolean') return response.status(400).json({ error: 'Expected a boolean visibility value.' })
  await settings.updateOne({ _id: 'campaign' }, { $set: { showExpensesSection: request.body.showExpensesSection, updatedAt: new Date() } }, { upsert: true })
  response.json({ showExpensesSection: request.body.showExpensesSection })
})

app.use((error, _request, response, _next) => {
  console.error(error)
  response.status(500).json({ error: 'Server error. Please try again.' })
})

app.listen(port, () => console.log(`Legacy of Horus API listening on http://localhost:${port}`))

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await mongo.close()
    process.exit(0)
  })
}
