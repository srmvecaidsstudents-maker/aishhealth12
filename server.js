require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

mongoose.connect(process.env.MONGODB_URI)
  .then(() => console.log('✅ Connected to MongoDB'))
  .catch(err => console.error('❌ MongoDB connection error:', err));

function hashPassword(password) {
  const salt = process.env.PASSWORD_SALT || 'aish_health_salt_2026';
  return crypto.createHmac('sha256', salt).update(password).digest('hex');
}

// ─── User Schema ───────────────────────────────────────────────────────────────
// status: 'pending' | 'active' | 'revoked'
// role:   'doctor'  | 'admin'
const userSchema = new mongoose.Schema({
  name:         { type: String, required: true, trim: true, unique: true },
  passwordHash: { type: String, required: true },
  role:         { type: String, enum: ['doctor','admin'], default: 'doctor' },
  status:       { type: String, enum: ['pending','active','revoked'], default: 'pending' },
  approvedBy:   { type: String, default: null },
  approvedAt:   { type: Date,   default: null },
  revokedBy:    { type: String, default: null },
  revokedAt:    { type: Date,   default: null },
  revokeReason: { type: String, default: null },
  createdAt:    { type: Date,   default: Date.now }
});
const User = mongoose.model('User', userSchema);

// ─── Case Schema ───────────────────────────────────────────────────────────────
const caseSchema = new mongoose.Schema({
  name:        { type: String, required: true, trim: true },
  age:         { type: Number, required: true, min: 0, max: 150 },
  location:    { type: String, required: true, trim: true },
  lat:         { type: Number, default: null },
  lng:         { type: Number, default: null },
  symptoms:    { type: String, required: true, trim: true },
  waterSource: { type: String, enum: ['Well','River','Pond','Municipal','Borewell','Other','Tap Water','Rainwater'], required: true },
  severity:    { type: String, enum: ['low','medium','high'], required: true },
  status:      { type: String, enum: ['Active','Recovered','Under Treatment'], default: 'Active' },
  date:        { type: String, default: () => new Date().toLocaleDateString('en-US', { month:'short', day:'numeric' }) },
  timestamp:   { type: Date,   default: Date.now },
  synced:      { type: Boolean, default: true },
  reportedBy:  { type: String, default: 'Unknown' }
}, { timestamps: true });
const Case = mongoose.model('Case', caseSchema);

// ═══════════════════════════════════════════════════════════════════════════════
// AUTH ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

// Active doctors list (for login dropdown)
app.get('/api/auth/doctors', async (req, res) => {
  try {
    const doctors = await User.find({ status: 'active' }, 'name role createdAt');
    res.json(doctors);
  } catch (e) { res.status(500).json({ error: 'Failed to fetch doctors' }); }
});

// All users — for admin user management panel
app.get('/api/auth/users/all', async (req, res) => {
  try {
    const users = await User.find({}, 'name role status approvedBy approvedAt revokedBy revokedAt revokeReason createdAt').sort({ createdAt: -1 });
    res.json(users);
  } catch (e) { res.status(500).json({ error: 'Failed to fetch users' }); }
});

// Register — new account starts as 'pending' awaiting admin approval
app.post('/api/auth/register', async (req, res) => {
  try {
    const { name, password } = req.body;
    if (!name || !password) return res.status(400).json({ error: 'Name and password are required' });
    if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
    const formatted = name.trim().startsWith('Dr.') ? name.trim() : `Dr. ${name.trim()}`;
    if (await User.findOne({ name: formatted })) return res.status(409).json({ error: `"${formatted}" is already registered.` });
    await new User({ name: formatted, passwordHash: hashPassword(password), status: 'pending' }).save();
    console.log(`⏳ Pending approval: ${formatted}`);
    res.status(201).json({ message: 'Registration submitted. Awaiting admin approval.', name: formatted, status: 'pending' });
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({ error: 'That name is already taken.' });
    res.status(500).json({ error: 'Registration failed', details: e.message });
  }
});

// Login — checks status gate
app.post('/api/auth/login', async (req, res) => {
  try {
    const { name, password } = req.body;
    if (!name || !password) return res.status(400).json({ error: 'Name and password are required' });
    const user = await User.findOne({ name });
    if (!user) return res.status(401).json({ error: 'Account not found. Please register first.' });
    if (user.passwordHash !== hashPassword(password)) return res.status(401).json({ error: 'Wrong password.' });
    if (user.status === 'pending') return res.status(403).json({ error: 'Account pending admin approval. Contact the administrator.', status: 'pending' });
    if (user.status === 'revoked') return res.status(403).json({ error: `Access revoked${user.revokeReason ? ': ' + user.revokeReason : ''}. Contact the administrator.`, status: 'revoked' });
    console.log(`✅ Login: ${user.name} (${user.role})`);
    res.json({ message: 'Login successful', name: user.name, role: user.role });
  } catch (e) { res.status(500).json({ error: 'Login failed', details: e.message }); }
});

// Approve a pending user
app.put('/api/auth/users/:id/approve', async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(req.params.id, { status: 'active', approvedBy: req.body.adminName || 'Admin', approvedAt: new Date() }, { new: true });
    if (!user) return res.status(404).json({ error: 'User not found' });
    console.log(`✅ Approved: ${user.name}`);
    res.json({ message: `${user.name} approved`, user });
  } catch (e) { res.status(500).json({ error: 'Failed to approve' }); }
});

// Revoke access (temporary block)
app.put('/api/auth/users/:id/revoke', async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(req.params.id, { status: 'revoked', revokedBy: req.body.adminName || 'Admin', revokedAt: new Date(), revokeReason: req.body.reason || null }, { new: true });
    if (!user) return res.status(404).json({ error: 'User not found' });
    console.log(`🚫 Revoked: ${user.name}`);
    res.json({ message: `${user.name}'s access revoked`, user });
  } catch (e) { res.status(500).json({ error: 'Failed to revoke' }); }
});

// Restore revoked access
app.put('/api/auth/users/:id/restore', async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(req.params.id, { status: 'active', revokedBy: null, revokedAt: null, revokeReason: null, approvedBy: req.body.adminName || 'Admin', approvedAt: new Date() }, { new: true });
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json({ message: `${user.name} restored`, user });
  } catch (e) { res.status(500).json({ error: 'Failed to restore' }); }
});

// Promote doctor to admin
app.put('/api/auth/users/:id/promote', async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(req.params.id, { role: 'admin', status: 'active' }, { new: true });
    if (!user) return res.status(404).json({ error: 'User not found' });
    console.log(`⬆️  Promoted: ${user.name}`);
    res.json({ message: `${user.name} promoted to Administrator`, user });
  } catch (e) { res.status(500).json({ error: 'Failed to promote' }); }
});

// Demote admin to doctor
app.put('/api/auth/users/:id/demote', async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(req.params.id, { role: 'doctor' }, { new: true });
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json({ message: `${user.name} demoted to Medical Officer`, user });
  } catch (e) { res.status(500).json({ error: 'Failed to demote' }); }
});

// Delete user permanently
app.delete('/api/auth/doctors/:id', async (req, res) => {
  try {
    const user = await User.findByIdAndDelete(req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json({ message: `${user.name} permanently deleted` });
  } catch (e) { res.status(500).json({ error: 'Failed to delete user' }); }
});

// ═══════════════════════════════════════════════════════════════════════════════
// CASE ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

app.get('/api/health', (req, res) => res.json({ status: 'ok', message: 'AISH Backend running', mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected', timestamp: new Date().toISOString() }));

app.get('/api/cases', async (req, res) => {
  try { res.json(await Case.find().sort({ timestamp: -1 })); }
  catch (e) { res.status(500).json({ error: 'Failed to fetch cases' }); }
});

app.post('/api/cases', async (req, res) => {
  try {
    const saved = await new Case({ ...req.body, synced: true, timestamp: req.body.timestamp ? new Date(req.body.timestamp) : new Date() }).save();
    console.log(`✅ Case: ${saved.name} @ ${saved.location}`);
    res.status(201).json(saved);
  } catch (e) {
    if (e.name === 'ValidationError') return res.status(400).json({ error: 'Validation failed', details: e.message });
    res.status(500).json({ error: 'Failed to create case', details: e.message });
  }
});

app.post('/api/cases/sync', async (req, res) => {
  try {
    const { cases: toSync } = req.body;
    if (!Array.isArray(toSync)) return res.status(400).json({ error: 'Invalid payload' });
    const saved = []; const errors = [];
    for (const c of toSync) {
      try {
        if (c._id && await Case.findById(c._id)) { saved.push(c); continue; }
        saved.push(await new Case({ ...c, synced: true, timestamp: c.timestamp ? new Date(c.timestamp) : new Date() }).save());
      } catch (err) { errors.push({ case: c.name, error: err.message }); }
    }
    res.json({ message: `Synced ${saved.length} cases`, cases: saved, errors: errors.length ? errors : undefined });
  } catch (e) { res.status(500).json({ error: 'Sync failed' }); }
});

app.put('/api/cases/:id', async (req, res) => {
  try {
    const updated = await Case.findByIdAndUpdate(req.params.id, { ...req.body, updatedAt: new Date() }, { new: true, runValidators: true });
    if (!updated) return res.status(404).json({ error: 'Case not found' });
    res.json(updated);
  } catch (e) {
    if (e.name === 'ValidationError') return res.status(400).json({ error: 'Validation failed', details: e.message });
    res.status(500).json({ error: 'Failed to update case' });
  }
});

app.delete('/api/cases/:id', async (req, res) => {
  try {
    const deleted = await Case.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Case not found' });
    console.log(`🗑️  Deleted: ${deleted.name}`);
    res.json({ message: 'Case deleted', deletedCase: deleted });
  } catch (e) { res.status(500).json({ error: 'Failed to delete case' }); }
});

app.get('/api/stats', async (req, res) => {
  try {
    const [total, active, recovered, critical, pendingUsers] = await Promise.all([
      Case.countDocuments(), Case.countDocuments({ status: 'Active' }),
      Case.countDocuments({ status: 'Recovered' }), Case.countDocuments({ severity: 'high' }),
      User.countDocuments({ status: 'pending' })
    ]);
    res.json({ total, active, recovered, critical, pendingUsers });
  } catch (e) { res.status(500).json({ error: 'Failed to fetch stats' }); }
});

app.get('/', (req, res) => {
  res.sendFile(__dirname + '/index.html');
});

app.use((req, res) => res.status(404).json({ error: `Route ${req.method} ${req.path} not found` }));
app.use((err, req, res, next) => { console.error('Unhandled error:', err); res.status(500).json({ error: 'Internal server error' }); });

app.listen(PORT, () => {
  console.log(`🚀 AISH Backend on port ${PORT}`);
  console.log(`🔑 Admin: username=admin  password=admin@AISH2026`);
});
