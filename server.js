require('dotenv').config();
const express = require('express');
const session = require('express-session');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const IS_VERCEL = Boolean(process.env.VERCEL);
const IS_PROD = process.env.NODE_ENV === 'production' || IS_VERCEL || Boolean(process.env.RENDER_EXTERNAL_URL);
const DEFAULT_BASE_URL = (
  process.env.BASE_URL ||
  (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '') ||
  (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '') ||
  process.env.RENDER_EXTERNAL_URL ||
  `http://localhost:${PORT}`
).replace(/\/$/, '');
const DATA_DIR = IS_VERCEL ? path.join('/tmp', 'data') : path.join(__dirname, 'data');

if (IS_PROD) app.set('trust proxy', 1);

function ensureDataDir() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (err) {
    console.warn('[Storage] Could not create local data directory:', err.message);
  }
}

function getBaseUrl(req) {
  if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/$/, '');
  if (IS_VERCEL && process.env.VERCEL_ENV === 'production' && process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`.replace(/\/$/, '');
  }
  if (req && req.headers && req.headers.host) {
    const proto = String(req.headers['x-forwarded-proto'] || (IS_PROD ? 'https' : 'http')).split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host).split(',')[0].trim();
    return `${proto}://${host}`.replace(/\/$/, '');
  }
  return DEFAULT_BASE_URL;
}

ensureDataDir();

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
    ssl: needsSsl ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000,
    max: IS_VERCEL ? 3 : 10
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
  await pool.query(`ALTER TABLE planner_users ADD COLUMN IF NOT EXISTS google_access_token TEXT;`);
  await pool.query(`ALTER TABLE planner_users ADD COLUMN IF NOT EXISTS google_refresh_token TEXT;`);
  await pool.query(`ALTER TABLE planner_users ADD COLUMN IF NOT EXISTS google_expires_at BIGINT;`);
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
  ensureDataDir();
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
  ensureDataDir();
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

// ---- Initialize App Once (Supports Local Server & Vercel Serverless) ----
let initPromise = null;

async function configureApp() {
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
      secure: IS_VERCEL || (IS_PROD && DEFAULT_BASE_URL.startsWith('https://')),
      maxAge: 1000 * 60 * 60 * 24 * 30 // 30-day seamless session across mobile & laptop
    }
  }));

  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/health', (req, res) => {
    res.json({ ok: true, storage: pgReady ? 'postgres' : 'local', baseUrl: getBaseUrl(req), runtime: IS_VERCEL ? 'vercel' : 'node' });
  });

  // ---- Unified Google Sign-In + Google Health API v4 OAuth ----
  app.get('/auth/google', (req, res) => {
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
      return res.status(500).send('Missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET in environment variables.');
    }
    const baseUrl = getBaseUrl(req);
    const params = new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      redirect_uri: `${baseUrl}/auth/google/callback`,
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
      const baseUrl = getBaseUrl(req);
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: req.query.code || '',
          client_id: process.env.GOOGLE_CLIENT_ID || '',
          client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
          redirect_uri: `${baseUrl}/auth/google/callback`,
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

  // ---- Helper: match Google Health v4 date object {year,month,day} or ISO string ----
  function extractDateStr(dObj) {
    if (!dObj) return '';
    if (typeof dObj === 'string') return dObj.slice(0, 10);
    if (dObj.year && dObj.month && dObj.day) {
      return `${dObj.year}-${String(dObj.month).padStart(2, '0')}-${String(dObj.day).padStart(2, '0')}`;
    }
    return '';
  }

  function findDayPoint(dataPoints, fieldKey, targetDate) {
    if (!Array.isArray(dataPoints) || !dataPoints.length) return null;
    // Prefer exact date match so we never accidentally grab an older day's record
    const exact = dataPoints.find(pt => extractDateStr(pt?.[fieldKey]?.date) === targetDate);
    if (exact) return exact[fieldKey];
    // Fallback to the latest record in the returned slice
    return dataPoints[dataPoints.length - 1]?.[fieldKey] || null;
  }

  function sumNumericFields(obj, keys) {
    if (!obj || typeof obj !== 'object') return 0;
    for (const k of keys) {
      if (obj[k] !== undefined && obj[k] !== null && Number(obj[k]) > 0) return Number(obj[k]);
    }
    return 0;
  }

  async function fetchGoogleHealthSnapshot(accessToken, date) {
    const { startDate, endDate, nextStr } = parseCivilDate(date);
    // 30-day lookback for periodic metrics like VO2 Max
    const dt30 = new Date(Date.UTC(startDate.year, startDate.month - 1, startDate.day) - 30 * 86400000);
    const pad = (n) => String(n).padStart(2, '0');
    const thirtyDaysAgo = `${dt30.getUTCFullYear()}-${pad(dt30.getUTCMonth() + 1)}-${pad(dt30.getUTCDate())}`;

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
    const hrvFilter = encodeURIComponent(`daily_heart_rate_variability.date >= "${date}" AND daily_heart_rate_variability.date < "${nextStr}"`);
    const spo2Filter = encodeURIComponent(`daily_oxygen_saturation.date >= "${date}" AND daily_oxygen_saturation.date < "${nextStr}"`);
    const respFilter = encodeURIComponent(`daily_respiratory_rate.date >= "${date}" AND daily_respiratory_rate.date < "${nextStr}"`);
    const vo2Filter = encodeURIComponent(`daily_vo2_max.date >= "${thirtyDaysAgo}" AND daily_vo2_max.date < "${nextStr}"`);
    const tempFilter = encodeURIComponent(`daily_sleep_temperature_derivations.date >= "${date}" AND daily_sleep_temperature_derivations.date < "${nextStr}"`);
    const exFilter = encodeURIComponent(`exercise.interval.civil_start_time >= "${date}" AND exercise.interval.civil_start_time < "${nextStr}"`);

    const calls = [
      ['steps', fetch('https://health.googleapis.com/v4/users/me/dataTypes/steps/dataPoints:dailyRollUp', { method: 'POST', headers, body: rollupBody })],
      ['calories', fetch('https://health.googleapis.com/v4/users/me/dataTypes/total-calories/dataPoints:dailyRollUp', { method: 'POST', headers, body: rollupBody })],
      ['azm', fetch('https://health.googleapis.com/v4/users/me/dataTypes/active-zone-minutes/dataPoints:dailyRollUp', { method: 'POST', headers, body: rollupBody })],
      ['activeMinutes', fetch('https://health.googleapis.com/v4/users/me/dataTypes/active-minutes/dataPoints:dailyRollUp', { method: 'POST', headers, body: rollupBody })],
      ['distance', fetch('https://health.googleapis.com/v4/users/me/dataTypes/distance/dataPoints:dailyRollUp', { method: 'POST', headers, body: rollupBody })],
      ['floors', fetch('https://health.googleapis.com/v4/users/me/dataTypes/floors/dataPoints:dailyRollUp', { method: 'POST', headers, body: rollupBody })],
      ['sleep', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/sleep/dataPoints:reconcile?pageSize=25&filter=${sleepFilter}`, { headers })],
      ['rhr', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/daily-resting-heart-rate/dataPoints:reconcile?filter=${rhrFilter}`, { headers })],
      ['hrv', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/daily-heart-rate-variability/dataPoints:reconcile?filter=${hrvFilter}`, { headers })],
      ['spo2', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/daily-oxygen-saturation/dataPoints:reconcile?filter=${spo2Filter}`, { headers })],
      ['resp', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/daily-respiratory-rate/dataPoints:reconcile?filter=${respFilter}`, { headers })],
      ['vo2', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/daily-vo2-max/dataPoints:reconcile?filter=${vo2Filter}`, { headers })],
      ['temp', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/daily-sleep-temperature-derivations/dataPoints:reconcile?filter=${tempFilter}`, { headers })],
      ['exercise', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/exercise/dataPoints:reconcile?pageSize=25&filter=${exFilter}`, { headers })]
    ];

    const settled = await Promise.all(calls.map(async ([key, p]) => {
      try {
        const res = await p;
        const json = await res.json().catch(() => ({}));
        return [key, { ok: res.ok, status: res.status, json }];
      } catch (e) {
        return [key, { ok: false, status: 0, json: { error: { message: e.message } } }];
      }
    }));
    return Object.fromEntries(settled);
  }

  // ---- Live Fitbit Air / Google Health API v4 Full Biometrics Sync ----
  app.get('/api/fitbit/sync', async (req, res) => {
    const email = req.session.user?.email;
    if (!email) return res.status(401).json({ error: 'Sign in with Google first.' });

    const accessToken = await getValidGoogleToken(email);
    if (!accessToken) return res.status(401).json({ error: 'Session expired. Sign in with Google again.' });

    const date = req.query.date || new Date().toISOString().slice(0, 10);
    try {
      const raw = await fetchGoogleHealthSnapshot(accessToken, date);

      if (!raw.steps.ok && raw.steps.json?.error) {
        const msg = raw.steps.json.error.message || 'Google Health API request failed';
        const code = raw.steps.json.error.code || raw.steps.status;
        if (code === 401) return res.status(401).json({ error: 'Google Health permission expired. Click Reconnect Health to sign in again.' });
        if (String(msg).includes('ACCOUNT_NOT_LINKED')) return res.status(400).json({ error: 'Link your Fitbit Air to the Google Health mobile app with this Gmail first.' });
        if (code === 403) return res.status(403).json({ error: 'Google Health API permission denied. Enable Google Health API in Cloud Console & grant health scopes on sign-in.' });
        return res.status(502).json({ error: msg });
      }

      const steps = Number(raw.steps.json?.rollupDataPoints?.[0]?.steps?.countSum || 0);
      const calories = Math.round(Number(raw.calories.json?.rollupDataPoints?.[0]?.totalCalories?.kcalSum || 0));

      // Active Zone Minutes (verified exact v4 fields: sumInFatBurnHeartZone + sumInCardioHeartZone + sumInPeakHeartZone)
      const azmObj = raw.azm.json?.rollupDataPoints?.[0]?.activeZoneMinutes || {};
      const azmZonesSum =
        Number(azmObj.sumInFatBurnHeartZone || 0) +
        Number(azmObj.sumInCardioHeartZone || 0) +
        Number(azmObj.sumInPeakHeartZone || 0);
      const amList = raw.activeMinutes.json?.rollupDataPoints?.[0]?.activeMinutes?.activeMinutesRollupByActivityLevel || [];
      const amModVig = amList
        .filter(x => x.activityLevel === 'MODERATE' || x.activityLevel === 'VIGOROUS')
        .reduce((acc, x) => acc + Number(x.activeMinutesSum || 0), 0);
      const azm = Math.round(azmZonesSum || amModVig);

      const distObj = raw.distance.json?.rollupDataPoints?.[0]?.distance || {};
      const distMeters = Number(distObj.millimetersSum || 0) / 1000 || Number(distObj.metersSum || 0);
      const distanceKm = Math.round((distMeters / 1000) * 100) / 100;
      const floors = Math.round(Number(raw.floors.json?.rollupDataPoints?.[0]?.floors?.countSum || 0));

      // Helper: format UTC ISO + offset string ("19800s") into local 12-hour clock ("12:46 AM")
      function formatLocalClock(isoStr, offsetStr) {
        if (!isoStr) return '';
        const ms = Date.parse(isoStr);
        if (Number.isNaN(ms)) return '';
        const offsetSec = typeof offsetStr === 'string' && offsetStr.endsWith('s') ? parseInt(offsetStr, 10) : 0;
        const local = new Date(ms + offsetSec * 1000);
        let h = local.getUTCHours();
        const m = String(local.getUTCMinutes()).padStart(2, '0');
        const ampm = h >= 12 ? 'PM' : 'AM';
        h = h % 12 || 12;
        return `${h}:${m} ${ampm}`;
      }

      // Sleep + Full Stages (Deep, REM, Light, Awake, Bedtime, Wake Time, Awakenings)
      const sleepPoints = raw.sleep.json?.dataPoints || [];
      let totalSleepMin = 0;
      let sleepScore = 0;
      let deepMin = 0;
      let remMin = 0;
      let lightMin = 0;
      let awakeMin = 0;
      let awakenings = 0;
      let bedtime = '';
      let wakeTime = '';
      for (const pt of sleepPoints) {
        const s = pt?.sleep || {};
        const mins = Number(s?.summary?.minutesAsleep || 0);
        totalSleepMin += mins;
        awakeMin += Number(s?.summary?.minutesAwake || 0);
        if (Array.isArray(s.shortAwakenings)) awakenings += s.shortAwakenings.length;

        const isMain = s?.metadata?.mainSleep !== false;
        if ((!bedtime || isMain) && s?.interval?.startTime) {
          bedtime = formatLocalClock(s.interval.startTime, s.interval.startUtcOffset);
          wakeTime = formatLocalClock(s.interval.endTime, s.interval.endUtcOffset);
        }

        const sleepPeriod = Number(s?.summary?.minutesInSleepPeriod || s?.summary?.minutesInBed || 0);
        if (!sleepScore && sleepPeriod > 0) {
          sleepScore = Math.min(100, Math.round((mins / sleepPeriod) * 100));
        }

        // Prefer summary.stagesSummary if populated, else sum stage intervals
        let parsedSummary = false;
        if (Array.isArray(s?.summary?.stagesSummary) && s.summary.stagesSummary.length) {
          for (const item of s.summary.stagesSummary) {
            const stType = String(item.stage || item.type || item.sleepStageType || '').toUpperCase();
            const stMin = Number(item.minutes || item.totalMinutes || item.durationMinutes || 0);
            if (stMin > 0) {
              parsedSummary = true;
              if (stType === 'DEEP') deepMin += stMin;
              else if (stType === 'REM') remMin += stMin;
              else if (stType === 'LIGHT') lightMin += stMin;
              else if (stType === 'AWAKE' && awakeMin === 0) awakeMin += stMin;
            }
          }
        }
        if (!parsedSummary && Array.isArray(s.stages)) {
          for (const st of s.stages) {
            const stType = String(st.type || st.stage || st.sleepStageType || '').toUpperCase();
            const durMin = Math.round(((new Date(st.endTime) - new Date(st.startTime)) || 0) / 60000);
            if (stType === 'DEEP') deepMin += durMin;
            else if (stType === 'REM') remMin += durMin;
            else if (stType === 'LIGHT') lightMin += durMin;
          }
        }
      }
      const sleepHours = Math.round((totalSleepMin / 60) * 2) / 2;

      // Daily Vitals — match exact requested date!
      const rhrPt = findDayPoint(raw.rhr.json?.dataPoints, 'dailyRestingHeartRate', date);
      const rhr = Math.round(sumNumericFields(rhrPt, ['beatsPerMinute', 'restingHeartRateBeatsPerMinute']));

      const hrvPt = findDayPoint(raw.hrv.json?.dataPoints, 'dailyHeartRateVariability', date);
      const hrv = Math.round(sumNumericFields(hrvPt, ['averageHeartRateVariabilityMilliseconds', 'rmssdMilliseconds', 'rmssd']));

      const spo2Pt = findDayPoint(raw.spo2.json?.dataPoints, 'dailyOxygenSaturation', date);
      const spo2Raw = sumNumericFields(spo2Pt, ['averagePercentage', 'percentage', 'meanPercentage']);
      const spo2 = spo2Raw > 0 ? Math.round(spo2Raw * 10) / 10 : 0;

      const respPt = findDayPoint(raw.resp.json?.dataPoints, 'dailyRespiratoryRate', date);
      const respRaw = sumNumericFields(respPt, ['breathsPerMinute', 'averageBreathsPerMinute', 'meanBreathsPerMinute']);
      const respRate = respRaw > 0 ? Math.round(respRaw * 10) / 10 : 0;

      // VO2 Max: take most recent reading from last 30 days
      const vo2Points = raw.vo2.json?.dataPoints || [];
      const latestVo2 = vo2Points.length ? vo2Points[vo2Points.length - 1]?.dailyVo2Max : null;
      const vo2Max = Math.round(sumNumericFields(latestVo2, ['vo2Max', 'cardioFitnessScore', 'millilitersPerKilogramPerMinute']));

      const tempPt = findDayPoint(raw.temp.json?.dataPoints, 'dailySleepTemperatureDerivations', date);
      let tempDelta = null;
      if (tempPt) {
        if (tempPt.nightlyTemperatureCelsius !== undefined && tempPt.baselineTemperatureCelsius !== undefined) {
          tempDelta = Math.round((Number(tempPt.nightlyTemperatureCelsius) - Number(tempPt.baselineTemperatureCelsius)) * 10) / 10;
        } else if (tempPt.relativeBaselineCelsius !== undefined) {
          tempDelta = Math.round(Number(tempPt.relativeBaselineCelsius) * 10) / 10;
        }
      }

      const exercises = (raw.exercise.json?.dataPoints || []).map(pt => {
        const ex = pt?.exercise || {};
        let durMin = 0;
        if (typeof ex.activeDuration === 'string' && ex.activeDuration.endsWith('s')) {
          durMin = Math.max(1, Math.round(parseFloat(ex.activeDuration) / 60));
        } else if (ex.interval?.startTime && ex.interval?.endTime) {
          durMin = Math.max(1, Math.round((new Date(ex.interval.endTime) - new Date(ex.interval.startTime)) / 60000));
        }
        return {
          type: ex.displayName || ex.exerciseType || 'Workout',
          durationMin: durMin,
          calories: Math.round(Number(ex.metricsSummary?.caloriesKcal || 0)),
          avgHr: Math.round(Number(ex.metricsSummary?.averageHeartRateBeatsPerMinute || 0))
        };
      });

      // Compute Readiness Score (0-100) from available vitals
      let scoreSum = 0, scoreWeight = 0;
      if (sleepScore > 0) { scoreSum += Math.min(100, sleepScore) * 0.4; scoreWeight += 0.4; }
      else if (sleepHours > 0) { scoreSum += Math.min(100, (sleepHours / 8) * 100) * 0.4; scoreWeight += 0.4; }
      if (hrv > 0) { scoreSum += Math.min(100, Math.max(30, (hrv / 70) * 90)) * 0.3; scoreWeight += 0.3; }
      if (rhr > 0) { scoreSum += Math.min(100, Math.max(40, 130 - rhr)) * 0.2; scoreWeight += 0.2; }
      if (spo2 > 0) { scoreSum += (spo2 >= 96 ? 96 : spo2 >= 94 ? 80 : 60) * 0.1; scoreWeight += 0.1; }
      const readiness = scoreWeight > 0 ? Math.round(scoreSum / scoreWeight) : 0;

      const workoutMinutes = exercises.reduce((acc, ex) => acc + (ex.durationMin || 0), 0);

      res.json({
        date, steps, calories, azm, distanceKm, floors,
        sleepHours, sleepScore, deepMin, remMin, lightMin, awakeMin, awakenings, bedtime, wakeTime,
        rhr, hrv, spo2, respRate, vo2Max, tempDelta,
        readiness, exercises, workoutMinutes,
        source: 'Fitbit Air · Google Health'
      });
    } catch (err) {
      console.error('[Google Health Sync Error]', err);
      res.status(500).json({ error: 'Google Health API sync failed. Ensure Google Health API is enabled in Cloud Console.' });
    }
  });


  // ---- Multi-Day History Sync (up to 60 days in 1 fast batched range fetch) ----
  async function fetchReconcileAll(baseUrl, headers, maxPages = 4) {
    const all = [];
    let pageToken = '';
    for (let page = 0; page < maxPages; page++) {
      const url = pageToken ? `${baseUrl}&pageToken=${encodeURIComponent(pageToken)}` : baseUrl;
      const res = await fetch(url, { headers });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, status: res.status, json, dataPoints: all };
      if (Array.isArray(json.dataPoints)) all.push(...json.dataPoints);
      if (!json.nextPageToken) return { ok: true, status: res.status, dataPoints: all };
      pageToken = json.nextPageToken;
    }
    return { ok: true, status: 200, dataPoints: all };
  }

  function isoOffsetToLocalDateAndClock(isoStr, offsetStr) {
    if (!isoStr) return { dateKey: '', clock: '', hourFloat: null };
    const ms = Date.parse(isoStr);
    if (Number.isNaN(ms)) return { dateKey: '', clock: '', hourFloat: null };
    const offsetSec = typeof offsetStr === 'string' && offsetStr.endsWith('s') ? parseInt(offsetStr, 10) : 0;
    const local = new Date(ms + offsetSec * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const dateKey = `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}`;
    const rawH = local.getUTCHours();
    const rawM = local.getUTCMinutes();
    const ampm = rawH >= 12 ? 'PM' : 'AM';
    const h12 = rawH % 12 || 12;
    const clock = `${h12}:${pad(rawM)} ${ampm}`;
    // Normalize evening/late-night bedtime around midnight: 6pm..11:59pm = 18..24, 12am..6am = 24..30
    const hourFloat = rawH < 12 ? rawH + 24 + rawM / 60 : rawH + rawM / 60;
    return { dateKey, clock, hourFloat };
  }

  app.get('/api/fitbit/history', async (req, res) => {
    const email = req.session.user?.email;
    if (!email) return res.status(401).json({ error: 'Sign in with Google first.' });
    const accessToken = await getValidGoogleToken(email);
    if (!accessToken) return res.status(401).json({ error: 'Session expired. Sign in with Google again.' });

    const daysCount = Math.max(7, Math.min(60, parseInt(req.query.days || '45', 10) || 45));
    const endStr = (req.query.endDate && /^\d{4}-\d{2}-\d{2}$/.test(req.query.endDate))
      ? req.query.endDate
      : new Date().toISOString().slice(0, 10);

    const { startDate: endObj, endDate: nextObj, nextStr } = parseCivilDate(endStr);
    const pad = (n) => String(n).padStart(2, '0');
    const startDt = new Date(Date.UTC(endObj.year, endObj.month - 1, endObj.day) - (daysCount - 1) * 86400000);
    const startObj = { year: startDt.getUTCFullYear(), month: startDt.getUTCMonth() + 1, day: startDt.getUTCDate() };
    const startStr = `${startObj.year}-${pad(startObj.month)}-${pad(startObj.day)}`;

    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    };
    const rollupBody = JSON.stringify({
      range: {
        start: { date: startObj, time: { hours: 0, minutes: 0, seconds: 0 } },
        end: { date: nextObj, time: { hours: 0, minutes: 0, seconds: 0 } }
      },
      windowSizeDays: 1
    });

    const sleepFilter = encodeURIComponent(`sleep.interval.civil_end_time >= "${startStr}" AND sleep.interval.civil_end_time < "${nextStr}"`);
    const rhrFilter = encodeURIComponent(`daily_resting_heart_rate.date >= "${startStr}" AND daily_resting_heart_rate.date < "${nextStr}"`);
    const hrvFilter = encodeURIComponent(`daily_heart_rate_variability.date >= "${startStr}" AND daily_heart_rate_variability.date < "${nextStr}"`);
    const spo2Filter = encodeURIComponent(`daily_oxygen_saturation.date >= "${startStr}" AND daily_oxygen_saturation.date < "${nextStr}"`);
    const respFilter = encodeURIComponent(`daily_respiratory_rate.date >= "${startStr}" AND daily_respiratory_rate.date < "${nextStr}"`);
    const vo2Filter = encodeURIComponent(`daily_vo2_max.date >= "${startStr}" AND daily_vo2_max.date < "${nextStr}"`);
    const tempFilter = encodeURIComponent(`daily_sleep_temperature_derivations.date >= "${startStr}" AND daily_sleep_temperature_derivations.date < "${nextStr}"`);
    const exFilter = encodeURIComponent(`exercise.interval.civil_start_time >= "${startStr}" AND exercise.interval.civil_start_time < "${nextStr}"`);

    try {
      const rollupFetch = async (path) => {
        const r = await fetch(`https://health.googleapis.com/v4/users/me/dataTypes/${path}/dataPoints:dailyRollUp`, { method: 'POST', headers, body: rollupBody });
        const json = await r.json().catch(() => ({}));
        return { ok: r.ok, status: r.status, json };
      };

      const [
        stepsR, calR, azmR, amR, distR, flrR,
        sleepR, rhrR, hrvR, spo2R, respR, vo2R, tempR, exR
      ] = await Promise.all([
        rollupFetch('steps'),
        rollupFetch('total-calories'),
        rollupFetch('active-zone-minutes'),
        rollupFetch('active-minutes'),
        rollupFetch('distance'),
        rollupFetch('floors'),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/sleep/dataPoints:reconcile?pageSize=100&filter=${sleepFilter}`, headers, 4),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/daily-resting-heart-rate/dataPoints:reconcile?pageSize=100&filter=${rhrFilter}`, headers, 2),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/daily-heart-rate-variability/dataPoints:reconcile?pageSize=100&filter=${hrvFilter}`, headers, 2),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/daily-oxygen-saturation/dataPoints:reconcile?pageSize=100&filter=${spo2Filter}`, headers, 2),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/daily-respiratory-rate/dataPoints:reconcile?pageSize=100&filter=${respFilter}`, headers, 2),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/daily-vo2-max/dataPoints:reconcile?pageSize=100&filter=${vo2Filter}`, headers, 2),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/daily-sleep-temperature-derivations/dataPoints:reconcile?pageSize=100&filter=${tempFilter}`, headers, 2),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/exercise/dataPoints:reconcile?pageSize=100&filter=${exFilter}`, headers, 4)
      ]);

      if (!stepsR.ok && stepsR.json?.error) {
        const code = stepsR.json.error.code || stepsR.status;
        if (code === 401) return res.status(401).json({ error: 'Google Health permission expired. Sign in again.' });
        return res.status(502).json({ error: stepsR.json.error.message || 'Google Health history sync failed.' });
      }

      const dayMap = {};
      const ensureDay = (dk) => {
        if (!dk || dk < startStr || dk > endStr) return null;
        if (!dayMap[dk]) {
          dayMap[dk] = {
            date: dk, steps: 0, calories: 0, azm: 0, distanceKm: 0, floors: 0,
            sleepMin: 0, sleepHours: 0, sleepScore: 0, deepMin: 0, remMin: 0, lightMin: 0, awakeMin: 0, awakenings: 0,
            bedtime: '', wakeTime: '', bedtimeHour: null,
            rhr: 0, hrv: 0, spo2: 0, respRate: 0, vo2Max: 0, tempDelta: null,
            readiness: 0, exercises: [], workoutMinutes: 0,
            source: 'Fitbit Air · Google Health'
          };
        }
        return dayMap[dk];
      };

      for (const pt of (stepsR.json?.rollupDataPoints || [])) {
        const dk = extractDateStr(pt?.civilStartTime?.date);
        const rec = ensureDay(dk);
        if (rec) rec.steps = Number(pt?.steps?.countSum || 0);
      }
      for (const pt of (calR.json?.rollupDataPoints || [])) {
        const dk = extractDateStr(pt?.civilStartTime?.date);
        const rec = ensureDay(dk);
        if (rec) rec.calories = Math.round(Number(pt?.totalCalories?.kcalSum || 0));
      }
      for (const pt of (azmR.json?.rollupDataPoints || [])) {
        const dk = extractDateStr(pt?.civilStartTime?.date);
        const rec = ensureDay(dk);
        const a = pt?.activeZoneMinutes || {};
        if (rec) rec.azm = Math.round(Number(a.sumInFatBurnHeartZone || 0) + Number(a.sumInCardioHeartZone || 0) + Number(a.sumInPeakHeartZone || 0));
      }
      for (const pt of (amR.json?.rollupDataPoints || [])) {
        const dk = extractDateStr(pt?.civilStartTime?.date);
        const rec = ensureDay(dk);
        if (rec && !rec.azm) {
          const list = pt?.activeMinutes?.activeMinutesRollupByActivityLevel || [];
          rec.azm = Math.round(list.filter(x => x.activityLevel === 'MODERATE' || x.activityLevel === 'VIGOROUS').reduce((acc, x) => acc + Number(x.activeMinutesSum || 0), 0));
        }
      }
      for (const pt of (distR.json?.rollupDataPoints || [])) {
        const dk = extractDateStr(pt?.civilStartTime?.date);
        const rec = ensureDay(dk);
        const distMeters = Number(pt?.distance?.millimetersSum || 0) / 1000 || Number(pt?.distance?.metersSum || 0);
        if (rec) rec.distanceKm = Math.round((distMeters / 1000) * 100) / 100;
      }
      for (const pt of (flrR.json?.rollupDataPoints || [])) {
        const dk = extractDateStr(pt?.civilStartTime?.date);
        const rec = ensureDay(dk);
        if (rec) rec.floors = Math.round(Number(pt?.floors?.countSum || 0));
      }

      // Sleep
      for (const pt of (sleepR.dataPoints || [])) {
        const s = pt?.sleep || {};
        const endInfo = isoOffsetToLocalDateAndClock(s?.interval?.endTime, s?.interval?.endUtcOffset);
        const startInfo = isoOffsetToLocalDateAndClock(s?.interval?.startTime, s?.interval?.startUtcOffset);
        const rec = ensureDay(endInfo.dateKey);
        if (!rec) continue;
        const mins = Number(s?.summary?.minutesAsleep || 0);
        rec.sleepMin += mins;
        rec.awakeMin += Number(s?.summary?.minutesAwake || 0);
        if (Array.isArray(s.shortAwakenings)) rec.awakenings += s.shortAwakenings.length;
        const isMain = s?.metadata?.mainSleep !== false;
        if ((!rec.bedtime || isMain) && startInfo.clock) {
          rec.bedtime = startInfo.clock;
          rec.wakeTime = endInfo.clock;
          rec.bedtimeHour = Math.round(startInfo.hourFloat * 100) / 100;
        }
        const sleepPeriod = Number(s?.summary?.minutesInSleepPeriod || s?.summary?.minutesInBed || 0);
        if (!rec.sleepScore && sleepPeriod > 0) {
          rec.sleepScore = Math.min(100, Math.round((mins / sleepPeriod) * 100));
        }
        let parsedSummary = false;
        if (Array.isArray(s?.summary?.stagesSummary) && s.summary.stagesSummary.length) {
          for (const item of s.summary.stagesSummary) {
            const stType = String(item.stage || item.type || item.sleepStageType || '').toUpperCase();
            const stMin = Number(item.minutes || item.totalMinutes || item.durationMinutes || 0);
            if (stMin > 0) {
              parsedSummary = true;
              if (stType === 'DEEP') rec.deepMin += stMin;
              else if (stType === 'REM') rec.remMin += stMin;
              else if (stType === 'LIGHT') rec.lightMin += stMin;
            }
          }
        }
        if (!parsedSummary && Array.isArray(s.stages)) {
          for (const st of s.stages) {
            const stType = String(st.type || st.stage || st.sleepStageType || '').toUpperCase();
            const durMin = Math.round(((new Date(st.endTime) - new Date(st.startTime)) || 0) / 60000);
            if (stType === 'DEEP') rec.deepMin += durMin;
            else if (stType === 'REM') rec.remMin += durMin;
            else if (stType === 'LIGHT') rec.lightMin += durMin;
          }
        }
      }

      // Daily Vitals
      for (const pt of (rhrR.dataPoints || [])) {
        const obj = pt?.dailyRestingHeartRate;
        const rec = ensureDay(extractDateStr(obj?.date));
        if (rec) rec.rhr = Math.round(sumNumericFields(obj, ['beatsPerMinute', 'restingHeartRateBeatsPerMinute']));
      }
      for (const pt of (hrvR.dataPoints || [])) {
        const obj = pt?.dailyHeartRateVariability;
        const rec = ensureDay(extractDateStr(obj?.date));
        if (rec) rec.hrv = Math.round(sumNumericFields(obj, ['averageHeartRateVariabilityMilliseconds', 'rmssdMilliseconds', 'rmssd']));
      }
      for (const pt of (spo2R.dataPoints || [])) {
        const obj = pt?.dailyOxygenSaturation;
        const rec = ensureDay(extractDateStr(obj?.date));
        const val = sumNumericFields(obj, ['averagePercentage', 'percentage', 'meanPercentage']);
        if (rec && val > 0) rec.spo2 = Math.round(val * 10) / 10;
      }
      for (const pt of (respR.dataPoints || [])) {
        const obj = pt?.dailyRespiratoryRate;
        const rec = ensureDay(extractDateStr(obj?.date));
        const val = sumNumericFields(obj, ['breathsPerMinute', 'averageBreathsPerMinute', 'meanBreathsPerMinute']);
        if (rec && val > 0) rec.respRate = Math.round(val * 10) / 10;
      }
      for (const pt of (vo2R.dataPoints || [])) {
        const obj = pt?.dailyVo2Max;
        const rec = ensureDay(extractDateStr(obj?.date));
        if (rec) rec.vo2Max = Math.round(sumNumericFields(obj, ['vo2Max', 'cardioFitnessScore', 'millilitersPerKilogramPerMinute']));
      }
      for (const pt of (tempR.dataPoints || [])) {
        const obj = pt?.dailySleepTemperatureDerivations;
        const rec = ensureDay(extractDateStr(obj?.date));
        if (rec && obj) {
          if (obj.nightlyTemperatureCelsius !== undefined && obj.baselineTemperatureCelsius !== undefined) {
            rec.tempDelta = Math.round((Number(obj.nightlyTemperatureCelsius) - Number(obj.baselineTemperatureCelsius)) * 10) / 10;
          } else if (obj.relativeBaselineCelsius !== undefined) {
            rec.tempDelta = Math.round(Number(obj.relativeBaselineCelsius) * 10) / 10;
          }
        }
      }
      for (const pt of (exR.dataPoints || [])) {
        const ex = pt?.exercise || {};
        const startInfo = isoOffsetToLocalDateAndClock(ex?.interval?.startTime, ex?.interval?.startUtcOffset);
        const rec = ensureDay(startInfo.dateKey);
        if (!rec) continue;
        let durMin = 0;
        if (typeof ex.activeDuration === 'string' && ex.activeDuration.endsWith('s')) {
          durMin = Math.max(1, Math.round(parseFloat(ex.activeDuration) / 60));
        } else if (ex.interval?.startTime && ex.interval?.endTime) {
          durMin = Math.max(1, Math.round((new Date(ex.interval.endTime) - new Date(ex.interval.startTime)) / 60000));
        }
        rec.exercises.push({
          type: ex.displayName || ex.exerciseType || 'Workout',
          durationMin: durMin,
          calories: Math.round(Number(ex.metricsSummary?.caloriesKcal || 0)),
          avgHr: Math.round(Number(ex.metricsSummary?.averageHeartRateBeatsPerMinute || 0))
        });
      }

      // Finalize sleepHours, workoutMinutes, readiness per day
      for (const dk of Object.keys(dayMap)) {
        const rec = dayMap[dk];
        rec.sleepHours = rec.sleepMin > 0 ? Math.round((rec.sleepMin / 60) * 2) / 2 : 0;
        rec.workoutMinutes = rec.exercises.reduce((acc, e) => acc + (e.durationMin || 0), 0);
        let scoreSum = 0, scoreWeight = 0;
        if (rec.sleepScore > 0) { scoreSum += Math.min(100, rec.sleepScore) * 0.4; scoreWeight += 0.4; }
        else if (rec.sleepHours > 0) { scoreSum += Math.min(100, (rec.sleepHours / 8) * 100) * 0.4; scoreWeight += 0.4; }
        if (rec.hrv > 0) { scoreSum += Math.min(100, Math.max(30, (rec.hrv / 70) * 90)) * 0.3; scoreWeight += 0.3; }
        if (rec.rhr > 0) { scoreSum += Math.min(100, Math.max(40, 130 - rec.rhr)) * 0.2; scoreWeight += 0.2; }
        if (rec.spo2 > 0) { scoreSum += (rec.spo2 >= 96 ? 96 : rec.spo2 >= 94 ? 80 : 60) * 0.1; scoreWeight += 0.1; }
        rec.readiness = scoreWeight > 0 ? Math.round(scoreSum / scoreWeight) : 0;
        delete rec.sleepMin;
      }

      res.json({
        startDate: startStr,
        endDate: endStr,
        syncedDaysCount: Object.keys(dayMap).length,
        days: dayMap
      });
    } catch (err) {
      console.error('[Google Health History Sync Error]', err);
      res.status(500).json({ error: 'Could not sync 45-day Google Health history.' });
    }
  });

  // ---- Diagnostic Endpoint: Visit /api/fitbit/debug to inspect raw Google Health responses ----
  app.get('/api/fitbit/debug', async (req, res) => {
    const email = req.session.user?.email;
    if (!email) return res.status(401).json({ error: 'Sign in with Google first.' });
    const accessToken = await getValidGoogleToken(email);
    if (!accessToken) return res.status(401).json({ error: 'No Google token.' });
    const date = req.query.date || new Date().toISOString().slice(0, 10);
    const raw = await fetchGoogleHealthSnapshot(accessToken, date);
    res.json({ date, raw });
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
      baseUrl: getBaseUrl(req)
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

  return app;
}

function getApp() {
  if (!initPromise) {
    initPromise = configureApp();
  }
  return initPromise;
}

async function handler(req, res) {
  const configuredApp = await getApp();
  return configuredApp(req, res);
}

handler.app = app;
handler.getApp = getApp;

if (require.main === module) {
  getApp().then((configuredApp) => {
    configuredApp.listen(PORT, '0.0.0.0', () => {
      console.log(`Ajay's 2027 OS Cloud running on ${DEFAULT_BASE_URL} (storage: ${pgReady ? 'PostgreSQL' : 'local JSON'})`);
    });
  });
}

module.exports = handler;
