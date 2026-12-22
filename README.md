# Ajay's 2027 OS — Cloud-Hosted Cross-Device Edition

Access your 2027 Goal Mind Map, Daily Habit Streaks, Focus Timer, and Fitbit Air Live Stats from your **phone, laptop, or any browser** just by signing in with Google.

## What's Built In
- **Seamless Google Sign-In (OAuth 2.0)** with 30-day persistent sessions.
- **Cross-Device Cloud Sync (PostgreSQL):** Every habit check, goal edit, or journal line saves to Postgres and syncs across your phone & laptop automatically.
- **Fitbit Web API Auto-Sync + Automatic Token Refresh:** Link Fitbit once—expired 8-hour tokens refresh automatically in the background.
- **Installable Mobile App (PWA):** Open your live URL on Android Chrome or iOS Safari and tap **Add to Home Screen** for a full-screen native-feel app.
- **One-Click Render Blueprint (`render.yaml`):** Provisions both the Node.js server and free PostgreSQL database automatically.

## Deploy Free in 5 Minutes (Render + GitHub)
1. Upload this folder to a **private GitHub repo**.
2. Go to [dashboard.render.com](https://dashboard.render.com) → **New +** → **Blueprint** → select your repo.
3. Render reads `render.yaml`, creates your free PostgreSQL database, and asks for your 4 OAuth keys:
   - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
   - `FITBIT_CLIENT_ID`, `FITBIT_CLIENT_SECRET`
4. Copy your new live URL (e.g., `https://ajay-2027-os.onrender.com`) and add these redirect URIs:
   - **Google Auth Platform → Clients:** `https://ajay-2027-os.onrender.com/auth/google/callback` (and `https://ajay-2027-os.onrender.com` under JavaScript origins)
   - **Fitbit Developer Portal:** `https://ajay-2027-os.onrender.com/auth/fitbit/callback`
5. Open your URL on mobile or laptop, tap **Sign in with Google**, and connect Fitbit once!
