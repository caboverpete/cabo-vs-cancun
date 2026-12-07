// Cloudflare Worker for the trip site.
//  /       refreshes one Denver -> Cabo/Cancun nonstop round trip via SerpApi (Google Flights).
//  /hotels all-inclusive resort prices (hotel only) for a short stay, via SerpApi Google Hotels; cached 1 day.
//  /state  shared favorites, compare, trip plan, checklist and notes (GET to read, PUT to save).
// Setup: Secret SERPAPI_KEY (SerpApi key), Secret SYNC_PASS (shared passcode), KV binding STATE.
// Only answers requests coming from the trip site.

const ALLOW = ['https://caboverpete.github.io'];

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOW.includes(origin) ? origin : ALLOW[0],
      'Vary': 'Origin',
      'Content-Type': 'application/json',
    };
    const reply = (body, status = 200) =>
      new Response(JSON.stringify({ ...body, at: new Date().toISOString() }), { status, headers: cors });

    if (req.method === 'OPTIONS') {
      return new Response(null, { headers: { ...cors, 'Access-Control-Allow-Methods': 'GET, PUT', 'Access-Control-Allow-Headers': 'Content-Type, X-Pass', 'Access-Control-Max-Age': '86400' } });
    }
    if (!ALLOW.includes(origin)) return reply({ error: 'Not allowed' }, 403);
    if (new URL(req.url).pathname === '/state') return state(req, env, reply);
    if (new URL(req.url).pathname === '/hotels') return hotels(req, env, reply);
    if (!env.SERPAPI_KEY) return reply({ error: 'SERPAPI_KEY secret is not set' }, 500);

    const p = new URL(req.url).searchParams;
    const dest = p.get('dest'), out = p.get('out'), ret = p.get('ret');
    const ot = p.get('ot'), rt = p.get('rt'), two = p.get('two') === '1';
    const date = /^2027-0[12]-\d\d$/, time = /^\d\d:\d\d$/;
    if (!['SJD', 'CUN'].includes(dest) || !date.test(out || '') || !date.test(ret || '') || !time.test(ot || '') || !time.test(rt || '')) {
      return reply({ error: 'Bad request' }, 400);
    }

    const base = {
      engine: 'google_flights', api_key: env.SERPAPI_KEY, departure_id: 'DEN', arrival_id: dest,
      currency: 'USD', hl: 'en', gl: 'us', adults: '1', bags: '1', stops: '1',
    };
    const search = async (q) => {
      const r = await fetch('https://serpapi.com/search.json?' + new URLSearchParams({ ...base, ...q }));
      const d = await r.json();
      if (d.error) throw new Error(d.error);
      return [...(d.best_flights || []), ...(d.other_flights || [])];
    };
    const dep = (x) => ((x.flights && x.flights[0].departure_airport.time) || '').slice(11, 16);
    const airline = (x) => (x.flights && x.flights[0].airline) || '';
    const list = (xs) => xs.map((x) => [dep(x), airline(x), x.price]);

    try {
      if (!two) {
        const outs = await search({ type: '1', outbound_date: out, return_date: ret });
        const o = outs.find((x) => dep(x) === ot);
        if (!o) return reply({ found: false, leg: 'out', options: list(outs) });
        const rets = await search({ type: '1', outbound_date: out, return_date: ret, departure_token: o.departure_token });
        const r = rets.find((x) => dep(x) === rt);
        if (!r) return reply({ found: false, leg: 'ret', options: list(rets) });
        return reply({ found: true, price: r.price, outAirline: airline(o), retAirline: airline(r) });
      }
      // Two one-way tickets (different airlines out and back)
      const [a, b] = await Promise.all([
        search({ type: '2', outbound_date: out }),
        search({ type: '2', outbound_date: ret, departure_id: dest, arrival_id: 'DEN' }),
      ]);
      const o = a.find((x) => dep(x) === ot), r = b.find((x) => dep(x) === rt);
      if (!o || !r) return reply({ found: false, leg: !o ? 'out' : 'ret', options: list(!o ? a : b) });
      return reply({ found: true, price: o.price + r.price, outPrice: o.price, retPrice: r.price, outAirline: airline(o), retAirline: airline(r) });
    } catch (e) {
      return reply({ error: String((e && e.message) || e) }, 502);
    }
  },
};

// ---- Shared trip state ----
const FIELDS = ['cmp', 'favs', 'plan', 'planBooked', 'planList', 'planNotes', 'rf'];
const same = (a, b) => {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0;
};
async function state(req, env, reply) {
  if (!env.STATE || !env.SYNC_PASS) return reply({ error: 'STATE binding or SYNC_PASS secret is not set' }, 500);
  if (!same(req.headers.get('X-Pass') || '', env.SYNC_PASS)) return reply({ error: 'Wrong passcode' }, 401);
  const cur = (await env.STATE.get('state', 'json')) || { v: 0, data: {} };
  if (req.method === 'GET') return reply(cur);
  if (req.method !== 'PUT') return reply({ error: 'Bad request' }, 400);
  const body = await req.text();
  if (body.length > 200000) return reply({ error: 'Too large' }, 413);
  let fields;
  try { fields = JSON.parse(body).fields; } catch (e) { return reply({ error: 'Bad JSON' }, 400); }
  if (!fields || typeof fields !== 'object') return reply({ error: 'Bad request' }, 400);
  for (const k of FIELDS) if (typeof fields[k] === 'string') cur.data[k] = fields[k];
  cur.v = (cur.v || 0) + 1;
  cur.saved = new Date().toISOString();
  await env.STATE.put('state', JSON.stringify(cur));
  return reply(cur);
}

// ---- All-inclusive resorts, hotel only ----
const HQ = { SJD: 'all inclusive resorts San Jose del Cabo', CUN: 'all inclusive resorts Cancun' };
async function hotels(req, env, reply) {
  if (!env.SERPAPI_KEY) return reply({ error: 'SERPAPI_KEY secret is not set' }, 500);
  const p = new URL(req.url).searchParams;
  const dest = p.get('dest'), ci = p.get('in'), co = p.get('out');
  const date = /^2027-02-\d\d$/;
  if (!HQ[dest] || !date.test(ci || '') || !date.test(co || '') || co <= ci) return reply({ error: 'Bad request' }, 400);
  const key = `hotels|${dest}|${ci}|${co}`;
  if (env.STATE && p.get('fresh') !== '1') {
    const hit = await env.STATE.get(key, 'json');
    if (hit) return reply({ ...hit, cached: true });
  }
  const q = {
    engine: 'google_hotels', api_key: env.SERPAPI_KEY, q: HQ[dest], check_in_date: ci, check_out_date: co,
    adults: '2', currency: 'USD', hl: 'en', gl: 'us', sort_by: '3',
  };
  try {
    const r = await fetch('https://serpapi.com/search.json?' + new URLSearchParams(q));
    const d = await r.json();
    if (d.error) throw new Error(d.error);
    const props = d.properties || [];
    const list = props
      .filter((x) => x.total_rate && x.total_rate.extracted_lowest)
      .map((x) => ({
        name: x.name, total: x.total_rate.extracted_lowest, night: x.rate_per_night && x.rate_per_night.extracted_lowest,
        ai: /all[- ]inclusive/i.test([x.name, x.description, ...(x.amenities || [])].join(' ')),
        stars: x.extracted_hotel_class || null, rating: x.overall_rating || null, reviews: x.reviews || null,
        lat: x.gps_coordinates && x.gps_coordinates.latitude, lng: x.gps_coordinates && x.gps_coordinates.longitude,
        link: x.link || null,
      }));
    const out = { found: list.length, raw: props.length, hotels: list };
    if (env.STATE && list.length) await env.STATE.put(key, JSON.stringify(out), { expirationTtl: 86400 });
    return reply(out);
  } catch (e) {
    return reply({ error: String(e.message || e).slice(0, 200) }, 502);
  }
}
