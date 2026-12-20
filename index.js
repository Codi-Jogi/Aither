import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.ACCUWEATHER_API_KEY || '';
const ACCU_BASE = 'https://dataservice.accuweather.com';

const TTL_LOCATION = Number(process.env.CACHE_TTL_LOCATION_SEC || 86400) * 1000;
const TTL_CURRENT = Number(process.env.CACHE_TTL_CURRENT_SEC || 600) * 1000;
const TTL_FORECAST = Number(process.env.CACHE_TTL_FORECAST_SEC || 1800) * 1000;

app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression());
app.use(cors({ origin: process.env.ALLOWED_ORIGIN || '*' }));
app.use(express.json());

// In-memory TTL cache to protect AccuWeather quota
const cache = new Map();
function getCached(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}
function setCached(key, value, ttlMs) {
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

async function accuFetch(endpointPath, ttlMs) {
  if (!API_KEY) {
    const err = new Error('ACCUWEATHER_API_KEY is not configured in environment variables.');
    err.status = 503;
    throw err;
  }
  const cached = getCached(endpointPath);
  if (cached) return cached;

  const url = ACCU_BASE + endpointPath;
  const res = await fetch(url, {
    headers: {
      Authorization: 'Bearer ' + API_KEY,
      Accept: 'application/json'
    }
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    const err = new Error('AccuWeather API error (' + res.status + '): ' + detail.slice(0, 180));
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  setCached(endpointPath, data, ttlMs);
  return data;
}

function mapAccuIconToScene(iconCode, isDayTime) {
  if (!isDayTime && [33, 34, 35, 36, 37, 38].includes(iconCode)) return { scene: 'night', icon: 'moon' };
  if ([1, 2, 5, 30].includes(iconCode)) return { scene: 'sunny', icon: 'sun' };
  if ([3, 4].includes(iconCode)) return { scene: 'partly_cloudy', icon: 'cloud-sun' };
  if ([6, 7, 8, 11, 31, 32].includes(iconCode)) return { scene: 'cloudy', icon: 'cloud' };
  if ([12, 13, 14, 18, 25, 26, 29, 39, 40].includes(iconCode)) return { scene: 'rainy', icon: 'cloud-rain' };
  if ([15, 16, 17, 41, 42].includes(iconCode)) return { scene: 'thunderstorm', icon: 'cloud-lightning' };
  if ([19, 20, 21, 22, 23, 24, 43, 44].includes(iconCode)) return { scene: 'snow', icon: 'cloud-snow' };
  return { scene: isDayTime ? 'sunny' : 'night', icon: isDayTime ? 'sun' : 'moon' };
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, provider: 'AccuWeather', configured: Boolean(API_KEY), cachedKeys: cache.size });
});

app.get('/api/weather/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.status(400).json({ error: 'Missing query parameter q' });
    const list = await accuFetch('/locations/v1/cities/search?q=' + encodeURIComponent(q), TTL_LOCATION);
    res.json(
      (list || []).slice(0, 6).map(item => ({
        locationKey: item.Key,
        name: item.LocalizedName,
        region: item.AdministrativeArea?.LocalizedName || '',
        country: item.Country?.LocalizedName || '',
        lat: item.GeoPosition?.Latitude,
        lon: item.GeoPosition?.Longitude,
        tz: item.TimeZone?.Name || 'UTC'
      }))
    );
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.get('/api/weather/bundle', async (req, res) => {
  try {
    const lat = Number(req.query.lat);
    const lon = Number(req.query.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      return res.status(400).json({ error: 'Valid lat and lon parameters are required' });
    }

    const geo = await accuFetch('/locations/v1/cities/geoposition/search?q=' + lat + ',' + lon, TTL_LOCATION);
    const key = geo.Key;

    const [curArr, hourlyArr, dailyObj] = await Promise.all([
      accuFetch('/currentconditions/v1/' + key + '?details=true', TTL_CURRENT),
      accuFetch('/forecasts/v1/hourly/12hour/' + key + '?details=true&metric=true', TTL_FORECAST),
      accuFetch('/forecasts/v1/daily/5day/' + key + '?details=true&metric=true', TTL_FORECAST)
    ]);

    const cur = curArr[0];
    const mapped = mapAccuIconToScene(cur.WeatherIcon, cur.IsDayTime);

    const hourly = (hourlyArr || []).map((h, i) => {
      const hm = mapAccuIconToScene(h.WeatherIcon, h.IsDaylight);
      const hr = new Date(h.DateTime).getHours();
      const label = i === 0 ? 'Now' : (hr % 12 || 12) + ' ' + (hr >= 12 ? 'PM' : 'AM');
      return {
        iso: h.DateTime.slice(0, 16),
        label,
        tempC: h.Temperature?.Value,
        rainProb: h.PrecipitationProbability ?? 0,
        precipMm: h.TotalLiquid?.Value ?? 0,
        icon: hm.icon,
        text: h.IconPhrase
      };
    });

    const daily = (dailyObj.DailyForecasts || []).map((d, i) => {
      const dm = mapAccuIconToScene(d.Day?.Icon, true);
      return {
        iso: d.Date.slice(0, 10),
        dayName: i === 0 ? 'Today' : new Date(d.Date).toLocaleDateString('en-US', { weekday: 'short' }),
        highC: d.Temperature?.Maximum?.Value,
        lowC: d.Temperature?.Minimum?.Value,
        rainProb: d.Day?.PrecipitationProbability ?? 0,
        precipMm: d.Day?.TotalLiquid?.Value ?? 0,
        icon: dm.icon,
        text: d.Day?.IconPhrase
      };
    });

    const firstDay = dailyObj.DailyForecasts?.[0];
    res.json({
      isDemo: false,
      provider: 'AccuWeather Official API',
      locationKey: key,
      timezone: geo.TimeZone?.Name || 'UTC',
      updatedAt: new Date().toISOString(),
      current: {
        localIso: cur.LocalObservationDateTime.slice(0, 16),
        tempC: cur.Temperature?.Metric?.Value,
        realFeelC: cur.RealFeelTemperature?.Metric?.Value ?? cur.Temperature?.Metric?.Value,
        condition: cur.WeatherText,
        scene: mapped.scene,
        icon: mapped.icon,
        isDay: Boolean(cur.IsDayTime),
        humidity: cur.RelativeHumidity,
        dewPointC: cur.DewPoint?.Metric?.Value ?? 12,
        windSpeedKmh: cur.Wind?.Speed?.Metric?.Value ?? 0,
        windGustKmh: cur.WindGust?.Speed?.Metric?.Value ?? 0,
        windDirDeg: cur.Wind?.Direction?.Degrees ?? 0,
        uvIndex: cur.UVIndexFloat ?? cur.UVIndex ?? 0,
        visibilityM: (cur.Visibility?.Metric?.Value ?? 10) * 1000,
        cloudCover: cur.CloudCover ?? 0,
        pressureHpa: cur.Pressure?.Metric?.Value ?? 1013,
        precipMm: cur.Precip1hr?.Metric?.Value ?? 0
      },
      astronomy: {
        sunriseIso: firstDay?.Sun?.Rise ? firstDay.Sun.Rise.slice(0, 16) : null,
        sunsetIso: firstDay?.Sun?.Set ? firstDay.Sun.Set.slice(0, 16) : null
      },
      hourly,
      daily,
      aqi: null,
      alerts: dailyObj.Headline?.Text ? [{ level: 'info', title: 'AccuWeather Headline', detail: dailyObj.Headline.Text }] : []
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Serve PWA assets explicitly from root so Vercel bundles & serves them cleanly
app.get('/manifest.json', (_req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json');
  res.sendFile(path.join(__dirname, 'manifest.json'));
});
app.get('/sw.js', (_req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'sw.js'));
});
app.get('/icon-192.png', (_req, res) => {
  res.sendFile(path.join(__dirname, 'icon-192.png'));
});
app.get('/icon-512.png', (_req, res) => {
  res.sendFile(path.join(__dirname, 'icon-512.png'));
});
app.get('/apple-touch-icon.png', (_req, res) => {
  res.sendFile(path.join(__dirname, 'apple-touch-icon.png'));
});

// Serve frontend
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log('CLIMIO server listening on http://localhost:' + PORT);
  });
}

export default app;
