const express = require('express'),
      session = require('express-session'),
      rateLimit = require('express-rate-limit'),
      { Pool } = require('pg'),
      crypto = require('crypto'),
      path = require('path');

const app = express(),
      PORT = process.env.PORT || 3000,
      pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
      });

app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.use(session({
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 28800000 // 8h
  }
}));

// Auth middleware
const auth = (req, res, next) =>
  req.session.admin ? next() : res.status(401).json({ error: 'Non autorisé' });

// Rate limit (désactivé pour l’admin)
const limiter = rateLimit({
  windowMs: 900000,
  max: 10
});

// Init DB
async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS submissions(
      id TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      prenom TEXT NOT NULL,
      nom TEXT NOT NULL,
      age INTEGER NOT NULL,
      telephone TEXT NOT NULL,
      latitude DOUBLE PRECISION,
      longitude DOUBLE PRECISION,
      reseaux JSONB DEFAULT '[]',
      reseau_principal TEXT,
      pseudo TEXT,
      temps TEXT,
      motif TEXT,
      experience INTEGER,
      amelioration TEXT,
      camera_verified BOOLEAN DEFAULT FALSE
    )
  `);
}

// Health check
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch {
    res.status(500).json({ ok: false });
  }
});

// Public submissions
app.post('/api/submissions', async (req, res) => {
  try {
    let b = req.body;

    if (!b.prenom || !b.nom || !b.age || !b.telephone || !b.consent)
      return res.status(400).json({ error: 'Champs obligatoires manquants' });

    let age = Number(b.age);
    if (!Number.isInteger(age) || age < 1 || age > 120)
      return res.status(400).json({ error: 'Âge invalide' });

    let id = 'RS-' + Date.now().toString(36).toUpperCase() + '-' +
             crypto.randomBytes(3).toString('hex').toUpperCase();

    await pool.query(`
      INSERT INTO submissions(
        id, prenom, nom, age, telephone, latitude, longitude,
        reseaux, reseau_principal, pseudo, temps, motif,
        experience, amelioration, camera_verified
      )
      VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15)
    `, [
      id,
      String(b.prenom).trim().slice(0,100),
      String(b.nom).trim().slice(0,100),
      age,
      String(b.telephone).trim().slice(0,40),
      Number.isFinite(Number(b.latitude)) ? Number(b.latitude) : null,
      Number.isFinite(Number(b.longitude)) ? Number(b.longitude) : null,
      JSON.stringify(Array.isArray(b.reseaux) ? b.reseaux.slice(0,20) : []),
      String(b.reseauPrincipal || '').slice(0,50),
      String(b.pseudo || '').slice(0,100),
      String(b.temps || '').slice(0,100),
      String(b.motif || '').slice(0,100),
      Number(b.experience) || null,
      String(b.amelioration || '').slice(0,3000),
      !!b.cameraVerified
    ]);

    res.json({ ok: true, id });

  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Impossible d’enregistrer la participation' });
  }
});

// 🔥 ADMIN LOGIN SANS RATE LIMIT 🔥
app.post('/api/admin/login', (req, res) => {
  let p = String(req.body.password || ''),
      a = process.env.ADMIN_PASSWORD || '';

  if (!a || p !== a)
    return res.status(401).json({ error: 'Mot de passe incorrect' });

  req.session.admin = true;
  res.json({ ok: true });
});

// Logout
app.post('/api/admin/logout', (req, res) =>
  req.session.destroy(() => res.json({ ok: true }))
);

// Stats
app.get('/api/admin/stats', auth, async (req, res) => {
  try {
    let total = await pool.query('SELECT COUNT(*)::int n FROM submissions');
    let today = await pool.query(`
      SELECT COUNT(*)::int n
      FROM submissions
      WHERE created_at::date = CURRENT_DATE
    `);

    res.json({
      total: total.rows[0].n,
      today: today.rows[0].n
    });

  } catch {
    res.status(500).json({ error: 'Erreur' });
  }
});

// List submissions
app.get('/api/admin/submissions', auth, async (req, res) => {
  try {
    let r = await pool.query('SELECT * FROM submissions ORDER BY created_at DESC');
    res.json(r.rows);
  } catch {
    res.status(500).json({ error: 'Erreur' });
  }
});

// Delete submission
app.delete('/api/admin/submissions/:id', auth, async (req, res) => {
  try {
    await pool.query('DELETE FROM submissions WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Erreur' });
  }
});

// Start
init()
  .then(() => app.listen(PORT, () => console.log('R.S V3 lancé')))
  .catch(e => {
    console.error(e);
    process.exit(1);
  });
