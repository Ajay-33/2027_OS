require('dotenv').config();
const express = require('express');
const session = require('express-session');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER_EXTERNAL_URL);
const BASE_URL = (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const DATA_DIR = path.join(__dirname, 'data');

if (IS_PROD) app.set('trust proxy', 1);
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ---- Storage Engine: PostgreSQL (Cloud) with Local JSON Fallback ----
let pool = null;
let pgReady = false;

async function initDatabase() {
  if (!process.env.DATABASE_URL) {
    console.log('[Storage] DATABASE_URL not set -> using local JSON files in ./data');
    return;
  }
  const { Pool } = require('pg');
  const needsSsl = !process.env.DATABASE_URL.includes('localhost') && !process.env.DATABASE_URL.includes('127.0.0.1');
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: needsSsl ? { rejectUnauthorized: false } : false
  });
  await pool.query(`
    CREATE TABLE IF NOT EXISTS planner_users (
      email TEXT PRIMARY KEY,
      name TEXT,
      picture TEXT,
      state_json JSONB,
      fitbit_access_token TEXT,
      fitbit_refresh_token TEXT,
      fitbit_expires_at BIGINT,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS "user_sessions" (
      "sid" varchar NOT NULL COLLATE "default",
      "sess" json NOT NULL,
      "expire" timestamp(6) NOT NULL
    ) WITH (OIDS=FALSE);
  `);
  await pool.query(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_sessions_pkey') THEN
        ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_pkey" PRIMARY KEY ("sid");
      END IF;
    END $$;
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS "IDX_user_sessions_expire" ON "user_sessions" ("expire");`);
  pgReady = true;
  console.log('[Storage] Connected to PostgreSQL (persistent cloud sync + sessions enabled)');
}

function localFile(email, suffix = '') {
  const safe = String(email || 'local').replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(DATA_DIR, `${safe}${suffix}.json`);
}

async function dbGetUser(email) {
  if (!email) return null;
  if (pgReady && pool) {
    const { rows } = await pool.query('SELECT * FROM planner_users WHERE email = $1', [email]);
    return rows[0] || null;
  }
  const f = localFile(email, '.meta');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}

async function dbUpsertProfile({ email, name, picture }) {
  if (pgReady && pool) {
    await pool.query(
      `INSERT INTO planner_users (email, name, picture, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name, picture = EXCLUDED.picture, updated_at = NOW()`,
      [email, name || '', picture || '']
    );
    return;
  }
  const existing = (await dbGetUser(email)) || { email };
  fs.writeFileSync(localFile(email, '.meta'), JSON.stringify({ ...existing, email, name, picture }, null, 2));
}

async function dbSaveState(email, stateObj) {
  const now = new Date().toISOString();
  if (pgReady && pool) {
    await pool.query(
      `INSERT INTO planner_users (email, state_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (email) DO UPDATE SET state_json = EXCLUDED.state_json, updated_at = NOW()`,
      [email, JSON.stringify(stateObj)]
    );
    return now;
  }
  fs.writeFileSync(localFile(email), JSON.stringify({ state: stateObj, updatedAt: now }, null, 2));
  return now;
}

async function dbGetState(email) {
  if (pgReady && pool) {
    const { rows } = await pool.query('SELECT state_json, updated_at FROM planner_users WHERE email = $1', [email]);
    if (!rows[0] || !rows[0].state_json) return { state: null, updatedAt: null };
    return { state: rows[0].state_json, updatedAt: rows[0].updated_at };
  }
  const f = localFile(email);
  if (!fs.existsSync(f)) return { state: null, updatedAt: null };
  const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
  return parsed.state ? parsed : { state: parsed, updatedAt: null };
}

async function dbSaveFitbitTokens(email, { accessToken, refreshToken, expiresAt }) {
  if (pgReady && pool) {
    await pool.query(
      `INSERT INTO planner_users (email, fitbit_access_token, fitbit_refresh_token, fitbit_expires_at, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (email) DO UPDATE SET
         fitbit_access_token = EXCLUDED.fitbit_access_token,
         fitbit_refresh_token = EXCLUDED.fitbit_refresh_token,
         fitbit_expires_at = EXCLUDED.fitbit_expires_at,
         updated_at = NOW()`,
      [email, accessToken, refreshToken, expiresAt]
    );
    return;
  }
  const existing = (await dbGetUser(email)) || { email };
  fs.writeFileSync(
    localFile(email, '.meta'),
    JSON.stringify({
      ...existing,
      fitbit_access_token: accessToken,
      fitbit_refresh_token: refreshToken,
      fitbit_expires_at: expiresAt
    }, null, 2)
  );
}

async function getValidFitbitToken(email) {
  const user = await dbGetUser(email);
  if (!user || !user.fitbit_access_token) return null;

  const expiresAt = Number(user.fitbit_expires_at || 0);
  // Refresh automatically if token expires within 5 minutes
  if (Date.now() < expiresAt - 5 * 60 * 1000) {
    return user.fitbit_access_token;
  }
  if (!user.fitbit_refresh_token) return user.fitbit_access_token;

  const basic = Buffer.from(`${process.env.FITBIT_CLIENT_ID}:${process.env.FITBIT_CLIENT_SECRET}`).toString('base64');
  const res = await fetch('https://api.fitbit.com/oauth2/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: user.fitbit_refresh_token
    })
  });
  const tokens = await res.json();
  if (!res.ok || !tokens.access_token) {
    console.error('[Fitbit Refresh Failed]', tokens);
    return null;
  }
  const next = {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || user.fitbit_refresh_token,
    expiresAt: Date.now() + (tokens.expires_in || 28800) * 1000
  };
  await dbSaveFitbitTokens(email, next);
  return next.accessToken;
}

// ---- Boot Server after DB Init ----
async function start() {
  try {
    await initDatabase();
  } catch (err) {
    console.error('[Storage] PostgreSQL init error, falling back to local files:', err.message);
  }

  let sessionStore;
  if (pgReady && pool) {
    const PgSession = require('connect-pg-simple')(session);
    sessionStore = new PgSession({ pool, tableName: 'user_sessions' });
  }

  app.use(express.json({ limit: '6mb' }));
  app.use(session({
    store: sessionStore,
    secret: process.env.SESSION_SECRET || 'dev-2027-os-secret-change-me',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: IS_PROD && BASE_URL.startsWith('https://'),
      maxAge: 1000 * 60 * 60 * 24 * 30 // 30 days seamless login across mobile & laptop
    }
  }));

  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/health', (req, res) => {
    res.json({ ok: true, storage: pgReady ? 'postgres' : 'local', baseUrl: BASE_URL });
  });

  // ---- Google OAuth 2.0 Sign-In ----
  app.get('/auth/google', (req, res) => {
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
      return res.status(500).send('Missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET in environment variables.');
    }
    const params = new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      redirect_uri: `${BASE_URL}/auth/google/callback`,
      response_type: 'code',
      scope: 'openid email profile',
      access_type: 'offline',
      prompt: 'select_account'
    });
    res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  });

  app.get('/auth/google/callback', async (req, res) => {
    try {
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: req.query.code || '',
          client_id: process.env.GOOGLE_CLIENT_ID || '',
          client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
          redirect_uri: `${BASE_URL}/auth/google/callback`,
          grant_type: 'authorization_code'
        })
      });
      const tokens = await tokenRes.json();
      if (!tokens.access_token) throw new Error(tokens.error_description || 'No Google access token returned');
      const userRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokens.access_token}` }
      });
      const profile = await userRes.json();
      const user = { email: profile.email, name: profile.name, picture: profile.picture };
      await dbUpsertProfile(user);
      req.session.user = user;
      req.session.save(() => res.redirect('/?auth=google_ok'));
    } catch (err) {
      console.error('[Google OAuth Error]', err);
      res.status(500).send('Google sign-in failed. Check GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and Authorized Redirect URI.');
    }
  });

  // ---- Fitbit Web API OAuth 2.0 ----
  app.get('/auth/fitbit', (req, res) => {
    if (!req.session.user?.email) {
      return res.redirect('/auth/google');
    }
    if (!process.env.FITBIT_CLIENT_ID || !process.env.FITBIT_CLIENT_SECRET) {
      return res.status(500).send('Missing FITBIT_CLIENT_ID / FITBIT_CLIENT_SECRET in environment variables.');
    }
    const params = new URLSearchParams({
      client_id: process.env.FITBIT_CLIENT_ID,
      redirect_uri: `${BASE_URL}/auth/fitbit/callback`,
      response_type: 'code',
      scope: 'activity heartrate sleep profile'
    });
    res.redirect(`https://www.fitbit.com/oauth2/authorize?${params.toString()}`);
  });

  app.get('/auth/fitbit/callback', async (req, res) => {
    try {
      const email = req.session.user?.email;
      if (!email) return res.redirect('/?auth=sign_in_first');
      const basic = Buffer.from(`${process.env.FITBIT_CLIENT_ID}:${process.env.FITBIT_CLIENT_SECRET}`).toString('base64');
      const tokenRes = await fetch('https://api.fitbit.com/oauth2/token', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({
          code: req.query.code || '',
          redirect_uri: `${BASE_URL}/auth/fitbit/callback`,
          grant_type: 'authorization_code'
        })
      });
      const tokens = await tokenRes.json();
      if (!tokens.access_token) throw new Error('Fitbit did not return an access_token');
      await dbSaveFitbitTokens(email, {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: Date.now() + (tokens.expires_in || 28800) * 1000
      });
      res.redirect('/?auth=fitbit_ok');
    } catch (err) {
      console.error('[Fitbit OAuth Error]', err);
      res.status(500).send('Fitbit OAuth failed. Verify FITBIT_CLIENT_ID, FITBIT_CLIENT_SECRET, and Redirect URL.');
    }
  });

  // ---- Live Fitbit Sync Endpoint (Auto-Refreshes Expired Tokens) ----
  app.get('/api/fitbit/sync', async (req, res) => {
    const email = req.session.user?.email;
    if (!email) return res.status(401).json({ error: 'Sign in with Google first.' });
    const accessToken = await getValidFitbitToken(email);
    if (!accessToken) return res.status(401).json({ error: 'Fitbit not connected. Click Connect Fitbit first.' });

    const date = req.query.date || new Date().toISOString().slice(0, 10);
    const headers = { Authorization: `Bearer ${accessToken}` };
    try {
      const [actRes, sleepRes, hrRes] = await Promise.all([
        fetch(`https://api.fitbit.com/1/user/-/activities/date/${date}.json`, { headers }),
        fetch(`https://api.fitbit.com/1.2/user/-/sleep/date/${date}.json`, { headers }),
        fetch(`https://api.fitbit.com/1/user/-/activities/heart/date/${date}/1d.json`, { headers })
      ]);
      const [act, sleep, hr] = await Promise.all([actRes.json(), sleepRes.json(), hrRes.json()]);
      const steps = act?.summary?.steps || 0;
      const calories = act?.summary?.caloriesOut || 0;
      const azm = (act?.summary?.veryActiveMinutes || 0) + (act?.summary?.fairlyActiveMinutes || 0);
      const totalSleepMin = sleep?.summary?.totalMinutesAsleep || 0;
      const sleepHours = Math.round((totalSleepMin / 60) * 2) / 2;
      const sleepScore = sleep?.sleep?.[0]?.efficiency || 0;
      const rhr = hr?.['activities-heart']?.[0]?.value?.restingHeartRate || 0;
      res.json({ date, steps, calories, azm, sleepHours, sleepScore, rhr, source: 'Fitbit Air Live' });
    } catch (err) {
      console.error('[Fitbit Sync Error]', err);
      res.status(500).json({ error: 'Fitbit API request failed' });
    }
  });

  // ---- Session & Cross-Device Cloud State API ----
  app.get('/api/me', async (req, res) => {
    const user = req.session.user || null;
    let fitbitConnected = false;
    if (user?.email) {
      const record = await dbGetUser(user.email);
      fitbitConnected = Boolean(record?.fitbit_access_token);
    }
    res.json({
      user,
      fitbitConnected,
      storage: pgReady ? 'postgres' : 'local',
      baseUrl: BASE_URL
    });
  });

  app.get('/api/state', async (req, res) => {
    const email = req.session.user?.email;
    if (!email) return res.status(401).json({ error: 'Not signed in' });
    const data = await dbGetState(email);
    res.json(data);
  });

  app.put('/api/state', async (req, res) => {
    const email = req.session.user?.email;
    if (!email) return res.status(401).json({ error: 'Not signed in' });
    const updatedAt = await dbSaveState(email, req.body);
    res.json({ ok: true, updatedAt });
  });

  app.post('/auth/logout', (req, res) => {
    req.session.destroy(() => {
      res.clearCookie('connect.sid');
      res.json({ ok: true });
    });
  });

  app.listen(PORT, () => {
    console.log(`Ajay's 2027 OS Cloud running on ${BASE_URL} (storage: ${pgReady ? 'PostgreSQL' : 'local JSON'})`);
  });
}

start();
