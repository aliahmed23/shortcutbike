const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const handler = require('../dist/dock-status.js').default;

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

// Deliberately not in distance order from (40.74, -73.99).
const STATIONS = [
  { station_id: 'c', name: 'Third St', lat: 40.743, lon: -73.99, docks: 0, bikes: 9, ebikes: 4, returning: 0 },
  { station_id: 'a', name: 'First St', lat: 40.741, lon: -73.99, docks: 12, bikes: 11, ebikes: 3, returning: 1 },
  { station_id: 'd', name: 'Fourth St', lat: 40.744, lon: -73.99, docks: 7, bikes: 1, ebikes: 0, returning: 1 },
  { station_id: 'b', name: 'Second St', lat: 40.742, lon: -73.99, docks: 5, bikes: 2, ebikes: 0, returning: 1 },
];

async function call(stations, body = {}) {
  const requested = [];
  global.fetch = async (url) => {
    requested.push(url);
    let data;
    if (url.endsWith('gbfs.json')) {
      data = {
        en: {
          feeds: [
            { name: 'station_information', url: 'https://feed.test/info' },
            { name: 'station_status', url: 'https://feed.test/status' },
          ],
        },
      };
    } else if (url.endsWith('/info')) {
      data = { stations: stations.map(({ station_id, name, lat, lon }) => ({ station_id, name, lat, lon })) };
    } else {
      data = {
        stations: stations.map((s) => ({
          station_id: s.station_id,
          num_docks_available: s.docks,
          num_bikes_available: s.bikes,
          num_ebikes_available: s.ebikes,
          is_returning: s.returning,
        })),
      };
    }
    return { json: async () => ({ data }) };
  };

  const result = { requested };
  const res = {
    status(code) {
      result.status = code;
      return this;
    },
    json(payload) {
      result.body = payload;
      return this;
    },
  };
  await handler({ method: 'POST', query: {}, body: { lat: 40.74, lng: -73.99, ...body } }, res);
  return result;
}

test('dock summary numbers the three nearest stations', async () => {
  const { status, body, requested } = await call(STATIONS);
  assert.equal(status, 200);
  assert.equal(
    body.summary,
    'Option one, First St, 12 open. Option two, Second St, 5 open. Option three, Third St, not accepting returns.',
  );
  assert.equal(requested.length, 3);
});

test('stations are keyed in spoken order with cycling directions', async () => {
  const { body } = await call(STATIONS);
  assert.deepEqual(Object.keys(body.stations), ['1', '2', '3']);
  assert.deepEqual(body.stations['1'], {
    name: 'First St',
    latitude: 40.741,
    longitude: -73.99,
    availableDocks: 12,
    navigationUrl: 'https://maps.apple.com/?daddr=40.741,-73.99&dirflg=c',
  });
  assert.equal(body.stations['2'].name, 'Second St');
  assert.equal(body.stations['3'].name, 'Third St');
});

test('bike summary is numbered and keeps bike counts', async () => {
  const { body } = await call(STATIONS, { type: 'bike' });
  assert.equal(
    body.summary,
    'Option one, First St: 3 E Bikes, 8 regular bikes. ' +
      'Option two, Second St: 0 E Bikes, 2 regular bikes. ' +
      'Option three, Third St: 4 E Bikes, 5 regular bikes.',
  );
  assert.equal(body.stations['1'].availableDocks, 12);
});

test('fewer than three stations yields only real options', async () => {
  const { body } = await call(STATIONS.slice(0, 2));
  assert.equal(body.summary, 'Option one, First St, 12 open. Option two, Third St, not accepting returns.');
  assert.deepEqual(Object.keys(body.stations), ['1', '2']);
});

test('no stations yields the existing message and an empty object', async () => {
  const { status, body } = await call([]);
  assert.equal(status, 200);
  assert.deepEqual(body, { summary: 'No nearby stations found.', stations: {} });
});
