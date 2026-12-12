// Data loading + all availability calculations, in the browser.
// Mirrors what the old Python API did, working from the static files in data/
// (see evc/export.py for their format).
'use strict';

const Engine = (() => {
  const DUBAI = 4 * 3600;   // Asia/Dubai is UTC+4, no DST
  const MIN_N = 4;
  let index = null, chargers = [], network = null;
  const files = new Map();  // file name -> decoded samples

  async function getJSON(path) {
    // revalidate with the server (GitHub Pages caches for 10 min); the service worker falls back offline
    const r = await fetch(path, {cache: 'no-cache'});
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    return r.json();
  }

  async function gunzip(buf) {
    const b = new Uint8Array(buf);
    if (!(b[0] === 0x1f && b[1] === 0x8b)) return buf;  // already decoded by the server/browser
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).arrayBuffer();
  }

  function decode(buf) {
    const dv = new DataView(buf);
    if (String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3)) !== 'EVC1')
      throw new Error('bad sample file');
    const nCh = dv.getUint16(4, true), nPolls = dv.getUint32(6, true);
    let o = 10;
    const ids = new Uint32Array(nCh), col = new Map();
    for (let i = 0; i < nCh; i++, o += 4) { ids[i] = dv.getUint32(o, true); col.set(ids[i], i); }
    const stride = (nCh + 3) >> 2, ts = new Uint32Array(nPolls);
    const bytes = new Uint8Array(nPolls * stride);
    const src = new Uint8Array(buf);
    for (let p = 0; p < nPolls; p++) {
      ts[p] = dv.getUint32(o, true); o += 4;
      bytes.set(src.subarray(o, o + stride), p * stride); o += stride;
    }
    return {ids, col, ts, bytes, stride};
  }

  async function loadFile(meta) {
    const key = `${meta.f}#${meta.n}`;  // n changes while a day file is still filling
    const hit = files.get(meta.f);
    if (hit && hit.key === key) return hit.data;
    const r = await fetch('data/' + meta.f, {cache: meta.f.startsWith('w-') ? 'default' : 'no-cache'});
    if (!r.ok) throw new Error(`${meta.f}: HTTP ${r.status}`);
    const data = decode(await gunzip(await r.arrayBuffer()));
    files.set(meta.f, {key, data});
    return data;
  }

  // (Re)load the small files; returns true when the data changed.
  async function load() {
    const idx = await getJSON('data/index.json');
    const changed = !index || idx.as_of !== index.as_of;
    if (changed || !chargers.length) {
      [chargers, network] = await Promise.all([getJSON('data/chargers.json'), getJSON('data/network.json')]);
    }
    index = idx;
    for (const f of [...files.keys()]) if (!idx.files.some(m => m.f === f)) files.delete(f);
    pruneCache(idx);
    return changed;
  }

  // drop cached sample files that are no longer published (e.g. days folded into a week)
  async function pruneCache(idx) {
    if (!('caches' in self)) return;
    try {
      const c = await caches.open('evc-data');
      const live = new Set(idx.files.map(m => m.f));
      for (const req of await c.keys()) {
        const name = new URL(req.url).pathname.split('/').pop();
        if (name.endsWith('.bin.gz') && !live.has(name)) c.delete(req);
      }
    } catch {}
  }

  const since = days => days > 0 ? Date.now() / 1000 - days * 86400 : 0;
  const dowOf = ts => (Math.floor((ts + DUBAI) / 86400) + 4) % 7;          // 1970-01-01 was a Thursday
  const slotOf = (ts, slot) => Math.floor(((ts + DUBAI) % 86400) / (slot * 60));

  // Chance that at least one of `ids` is available, per (day of week, slot).
  // Same rule as before: available if ANY is available; maintenance if ALL are; else occupied.
  async function profileAny(ids, slot, days) {
    const from = since(days);
    const metas = index.files.filter(m => m.to >= from);
    const datas = await Promise.all(metas.map(loadFile));
    const cells = new Map();
    for (const d of datas) {
      const cols = ids.map(i => d.col.get(i)).filter(c => c !== undefined);
      if (!cols.length) continue;
      for (let p = 0; p < d.ts.length; p++) {
        const t = d.ts[p];
        if (t < from) continue;
        let present = 0, a = 0, o = 0, allM = 1;
        const base = p * d.stride;
        for (const c of cols) {
          const s = (d.bytes[base + (c >> 2)] >> ((c & 3) * 2)) & 3;
          if (!s) continue;
          present++;
          if (s === 1) a = 1; else if (s === 2) o = 1;
          if (s !== 3) allM = 0;
        }
        if (!present) continue;
        const k = dowOf(t) * 1000 + slotOf(t, slot);
        let x = cells.get(k);
        if (!x) cells.set(k, x = {dow: dowOf(t), slot: slotOf(t, slot), polls: 0, n: 0, avail: 0, occ: 0, maint: 0});
        x.polls++; x.n++;
        if (a) x.avail++;
        else if (allM) x.maint++;
        else if (o) x.occ++;
      }
    }
    return {mode: 'any', slot, cells: [...cells.values()]};
  }

  // Network-wide share of chargers available: precomputed at export (10-min cells), re-bucketed here.
  function profileShare(slot, days) {
    const p = network.periods[String(days)] || network.periods['0'];
    const cells = new Map();
    for (const [dow, s10, polls, n, avail, occ, maint] of p) {
      const s = Math.floor(s10 * network.slot / slot), k = dow * 1000 + s;
      let x = cells.get(k);
      if (!x) cells.set(k, x = {dow, slot: s, polls: 0, n: 0, avail: 0, occ: 0, maint: 0});
      x.polls += polls; x.n += n; x.avail += avail; x.occ += occ; x.maint += maint;
    }
    return {mode: 'share', slot, cells: [...cells.values()]};
  }

  function profile(ids, slot, days) {
    return ids.length ? profileAny(ids, slot, days) : Promise.resolve(profileShare(slot, days));
  }

  function wilson(k, n) {
    if (n <= 0) return [0, 1];
    const z = 1.96, p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d;
    const h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
    return [Math.max(0, c - h), Math.min(1, c + h)];
  }

  function km(lat1, lon1, lat2, lon2) {
    const r = x => x * Math.PI / 180;
    const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lon2 - lon1) / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.sqrt(a));
  }

  // every (start day, actual day, minute) the arrival window touches on each candidate day
  function windowSlots(stop, slot) {
    const end = stop.end > stop.start ? stop.end : stop.end + 1440;
    const out = [];
    for (const day of [...new Set(stop.days)].sort()) {
      for (let m = Math.floor(stop.start / slot) * slot; m < end; m += slot)
        out.push({day, dow: (day + Math.floor(m / 1440)) % 7, minute: m % 1440});
    }
    return out;
  }

  // Trip planner. For each stop: nearby sites (chargers sharing a name), the chance at least one
  // charger is free in every (day, slot) of the window (in-service time only), the best slot by the
  // conservative lower bound of the 95% interval, and a recommendation: the closest site whose best
  // slot reaches minChance, else the site with the best conservative chance.
  async function plan({stops, radius_km, slot, days, min_chance, skip_down}) {
    const sites = new Map();
    for (const c of chargers) {
      if (c.lat == null || c.lon == null) continue;
      if (!sites.has(c.name)) sites.set(c.name, []);
      sites.get(c.name).push(c);
    }
    const results = [];
    for (const stop of stops) {
      const near = [...sites].map(([name, ms]) => ({name, ms, km: Math.min(...ms.map(m => km(stop.lat, stop.lon, m.lat, m.lon)))}))
        .sort((a, b) => a.km - b.km);
      let within = near.filter(x => x.km <= radius_km);
      const fallback = !within.length;
      if (fallback) within = near.slice(0, 3);
      const win = windowSlots(stop, slot);
      const options = [];
      for (const {name, ms, km: dist} of within) {
        const allDown = ms.every(m => m.last_status === 7);
        if (allDown && skip_down && !fallback) continue;
        const prof = await profileAny(ms.map(m => m.idno), slot, days);
        const cells = new Map(prof.cells.map(x => [x.dow * 1000 + x.slot, x]));
        const slots = win.map(w => {
          const x = cells.get(w.dow * 1000 + Math.floor(w.minute / slot));
          const n = x ? x.n - x.maint : 0, k = x ? x.avail : 0;
          const [lo, hi] = wilson(k, n);
          return {...w, n, p: n ? k / n : null, lo: n ? lo : null, hi: n ? hi : null};
        });
        let best = null;
        for (const x of slots) if (x.p != null && (!best || x.lo > best.lo || (x.lo === best.lo && x.p > best.p))) best = x;
        const nTot = ms.reduce((a, m) => a + m.n, 0);
        options.push({
          name, ids: ms.map(m => m.idno), lat: ms[0].lat, lon: ms[0].lon, km: Math.round(dist * 100) / 100,
          chargers: ms.length, connectors: ms.reduce((a, m) => a + (m.connectors || 0), 0),
          categories: [...new Set(ms.map(m => m.category).filter(Boolean))].sort(),
          tariffs: [...new Set(ms.map(m => m.tariff).filter(Boolean))].sort(),
          now: Object.fromEntries([1, 2, 7].map(k => [k, ms.filter(m => m.last_status === k).length])),
          uptime: nTot ? 1 - ms.reduce((a, m) => a + m.maint, 0) / nTot : null,
          all_down: allDown, slots, best,
        });
      }
      const good = options.filter(o => o.best && o.best.p >= min_chance && o.best.n >= MIN_N);
      let rec = null, why = null;
      if (good.length) { rec = good.reduce((a, b) => b.km < a.km ? b : a); why = 'closest'; }
      else {
        for (const o of options) if (o.best && (!rec || o.best.lo > rec.best.lo || (o.best.lo === rec.best.lo && o.km < rec.km))) rec = o;
        if (rec) why = 'best_chance';
      }
      results.push({options, recommended: rec ? options.indexOf(rec) : null, why, fallback});
    }
    return {slot, radius_km, min_chance, min_n: MIN_N, stops: results};
  }

  return {
    load, profile, plan, wilson,
    get index() { return index; },
    get chargers() { return chargers; },
  };
})();
