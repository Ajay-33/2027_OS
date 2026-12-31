# Ajay's 2027 OS — Cloud-Hosted Edition (Google Sign-In + Google Health API v4)

Google retired the legacy Fitbit Web API (`dev.fitbit.com`) in late 2026 and moved all Fitbit devices to the **Google Health API v4**.
That means you now only need **one single Google Sign-In** (and only **2 keys**: `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`) to sync both your 2027 OS dashboard AND your Fitbit Air stats across your phone and laptop!

## Deploy Free in 3 Steps (Vercel + GitHub)
1. In [Google Cloud Console](https://console.cloud.google.com):
   - Enable **Google Health API** (APIs & Services → Library).
   - Create a Web OAuth Client under **Google Auth Platform → Clients** to get `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
   - Under **Audience → Test users**, add your Gmail (supports up to 100 users free with zero verification!).
2. Push this repo to GitHub, then go to [Vercel Dashboard](https://vercel.com/new) → **Import Project** → select your repo:
   - Attach a PostgreSQL database (Vercel Marketplace → **Neon** or **Supabase**) to populate `DATABASE_URL` (required on Vercel because serverless functions do not have persistent local disk).
   - Add environment variables: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `SESSION_SECRET` (any long random string), and optionally `BASE_URL` (your production Vercel URL, e.g. `https://your-app.vercel.app`).
3. Add your live Vercel callback URL (`https://your-app.vercel.app/auth/google/callback`) to your Google OAuth client's **Authorized redirect URIs**, redeploy if needed, and sign in on your phone and laptop!
