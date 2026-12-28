import type { VercelRequest, VercelResponse } from '@vercel/node';

const GBFS_ROOT = 'https://gbfs.citibikenyc.com/gbfs/gbfs.json';

// Fallback in case the root discovery file's shape changes.
const FALLBACK_STATION_INFO = 'https://gbfs.citibikenyc.com/gbfs/en/station_information.json';
const FALLBACK_STATION_STATUS = 'https://gbfs.citibikenyc.com/gbfs/en/station_status.json';

const NEARBY_STATION_COUNT = 3;
const OPTION_WORDS = ['one', 'two', 'three'];

interface StationInfo {
  station_id: string;
  name: string;
  lat: number;
  lon: number;
}

interface StationStatus {
  station_id: string;
  num_docks_available: number;
  num_bikes_available: number;
  num_ebikes_available?: number;
  is_returning: number;
}

interface Station {
  name: string;
  latitude: number;
  longitude: number;
  distanceMeters: number;
  docksAvailable: number;
  acceptingReturns: boolean;
  bikesAvailable: number;
  ebikesAvailable: number;
}

export interface StationOption {
  name: string;
  latitude: number;
  longitude: number;
  availableDocks: number;
  navigationUrl: string;
}

export interface DockStatusResponse {
  summary: string;
  // Keyed "1", "2", "3" to match the options spoken in `summary`.
  stations: Record<string, StationOption>;
}

function cyclingUrl(latitude: number, longitude: number): string {
  return `https://maps.apple.com/?daddr=${latitude},${longitude}&dirflg=c`;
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

function parseType(req: VercelRequest): 'dock' | 'bike' {
  const body: any = req.body ?? {};
  const query = req.query ?? {};
  const raw = String(body?.type ?? query?.type ?? 'dock').toLowerCase();
  return raw === 'bike' ? 'bike' : 'dock';
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Use POST.' });
    return;
  }

  const location = parseLocation(req);
  if (!location) {
    res.status(400).json({ error: 'Missing or invalid location. Send lat/lng (or latitude/longitude).' });
    return;
  }

  const type = parseType(req);

  try {
    const { info, status } = await getFeedUrls();
    const [infoRes, statusRes] = await Promise.all([fetch(info), fetch(status)]);
    const infoJson: any = await infoRes.json();
    const statusJson: any = await statusRes.json();

    const stationInfos: StationInfo[] = infoJson.data.stations;
    const statuses: StationStatus[] = statusJson.data.stations;
    const statusById = new Map(statuses.map((s) => [s.station_id, s]));

    const stations: Station[] = stationInfos
      .map((station) => {
        const st = statusById.get(station.station_id);
        if (!st) return null;

        const ebikesAvailable = st.num_ebikes_available ?? 0;

        return {
          name: station.name,
          latitude: station.lat,
          longitude: station.lon,
          distanceMeters: haversineMeters(location.lat, location.lng, station.lat, station.lon),
          docksAvailable: st.num_docks_available ?? 0,
          acceptingReturns: !!st.is_returning,
          bikesAvailable: Math.max(0, (st.num_bikes_available ?? 0) - ebikesAvailable),
          ebikesAvailable,
        } as Station;
      })
      .filter((s): s is Station => s !== null)
      .sort((a, b) => a.distanceMeters - b.distanceMeters)
      .slice(0, NEARBY_STATION_COUNT);

    if (stations.length === 0) {
      const empty: DockStatusResponse = { summary: 'No nearby stations found.', stations: {} };
      res.status(200).json(empty);
      return;
    }

    const describeDock = (s: Station) => {
      const status = s.acceptingReturns ? `${s.docksAvailable} open` : 'not accepting returns';
      return `${s.name}, ${status}`;
    };

    const describeBike = (s: Station) => `${s.name}: ${s.ebikesAvailable} E Bikes, ${s.bikesAvailable} regular bikes`;

    const describe = type === 'bike' ? describeBike : describeDock;

    const response: DockStatusResponse = {
      summary: stations.map((s, i) => `Option ${OPTION_WORDS[i]}, ${describe(s)}`).join('. ') + '.',
      stations: Object.fromEntries(
        stations.map((s, i): [string, StationOption] => [
          String(i + 1),
          {
            name: s.name,
            latitude: s.latitude,
            longitude: s.longitude,
            availableDocks: s.docksAvailable,
            navigationUrl: cyclingUrl(s.latitude, s.longitude),
          },
        ]),
      ),
    };
    res.status(200).json(response);
  } catch (err) {
    res.status(502).json({ error: 'Could not reach bike share data right now.' });
  }
}
