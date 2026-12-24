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
const GOOGLE_API_KEY = (process.env.GOOGLE_WEATHER_API_KEY || process.env.GOOGLE_MAPS_API_KEY || '').trim();
const GOOGLE_WEATHER_BASE = 'https://weather.googleapis.com/v1';

const TTL_CURRENT = Number(process.env.CACHE_TTL_CURRENT_SEC || 300) * 1000;     // 5 min
const TTL_FORECAST = Number(process.env.CACHE_TTL_FORECAST_SEC || 900) * 1000;   // 15 min
const TTL_MINUTES = Number(process.env.CACHE_TTL_MINUTES_SEC || 180) * 1000;     // 3 min
const TTL_LOCATION = Number(process.env.CACHE_TTL_LOCATION_SEC || 86400) * 1000; // 24 hr
const MAX_CACHE_ENTRIES = 500;

app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression());
app.use(cors({ origin: process.env.ALLOWED_ORIGIN || '*' }));
app.use(express.json());

// Bounded in-memory TTL cache + in-flight request deduplication
const cache = new Map();
const inFlight = new Map();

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
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function parseCoordinates(req) {
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return null;
  }
  return {
    lat,
    lon,
    latKey: lat.toFixed(3),
    lonKey: lon.toFixed(3)
  };
}

function requireApiKey() {
  if (!GOOGLE_API_KEY) {
    const err = new Error('GOOGLE_WEATHER_API_KEY is not configured in server environment variables.');
    err.status = 503;
    err.code = 'API_KEY_MISSING';
    throw err;
  }
}

async function googleWeatherFetch(endpointPath, paramsObj, ttlMs, { allowNotFound = false } = {}) {
  requireApiKey();

  const cacheParams = new URLSearchParams(paramsObj);
  cacheParams.sort();
  const cacheKey = `${endpointPath}?${cacheParams.toString()}`;

  const cached = getCached(cacheKey);
  if (cached !== null) return cached;

  if (inFlight.has(cacheKey)) {
    return inFlight.get(cacheKey);
  }

  const reqPromise = (async () => {
    const reqParams = new URLSearchParams(paramsObj);
    reqParams.set('key', GOOGLE_API_KEY);
    const url = `${GOOGLE_WEATHER_BASE}${endpointPath}?${reqParams.toString()}`;

    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(12000)
    });

    if (allowNotFound && res.status === 404) {
      setCached(cacheKey, null, ttlMs);
      return null;
    }

    if (!res.ok) {
      let apiMsg = '';
      try {
        const errJson = await res.json();
        apiMsg = errJson?.error?.message || '';
      } catch {
        apiMsg = await res.text().catch(() => '');
      }
      // Never leak API key in logs or client responses
      const safeMsg = String(apiMsg).replace(/key=[^&\s"']+/gi, 'key=[REDACTED]').slice(0, 200);
      const status = res.status;
      const err = new Error(
        status === 429
          ? 'Google Weather API rate limit exceeded. Please retry shortly.'
          : status === 403
            ? `Google Weather API access denied (check Weather API enablement & billing). ${safeMsg}`.trim()
            : `Google Weather API error (${status}): ${safeMsg || res.statusText}`
      );
      err.status = status;
      err.code = status === 429 ? 'RATE_LIMITED' : status === 403 ? 'API_FORBIDDEN' : 'UPSTREAM_ERROR';
      throw err;
    }

    const data = await res.json();
    setCached(cacheKey, data, ttlMs);
    return data;
  })().finally(() => {
    inFlight.delete(cacheKey);
  });

  inFlight.set(cacheKey, reqPromise);
  return reqPromise;
}

/* -------------------- Official Google WeatherCondition Mapping -------------------- */
export function mapGoogleConditionToScene(type, isDaytime = true, descText = '') {
  const t = String(type || '').toUpperCase();
  const d = String(descText || '').toLowerCase();

  if (t.includes('THUNDER') || d.includes('thunder')) {
    return { scene: 'thunderstorm', icon: 'cloud-lightning' };
  }
  if (
    t.includes('SNOW') ||
    t.includes('HAIL') ||
    t.includes('ICE') ||
    t.includes('SLEET') ||
    t.includes('FLURR') ||
    d.includes('snow') ||
    d.includes('sleet') ||
    d.includes('hail')
  ) {
    return { scene: 'snow', icon: 'cloud-snow' };
  }
  if (t.includes('HEAVY_RAIN') || t === 'MODERATE_TO_HEAVY_RAIN' || t === 'RAIN_PERIODICALLY_HEAVY' || t === 'HEAVY_RAIN_SHOWERS') {
    return { scene: 'heavy_rain', icon: 'cloud-rain' };
  }
  if (t.includes('RAIN') || t.includes('SHOWER') || t.includes('DRIZZLE') || d.includes('rain') || d.includes('drizzle') || d.includes('shower')) {
    return { scene: 'rainy', icon: 'cloud-rain' };
  }
  if (d.includes('fog') || d.includes('mist')) {
    return { scene: 'fog', icon: 'cloud-fog' };
  }
  if (d.includes('haze') || d.includes('smoke') || d.includes('dust')) {
    return { scene: 'haze', icon: 'cloud-fog' };
  }
  if (t === 'WINDY' || d.includes('windy')) {
    return { scene: 'windy', icon: 'wind' };
  }
  if (t === 'CLOUDY' || t === 'MOSTLY_CLOUDY' || t.startsWith('CLOUDY_')) {
    return { scene: 'cloudy', icon: 'cloud' };
  }
  if (t === 'PARTLY_CLOUDY' || t === 'MOSTLY_CLEAR') {
    return { scene: 'partly_cloudy', icon: isDaytime ? 'cloud-sun' : 'cloud-moon' };
  }
  if (t === 'CLEAR' || t.startsWith('CLEAR_')) {
    return { scene: isDaytime ? 'sunny' : 'night', icon: isDaytime ? 'sun' : 'moon' };
  }
  return { scene: isDaytime ? 'sunny' : 'night', icon: isDaytime ? 'sun' : 'moon' };
}

/* -------------------- Timezone Formatting Helpers -------------------- */
function toLocalIso(utcIso, timeZoneId) {
  if (!utcIso) return null;
  const date = new Date(utcIso);
  if (Number.isNaN(date.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZoneId || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(date);
    const get = k => parts.find(p => p.type === k)?.value || '00';
    const hr = get('hour') === '24' ? '00' : get('hour');
    return `${get('year')}-${get('month')}-${get('day')}T${hr}:${get('minute')}`;
  } catch {
    return date.toISOString().slice(0, 16);
  }
}

function formatDisplayDateTime(dt) {
  if (!dt || !dt.year) return null;
  const y = String(dt.year).padStart(4, '0');
  const m = String(dt.month || 1).padStart(2, '0');
  const d = String(dt.day || 1).padStart(2, '0');
  const h = String(dt.hours ?? 0).padStart(2, '0');
  const min = String(dt.minutes ?? 0).padStart(2, '0');
  return `${y}-${m}-${d}T${h}:${min}`;
}

function formatDisplayDate(d) {
  if (!d || !d.year) return null;
  const y = String(d.year).padStart(4, '0');
  const m = String(d.month || 1).padStart(2, '0');
  const day = String(d.day || 1).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatHourLabelFromHour(hr) {
  const h = Number(hr) || 0;
  const ampm = h >= 12 ? 'PM' : 'AM';
  return `${h % 12 || 12} ${ampm}`;
}

function toMetricKmH(speedObj) {
  if (!speedObj || typeof speedObj.value !== 'number') return null;
  if (speedObj.unit === 'MILES_PER_HOUR') return speedObj.value * 1.60934;
  return speedObj.value;
}

function toMeters(visObj) {
  if (!visObj || typeof visObj.distance !== 'number') return null;
  if (visObj.unit === 'MILES') return visObj.distance * 1609.34;
  return visObj.distance * 1000;
}

function toMillimeters(qpfObj) {
  if (!qpfObj || typeof qpfObj.quantity !== 'number') return null;
  if (qpfObj.unit === 'INCHES') return qpfObj.quantity * 25.4;
  if (qpfObj.unit === 'CENTIMETERS') return qpfObj.quantity * 10;
  return qpfObj.quantity;
}

/* -------------------- Normalization Helpers -------------------- */
export function normalizeCurrentConditions(cur) {
  const tz = cur?.timeZone?.id || 'UTC';
  const isDay = Boolean(cur?.isDaytime);
  const condText = cur?.weatherCondition?.description?.text || 'Fair';
  const condType = cur?.weatherCondition?.type || 'TYPE_UNSPECIFIED';
  const mapped = mapGoogleConditionToScene(condType, isDay, condText);

  return {
    timezone: tz,
    localIso: toLocalIso(cur?.currentTime, tz) || new Date().toISOString().slice(0, 16),
    tempC: cur?.temperature?.degrees ?? null,
    realFeelC: cur?.feelsLikeTemperature?.degrees ?? cur?.temperature?.degrees ?? null,
    dewPointC: cur?.dewPoint?.degrees ?? null,
    condition: condText,
    conditionType: condType,
    iconBaseUri: cur?.weatherCondition?.iconBaseUri || null,
    scene: mapped.scene,
    icon: mapped.icon,
    isDay,
    humidity: cur?.relativeHumidity ?? null,
    windSpeedKmh: toMetricKmH(cur?.wind?.speed),
    windGustKmh: toMetricKmH(cur?.wind?.gust),
    windDirDeg: cur?.wind?.direction?.degrees ?? null,
    windCardinal: cur?.wind?.direction?.cardinal || null,
    uvIndex: cur?.uvIndex ?? null,
    visibilityM: toMeters(cur?.visibility),
    cloudCover: typeof cur?.cloudCover === 'number' ? cur.cloudCover : null,
    pressureHpa: typeof cur?.airPressure?.meanSeaLevelMillibars === 'number' ? cur.airPressure.meanSeaLevelMillibars : null,
    precipProb: cur?.precipitation?.probability?.percent ?? null,
    precipType: cur?.precipitation?.probability?.type || null,
    precipMm: toMillimeters(cur?.precipitation?.qpf),
    snowMm: toMillimeters(cur?.precipitation?.snowQpf),
    thunderstormProb: typeof cur?.thunderstormProbability === 'number' ? cur.thunderstormProbability : null
  };
}

export function normalizeHourlyForecast(hourlyObj) {
  const tz = hourlyObj?.timeZone?.id || 'UTC';
  return (hourlyObj?.forecastHours || []).map((h, i) => {
    const condText = h?.weatherCondition?.description?.text || 'Fair';
    const condType = h?.weatherCondition?.type || 'TYPE_UNSPECIFIED';
    const isDay = Boolean(h?.isDaytime);
    const mapped = mapGoogleConditionToScene(condType, isDay, condText);
    const iso = formatDisplayDateTime(h?.displayDateTime) || toLocalIso(h?.interval?.startTime, tz) || '';
    const hr = h?.displayDateTime?.hours ?? (iso ? Number(iso.slice(11, 13)) : i);

    return {
      iso,
      label: i === 0 ? 'Now' : formatHourLabelFromHour(hr),
      tempC: h?.temperature?.degrees ?? null,
      feelsLikeC: h?.feelsLikeTemperature?.degrees ?? null,
      rainProb: h?.precipitation?.probability?.percent ?? 0,
      precipMm: toMillimeters(h?.precipitation?.qpf) ?? 0,
      snowMm: toMillimeters(h?.precipitation?.snowQpf) ?? 0,
      uvIndex: h?.uvIndex ?? null,
      humidity: h?.relativeHumidity ?? null,
      cloudCover: typeof h?.cloudCover === 'number' ? h.cloudCover : null,
      isDay,
      icon: mapped.icon,
      iconBaseUri: h?.weatherCondition?.iconBaseUri || null,
      text: condText
    };
  });
}

export function normalizeDailyForecast(dailyObj) {
  const tz = dailyObj?.timeZone?.id || 'UTC';
  const days = (dailyObj?.forecastDays || []).map((d, i) => {
    // Google omits daytimeForecast in Japan & South Korea and provides fullDayForecast instead
    const part = d?.daytimeForecast || d?.fullDayForecast || d?.nighttimeForecast || {};
    const condText = part?.weatherCondition?.description?.text || 'Fair';
    const condType = part?.weatherCondition?.type || 'TYPE_UNSPECIFIED';
    const mapped = mapGoogleConditionToScene(condType, true, condText);
    const iso = formatDisplayDate(d?.displayDate) || (toLocalIso(d?.interval?.startTime, tz) || '').slice(0, 10);
    const dayObj = iso ? new Date(iso + 'T12:00:00Z') : new Date();

    return {
      iso,
      dayName: i === 0 ? 'Today' : dayObj.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
      highC: d?.maxTemperature?.degrees ?? null,
      lowC: d?.minTemperature?.degrees ?? null,
      rainProb: part?.precipitation?.probability?.percent ?? 0,
      precipMm: toMillimeters(part?.precipitation?.qpf) ?? 0,
      snowMm: toMillimeters(part?.precipitation?.snowQpf) ?? 0,
      uvMax: part?.uvIndex ?? null,
      icon: mapped.icon,
      iconBaseUri: part?.weatherCondition?.iconBaseUri || null,
      text: condText,
      sunriseIso: toLocalIso(d?.sunEvents?.sunriseTime, tz),
      sunsetIso: toLocalIso(d?.sunEvents?.sunsetTime, tz)
    };
  });

  const first = days[0];
  return {
    timezone: tz,
    astronomy: {
      sunriseIso: first?.sunriseIso || null,
      sunsetIso: first?.sunsetIso || null
    },
    daily: days
  };
}

export function normalizeMinutelyForecast(minObj) {
  if (!minObj || !Array.isArray(minObj.segments) || minObj.segments.length === 0) {
    return null;
  }
  const tz = minObj?.timeZone?.id || 'UTC';
  const segments = minObj.segments.map(seg => ({
    startIso: toLocalIso(seg?.timeFrame?.startTime, tz),
    endIso: toLocalIso(seg?.timeFrame?.endTime, tz),
    type: seg?.type || 'PRECIPITATION_TYPE_UNSPECIFIED',
    probability: seg?.probability ?? 0,
    precipMm: toMillimeters(seg?.qpf) ?? 0,
    snowMm: toMillimeters(seg?.snowfallAmount) ?? 0,
    intensity: seg?.intensity || 'PRECIPITATION_INTENSITY_UNSPECIFIED'
  }));

  const wetSeg = segments.find(s => (s.probability ?? 0) >= 30 || (s.precipMm ?? 0) > 0 || (s.snowMm ?? 0) > 0);
  let summary = 'No precipitation expected in the next hour';
  if (wetSeg) {
    const kind = String(wetSeg.type || 'precipitation').toLowerCase().replace(/_/g, ' ');
    const inten = String(wetSeg.intensity || '').toLowerCase().replace(/_/g, ' ');
    summary = `${inten && !inten.includes('unspecified') ? inten + ' ' : ''}${kind} (${wetSeg.probability}% chance)`.trim();
    summary = summary.charAt(0).toUpperCase() + summary.slice(1);
  }

  return { summary, segments };
}

function deriveAdvisories(current, hourly0, minutely) {
  const alerts = [];
  if (typeof current.uvIndex === 'number' && current.uvIndex >= 8) {
    alerts.push({
      level: 'high',
      title: `Very High UV (${current.uvIndex})`,
      detail: 'Direct sun exposure can cause rapid skin damage. Wear SPF 30+ and seek shade.'
    });
  }
  if (typeof current.windSpeedKmh === 'number' && (current.windSpeedKmh >= 42 || (current.windGustKmh ?? 0) >= 60)) {
    alerts.push({
      level: 'warn',
      title: 'High Wind Advisory',
      detail: `Sustained winds around ${Math.round(current.windSpeedKmh)} km/h${current.windGustKmh ? ` with gusts up to ${Math.round(current.windGustKmh)} km/h` : ''}.`
    });
  }
  if (current.scene === 'thunderstorm' || (current.thunderstormProb ?? 0) >= 60) {
    alerts.push({
      level: 'high',
      title: 'Thunderstorm Risk',
      detail: 'Active convective storm potential detected. Seek indoor shelter if lightning approaches.'
    });
  }
  if (typeof current.tempC === 'number' && current.tempC >= 38) {
    alerts.push({
      level: 'high',
      title: 'Extreme Heat Warning',
      detail: 'Stay hydrated and avoid strenuous outdoor activity during peak afternoon heat.'
    });
  } else if (typeof current.tempC === 'number' && current.tempC <= 0) {
    alerts.push({
      level: 'warn',
      title: 'Freezing Conditions',
      detail: 'Sub-zero temperatures present; watch for icy surfaces outdoors.'
    });
  }
  if (minutely && minutely.segments?.some(s => (s.probability ?? 0) >= 50)) {
    alerts.push({
      level: 'info',
      title: 'Minute Precipitation Nowcast',
      detail: minutely.summary
    });
  } else if ((hourly0?.rainProb ?? 0) >= 75) {
    alerts.push({
      level: 'info',
      title: 'High Precipitation Probability',
      detail: 'Likely rainfall over the next hour; carry an umbrella.'
    });
  }
  return alerts;
}

/* -------------------- API Routes -------------------- */
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    provider: 'Google Maps Platform Weather API',
    baseUrl: GOOGLE_WEATHER_BASE,
    configured: Boolean(GOOGLE_API_KEY),
    endpoints: [
      '/api/weather/current',
      '/api/weather/hourly',
      '/api/weather/daily',
      '/api/weather/minutes',
      '/api/weather/bundle',
      '/api/weather/search'
    ],
    cachedKeys: cache.size
  });
});

// Location search (geocoding by city name to lat/lon)
app.get('/api/weather/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q || q.length < 2) {
      return res.status(400).json({ error: 'Query parameter q must be at least 2 characters.' });
    }
    const cacheKey = `geo:${q.toLowerCase()}`;
    const cached = getCached(cacheKey);
    if (cached) return res.json(cached);

    const geoRes = await fetch(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=6&language=en&format=json`,
      { signal: AbortSignal.timeout(8000) }
    );
    if (!geoRes.ok) {
      return res.status(geoRes.status).json({ error: 'Location geocoding service failed.' });
    }
    const geoJson = await geoRes.json();
    const mapped = (geoJson.results || []).slice(0, 6).map(item => ({
      name: item.name,
      region: item.admin1 || '',
      country: item.country || '',
      lat: item.latitude,
      lon: item.longitude,
      tz: item.timezone || 'UTC'
    }));
    setCached(cacheKey, mapped, TTL_LOCATION);
    res.json(mapped);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// 1. Current weather: /v1/currentConditions:lookup
app.get('/api/weather/current', async (req, res) => {
  try {
    const coords = parseCoordinates(req);
    if (!coords) return res.status(400).json({ error: 'Valid lat (-90..90) and lon (-180..180) parameters are required.' });

    const cur = await googleWeatherFetch('/currentConditions:lookup', {
      'location.latitude': coords.latKey,
      'location.longitude': coords.lonKey,
      unitsSystem: 'METRIC',
      languageCode: 'en'
    }, TTL_CURRENT);

    res.json({
      provider: 'Google Weather API',
      updatedAt: new Date().toISOString(),
      current: normalizeCurrentConditions(cur)
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.code || 'INTERNAL_ERROR' });
  }
});

// 2. Hourly forecast: /v1/forecast/hours:lookup
app.get('/api/weather/hourly', async (req, res) => {
  try {
    const coords = parseCoordinates(req);
    if (!coords) return res.status(400).json({ error: 'Valid lat (-90..90) and lon (-180..180) parameters are required.' });
    const hours = Math.min(240, Math.max(1, Number(req.query.hours) || 24));

    const hourlyObj = await googleWeatherFetch('/forecast/hours:lookup', {
      'location.latitude': coords.latKey,
      'location.longitude': coords.lonKey,
      hours: String(hours),
      pageSize: String(Math.min(24, hours)),
      unitsSystem: 'METRIC',
      languageCode: 'en'
    }, TTL_FORECAST);

    res.json({
      provider: 'Google Weather API',
      timezone: hourlyObj?.timeZone?.id || 'UTC',
      updatedAt: new Date().toISOString(),
      hourly: normalizeHourlyForecast(hourlyObj)
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.code || 'INTERNAL_ERROR' });
  }
});

// 3. Daily forecast: /v1/forecast/days:lookup
app.get('/api/weather/daily', async (req, res) => {
  try {
    const coords = parseCoordinates(req);
    if (!coords) return res.status(400).json({ error: 'Valid lat (-90..90) and lon (-180..180) parameters are required.' });
    const days = Math.min(10, Math.max(1, Number(req.query.days) || 7));

    const dailyObj = await googleWeatherFetch('/forecast/days:lookup', {
      'location.latitude': coords.latKey,
      'location.longitude': coords.lonKey,
      days: String(days),
      pageSize: String(days),
      unitsSystem: 'METRIC',
      languageCode: 'en'
    }, TTL_FORECAST);

    const normalized = normalizeDailyForecast(dailyObj);
    res.json({
      provider: 'Google Weather API',
      updatedAt: new Date().toISOString(),
      ...normalized
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.code || 'INTERNAL_ERROR' });
  }
});

// 4. Minute-by-minute precipitation: /v1/forecast/minutes:lookup
app.get('/api/weather/minutes', async (req, res) => {
  try {
    const coords = parseCoordinates(req);
    if (!coords) return res.status(400).json({ error: 'Valid lat (-90..90) and lon (-180..180) parameters are required.' });

    const minObj = await googleWeatherFetch('/forecast/minutes:lookup', {
      'location.latitude': coords.latKey,
      'location.longitude': coords.lonKey,
      unitsSystem: 'METRIC'
    }, TTL_MINUTES, { allowNotFound: true });

    res.json({
      provider: 'Google Weather API',
      updatedAt: new Date().toISOString(),
      minutely: normalizeMinutelyForecast(minObj)
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.code || 'INTERNAL_ERROR' });
  }
});

// 5. Combined dashboard bundle (fetches all 4 Google Weather API endpoints in parallel)
app.get('/api/weather/bundle', async (req, res) => {
  try {
    const coords = parseCoordinates(req);
    if (!coords) return res.status(400).json({ error: 'Valid lat (-90..90) and lon (-180..180) parameters are required.' });

    const baseParams = {
      'location.latitude': coords.latKey,
      'location.longitude': coords.lonKey,
      unitsSystem: 'METRIC',
      languageCode: 'en'
    };

    const [curRaw, hourlyRaw, dailyRaw, minRaw] = await Promise.all([
      googleWeatherFetch('/currentConditions:lookup', baseParams, TTL_CURRENT),
      googleWeatherFetch('/forecast/hours:lookup', { ...baseParams, hours: '24', pageSize: '24' }, TTL_FORECAST),
      googleWeatherFetch('/forecast/days:lookup', { ...baseParams, days: '7', pageSize: '7' }, TTL_FORECAST),
      googleWeatherFetch('/forecast/minutes:lookup', {
        'location.latitude': coords.latKey,
        'location.longitude': coords.lonKey,
        unitsSystem: 'METRIC'
      }, TTL_MINUTES, { allowNotFound: true }).catch(() => null)
    ]);

    const current = normalizeCurrentConditions(curRaw);
    const hourly = normalizeHourlyForecast(hourlyRaw);
    const { daily, astronomy, timezone: dailyTz } = normalizeDailyForecast(dailyRaw);
    const minutely = normalizeMinutelyForecast(minRaw);
    const alerts = deriveAdvisories(current, hourly[0], minutely);

    res.setHeader('Cache-Control', 'public, max-age=180, stale-while-revalidate=300');
    res.json({
      isDemo: false,
      provider: 'Google Weather API',
      timezone: current.timezone || dailyTz || 'UTC',
      updatedAt: new Date().toISOString(),
      current,
      astronomy,
      hourly,
      daily,
      minutely,
      aqi: null, // Google Weather API does not return AQI; handled gracefully in UI
      alerts
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.code || 'INTERNAL_ERROR' });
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

if (!process.env.VERCEL && process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log('CLIMIO server listening on http://localhost:' + PORT);
  });
}

export default app;
