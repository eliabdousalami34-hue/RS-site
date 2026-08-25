const express = require('express');
const rateLimit = require('express-rate-limit');
const cookieParser = require('cookie-parser');
const { Pool } = require('pg');
const crypto = require('crypto');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production'
    ? { rejectUnauthorized: false }
    : false
});

app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

// --------------------------------------------------
// AUTHENTIFICATION PAR COOKIE
// --------------------------------------------------

const auth = (req, res, next) => {
  if (req.cookies.admin_session === 'OK') {
    return next();
  }

  return res.status(401).json({
    error: 'Non autorisé'
  });
};

// --------------------------------------------------
// RATE LIMIT
// --------------------------------------------------

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false
});

// --------------------------------------------------
// BASE DE DONNÉES
// --------------------------------------------------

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

  // Table contenant l'empreinte de l'image administrateur
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_auth(
      id INTEGER PRIMARY KEY,
      image_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

// --------------------------------------------------
// HEALTH CHECK
// --------------------------------------------------

app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');

    res.json({
      ok: true
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      ok: false
    });
  }
});

// --------------------------------------------------
// PARTICIPATIONS PUBLIQUES
// --------------------------------------------------

app.post('/api/submissions', async (req, res) => {
  try {
    const b = req.body;

    if (
      !b.prenom ||
      !b.nom ||
      !b.age ||
      !b.telephone ||
      !b.consent
    ) {
      return res.status(400).json({
        error: 'Champs obligatoires manquants'
      });
    }

    const age = Number(b.age);

    if (!Number.isInteger(age) || age < 1 || age > 120) {
      return res.status(400).json({
        error: 'Âge invalide'
      });
    }

    const id =
      'RS-' +
      Date.now().toString(36).toUpperCase() +
      '-' +
      crypto.randomBytes(3).toString('hex').toUpperCase();

    await pool.query(`
      INSERT INTO submissions(
        id,
        prenom,
        nom,
        age,
        telephone,
        latitude,
        longitude,
        reseaux,
        reseau_principal,
        pseudo,
        temps,
        motif,
        experience,
        amelioration,
        camera_verified
      )
      VALUES(
        $1,$2,$3,$4,$5,$6,$7,$8::jsonb,
        $9,$10,$11,$12,$13,$14,$15
      )
    `, [
      id,

      String(b.prenom)
        .trim()
        .slice(0, 100),

      String(b.nom)
        .trim()
        .slice(0, 100),

      age,

      String(b.telephone)
        .trim()
        .slice(0, 40),

      Number.isFinite(Number(b.latitude))
        ? Number(b.latitude)
        : null,

      Number.isFinite(Number(b.longitude))
        ? Number(b.longitude)
        : null,

      JSON.stringify(
        Array.isArray(b.reseaux)
          ? b.reseaux.slice(0, 20)
          : []
      ),

      String(b.reseauPrincipal || '')
        .slice(0, 50),

      String(b.pseudo || '')
        .slice(0, 100),

      String(b.temps || '')
        .slice(0, 100),

      String(b.motif || '')
        .slice(0, 100),

      Number(b.experience) || null,

      String(b.amelioration || '')
        .slice(0, 3000),

      !!b.cameraVerified
    ]);

    res.json({
      ok: true,
      id
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: 'Impossible d’enregistrer la participation'
    });
  }
});

// --------------------------------------------------
// UTILITAIRE : HASH DE L'IMAGE
// --------------------------------------------------

function createImageHash(imageData) {
  return crypto
    .createHash('sha256')
    .update(imageData)
    .digest('hex');
}

// --------------------------------------------------
// PREMIÈRE CONFIGURATION DE L'IMAGE ADMIN
// --------------------------------------------------

app.post('/api/admin/setup-image', loginLimiter, async (req, res) => {
  try {
    const setupToken = String(
      req.body.setupToken || ''
    );

    const expectedToken = String(
      process.env.ADMIN_IMAGE_SETUP_TOKEN || ''
    );

    if (
      !expectedToken ||
      setupToken !== expectedToken
    ) {
      return res.status(401).json({
        error: 'Code de configuration incorrect'
      });
    }

    const imageData = String(
      req.body.image || ''
    );

    if (!imageData) {
      return res.status(400).json({
        error: 'Image manquante'
      });
    }

    // Limite de sécurité
    if (imageData.length > 8 * 1024 * 1024) {
      return res.status(400).json({
        error: 'Image trop volumineuse'
      });
    }

    const hash = createImageHash(imageData);

    const existing = await pool.query(
      'SELECT id FROM admin_auth WHERE id = 1'
    );

    if (existing.rows.length > 0) {
      return res.status(409).json({
        error: 'Une image administrateur existe déjà'
      });
    }

    await pool.query(`
      INSERT INTO admin_auth(id, image_hash)
      VALUES(1, $1)
    `, [hash]);

    res.cookie('admin_session', 'OK', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 8 * 60 * 60 * 1000,
      path: '/'
    });

    res.json({
      ok: true,
      message: 'Image administrateur enregistrée'
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: 'Impossible de configurer l’image'
    });
  }
});

// --------------------------------------------------
// CONNEXION PAR IMAGE
// --------------------------------------------------

app.post('/api/admin/login-image', loginLimiter, async (req, res) => {
  try {
    const imageData = String(
      req.body.image || ''
    );

    if (!imageData) {
      return res.status(400).json({
        error: 'Image manquante'
      });
    }

    if (imageData.length > 8 * 1024 * 1024) {
      return res.status(400).json({
        error: 'Image trop volumineuse'
      });
    }

    const result = await pool.query(`
      SELECT image_hash
      FROM admin_auth
      WHERE id = 1
      LIMIT 1
    `);

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: 'Aucune image administrateur configurée'
      });
    }

    const receivedHash = createImageHash(imageData);
    const savedHash = result.rows[0].image_hash;

    const receivedBuffer = Buffer.from(
      receivedHash,
      'hex'
    );

    const savedBuffer = Buffer.from(
      savedHash,
      'hex'
    );

    const identical =
      receivedBuffer.length === savedBuffer.length &&
      crypto.timingSafeEqual(
        receivedBuffer,
        savedBuffer
      );

    if (!identical) {
      return res.status(401).json({
        error: 'Image non reconnue'
      });
    }

    // Image correcte : connexion automatique
    res.cookie('admin_session', 'OK', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 8 * 60 * 60 * 1000,
      path: '/'
    });

    res.json({
      ok: true,
      message: 'Connexion réussie'
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: 'Erreur pendant la connexion'
    });
  }
});

// --------------------------------------------------
// VÉRIFIER LA SESSION
// --------------------------------------------------

app.get('/api/admin/me', (req, res) => {
  if (req.cookies.admin_session === 'OK') {
    return res.json({
      authenticated: true
    });
  }

  return res.status(401).json({
    authenticated: false
  });
});

// --------------------------------------------------
// DÉCONNEXION
// --------------------------------------------------

app.post('/api/admin/logout', (req, res) => {
  res.clearCookie('admin_session', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/'
  });

  res.json({
    ok: true
  });
});

// --------------------------------------------------
// STATS ADMIN
// --------------------------------------------------

app.get('/api/admin/stats', auth, async (req, res) => {
  try {
    const total = await pool.query(`
      SELECT COUNT(*)::int AS n
      FROM submissions
    `);

    const today = await pool.query(`
      SELECT COUNT(*)::int AS n
      FROM submissions
      WHERE created_at::date = CURRENT_DATE
    `);

    res.json({
      total: total.rows[0].n,
      today: today.rows[0].n
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: 'Erreur'
    });
  }
});

// --------------------------------------------------
// LISTE DES PARTICIPATIONS
// --------------------------------------------------

app.get('/api/admin/submissions', auth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT *
      FROM submissions
      ORDER BY created_at DESC
    `);

    res.json(result.rows);

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: 'Erreur'
    });
  }
});

// --------------------------------------------------
// SUPPRESSION D'UNE PARTICIPATION
// --------------------------------------------------

app.delete('/api/admin/submissions/:id', auth, async (req, res) => {
  try {
    await pool.query(
      'DELETE FROM submissions WHERE id = $1',
      [req.params.id]
    );

    res.json({
      ok: true
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: 'Erreur'
    });
  }
});

// --------------------------------------------------
// DÉMARRAGE
// --------------------------------------------------

init()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`R.S V3 lancé sur le port ${PORT}`);
    });
  })
  .catch(error => {
    console.error('Erreur au démarrage :', error);
    process.exit(1);
  });
