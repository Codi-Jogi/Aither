# CLIMIO — Personalised Weather Experience

CLIMIO is a modular, container-responsive weather PWA powered by the official **Google Maps Platform Weather API** (`https://weather.googleapis.com/v1/`).

## Google Weather API Setup

1. Open [Google Cloud Console](https://console.cloud.google.com/) and select or create a project with billing enabled.
2. Enable the **Weather API** (`weather.googleapis.com`).
3. Create an API key under **APIs & Services → Credentials** and restrict it to the **Weather API**.
4. Configure the environment variable server-side (never in frontend code):

```bash
GOOGLE_WEATHER_API_KEY=your_api_key_here
```

### Vercel Deployment

1. Import this repository into Vercel (the included `vercel.json` automatically routes `/api/*` and PWA assets through `index.js`).
2. In **Project Settings → Environment Variables**, add `GOOGLE_WEATHER_API_KEY` for Production, Preview, and Development.
3. Deploy and verify `GET /api/health` returns `"configured": true`.

### Local Development

```bash
cp .env.example .env
# Add your GOOGLE_WEATHER_API_KEY in .env
npm install
npm start
```

## Backend Endpoints

- `GET /api/health` — Provider & key configuration status
- `GET /api/weather/bundle?lat=..&lon=..` — Combined current, 24h hourly, 7-day daily, and minute-by-minute precipitation payload
- `GET /api/weather/current?lat=..&lon=..` — Official `/v1/currentConditions:lookup`
- `GET /api/weather/hourly?lat=..&lon=..` — Official `/v1/forecast/hours:lookup`
- `GET /api/weather/daily?lat=..&lon=..` — Official `/v1/forecast/days:lookup`
- `GET /api/weather/minutes?lat=..&lon=..` — Official `/v1/forecast/minutes:lookup`
- `GET /api/weather/search?q=..` — City name geocoding
