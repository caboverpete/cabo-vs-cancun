// Cloudflare Worker: refreshes one Denver -> Cabo/Cancun nonstop round trip via SerpApi (Google Flights).
// Setup: paste into a new Worker, then add a Secret named SERPAPI_KEY with your SerpApi API key.
// Only answers requests coming from the trip site, and only for DEN -> SJD/CUN in Jan/Feb 2027.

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
      return new Response(null, { headers: { ...cors, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' } });
    }
    if (!ALLOW.includes(origin)) return reply({ error: 'Not allowed' }, 403);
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
