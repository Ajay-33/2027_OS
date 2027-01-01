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
  'https://www.googleapis.com/auth/googlehealth.sleep.readonly',
  'https://www.googleapis.com/auth/googlehealth.nutrition.readonly',
  'https://www.googleapis.com/auth/googlehealth.mindfulness.readonly',
  'https://www.googleapis.com/auth/googlehealth.ecg.readonly'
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
    // Match the exact requested date only so we never silently borrow another day's vitals
    const exact = dataPoints.find(pt => extractDateStr(pt?.[fieldKey]?.date) === targetDate);
    return exact ? exact[fieldKey] : null;
  }

  function sumNumericFields(obj, keys) {
    if (!obj || typeof obj !== 'object') return 0;
    for (const k of keys) {
      if (obj[k] !== undefined && obj[k] !== null && Number(obj[k]) > 0) return Number(obj[k]);
    }
    return 0;
  }

  // ---- Standardized Sports-Science & Sleep-Medicine Scoring Engine ----
  function clampScore(v, min = 0, max = 100) {
    return Math.max(min, Math.min(max, v));
  }

  function computeStdStats(values, minSd = 1) {
    const clean = (values || []).filter(v => Number.isFinite(v) && v > 0);
    if (!clean.length) return { mean: 0, sd: minSd, n: 0 };
    const mean = clean.reduce((a, b) => a + b, 0) / clean.length;
    if (clean.length < 3) return { mean, sd: minSd, n: clean.length };
    const variance = clean.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / (clean.length - 1);
    return { mean, sd: Math.max(Math.sqrt(variance), minSd), n: clean.length };
  }

  function parseDurationSeconds(durStr) {
    if (typeof durStr === 'number' && Number.isFinite(durStr)) return durStr;
    if (typeof durStr === 'string' && durStr.endsWith('s')) {
      const n = parseFloat(durStr.slice(0, -1));
      return Number.isFinite(n) ? n : 0;
    }
    return 0;
  }

  function normalizeZoneKey(raw) {
    const s = String(raw || '').toUpperCase();
    if (s.includes('PEAK')) return 'peak';
    if (s.includes('CARDIO') || s.includes('VIGOROUS')) return 'cardio';
    if (s.includes('FAT') || s.includes('MODERATE')) return 'fatBurn';
    if (s.includes('LIGHT')) return 'light';
    return 'outOfRange';
  }

  // 1. NSF / AASM / PSQI-Aligned Sleep Quality Score (0-100)
  // Duration (40): NSF optimal 7-9h | Efficiency (25): PSQI >=85% threshold |
  // Architecture (25): NSF Deep 13-23%, REM 20-25% | Continuity (10): Latency <=20m, WASO <=30m
  function computeCalibratedSleepScore({ totalSleepMin, sleepEfficiency, deepMin, remMin, lightMin, awakeMin = 0, latencyMin = 0 }) {
    if (!totalSleepMin || totalSleepMin <= 0) return 0;
    // Duration (40 pts)
    let durationPts = 40;
    if (totalSleepMin < 420) {
      durationPts = clampScore(((totalSleepMin - 180) / (420 - 180)) * 40, 0, 40);
    } else if (totalSleepMin > 540) {
      durationPts = clampScore(40 - ((totalSleepMin - 540) / 180) * 10, 28, 40);
    }
    // Efficiency (25 pts — aligned to PSQI component 4 bins: >=85%, 75-84%, 65-74%, <65%)
    let effPts = 18;
    if (sleepEfficiency > 0) {
      if (sleepEfficiency >= 85) effPts = 25;
      else if (sleepEfficiency >= 75) effPts = 16 + ((sleepEfficiency - 75) / 10) * 8;
      else if (sleepEfficiency >= 65) effPts = 8 + ((sleepEfficiency - 65) / 10) * 7;
      else effPts = clampScore((sleepEfficiency / 65) * 7, 0, 7);
    }
    // Sleep Architecture (25 pts — NSF adult Deep 13-23% & REM 20-25%)
    const stageSum = (deepMin || 0) + (remMin || 0) + (lightMin || 0);
    let archPts = 0;
    if (stageSum > 0) {
      const deepPct = ((deepMin || 0) / stageSum) * 100;
      const remPct = ((remMin || 0) / stageSum) * 100;
      const deepScore = deepPct >= 13 && deepPct <= 25
        ? 12.5
        : (deepPct < 13 ? clampScore((deepPct / 13) * 12.5, 0, 12.5) : clampScore(12.5 - (deepPct - 25) * 0.4, 8, 12.5));
      const remScore = remPct >= 20 && remPct <= 28
        ? 12.5
        : (remPct < 20 ? clampScore((remPct / 20) * 12.5, 0, 12.5) : clampScore(12.5 - (remPct - 28) * 0.4, 8, 12.5));
      archPts = deepScore + remScore;
    } else if (sleepEfficiency > 0) {
      archPts = clampScore(((sleepEfficiency - 50) / 45) * 20, 4, 20);
    } else {
      archPts = 13;
    }
    // Continuity: Sleep Latency (<=20m NSF optimal -> 5 pts) + WASO (<=30m -> 5 pts)
    const latPts = latencyMin > 0
      ? (latencyMin <= 20 ? 5 : clampScore(5 - ((latencyMin - 20) / 40) * 5, 0, 5))
      : 4;
    const wasoPts = awakeMin > 0
      ? (awakeMin <= 30 ? 5 : clampScore(5 - ((awakeMin - 30) / 60) * 5, 0, 5))
      : 4;
    return Math.round(clampScore(durationPts + effPts + archPts + latPts + wasoPts, 1, 100));
  }

  // 2. Edwards (1993) HR-Zone TRIMP -> Normalized 0-21 Training Strain
  function computeEdwardsTrimp({ hrZoneMin, azm, exercises, rhr = 62, hrMax = 190 }) {
    let trimp = 0;
    if (hrZoneMin && typeof hrZoneMin === 'object') {
      const l = Number(hrZoneMin.light || 0);
      const fb = Number(hrZoneMin.fatBurn || 0);
      const ca = Number(hrZoneMin.cardio || 0);
      const pk = Number(hrZoneMin.peak || 0);
      if (l + fb + ca + pk > 0) {
        trimp = l * 1 + fb * 2 + ca * 3.5 + pk * 5;
      }
    }
    if (trimp === 0 && Array.isArray(exercises) && exercises.length) {
      const hrRange = Math.max(40, hrMax - Math.max(40, rhr || 60));
      for (const ex of exercises) {
        const dur = Number(ex.durationMin || 0);
        const avgHr = Number(ex.avgHr || 0);
        if (dur > 0 && avgHr > (rhr || 60)) {
          // Banister-inspired HR reserve factor (0.64 * e^(1.92 * hrr))
          const hrr = Math.min(1, Math.max(0.1, (avgHr - (rhr || 60)) / hrRange));
          trimp += dur * hrr * 0.64 * Math.exp(1.92 * hrr) * 1.4;
        } else if (dur > 0) {
          trimp += dur * 1.5;
        }
      }
    }
    if (trimp === 0 && azm > 0) {
      trimp = azm * 1.9; // AZM already weights Cardio/Peak 2x
    }
    trimp = Math.round(trimp * 10) / 10;
    // Logarithmic scale anchored at 600 Edwards TRIMP ≈ 20.5/21 strain
    const strain = trimp > 0 ? Math.min(21, Math.round((Math.log1p(trimp / 18) / Math.log1p(600 / 18)) * 20.5 * 10) / 10) : 0;
    return { trimp, strain };
  }

  // 3. Autonomic Stress Index (0-100, non-EDA physiological proxy using HRV/RHR/Resp/Temp z-scores)
  function computeStressIndex({ hrv, rhr, respRate, tempDelta, base = {} }) {
    let zSum = 0, wSum = 0;
    if (hrv > 0 && base.lnHrv && base.lnHrv.n >= 3) {
      const zLnHrv = (Math.log(hrv) - base.lnHrv.mean) / base.lnHrv.sd;
      zSum += (-zLnHrv) * 0.35; wSum += 0.35; // Suppressed HRV = higher stress
    }
    if (rhr > 0 && base.rhr && base.rhr.n >= 3) {
      const zRhr = (rhr - base.rhr.mean) / base.rhr.sd;
      zSum += zRhr * 0.35; wSum += 0.35;
    }
    if (respRate > 0 && base.resp && base.resp.n >= 3) {
      const zResp = (respRate - base.resp.mean) / base.resp.sd;
      zSum += zResp * 0.15; wSum += 0.15;
    }
    if (tempDelta !== null && tempDelta !== undefined) {
      const tSd = base.temp && base.temp.n >= 3 ? Math.max(0.25, base.temp.sd) : 0.3;
      const zTemp = Math.abs(Number(tempDelta)) / tSd;
      zSum += Math.max(0, zTemp - 0.5) * 0.15; wSum += 0.15;
    }
    if (wSum <= 0) return 0;
    const normZ = zSum / wSum;
    return Math.round(clampScore(35 + normZ * 20, 5, 100));
  }

  // 4. Standardized Readiness Score (Plews et al. ln(RMSSD) Z-Score + NSF Sleep + RHR Z + Stability + ACWR)
  function computeCalibratedReadiness({ sleepScore, sleepHours, hrv, rhr, spo2, respRate, tempDelta, base = {}, acwr = 0 }) {
    let scoreSum = 0, scoreWeight = 0;
    if (sleepScore > 0) {
      scoreSum += clampScore(sleepScore, 0, 100) * 0.35;
      scoreWeight += 0.35;
    } else if (sleepHours > 0) {
      scoreSum += clampScore((sleepHours / 8) * 90, 0, 100) * 0.35;
      scoreWeight += 0.35;
    }
    if (hrv > 0) {
      const hasHrvBase = base.lnHrv && base.lnHrv.n >= 3;
      const zHrv = hasHrvBase
        ? (Math.log(hrv) - base.lnHrv.mean) / base.lnHrv.sd
        : (Math.log(hrv) - Math.log(50)) / 0.32;
      scoreSum += clampScore(70 + zHrv * 15, 10, 100) * 0.30;
      scoreWeight += 0.30;
    }
    if (rhr > 0) {
      const hasRhrBase = base.rhr && base.rhr.n >= 3;
      const zRhr = hasRhrBase
        ? (rhr - base.rhr.mean) / base.rhr.sd
        : (rhr - 62) / 6;
      scoreSum += clampScore(70 - zRhr * 15, 10, 100) * 0.20;
      scoreWeight += 0.20;
    }
    if (spo2 > 0 || respRate > 0 || (tempDelta !== null && tempDelta !== undefined)) {
      let stab = 75;
      if (spo2 > 0) {
        if (spo2 < 92) stab -= 40;
        else if (spo2 < 95) stab -= 22;
        else if (spo2 >= 97) stab += 3;
      }
      if (respRate > 0 && base.resp && base.resp.n >= 3) {
        const zResp = (respRate - base.resp.mean) / base.resp.sd;
        if (zResp > 1.0) stab -= Math.min(25, (zResp - 0.5) * 14);
      }
      if (tempDelta !== null && tempDelta !== undefined) {
        const tSd = base.temp && base.temp.n >= 3 ? Math.max(0.25, base.temp.sd) : 0.3;
        const absZ = Math.abs(Number(tempDelta)) / tSd;
        if (absZ > 1.5) stab -= Math.min(30, (absZ - 1.0) * 15);
      }
      scoreSum += clampScore(stab, 10, 95) * 0.15;
      scoreWeight += 0.15;
    }
    if (scoreWeight <= 0) return 0;
    let total = scoreSum / scoreWeight;
    // Gabbett (2016) ACWR overload adjustment when Acute:Chronic load exceeds 1.5
    if (acwr > 1.5) total -= Math.min(10, (acwr - 1.5) * 16);
    else if (acwr > 1.3) total -= (acwr - 1.3) * 10;
    return Math.round(clampScore(total, 1, 100));
  }

  function addDaysStr(dateStr, delta) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d) + delta * 86400000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
  }

  // Google Health API v4 enforces 14-day max range per dailyRollUp on intensive metrics
  // (total-calories, active-minutes, active-energy-burned, heart-rate, calories-in-heart-rate-zone, time-in-heart-rate-zone).
  // Splitting into <=maxDaysPerChunk contiguous windows eliminates silent failures/truncation on 45-60d syncs.
  async function fetchChunkedDailyRollup(dataTypePath, startStr, endStr, headers, maxDaysPerChunk = 14) {
    const chunks = [];
    let cur = startStr;
    while (cur <= endStr) {
      const chunkEnd = addDaysStr(cur, maxDaysPerChunk - 1);
      const boundedEnd = chunkEnd < endStr ? chunkEnd : endStr;
      chunks.push([cur, boundedEnd]);
      cur = addDaysStr(boundedEnd, 1);
    }
    const results = await Promise.all(chunks.map(async ([cStart, cEnd]) => {
      const { startDate } = parseCivilDate(cStart);
      const { endDate } = parseCivilDate(cEnd);
      const body = JSON.stringify({
        range: {
          start: { date: startDate, time: { hours: 0, minutes: 0, seconds: 0 } },
          end: { date: endDate, time: { hours: 0, minutes: 0, seconds: 0 } }
        },
        windowSizeDays: 1
      });
      try {
        const r = await fetch(`https://health.googleapis.com/v4/users/me/dataTypes/${dataTypePath}/dataPoints:dailyRollUp`, { method: 'POST', headers, body });
        const json = await r.json().catch(() => ({}));
        return { ok: r.ok, status: r.status, json, rollupDataPoints: Array.isArray(json.rollupDataPoints) ? json.rollupDataPoints : [] };
      } catch (e) {
        return { ok: false, status: 0, json: { error: { message: e.message } }, rollupDataPoints: [] };
      }
    }));
    const merged = [];
    let anyOk = false;
    let firstErr = null;
    for (const r of results) {
      if (r.ok) { anyOk = true; merged.push(...r.rollupDataPoints); }
      else if (!firstErr) firstErr = r;
    }
    return {
      ok: anyOk || !firstErr,
      status: anyOk ? 200 : (firstErr?.status || 0),
      json: { rollupDataPoints: merged, error: !anyOk ? firstErr?.json?.error : undefined },
      rollupDataPoints: merged
    };
  }

  function parseHeartRateZoneRollup(rollupPoints) {
    const out = { light: 0, fatBurn: 0, cardio: 0, peak: 0, outOfRange: 0 };
    const pt = Array.isArray(rollupPoints) ? rollupPoints[0] : null;
    const zones = pt?.timeInHeartRateZone?.timeInHeartRateZones || pt?.timeInHeartRateZones || [];
    for (const z of zones) {
      const k = normalizeZoneKey(z.heartRateZone || z.zone);
      out[k] += Math.round(parseDurationSeconds(z.duration) / 60);
    }
    return out;
  }

  function parseCaloriesZoneRollup(rollupPoints) {
    const out = { light: 0, fatBurn: 0, cardio: 0, peak: 0, outOfRange: 0 };
    const pt = Array.isArray(rollupPoints) ? rollupPoints[0] : null;
    const zones = pt?.caloriesInHeartRateZone?.caloriesInHeartRateZones || pt?.caloriesInHeartRateZones || [];
    for (const z of zones) {
      const k = normalizeZoneKey(z.heartRateZone || z.zone);
      out[k] += Math.round(Number(z.kcal || 0));
    }
    return out;
  }

  function parseNutritionRollupPoint(pt) {
    const n = pt?.nutritionLog || pt || {};
    let proteinG = 0;
    for (const item of (n.nutrients || [])) {
      if (String(item.nutrient || '').toUpperCase().includes('PROTEIN')) {
        proteinG += Number(item.quantity?.weightGramsSum || 0);
      }
    }
    return {
      kcal: Math.round(Number(n.energy?.kilocaloriesSum || 0)),
      carbsG: Math.round(Number(n.totalCarbohydrate?.weightGramsSum || 0)),
      fatG: Math.round(Number(n.totalFat?.weightGramsSum || 0)),
      proteinG: Math.round(proteinG)
    };
  }

  async function fetchGoogleHealthSnapshot(accessToken, date) {
    const { startDate, endDate, nextStr } = parseCivilDate(date);
    const dt30 = new Date(Date.UTC(startDate.year, startDate.month - 1, startDate.day) - 30 * 86400000);
    const dt365 = new Date(Date.UTC(startDate.year, startDate.month - 1, startDate.day) - 365 * 86400000);
    const pad = (n) => String(n).padStart(2, '0');
    const thirtyDaysAgo = `${dt30.getUTCFullYear()}-${pad(dt30.getUTCMonth() + 1)}-${pad(dt30.getUTCDate())}`;
    const yearAgo = `${dt365.getUTCFullYear()}-${pad(dt365.getUTCMonth() + 1)}-${pad(dt365.getUTCDate())}`;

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
    const postRollup = (path) => fetch(`https://health.googleapis.com/v4/users/me/dataTypes/${path}/dataPoints:dailyRollUp`, { method: 'POST', headers, body: rollupBody });

    const sleepFilter = encodeURIComponent(`sleep.interval.civil_end_time >= "${date}" AND sleep.interval.civil_end_time < "${nextStr}"`);
    const rhrFilter = encodeURIComponent(`daily_resting_heart_rate.date >= "${date}" AND daily_resting_heart_rate.date < "${nextStr}"`);
    const hrvFilter = encodeURIComponent(`daily_heart_rate_variability.date >= "${date}" AND daily_heart_rate_variability.date < "${nextStr}"`);
    const spo2Filter = encodeURIComponent(`daily_oxygen_saturation.date >= "${date}" AND daily_oxygen_saturation.date < "${nextStr}"`);
    const respFilter = encodeURIComponent(`daily_respiratory_rate.date >= "${date}" AND daily_respiratory_rate.date < "${nextStr}"`);
    const respSleepFilter = encodeURIComponent(`respiratory_rate_sleep_summary.sample_time.civil_time >= "${thirtyDaysAgo}" AND respiratory_rate_sleep_summary.sample_time.civil_time < "${nextStr}"`);
    const vo2Filter = encodeURIComponent(`daily_vo2_max.date >= "${thirtyDaysAgo}" AND daily_vo2_max.date < "${nextStr}"`);
    const runVo2Filter = encodeURIComponent(`run_vo2_max.sample_time.civil_time >= "${thirtyDaysAgo}" AND run_vo2_max.sample_time.civil_time < "${nextStr}"`);
    const tempFilter = encodeURIComponent(`daily_sleep_temperature_derivations.date >= "${date}" AND daily_sleep_temperature_derivations.date < "${nextStr}"`);
    const exFilter = encodeURIComponent(`exercise.interval.civil_start_time >= "${date}" AND exercise.interval.civil_start_time < "${nextStr}"`);
    const weightFilter = encodeURIComponent(`weight.sample_time.civil_time >= "${thirtyDaysAgo}" AND weight.sample_time.civil_time < "${nextStr}"`);
    const bodyFatFilter = encodeURIComponent(`body_fat.sample_time.civil_time >= "${thirtyDaysAgo}" AND body_fat.sample_time.civil_time < "${nextStr}"`);
    const heightFilter = encodeURIComponent(`height.sample_time.civil_time >= "${yearAgo}" AND height.sample_time.civil_time < "${nextStr}"`);
    const mindFilter = encodeURIComponent(`mindfulness_session.interval.civil_start_time >= "${date}" AND mindfulness_session.interval.civil_start_time < "${nextStr}"`);
    const ecgFilter = encodeURIComponent(`electrocardiogram.interval.civil_start_time >= "${thirtyDaysAgo}" AND electrocardiogram.interval.civil_start_time < "${nextStr}"`);

    const calls = [
      ['steps', postRollup('steps')],
      ['calories', postRollup('total-calories')],
      ['activeCalories', postRollup('active-energy-burned')],
      ['azm', postRollup('active-zone-minutes')],
      ['activeMinutes', postRollup('active-minutes')],
      ['distance', postRollup('distance')],
      ['floors', postRollup('floors')],
      ['hrZones', postRollup('time-in-heart-rate-zone')],
      ['hrZoneKcal', postRollup('calories-in-heart-rate-zone')],
      ['heartRate', postRollup('heart-rate')],
      ['sedentary', postRollup('sedentary-period')],
      ['activityLevel', postRollup('activity-level')],
      ['hydration', postRollup('hydration-log')],
      ['nutrition', postRollup('nutrition-log')],
      ['sleep', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/sleep/dataPoints:reconcile?pageSize=25&filter=${sleepFilter}`, { headers })],
      ['rhr', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/daily-resting-heart-rate/dataPoints:reconcile?filter=${rhrFilter}`, { headers })],
      ['hrv', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/daily-heart-rate-variability/dataPoints:reconcile?filter=${hrvFilter}`, { headers })],
      ['spo2', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/daily-oxygen-saturation/dataPoints:reconcile?filter=${spo2Filter}`, { headers })],
      ['resp', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/daily-respiratory-rate/dataPoints:reconcile?filter=${respFilter}`, { headers })],
      ['respSleep', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/respiratory-rate-sleep-summary/dataPoints:reconcile?pageSize=10&filter=${respSleepFilter}`, { headers })],
      ['vo2', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/daily-vo2-max/dataPoints:reconcile?filter=${vo2Filter}`, { headers })],
      ['runVo2', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/run-vo2-max/dataPoints:reconcile?pageSize=10&filter=${runVo2Filter}`, { headers })],
      ['temp', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/daily-sleep-temperature-derivations/dataPoints:reconcile?filter=${tempFilter}`, { headers })],
      ['exercise', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/exercise/dataPoints:reconcile?pageSize=25&filter=${exFilter}`, { headers })],
      ['weight', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/weight/dataPoints:reconcile?pageSize=10&filter=${weightFilter}`, { headers })],
      ['bodyFat', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/body-fat/dataPoints:reconcile?pageSize=10&filter=${bodyFatFilter}`, { headers })],
      ['height', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/height/dataPoints:reconcile?pageSize=5&filter=${heightFilter}`, { headers })],
      ['mindfulness', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/mindfulness-session/dataPoints:reconcile?pageSize=25&filter=${mindFilter}`, { headers })],
      ['ecg', fetch(`https://health.googleapis.com/v4/users/me/dataTypes/electrocardiogram/dataPoints:reconcile?pageSize=10&filter=${ecgFilter}`, { headers })]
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
      const activeCalories = Math.round(Number(raw.activeCalories?.json?.rollupDataPoints?.[0]?.activeEnergyBurned?.kcalSum || 0));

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

      const hrZoneMin = parseHeartRateZoneRollup(raw.hrZones?.json?.rollupDataPoints);
      const hrZoneKcal = parseCaloriesZoneRollup(raw.hrZoneKcal?.json?.rollupDataPoints);
      const hrPt = raw.heartRate?.json?.rollupDataPoints?.[0]?.heartRate || raw.heartRate?.json?.rollupDataPoints?.[0] || {};
      const hrAvg = Math.round(Number(hrPt.beatsPerMinuteAvg || 0));
      const hrMin = Math.round(Number(hrPt.beatsPerMinuteMin || 0));
      const hrMax = Math.round(Number(hrPt.beatsPerMinuteMax || 0));
      const sedPt = raw.sedentary?.json?.rollupDataPoints?.[0]?.sedentaryPeriod || raw.sedentary?.json?.rollupDataPoints?.[0] || {};
      const sedentaryMin = Math.round(parseDurationSeconds(sedPt.durationSum) / 60);

      // Hydration & Nutrition (require nutrition.readonly — degrade cleanly if 403)
      const hydPt = raw.hydration?.json?.rollupDataPoints?.[0]?.hydrationLog || raw.hydration?.json?.rollupDataPoints?.[0] || {};
      const hydrationMl = Math.round(Number(hydPt.amountConsumed?.millilitersSum || 0));
      const nutPt = raw.nutrition?.json?.rollupDataPoints?.[0];
      const nutrition = nutPt ? parseNutritionRollupPoint(nutPt) : { kcal: 0, carbsG: 0, fatG: 0, proteinG: 0 };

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

      // Sleep + Full Stages + Latency + WASO
      const sleepPoints = raw.sleep.json?.dataPoints || [];
      let totalSleepMin = 0;
      let mainEfficiency = 0;
      let mainSleepMin = 0;
      let deepMin = 0;
      let remMin = 0;
      let lightMin = 0;
      let awakeMin = 0;
      let latencyMin = 0;
      let afterWakeMin = 0;
      let awakenings = 0;
      let bedtime = '';
      let wakeTime = '';
      let bedtimeHour = null;
      for (const pt of sleepPoints) {
        const s = pt?.sleep || {};
        const mins = Number(s?.summary?.minutesAsleep || 0);
        totalSleepMin += mins;
        const summaryAwake = Number(s?.summary?.minutesAwake || 0);
        let stageAwake = 0;
        let stageAwakeCount = 0;
        awakeMin += summaryAwake;

        const isMain = s?.metadata?.mainSleep !== false;
        if (isMain || !latencyMin) {
          latencyMin = Math.max(latencyMin, Number(s?.summary?.minutesToFallAsleep || 0));
          afterWakeMin = Math.max(afterWakeMin, Number(s?.summary?.minutesAfterWakeUp || 0));
        }
        if ((!bedtime || isMain) && s?.interval?.startTime) {
          const startInfo = isoOffsetToLocalDateAndClock(s.interval.startTime, s.interval.startUtcOffset);
          bedtime = startInfo.clock || formatLocalClock(s.interval.startTime, s.interval.startUtcOffset);
          wakeTime = formatLocalClock(s.interval.endTime, s.interval.endUtcOffset);
          bedtimeHour = startInfo.hourFloat !== null ? Math.round(startInfo.hourFloat * 100) / 100 : null;
        }

        const sleepPeriod = Number(s?.summary?.minutesInSleepPeriod || s?.summary?.minutesInBed || 0);
        if (sleepPeriod > 0 && (isMain || !mainEfficiency || mins > mainSleepMin)) {
          mainEfficiency = Math.min(100, Math.round((mins / sleepPeriod) * 100));
          mainSleepMin = mins;
        }

        let parsedSummary = false;
        if (Array.isArray(s?.summary?.stagesSummary) && s.summary.stagesSummary.length) {
          for (const item of s.summary.stagesSummary) {
            const stType = String(item.type || item.stage || item.sleepStageType || '').toUpperCase();
            const stMin = Number(item.minutes || item.totalMinutes || item.durationMinutes || 0);
            const stCount = Number(item.count || 0);
            if (stMin > 0) {
              parsedSummary = true;
              if (stType === 'DEEP') deepMin += stMin;
              else if (stType === 'REM') remMin += stMin;
              else if (stType === 'LIGHT') lightMin += stMin;
              else if (stType === 'AWAKE') { stageAwake += stMin; stageAwakeCount += stCount; }
            }
          }
        }
        if (summaryAwake === 0 && stageAwake > 0) awakeMin += stageAwake;
        if (Array.isArray(s.shortAwakenings) && s.shortAwakenings.length > 0) {
          awakenings += s.shortAwakenings.length;
        } else if (stageAwakeCount > 0) {
          awakenings += stageAwakeCount;
        }
        if (!parsedSummary && Array.isArray(s.stages)) {
          for (const st of s.stages) {
            const stType = String(st.type || st.stage || st.sleepStageType || '').toUpperCase();
            const durMin = Math.round(((new Date(st.endTime) - new Date(st.startTime)) || 0) / 60000);
            if (stType === 'DEEP') deepMin += durMin;
            else if (stType === 'REM') remMin += durMin;
            else if (stType === 'LIGHT') lightMin += durMin;
            else if (stType === 'AWAKE' && summaryAwake === 0) awakeMin += durMin;
          }
        }
      }
      const sleepHours = totalSleepMin > 0 ? Math.round((totalSleepMin / 60) * 10) / 10 : 0;
      const sleepEfficiency = mainEfficiency;
      const sleepScore = computeCalibratedSleepScore({ totalSleepMin, sleepEfficiency, deepMin, remMin, lightMin, awakeMin, latencyMin });

      // Daily Vitals — exact requested date match only
      const rhrPt = findDayPoint(raw.rhr.json?.dataPoints, 'dailyRestingHeartRate', date);
      const rhr = Math.round(sumNumericFields(rhrPt, ['beatsPerMinute', 'restingHeartRateBeatsPerMinute']));

      const hrvPt = findDayPoint(raw.hrv.json?.dataPoints, 'dailyHeartRateVariability', date);
      const hrv = Math.round(sumNumericFields(hrvPt, ['averageHeartRateVariabilityMilliseconds', 'rmssdMilliseconds', 'rmssd']));
      const deepHrv = Math.round(sumNumericFields(hrvPt, ['deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds']));

      const spo2Pt = findDayPoint(raw.spo2.json?.dataPoints, 'dailyOxygenSaturation', date);
      const spo2Raw = sumNumericFields(spo2Pt, ['averagePercentage', 'percentage', 'meanPercentage']);
      const spo2 = spo2Raw > 0 ? Math.round(spo2Raw * 10) / 10 : 0;
      const spo2Lower = spo2Pt?.lowerBoundPercentage ? Math.round(Number(spo2Pt.lowerBoundPercentage) * 10) / 10 : 0;
      const spo2Upper = spo2Pt?.upperBoundPercentage ? Math.round(Number(spo2Pt.upperBoundPercentage) * 10) / 10 : 0;

      const respPt = findDayPoint(raw.resp.json?.dataPoints, 'dailyRespiratoryRate', date);
      const respRaw = sumNumericFields(respPt, ['breathsPerMinute', 'averageBreathsPerMinute', 'meanBreathsPerMinute']);
      const respRate = respRaw > 0 ? Math.round(respRaw * 10) / 10 : 0;

      // VO2 Max & Run VO2 Max (latest within 30 days)
      const vo2Points = raw.vo2.json?.dataPoints || [];
      const latestVo2 = vo2Points.length ? vo2Points[vo2Points.length - 1]?.dailyVo2Max : null;
      const vo2Max = Math.round(sumNumericFields(latestVo2, ['vo2Max', 'cardioFitnessScore', 'millilitersPerKilogramPerMinute']));
      const cardioFitnessLevel = latestVo2?.cardioFitnessLevel ? String(latestVo2.cardioFitnessLevel).replace('CARDIO_FITNESS_LEVEL_', '') : '';
      const runVo2Points = raw.runVo2?.json?.dataPoints || [];
      const latestRunVo2 = runVo2Points.length ? runVo2Points[runVo2Points.length - 1]?.runVo2Max : null;
      const runVo2Max = Math.round(sumNumericFields(latestRunVo2, ['rateAvg', 'vo2Max']));

      // Skin Temperature Derivation + 30d stddev
      const tempPt = findDayPoint(raw.temp.json?.dataPoints, 'dailySleepTemperatureDerivations', date);
      let tempDelta = null;
      let tempStddev30d = null;
      if (tempPt) {
        if (tempPt.nightlyTemperatureCelsius !== undefined && tempPt.baselineTemperatureCelsius !== undefined) {
          tempDelta = Math.round((Number(tempPt.nightlyTemperatureCelsius) - Number(tempPt.baselineTemperatureCelsius)) * 10) / 10;
        } else if (tempPt.relativeBaselineCelsius !== undefined) {
          tempDelta = Math.round(Number(tempPt.relativeBaselineCelsius) * 10) / 10;
        }
        if (tempPt.relativeNightlyStddev30dCelsius !== undefined) {
          tempStddev30d = Math.round(Number(tempPt.relativeNightlyStddev30dCelsius) * 100) / 100;
        }
      }

      // Body composition (latest within lookback window)
      const wtPts = raw.weight?.json?.dataPoints || [];
      const wtObj = wtPts.length ? wtPts[wtPts.length - 1]?.weight : null;
      const weightKg = wtObj?.weightGrams ? Math.round((Number(wtObj.weightGrams) / 1000) * 10) / 10 : 0;
      const bfPts = raw.bodyFat?.json?.dataPoints || [];
      const bfObj = bfPts.length ? bfPts[bfPts.length - 1]?.bodyFat : null;
      const bodyFatPct = bfObj?.bodyFatPercentage ? Math.round(Number(bfObj.bodyFatPercentage) * 10) / 10 : 0;
      const htPts = raw.height?.json?.dataPoints || [];
      const htObj = htPts.length ? htPts[htPts.length - 1]?.height : null;
      const heightCm = htObj?.heightMillimeters ? Math.round(Number(htObj.heightMillimeters) / 10) : 0;
      const bmi = (weightKg > 0 && heightCm > 0) ? Math.round((weightKg / Math.pow(heightCm / 100, 2)) * 10) / 10 : 0;

      // Mindfulness sessions (require mindfulness.readonly)
      const mindPts = raw.mindfulness?.json?.dataPoints || [];
      let mindfulnessMin = 0;
      for (const mp of mindPts) {
        const ms = mp?.mindfulnessSession || {};
        const iv = ms.sessionTime || ms.interval || {};
        if (iv.startTime && iv.endTime) {
          mindfulnessMin += Math.max(1, Math.round((new Date(iv.endTime) - new Date(iv.startTime)) / 60000));
        }
      }
      const mindfulnessCount = mindPts.length;

      // Latest ECG classification (require ecg.readonly)
      const ecgPts = raw.ecg?.json?.dataPoints || [];
      let ecgLatest = null;
      if (ecgPts.length) {
        const eObj = ecgPts[ecgPts.length - 1]?.electrocardiogram || {};
        ecgLatest = {
          classification: String(eObj.classification || eObj.resultClassification || '').replace(/_/g, ' '),
          avgHr: Math.round(Number(eObj.averageHeartRateBeatsPerMinute || 0)),
          date: extractDateStr(eObj.interval?.startTime)
        };
      }

      const exercises = (raw.exercise.json?.dataPoints || []).map(pt => {
        const ex = pt?.exercise || {};
        let durMin = 0;
        if (typeof ex.activeDuration === 'string' && ex.activeDuration.endsWith('s')) {
          durMin = Math.max(1, Math.round(parseFloat(ex.activeDuration) / 60));
        } else if (ex.interval?.startTime && ex.interval?.endTime) {
          durMin = Math.max(1, Math.round((new Date(ex.interval.endTime) - new Date(ex.interval.startTime)) / 60000));
        }
        const ms = ex.metricsSummary || {};
        return {
          type: ex.displayName || ex.exerciseType || 'Workout',
          durationMin: durMin,
          calories: Math.round(Number(ms.caloriesKcal || 0)),
          avgHr: Math.round(Number(ms.averageHeartRateBeatsPerMinute || 0)),
          distanceKm: ms.distanceMillimeters ? Math.round((Number(ms.distanceMillimeters) / 1000000) * 100) / 100 : 0,
          steps: Math.round(Number(ms.steps || 0)),
          elevationGainM: ms.elevationGainMillimeters ? Math.round(Number(ms.elevationGainMillimeters) / 1000) : 0,
          avgSpeedKmh: ms.averageSpeedMillimetersPerSecond ? Math.round((Number(ms.averageSpeedMillimetersPerSecond) * 0.0036) * 10) / 10 : 0,
          azm: Math.round(Number(ms.activeZoneMinutes || 0))
        };
      });

      const { trimp, strain } = computeEdwardsTrimp({ hrZoneMin, azm, exercises, rhr: rhr || 62 });
      const readiness = computeCalibratedReadiness({ sleepScore, sleepHours, hrv, rhr, spo2, respRate, tempDelta });
      const stressIndex = computeStressIndex({ hrv, rhr, respRate, tempDelta });
      const workoutMinutes = exercises.reduce((acc, ex) => acc + (ex.durationMin || 0), 0);

      // Report if any newly added scopes require one-time re-consent
      const missingScopes = [];
      if (raw.hydration?.status === 403 || raw.nutrition?.status === 403) missingScopes.push('Nutrition & Hydration');
      if (raw.mindfulness?.status === 403) missingScopes.push('Mindfulness');
      if (raw.ecg?.status === 403) missingScopes.push('ECG');

      res.json({
        date, steps, calories, activeCalories, azm, distanceKm, floors,
        hrAvg, hrMin, hrMax, hrZoneMin, hrZoneKcal, sedentaryMin,
        trimp, strain,
        sleepHours, sleepScore, sleepEfficiency, deepMin, remMin, lightMin, awakeMin,
        latencyMin, afterWakeMin, awakenings, bedtime, wakeTime, bedtimeHour,
        rhr, hrv, deepHrv, spo2, spo2Lower, spo2Upper, respRate,
        vo2Max, cardioFitnessLevel, runVo2Max, tempDelta, tempStddev30d,
        weightKg, bodyFatPct, heightCm, bmi,
        hydrationMl, nutrition,
        mindfulnessMin, mindfulnessCount, ecgLatest,
        readiness, stressIndex, exercises, workoutMinutes,
        needsReconsent: missingScopes.length > 0,
        missingScopes,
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
    const coreOnly = String(req.query.mode || '').toLowerCase() === 'core';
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

    const sleepFilter = encodeURIComponent(`sleep.interval.civil_end_time >= "${startStr}" AND sleep.interval.civil_end_time < "${nextStr}"`);
    const rhrFilter = encodeURIComponent(`daily_resting_heart_rate.date >= "${startStr}" AND daily_resting_heart_rate.date < "${nextStr}"`);
    const hrvFilter = encodeURIComponent(`daily_heart_rate_variability.date >= "${startStr}" AND daily_heart_rate_variability.date < "${nextStr}"`);
    const spo2Filter = encodeURIComponent(`daily_oxygen_saturation.date >= "${startStr}" AND daily_oxygen_saturation.date < "${nextStr}"`);
    const respFilter = encodeURIComponent(`daily_respiratory_rate.date >= "${startStr}" AND daily_respiratory_rate.date < "${nextStr}"`);
    const vo2Filter = encodeURIComponent(`daily_vo2_max.date >= "${startStr}" AND daily_vo2_max.date < "${nextStr}"`);
    const tempFilter = encodeURIComponent(`daily_sleep_temperature_derivations.date >= "${startStr}" AND daily_sleep_temperature_derivations.date < "${nextStr}"`);
    const exFilter = encodeURIComponent(`exercise.interval.civil_start_time >= "${startStr}" AND exercise.interval.civil_start_time < "${nextStr}"`);

    const emptyRollup = Promise.resolve({ ok: true, status: 200, rollupDataPoints: [] });
    const emptyReconcile = Promise.resolve({ ok: true, status: 200, dataPoints: [] });

    try {
      const [
        stepsR, calR, activeCalR, azmR, amR, distR, flrR,
        hrZonesR, hrZoneKcalR, heartRateR, sedentaryR,
        hydrationR, nutritionR,
        sleepR, rhrR, hrvR, spo2R, respR, vo2R, tempR, exR,
        weightR, bodyFatR, mindR
      ] = await Promise.all([
        fetchChunkedDailyRollup('steps', startStr, endStr, headers, 90),
        fetchChunkedDailyRollup('total-calories', startStr, endStr, headers, 31),
        fetchChunkedDailyRollup('active-energy-burned', startStr, endStr, headers, 31),
        fetchChunkedDailyRollup('active-zone-minutes', startStr, endStr, headers, 90),
        fetchChunkedDailyRollup('active-minutes', startStr, endStr, headers, 31),
        fetchChunkedDailyRollup('distance', startStr, endStr, headers, 90),
        fetchChunkedDailyRollup('floors', startStr, endStr, headers, 90),
        coreOnly ? emptyRollup : fetchChunkedDailyRollup('time-in-heart-rate-zone', startStr, endStr, headers, 14),
        coreOnly ? emptyRollup : fetchChunkedDailyRollup('calories-in-heart-rate-zone', startStr, endStr, headers, 14),
        coreOnly ? emptyRollup : fetchChunkedDailyRollup('heart-rate', startStr, endStr, headers, 14),
        coreOnly ? emptyRollup : fetchChunkedDailyRollup('sedentary-period', startStr, endStr, headers, 14),
        coreOnly ? emptyRollup : fetchChunkedDailyRollup('hydration-log', startStr, endStr, headers, 14),
        coreOnly ? emptyRollup : fetchChunkedDailyRollup('nutrition-log', startStr, endStr, headers, 14),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/sleep/dataPoints:reconcile?pageSize=100&filter=${sleepFilter}`, headers, 4),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/daily-resting-heart-rate/dataPoints:reconcile?pageSize=100&filter=${rhrFilter}`, headers, 2),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/daily-heart-rate-variability/dataPoints:reconcile?pageSize=100&filter=${hrvFilter}`, headers, 2),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/daily-oxygen-saturation/dataPoints:reconcile?pageSize=100&filter=${spo2Filter}`, headers, 2),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/daily-respiratory-rate/dataPoints:reconcile?pageSize=100&filter=${respFilter}`, headers, 2),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/daily-vo2-max/dataPoints:reconcile?pageSize=100&filter=${vo2Filter}`, headers, 2),
        coreOnly ? emptyReconcile : fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/daily-sleep-temperature-derivations/dataPoints:reconcile?pageSize=100&filter=${tempFilter}`, headers, 2),
        fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/exercise/dataPoints:reconcile?pageSize=100&filter=${exFilter}`, headers, 4),
        coreOnly ? emptyReconcile : fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/weight/dataPoints:reconcile?pageSize=100&filter=${encodeURIComponent(`weight.sample_time.civil_time >= "${startStr}" AND weight.sample_time.civil_time < "${nextStr}"`)}`, headers, 2),
        coreOnly ? emptyReconcile : fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/body-fat/dataPoints:reconcile?pageSize=100&filter=${encodeURIComponent(`body_fat.sample_time.civil_time >= "${startStr}" AND body_fat.sample_time.civil_time < "${nextStr}"`)}`, headers, 2),
        coreOnly ? emptyReconcile : fetchReconcileAll(`https://health.googleapis.com/v4/users/me/dataTypes/mindfulness-session/dataPoints:reconcile?pageSize=100&filter=${encodeURIComponent(`mindfulness_session.interval.civil_start_time >= "${startStr}" AND mindfulness_session.interval.civil_start_time < "${nextStr}"`)}`, headers, 2)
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
            date: dk, steps: 0, calories: 0, activeCalories: 0, azm: 0, distanceKm: 0, floors: 0,
            hrAvg: 0, hrMin: 0, hrMax: 0, hrZoneMin: { light: 0, fatBurn: 0, cardio: 0, peak: 0, outOfRange: 0 },
            hrZoneKcal: { light: 0, fatBurn: 0, cardio: 0, peak: 0, outOfRange: 0 }, sedentaryMin: 0,
            trimp: 0, strain: 0,
            sleepMin: 0, mainSleepMin: 0, sleepHours: 0, sleepScore: 0, sleepEfficiency: 0,
            deepMin: 0, remMin: 0, lightMin: 0, awakeMin: 0, latencyMin: 0, afterWakeMin: 0, awakenings: 0,
            bedtime: '', wakeTime: '', bedtimeHour: null,
            rhr: 0, hrv: 0, deepHrv: 0, spo2: 0, spo2Lower: 0, spo2Upper: 0,
            respRate: 0, vo2Max: 0, cardioFitnessLevel: '', tempDelta: null, tempStddev30d: null,
            weightKg: 0, bodyFatPct: 0,
            hydrationMl: 0, nutrition: { kcal: 0, carbsG: 0, fatG: 0, proteinG: 0 },
            mindfulnessMin: 0, mindfulnessCount: 0,
            readiness: 0, stressIndex: 0, acwr: 0, exercises: [], workoutMinutes: 0,
            source: 'Fitbit Air · Google Health'
          };
        }
        return dayMap[dk];
      };

      for (const pt of stepsR.rollupDataPoints) {
        const rec = ensureDay(extractDateStr(pt?.civilStartTime?.date));
        if (rec) rec.steps = Number(pt?.steps?.countSum || 0);
      }
      for (const pt of calR.rollupDataPoints) {
        const rec = ensureDay(extractDateStr(pt?.civilStartTime?.date));
        if (rec) rec.calories = Math.round(Number(pt?.totalCalories?.kcalSum || 0));
      }
      for (const pt of activeCalR.rollupDataPoints) {
        const rec = ensureDay(extractDateStr(pt?.civilStartTime?.date));
        if (rec) rec.activeCalories = Math.round(Number(pt?.activeEnergyBurned?.kcalSum || 0));
      }
      for (const pt of azmR.rollupDataPoints) {
        const rec = ensureDay(extractDateStr(pt?.civilStartTime?.date));
        const a = pt?.activeZoneMinutes || {};
        if (rec) rec.azm = Math.round(Number(a.sumInFatBurnHeartZone || 0) + Number(a.sumInCardioHeartZone || 0) + Number(a.sumInPeakHeartZone || 0));
      }
      for (const pt of amR.rollupDataPoints) {
        const rec = ensureDay(extractDateStr(pt?.civilStartTime?.date));
        if (rec && !rec.azm) {
          const list = pt?.activeMinutes?.activeMinutesRollupByActivityLevel || [];
          rec.azm = Math.round(list.filter(x => x.activityLevel === 'MODERATE' || x.activityLevel === 'VIGOROUS').reduce((acc, x) => acc + Number(x.activeMinutesSum || 0), 0));
        }
      }
      for (const pt of distR.rollupDataPoints) {
        const rec = ensureDay(extractDateStr(pt?.civilStartTime?.date));
        const distMeters = Number(pt?.distance?.millimetersSum || 0) / 1000 || Number(pt?.distance?.metersSum || 0);
        if (rec) rec.distanceKm = Math.round((distMeters / 1000) * 100) / 100;
      }
      for (const pt of flrR.rollupDataPoints) {
        const rec = ensureDay(extractDateStr(pt?.civilStartTime?.date));
        if (rec) rec.floors = Math.round(Number(pt?.floors?.countSum || 0));
      }
      for (const pt of hrZonesR.rollupDataPoints) {
        const rec = ensureDay(extractDateStr(pt?.civilStartTime?.date));
        if (!rec) continue;
        const zones = pt?.timeInHeartRateZone?.timeInHeartRateZones || [];
        for (const z of zones) {
          const k = normalizeZoneKey(z.heartRateZone || z.zone);
          rec.hrZoneMin[k] += Math.round(parseDurationSeconds(z.duration) / 60);
        }
      }
      for (const pt of hrZoneKcalR.rollupDataPoints) {
        const rec = ensureDay(extractDateStr(pt?.civilStartTime?.date));
        if (!rec) continue;
        const zones = pt?.caloriesInHeartRateZone?.caloriesInHeartRateZones || [];
        for (const z of zones) {
          const k = normalizeZoneKey(z.heartRateZone || z.zone);
          rec.hrZoneKcal[k] += Math.round(Number(z.kcal || 0));
        }
      }
      for (const pt of heartRateR.rollupDataPoints) {
        const rec = ensureDay(extractDateStr(pt?.civilStartTime?.date));
        const h = pt?.heartRate || pt || {};
        if (rec) {
          rec.hrAvg = Math.round(Number(h.beatsPerMinuteAvg || 0));
          rec.hrMin = Math.round(Number(h.beatsPerMinuteMin || 0));
          rec.hrMax = Math.round(Number(h.beatsPerMinuteMax || 0));
        }
      }
      for (const pt of sedentaryR.rollupDataPoints) {
        const rec = ensureDay(extractDateStr(pt?.civilStartTime?.date));
        const s = pt?.sedentaryPeriod || pt || {};
        if (rec) rec.sedentaryMin = Math.round(parseDurationSeconds(s.durationSum) / 60);
      }
      for (const pt of hydrationR.rollupDataPoints) {
        const rec = ensureDay(extractDateStr(pt?.civilStartTime?.date));
        const h = pt?.hydrationLog || pt || {};
        if (rec) rec.hydrationMl = Math.round(Number(h.amountConsumed?.millilitersSum || 0));
      }
      for (const pt of nutritionR.rollupDataPoints) {
        const rec = ensureDay(extractDateStr(pt?.civilStartTime?.date));
        if (rec) rec.nutrition = parseNutritionRollupPoint(pt);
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
        const summaryAwake = Number(s?.summary?.minutesAwake || 0);
        let stageAwake = 0;
        let stageAwakeCount = 0;
        rec.awakeMin += summaryAwake;
        const isMain = s?.metadata?.mainSleep !== false;
        if (isMain || !rec.latencyMin) {
          rec.latencyMin = Math.max(rec.latencyMin, Number(s?.summary?.minutesToFallAsleep || 0));
          rec.afterWakeMin = Math.max(rec.afterWakeMin, Number(s?.summary?.minutesAfterWakeUp || 0));
        }
        if ((!rec.bedtime || isMain) && startInfo.clock) {
          rec.bedtime = startInfo.clock;
          rec.wakeTime = endInfo.clock;
          rec.bedtimeHour = Math.round(startInfo.hourFloat * 100) / 100;
        }
        const sleepPeriod = Number(s?.summary?.minutesInSleepPeriod || s?.summary?.minutesInBed || 0);
        if (sleepPeriod > 0 && (isMain || !rec.sleepEfficiency || mins > rec.mainSleepMin)) {
          rec.sleepEfficiency = Math.min(100, Math.round((mins / sleepPeriod) * 100));
          rec.mainSleepMin = mins;
        }
        let parsedSummary = false;
        if (Array.isArray(s?.summary?.stagesSummary) && s.summary.stagesSummary.length) {
          for (const item of s.summary.stagesSummary) {
            const stType = String(item.type || item.stage || item.sleepStageType || '').toUpperCase();
            const stMin = Number(item.minutes || item.totalMinutes || item.durationMinutes || 0);
            const stCount = Number(item.count || 0);
            if (stMin > 0) {
              parsedSummary = true;
              if (stType === 'DEEP') rec.deepMin += stMin;
              else if (stType === 'REM') rec.remMin += stMin;
              else if (stType === 'LIGHT') rec.lightMin += stMin;
              else if (stType === 'AWAKE') { stageAwake += stMin; stageAwakeCount += stCount; }
            }
          }
        }
        if (summaryAwake === 0 && stageAwake > 0) rec.awakeMin += stageAwake;
        if (Array.isArray(s.shortAwakenings) && s.shortAwakenings.length > 0) rec.awakenings += s.shortAwakenings.length;
        else if (stageAwakeCount > 0) rec.awakenings += stageAwakeCount;
        if (!parsedSummary && Array.isArray(s.stages)) {
          for (const st of s.stages) {
            const stType = String(st.type || st.stage || st.sleepStageType || '').toUpperCase();
            const durMin = Math.round(((new Date(st.endTime) - new Date(st.startTime)) || 0) / 60000);
            if (stType === 'DEEP') rec.deepMin += durMin;
            else if (stType === 'REM') rec.remMin += durMin;
            else if (stType === 'LIGHT') rec.lightMin += durMin;
            else if (stType === 'AWAKE' && summaryAwake === 0) rec.awakeMin += durMin;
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
        if (rec) {
          rec.hrv = Math.round(sumNumericFields(obj, ['averageHeartRateVariabilityMilliseconds', 'rmssdMilliseconds', 'rmssd']));
          rec.deepHrv = Math.round(sumNumericFields(obj, ['deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds']));
        }
      }
      for (const pt of (spo2R.dataPoints || [])) {
        const obj = pt?.dailyOxygenSaturation;
        const rec = ensureDay(extractDateStr(obj?.date));
        const val = sumNumericFields(obj, ['averagePercentage', 'percentage', 'meanPercentage']);
        if (rec && val > 0) {
          rec.spo2 = Math.round(val * 10) / 10;
          if (obj?.lowerBoundPercentage) rec.spo2Lower = Math.round(Number(obj.lowerBoundPercentage) * 10) / 10;
          if (obj?.upperBoundPercentage) rec.spo2Upper = Math.round(Number(obj.upperBoundPercentage) * 10) / 10;
        }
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
        if (rec) {
          rec.vo2Max = Math.round(sumNumericFields(obj, ['vo2Max', 'cardioFitnessScore', 'millilitersPerKilogramPerMinute']));
          rec.cardioFitnessLevel = obj?.cardioFitnessLevel ? String(obj.cardioFitnessLevel).replace('CARDIO_FITNESS_LEVEL_', '') : '';
        }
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
          if (obj.relativeNightlyStddev30dCelsius !== undefined) {
            rec.tempStddev30d = Math.round(Number(obj.relativeNightlyStddev30dCelsius) * 100) / 100;
          }
        }
      }
      for (const pt of (weightR.dataPoints || [])) {
        const obj = pt?.weight;
        const dk = extractDateStr(obj?.sampleTime?.civilTime || obj?.sampleTime?.physicalTime);
        const rec = ensureDay(dk);
        if (rec && obj?.weightGrams) rec.weightKg = Math.round((Number(obj.weightGrams) / 1000) * 10) / 10;
      }
      for (const pt of (bodyFatR.dataPoints || [])) {
        const obj = pt?.bodyFat;
        const dk = extractDateStr(obj?.sampleTime?.civilTime || obj?.sampleTime?.physicalTime);
        const rec = ensureDay(dk);
        if (rec && obj?.bodyFatPercentage) rec.bodyFatPct = Math.round(Number(obj.bodyFatPercentage) * 10) / 10;
      }
      for (const pt of (mindR.dataPoints || [])) {
        const ms = pt?.mindfulnessSession || {};
        const iv = ms.sessionTime || ms.interval || {};
        const info = isoOffsetToLocalDateAndClock(iv.startTime, iv.startUtcOffset);
        const rec = ensureDay(info.dateKey);
        if (rec && iv.startTime && iv.endTime) {
          rec.mindfulnessMin += Math.max(1, Math.round((new Date(iv.endTime) - new Date(iv.startTime)) / 60000));
          rec.mindfulnessCount += 1;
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
        const ms = ex.metricsSummary || {};
        rec.exercises.push({
          type: ex.displayName || ex.exerciseType || 'Workout',
          durationMin: durMin,
          calories: Math.round(Number(ms.caloriesKcal || 0)),
          avgHr: Math.round(Number(ms.averageHeartRateBeatsPerMinute || 0)),
          distanceKm: ms.distanceMillimeters ? Math.round((Number(ms.distanceMillimeters) / 1000000) * 100) / 100 : 0,
          steps: Math.round(Number(ms.steps || 0)),
          elevationGainM: ms.elevationGainMillimeters ? Math.round(Number(ms.elevationGainMillimeters) / 1000) : 0,
          avgSpeedKmh: ms.averageSpeedMillimetersPerSecond ? Math.round((Number(ms.averageSpeedMillimetersPerSecond) * 0.0036) * 10) / 10 : 0,
          azm: Math.round(Number(ms.activeZoneMinutes || 0))
        });
      }

      // Compute Edwards TRIMP & personal ln(RMSSD)/RHR/Resp/Temp statistical baselines
      const allDays = Object.values(dayMap);
      for (const rec of allDays) {
        const load = computeEdwardsTrimp({ hrZoneMin: rec.hrZoneMin, azm: rec.azm, exercises: rec.exercises, rhr: rec.rhr || 62 });
        rec.trimp = load.trimp;
        rec.strain = load.strain;
      }
      const base = {
        lnHrv: computeStdStats(allDays.map(x => x.hrv > 0 ? Math.log(x.hrv) : 0), 0.10),
        rhr: computeStdStats(allDays.map(x => x.rhr), 2.0),
        resp: computeStdStats(allDays.map(x => x.respRate), 0.7),
        temp: computeStdStats(allDays.map(x => x.tempDelta !== null ? Math.abs(x.tempDelta) : 0), 0.25)
      };

      // Finalize sleepHours, sleepScore, ACWR, readiness, stressIndex per day
      const sortedDates = Object.keys(dayMap).sort();
      for (const dk of sortedDates) {
        const rec = dayMap[dk];
        rec.sleepHours = rec.sleepMin > 0 ? Math.round((rec.sleepMin / 60) * 10) / 10 : 0;
        rec.sleepScore = computeCalibratedSleepScore({
          totalSleepMin: rec.sleepMin,
          sleepEfficiency: rec.sleepEfficiency,
          deepMin: rec.deepMin,
          remMin: rec.remMin,
          lightMin: rec.lightMin,
          awakeMin: rec.awakeMin,
          latencyMin: rec.latencyMin
        });
        rec.workoutMinutes = rec.exercises.reduce((acc, e) => acc + (e.durationMin || 0), 0);
        // Rolling 7d Acute vs 28d Chronic TRIMP ratio (Gabbett 2016)
        const a7 = []; const c28 = [];
        for (let i = 1; i <= 28; i++) {
          const pd = dayMap[addDaysStr(dk, -i)];
          if (pd && pd.trimp > 0) {
            c28.push(pd.trimp);
            if (i <= 7) a7.push(pd.trimp);
          }
        }
        const acuteLoad = a7.length ? a7.reduce((a, b) => a + b, 0) / 7 : 0;
        const chronicLoad = c28.length >= 7 ? c28.reduce((a, b) => a + b, 0) / Math.min(28, c28.length) : 0;
        rec.acwr = chronicLoad > 10 ? Math.round((acuteLoad / chronicLoad) * 100) / 100 : 0;
        rec.readiness = computeCalibratedReadiness({
          sleepScore: rec.sleepScore,
          sleepHours: rec.sleepHours,
          hrv: rec.hrv,
          rhr: rec.rhr,
          spo2: rec.spo2,
          respRate: rec.respRate,
          tempDelta: rec.tempDelta,
          base,
          acwr: rec.acwr
        });
        rec.stressIndex = computeStressIndex({
          hrv: rec.hrv,
          rhr: rec.rhr,
          respRate: rec.respRate,
          tempDelta: rec.tempDelta,
          base
        });
        delete rec.sleepMin;
        delete rec.mainSleepMin;
      }

      const missingScopes = [];
      if (!coreOnly) {
        if (hydrationR.status === 403 || nutritionR.status === 403) missingScopes.push('Nutrition & Hydration');
        if (mindR.status === 403) missingScopes.push('Mindfulness');
      }

      res.json({
        startDate: startStr,
        endDate: endStr,
        mode: coreOnly ? 'core' : 'full',
        syncedDaysCount: Object.keys(dayMap).length,
        days: dayMap,
        needsReconsent: missingScopes.length > 0,
        missingScopes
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
      console.log(`2027 OS Cloud running on ${DEFAULT_BASE_URL} (storage: ${pgReady ? 'PostgreSQL' : 'local JSON'})`);
    });
  });
}

module.exports = handler;
