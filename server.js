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

// Google Sign-In + Google Health API v4 read-only scopes (covers Fitbit Air + Pixel Watch + Google Health)
const GOOGLE_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly',
  'https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly',
  'https://www.googleapis.com/auth/googlehealth.sleep.readonly'
].join(' ');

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
      google_access_token TEXT,
      google_refresh_token TEXT,
      google_expires_at BIGINT,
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

async function dbUpsertUserTokens({ email, name, picture, accessToken, refreshToken, expiresAt }) {
  if (pgReady && pool) {
    await pool.query(
      `INSERT INTO planner_users (email, name, picture, google_access_token, google_refresh_token, google_expires_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (email) DO UPDATE SET
         name = COALESCE(NULLIF(EXCLUDED.name, ''), planner_users.name),
         picture = COALESCE(NULLIF(EXCLUDED.picture, ''), planner_users.picture),
         google_access_token = EXCLUDED.google_access_token,
         google_refresh_token = COALESCE(NULLIF(EXCLUDED.google_refresh_token, ''), planner_users.google_refresh_token),
         google_expires_at = EXCLUDED.google_expires_at,
         updated_at = NOW()`,
      [email, name || '', picture || '', accessToken || '', refreshToken || '', expiresAt || 0]
    );
    return;
  }
  const existing = (await dbGetUser(email)) || { email };
  fs.writeFileSync(
    localFile(email, '.meta'),
    JSON.stringify({
      ...existing,
      email,
      name: name || existing.name || '',
      picture: picture || existing.picture || '',
      google_access_token: accessToken || existing.google_access_token || '',
      google_refresh_token: refreshToken || existing.google_refresh_token || '',
      google_expires_at: expiresAt || existing.google_expires_at || 0
    }, null, 2)
  );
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

async function getValidGoogleToken(email) {
  const user = await dbGetUser(email);
  if (!user || !user.google_access_token) return null;

  const expiresAt = Number(user.google_expires_at || 0);
  if (Date.now() < expiresAt - 3 * 60 * 1000) {
    return user.google_access_token;
  }
  if (!user.google_refresh_token) return user.google_access_token;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID || '',
      client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
      grant_type: 'refresh_token',
      refresh_token: user.google_refresh_token
    })
  });
  const tokens = await res.json();
  if (!res.ok || !tokens.access_token) {
    console.error('[Google Token Refresh Failed]', tokens);
    return null;
  }
  const nextExpiry = Date.now() + (tokens.expires_in || 3600) * 1000;
  await dbUpsertUserTokens({
    email,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || user.google_refresh_token,
    expiresAt: nextExpiry
  });
  return tokens.access_token;
}

function parseCivilDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const next = new Date(dt.getTime() + 86400000);
  const pad = (n) => String(n).padStart(2, '0');
  const nextStr = `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
  return {
    startDate: { year: y, month: m, day: d },
    endDate: { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() },
    nextStr
  };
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
      maxAge: 1000 * 60 * 60 * 24 * 30 // 30-day seamless session across mobile & laptop
    }
  }));

  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/health', (req, res) => {
    res.json({ ok: true, storage: pgReady ? 'postgres' : 'local', baseUrl: BASE_URL });
  });

  // ---- Unified Google Sign-In + Google Health API v4 OAuth ----
  app.get('/auth/google', (req, res) => {
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
      return res.status(500).send('Missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET in environment variables.');
    }
    const params = new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      redirect_uri: `${BASE_URL}/auth/google/callback`,
      response_type: 'code',
      scope: GOOGLE_SCOPES,
      access_type: 'offline',
      include_granted_scopes: 'true',
      prompt: 'consent'
    });
    res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  });

  // Convenience alias if frontend calls /auth/fitbit -> routes into unified Google Health OAuth
  app.get('/auth/fitbit', (req, res) => res.redirect('/auth/google'));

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

      await dbUpsertUserTokens({
        ...user,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || '',
        expiresAt: Date.now() + (tokens.expires_in || 3600) * 1000
      });

      req.session.user = user;
      req.session.save(() => res.redirect('/?auth=google_ok'));
    } catch (err) {
      console.error('[Google OAuth Error]', err);
      res.status(500).send('Google sign-in failed. Verify GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and Authorized Redirect URI.');
    }
  });

  // ---- Live Fitbit Air / Google Health API v4 Sync Endpoint ----
  app.get('/api/fitbit/sync', async (req, res) => {
    const email = req.session.user?.email;
    if (!email) return res.status(401).json({ error: 'Sign in with Google first.' });

    const accessToken = await getValidGoogleToken(email);
    if (!accessToken) return res.status(401).json({ error: 'Session expired. Sign in with Google again.' });

    const date = req.query.date || new Date().toISOString().slice(0, 10);
    const { startDate, endDate, nextStr } = parseCivilDate(date);
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    };
    const rollupBody = JSON.stringify({
      range: {
        start: { date: startDate, time: { hours: 0, minutes: 0, seconds: 0 } },
        end: { date: endDate, time: { hours: 0, minutes: 0, seconds: 0 } }
      },
      windowSizeDays: 1
    });

    const sleepFilter = encodeURIComponent(`sleep.interval.civil_end_time >= "${date}" AND sleep.interval.civil_end_time < "${nextStr}"`);
    const rhrFilter = encodeURIComponent(`daily_resting_heart_rate.date >= "${date}" AND daily_resting_heart_rate.date < "${nextStr}"`);

    try {
      const [stepsRes, calRes, azmRes, sleepRes, rhrRes] = await Promise.all([
        fetch('https://health.googleapis.com/v4/users/me/dataTypes/steps/dataPoints:dailyRollUp', { method: 'POST', headers, body: rollupBody }),
        fetch('https://health.googleapis.com/v4/users/me/dataTypes/total-calories/dataPoints:dailyRollUp', { method: 'POST', headers, body: rollupBody }),
        fetch('https://health.googleapis.com/v4/users/me/dataTypes/active-minutes/dataPoints:dailyRollUp', { method: 'POST', headers, body: rollupBody }),
        fetch(`https://health.googleapis.com/v4/users/me/dataTypes/sleep/dataPoints?pageSize=25&filter=${sleepFilter}`, { headers }),
        fetch(`https://health.googleapis.com/v4/users/me/dataTypes/daily-resting-heart-rate/dataPoints?filter=${rhrFilter}`, { headers })
      ]);

      const [stepsJson, calJson, azmJson, sleepJson, rhrJson] = await Promise.all([
        stepsRes.json().catch(() => ({})),
        calRes.json().catch(() => ({})),
        azmRes.json().catch(() => ({})),
        sleepRes.json().catch(() => ({})),
        rhrRes.json().catch(() => ({}))
      ]);

      // Surface clear Google Health API errors instead of silent zeros
      const firstErr = [stepsJson, calJson, azmJson, sleepJson, rhrJson].find(j => j && j.error);
      if (!stepsRes.ok && firstErr?.error) {
        const msg = firstErr.error.message || 'Google Health API request failed';
        const code = firstErr.error.code || stepsRes.status;
        if (code === 401) {
          return res.status(401).json({ error: 'Google Health permission expired. Click Reconnect Health to sign in again.' });
        }
        if (String(msg).includes('ACCOUNT_NOT_LINKED')) {
          return res.status(400).json({ error: 'Link your Fitbit Air to the Google Health mobile app with this Gmail first.' });
        }
        if (code === 403) {
          return res.status(403).json({ error: 'Google Health API permission denied. Enable Google Health API in Cloud Console & grant health scopes on sign-in.' });
        }
        return res.status(502).json({ error: msg });
      }

      const steps = Number(stepsJson?.rollupDataPoints?.[0]?.steps?.countSum || 0);
      const calories = Math.round(Number(calJson?.rollupDataPoints?.[0]?.totalCalories?.kcalSum || 0));

      const am = azmJson?.rollupDataPoints?.[0]?.activeMinutes || {};
      const azm = Math.round(
        Number(am.activeMinutesSum || am.moderateMinutesSum || 0) +
        Number(am.vigorousMinutesSum || 0)
      );

      // Sleep points (Google Health v4)
      const sleepPoints = sleepJson?.dataPoints || [];
      let totalSleepMin = 0;
      let sleepScore = 0;
      for (const pt of sleepPoints) {
        const s = pt?.sleep || {};
        const mins = Number(s?.summary?.minutesAsleep || 0);
        totalSleepMin += mins;
        if (!sleepScore && s?.summary?.minutesInBed > 0) {
          sleepScore = Math.round((mins / Number(s.summary.minutesInBed)) * 100);
        }
      }
      const sleepHours = Math.round((totalSleepMin / 60) * 2) / 2;

      const rhrPoint = rhrJson?.dataPoints?.[0]?.dailyRestingHeartRate || {};
      const rhr = Math.round(Number(rhrPoint.beatsPerMinute || 0));

      res.json({
        date,
        steps,
        calories,
        azm,
        sleepHours,
        sleepScore,
        rhr,
        source: 'Google Health API (Fitbit Air)'
      });
    } catch (err) {
      console.error('[Google Health Sync Error]', err);
      res.status(500).json({ error: 'Google Health API sync failed. Ensure Google Health API is enabled in Cloud Console.' });
    }
  });

  // ---- Session & Cross-Device Cloud State API ----
  app.get('/api/me', async (req, res) => {
    const user = req.session.user || null;
    let fitbitConnected = false;
    if (user?.email) {
      const record = await dbGetUser(user.email);
      fitbitConnected = Boolean(record?.google_access_token);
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
