import { AppError } from './errors.ts';

export interface Place { name: string; lat: number; lng: number }

/** City centre (the default address) and a few localities, so ETAs differ by address without a geocoder. */
export const CITIES: Record<string, { lat: number; lng: number; localities: Place[] }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946, localities: [
    { name: 'Indiranagar', lat: 12.9719, lng: 77.6412 }, { name: 'Koramangala', lat: 12.9352, lng: 77.6245 },
    { name: 'HSR Layout', lat: 12.9116, lng: 77.6389 }, { name: 'Jayanagar', lat: 12.925, lng: 77.5938 },
    { name: 'Malleshwaram', lat: 13.0031, lng: 77.5643 }, { name: 'MG Road', lat: 12.9756, lng: 77.6066 }] },
  Chennai: { lat: 13.0827, lng: 80.2707, localities: [
    { name: 'T Nagar', lat: 13.0418, lng: 80.2341 }, { name: 'Adyar', lat: 13.0012, lng: 80.2565 },
    { name: 'Anna Nagar', lat: 13.085, lng: 80.2101 }, { name: 'Mylapore', lat: 13.0368, lng: 80.2676 },
    { name: 'Nungambakkam', lat: 13.0569, lng: 80.2425 }, { name: 'Perambur', lat: 13.1143, lng: 80.2329 }] },
  Delhi: { lat: 28.6139, lng: 77.209, localities: [
    { name: 'Connaught Place', lat: 28.6315, lng: 77.2167 }, { name: 'Hauz Khas', lat: 28.5494, lng: 77.2001 },
    { name: 'Karol Bagh', lat: 28.6514, lng: 77.1907 }, { name: 'Lajpat Nagar', lat: 28.5677, lng: 77.2433 },
    { name: 'Civil Lines', lat: 28.6814, lng: 77.2226 }] },
  Hyderabad: { lat: 17.385, lng: 78.4867, localities: [
    { name: 'Banjara Hills', lat: 17.4138, lng: 78.4398 }, { name: 'Himayatnagar', lat: 17.4, lng: 78.487 },
    { name: 'Begumpet', lat: 17.4447, lng: 78.4664 }, { name: 'Charminar', lat: 17.3616, lng: 78.4747 },
    { name: 'Secunderabad', lat: 17.4399, lng: 78.4983 }] },
  Mumbai: { lat: 19.076, lng: 72.8777, localities: [
    { name: 'Bandra West', lat: 19.0596, lng: 72.8295 }, { name: 'Andheri East', lat: 19.1136, lng: 72.8697 },
    { name: 'Powai', lat: 19.1176, lng: 72.906 }, { name: 'Dadar', lat: 19.0178, lng: 72.8478 },
    { name: 'BKC', lat: 19.0662, lng: 72.8693 }] },
  Pune: { lat: 18.5204, lng: 73.8567, localities: [
    { name: 'Koregaon Park', lat: 18.5362, lng: 73.894 }, { name: 'Kothrud', lat: 18.5074, lng: 73.8077 },
    { name: 'Viman Nagar', lat: 18.5679, lng: 73.9143 }, { name: 'Shivajinagar', lat: 18.5308, lng: 73.8475 },
    { name: 'Hadapsar', lat: 18.5089, lng: 73.926 }] },
};

const CITY_ALIASES: Record<string, string> = {
  bangalore: 'Bengaluru', blr: 'Bengaluru', bombay: 'Mumbai', 'new delhi': 'Delhi', madras: 'Chennai', hyd: 'Hyderabad',
};

export function parseCity(raw: unknown): string {
  const key = String(raw ?? '').trim().toLowerCase();
  const hit = Object.keys(CITIES).find((c) => c.toLowerCase() === key) ?? CITY_ALIASES[key];
  if (!hit) {
    throw new AppError('UNKNOWN_CITY', `Twiggy delivers in ${Object.keys(CITIES).join(', ')}.`, 400);
  }
  return hit;
}

export function resolveAddress(city: string, locality?: string | null) {
  const c = CITIES[city]!;
  const place = c.localities.find((l) => l.name.toLowerCase() === locality?.trim().toLowerCase());
  return { lat: place?.lat ?? c.lat, lng: place?.lng ?? c.lng, area: place?.name ?? 'City centre' };
}

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2
    + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

const ROAD_FACTOR = 1.3; // city roads are about 30% longer than the straight line
const SPEED_KMH = 25; // average two-wheeler speed in city traffic

export const travelMinutes = (km: number) => Math.ceil(((km * ROAD_FACTOR) / SPEED_KMH) * 60);
/** Delivery ETA = prep time + distance-based travel. A cart uses its slowest dish, since dishes cook in parallel. */
export const etaMinutes = (prep: number, km: number) => prep + travelMinutes(km);

/** `HH:MM-HH:MM` in IST; handles ranges that cross midnight (18:00-02:00). */
export function withinHours(hours: string, now = new Date()): boolean {
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(hours);
  if (!m) return true;
  const from = Number(m[1]) * 60 + Number(m[2]);
  const to = Number(m[3]) * 60 + Number(m[4]);
  const t = istMinutes(now);
  return from <= to ? t >= from && t < to : t >= from || t < to;
}

export function istMinutes(now = new Date()): number {
  const ist = new Date(now.getTime() + 330 * 60_000);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}
