import type { VercelRequest, VercelResponse } from '@vercel/node';

const GBFS_ROOT = 'https://gbfs.citibikenyc.com/gbfs/gbfs.json';

// Fallback in case the root discovery file's shape changes.
const FALLBACK_STATION_INFO = 'https://gbfs.citibikenyc.com/gbfs/en/station_information.json';
const FALLBACK_STATION_STATUS = 'https://gbfs.citibikenyc.com/gbfs/en/station_status.json';

const WALK_METERS_PER_MINUTE = 80; // ~3mph average walking pace
const NEARBY_CANDIDATE_COUNT = 3;

// Tune these once real thresholds are decided.
const MIN_BIKES_TO_BE_GOOD = 2;
const MIN_DOCKS_TO_BE_GOOD = 2;

interface StationInfo {
  station_id: string;
  name: string;
  lat: number;
  lon: number;
}

interface StationStatus {
  station_id: string;
  num_bikes_available: number;
  num_ebikes_available?: number;
  num_docks_available: number;
  is_renting: number;
  is_returning: number;
}

interface Dock {
  name: string;
  distanceMeters: number;
  bikes: number;
  ebikes: number;
  docksAvailable: number;
  isGood: boolean;
  reason?: string;
}

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

async function getFeedUrls(): Promise<{ info: string; status: string }> {
  try {
    const res = await fetch(GBFS_ROOT);
    const json: any = await res.json();
    const feeds: Array<{ name: string; url: string }> =
      json?.data?.en?.feeds ?? json?.data?.feeds ?? [];
    const info = feeds.find((f) => f.name === 'station_information')?.url;
    const status = feeds.find((f) => f.name === 'station_status')?.url;
    if (info && status) return { info, status };
  } catch {
    // fall through to hardcoded feeds
  }
  return { info: FALLBACK_STATION_INFO, status: FALLBACK_STATION_STATUS };
}

function parseLocation(req: VercelRequest): { lat: number; lng: number } | null {
  const body: any = req.body ?? {};
  const query = req.query ?? {};

  const pick = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      if (body?.[k] !== undefined) return String(body[k]);
      if (query?.[k] !== undefined) return String(query[k]);
    }
    return undefined;
  };

  let latStr = pick('lat', 'latitude');
  let lngStr = pick('lng', 'lon', 'long', 'longitude');

  if ((!latStr || !lngStr) && (body?.location || query?.location)) {
    const loc = String(body?.location ?? query?.location);
    const parts = loc.split(',').map((p) => p.trim());
    if (parts.length === 2) {
      latStr = parts[0];
      lngStr = parts[1];
    }
  }

  if (!latStr || !lngStr) return null;

  const lat = parseFloat(latStr);
  const lng = parseFloat(lngStr);
  if (Number.isNaN(lat) || Number.isNaN(lng)) return null;

  return { lat, lng };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.status(405).send('Use POST.');
    return;
  }

  const location = parseLocation(req);
  if (!location) {
    res.status(400).send('Missing or invalid location. Send lat/lng (or latitude/longitude).');
    return;
  }

  try {
    const { info, status } = await getFeedUrls();
    const [infoRes, statusRes] = await Promise.all([fetch(info), fetch(status)]);
    const infoJson: any = await infoRes.json();
    const statusJson: any = await statusRes.json();

    const stations: StationInfo[] = infoJson.data.stations;
    const statuses: StationStatus[] = statusJson.data.stations;
    const statusById = new Map(statuses.map((s) => [s.station_id, s]));

    const docks: Dock[] = stations
      .map((station) => {
        const st = statusById.get(station.station_id);
        if (!st || !st.is_renting || !st.is_returning) return null;

        const bikes = st.num_bikes_available ?? 0;
        const ebikes = st.num_ebikes_available ?? 0;
        const docksAvailable = st.num_docks_available ?? 0;

        let isGood = true;
        let reason: string | undefined;
        if (bikes + ebikes < MIN_BIKES_TO_BE_GOOD) {
          isGood = false;
          reason = "it's almost empty";
        } else if (docksAvailable < MIN_DOCKS_TO_BE_GOOD) {
          isGood = false;
          reason = "it's almost full";
        }

        return {
          name: station.name,
          distanceMeters: haversineMeters(location.lat, location.lng, station.lat, station.lon),
          bikes,
          ebikes,
          docksAvailable,
          isGood,
          reason,
        } as Dock;
      })
      .filter((d): d is Dock => d !== null)
      .sort((a, b) => a.distanceMeters - b.distanceMeters)
      .slice(0, NEARBY_CANDIDATE_COUNT);

    if (docks.length === 0) {
      res.status(200).send('No nearby docks found.');
      return;
    }

    const minutesAway = (d: Dock) => Math.max(1, Math.round(d.distanceMeters / WALK_METERS_PER_MINUTE));

    const closestGood = docks.find((d) => d.isGood);
    const avoidList = docks.filter((d) => !d.isGood);

    const sentences: string[] = [];

    if (closestGood) {
      const mins = minutesAway(closestGood);
      sentences.push(
        `Closest good dock is ${closestGood.name}, ${mins} minute${mins === 1 ? '' : 's'} away, with ${closestGood.bikes} bikes and ${closestGood.ebikes} e-bikes.`
      );
    } else {
      sentences.push('No good docks nearby right now.');
    }

    for (const bad of avoidList) {
      sentences.push(`Avoid ${bad.name}, ${bad.reason}.`);
    }

    res.status(200).send(sentences.join(' '));
  } catch (err) {
    res.status(502).send('Could not reach bike share data right now.');
  }
}
