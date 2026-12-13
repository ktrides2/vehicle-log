'use strict';
const TABLES = ['vehicles', 'specs', 'log', 'intervals', 'photos'];
const empty = () => Object.fromEntries(TABLES.map(t => [t, []]));
let data = empty(), queue = [], config = null, db, status = '', syncing = false, tab = 'service';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uid = () => crypto.randomUUID();
const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
const num = v => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : null; };
const fmt = v => num(v) === null ? '' : num(v).toLocaleString('en-US');
const today = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };

/* storage */
function openDb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('vehicle-log', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('images'); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
function idb(store, mode, fn) {
  return new Promise((res, rej) => {
    const tx = db.transaction(store, mode), req = fn(tx.objectStore(store));
    tx.oncomplete = () => res(req && req.result);
    tx.onerror = tx.onabort = () => rej(tx.error);
  });
}
const get = (s, k) => idb(s, 'readonly', o => o.get(k));
const put = (s, k, v) => idb(s, 'readwrite', o => o.put(v, k));
const persist = () => idb('kv', 'readwrite', o => { o.put(data, 'data'); o.put(queue, 'queue'); });

/* changes: applied on the phone first, then queued for the sheet */
function applyLocal(state, op) {
  const list = state[op.table], i = list.findIndex(r => r.id === op.id);
  if (op.type === 'delete') { if (i >= 0) list.splice(i, 1); return; }
  if (i >= 0) Object.assign(list[i], op.fields); else list.push({ id: op.id, ...op.fields });
}
async function change(table, id, fields, type = 'upsert', image) {
  const op = { opId: uid(), table, id, type, fields, image };
  applyLocal(data, op);
  queue.push(op);
  await persist();
}

async function call(body) {
  const res = await fetch(config.url, { method: 'POST', body: JSON.stringify({ key: config.key, ...body }), signal: AbortSignal.timeout(90000) });
  const json = await res.json();
  if (json.error) throw new Error(json.error);
  return json;
}
async function sync() {
  if (!config || syncing) return;
  if (!navigator.onLine) return setStatus('Offline');
  syncing = true; setStatus('Syncing…');
  try {
    do {
      // One photo per request keeps uploads small on a weak signal.
      const batch = [];
      for (const op of queue) { if (op.image && batch.length) break; batch.push(op); if (op.image || batch.length >= 25) break; }
      const json = await call({ ops: batch });
      const sent = new Set(batch.map(o => o.opId));
      queue = queue.filter(o => !sent.has(o.opId));
      data = Object.assign(empty(), json.data);
      queue.forEach(o => applyLocal(data, o));
      await persist();
    } while (queue.length);
    render(true);
    await fetchPhotos();
    setStatus('Synced');
  } catch (e) {
    setStatus(e.message === 'Wrong passcode' ? 'Wrong passcode' : 'Not synced');
  }
  syncing = false; paintStatus();
  if (queue.length && status === 'Synced') sync();
}
async function fetchPhotos() {
  const have = new Set(await idb('images', 'readonly', o => o.getAllKeys()));
  let got = false;
  for (const p of data.photos.filter(p => !have.has(p.id) && p.file)) {
    const { image } = await call({ action: 'photo', id: p.id });
    await put('images', p.id, 'data:image/jpeg;base64,' + image);
    got = true;
  }
  if (got) render(true);
}
function setStatus(s) { status = s; paintStatus(); }
function paintStatus() {
  $('#syncBtn').textContent = !config ? 'Set up' : queue.length && status !== 'Syncing…' ? `${queue.length} to sync` : status || 'Sync';
}

/* due soon */
function dateOf(s) {
  const m = String(s).match(/^(\d{4})(?:-(\d\d))?(?:-(\d\d))?/);
  if (!m) return null;
  return new Date(+m[1], m[2] ? m[2] - 1 : /summer/i.test(s) ? 6 : 0, +(m[3] || 1));
}
const byNewest = (a, b) => (dateOf(b.date) || 0) - (dateOf(a.date) || 0) || (num(b.miles) || 0) - (num(a.miles) || 0);
const logsFor = (v, job) => data.log.filter(l => l.vehicle === v && (!job || same(l.job, job))).sort(byNewest);
function reading(v, field) {
  const car = data.vehicles.find(x => x.name === v) || {};
  const all = [num(car[field]), ...data.log.filter(l => l.vehicle === v).map(l => num(l[field]))].filter(n => n !== null);
  return all.length ? Math.max(...all) : null;
}
function due(iv) {
  const last = logsFor(iv.vehicle, iv.job)[0];
  if (!last) return null;
  const notes = []; let level = 0;
  const miles = num(last.miles), every = num(iv.everyMiles), now = reading(iv.vehicle, 'miles');
  if (every && miles !== null && now !== null) {
    const left = miles + every - now;
    notes.push(left < 0 ? `${fmt(-left)} miles over` : `due at ${fmt(miles + every)} mi`);
    level = Math.max(level, left < 0 ? 2 : left <= 500 ? 1 : 0);
  }
  const when = dateOf(last.date), months = num(iv.everyMonths);
  if (months && when) {
    const d = new Date(when); d.setMonth(d.getMonth() + months);
    const days = (d - new Date()) / 864e5;
    notes.push((days < 0 ? 'was due ' : 'due ') + d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' }));
    level = Math.max(level, days < 0 ? 2 : days <= 30 ? 1 : 0);
  }
  return notes.length ? { level, text: notes.join(', ') } : null;
}
const dueTag = d => d && d.level ? `<span class="tag ${d.level === 2 ? 'over' : 'soon'}">${d.level === 2 ? 'Overdue' : 'Due soon'}: ${esc(d.text)}</span>` : '';

/* which specs belong on a job page */
const MATCH = [
  [/oil change/i, /engine oil|oil capacity|oil filter|drain plug|oil guard|filter wrench|filter socket|oil light/i],
  [/diff/i, /diff|axle oil/i],
  [/tire|rotate/i, /tire|wheel torque|axle (torque|nut)|pinch|caliper/i],
  [/chain|sprocket/i, /sprocket|chain|axle|adjuster|tension/i],
  [/spark/i, /spark/i],
  [/brake/i, /brake|caliper/i],
  [/bearing/i, /bearing|axle|wheel torque/i]
];
function specsForJob(v, job) {
  const rule = MATCH.find(m => m[0].test(job));
  return data.specs.filter(s => s.vehicle === v && (same(s.job || '', job) || (rule && s.value && rule[1].test(s.item))));
}

/* screens */
const link = (...p) => '#/' + p.map(encodeURIComponent).join('/');
const row = (href, title, sub = '', extra = '') => `<button class="row" data-go="${esc(href)}"><b>${esc(title)}</b><small>${esc(sub)}</small>${extra}</button>`;
const jobsOf = v => [...new Map([...logsFor(v), ...data.intervals.filter(i => i.vehicle === v)].map(r => [r.job.toLowerCase(), r.job])).values()].sort((a, b) => a.localeCompare(b));
const logLine = l => [l.date || 'No date', l.miles && fmt(l.miles) + ' mi', l.hours && l.hours + ' h'].filter(Boolean).join(' · ');
const photoBlock = parent => `<h2>Photos</h2><div class="photos" data-photos="${esc(parent)}"></div><label>Add a photo<input type="file" accept="image/*" data-add-photo="${esc(parent)}"></label>`;

const screens = {
  home() {
    const alerts = data.intervals.map(i => ({ i, d: due(i) })).filter(x => x.d && x.d.level).sort((a, b) => b.d.level - a.d.level);
    return ['Vehicle log', `<input id="q" type="search" placeholder="Search: wrench, filter, torque…" autocomplete="off">
      <div id="results"></div><div id="homeBody">
      ${alerts.length ? '<h2>Due</h2>' + alerts.map(x => row(link('job', x.i.vehicle, x.i.job), `${x.i.vehicle}: ${x.i.job}`, '', dueTag(x.d))).join('') : ''}
      <h2>Vehicles</h2><div class="grid">${data.vehicles.map(v => {
        const m = reading(v.name, 'miles'), h = reading(v.name, 'hours');
        return row(link('v', v.name), v.name, m !== null ? fmt(m) + ' mi' : h !== null ? fmt(h) + ' h' : v.full);
      }).join('')}</div>
      <button class="main" data-go="${link('newvehicle')}">Add a vehicle</button></div>`];
  },
  v(name) {
    const car = data.vehicles.find(v => v.name === name);
    if (!car) return screens.home();
    let body = '';
    if (tab === 'service') {
      body = jobsOf(name).map(job => {
        const last = logsFor(name, job)[0], iv = data.intervals.find(i => i.vehicle === name && same(i.job, job));
        return row(link('job', name, job), job, last ? 'Last: ' + logLine(last) : 'No record yet', dueTag(iv && due(iv)));
      }).join('') || '<p class="note">No service logged yet.</p>';
    } else if (tab === 'specs') {
      body = data.specs.filter(s => s.vehicle === name).sort((a, b) => !a.value - !b.value)
        .map(s => row(link('spec', name, s.id), s.item, [s.value || 'Not filled in', s.notes].filter(Boolean).join('\n'))).join('')
        + `<button class="main" data-go="${link('spec', name, 'new')}">Add a detail</button>`;
    } else {
      body = row(link('vehicle', name), car.full || name, [car.year && 'Year ' + car.year, 'VIN ' + (car.vin || 'not filled in')].filter(Boolean).join('\n')) + photoBlock('v:' + name);
    }
    const m = reading(name, 'miles'), h = reading(name, 'hours');
    return [name, `<p class="note">${m !== null ? fmt(m) + ' miles' : ''} ${h !== null ? fmt(h) + ' hours' : ''}</p>
      <button class="main" data-go="${link('entry', name, 'new')}">Add entry</button>
      <button class="row" style="margin-top:8px;text-align:center" data-go="${link('reading', name)}">Update mileage or hours</button>
      <div class="tabs" role="tablist">${[['service', 'Service'], ['specs', 'Specs'], ['info', 'Info']].map(([k, t]) => `<button role="tab" aria-selected="${tab === k}" data-tab="${k}">${t}</button>`).join('')}</div>
      <div style="margin-top:12px">${body}</div>`];
  },
  job(v, job) {
    const iv = data.intervals.find(i => i.vehicle === v && same(i.job, job)), d = iv && due(iv);
    const specs = specsForJob(v, job);
    return [`${v}: ${job}`, `${dueTag(d)}${d && !d.level ? `<p class="note">${esc(d.text)}</p>` : ''}
      ${specs.length ? '<h2>What you need</h2>' + specs.map(s => row(link('spec', v, s.id), s.item, [s.value, s.notes].filter(Boolean).join('\n'))).join('') : ''}
      <button class="main" data-go="${link('entry', v, 'new', job)}">Log this job</button>
      <h2>History</h2>${logsFor(v, job).map(l => row(link('entry', v, l.id), logLine(l), l.notes)).join('') || '<p class="note">No record yet.</p>'}
      <button class="row" data-go="${link('interval', v, job)}"><b>Due every</b><small>${esc(iv ? [iv.everyMiles && fmt(iv.everyMiles) + ' miles', iv.everyMonths && iv.everyMonths + ' months', iv.source].filter(Boolean).join(' · ') : 'Not set')}</small></button>
      ${photoBlock(`j:${v}:${job.toLowerCase()}`)}`];
  },
  entry(v, id, job = '') {
    const l = data.log.find(x => x.id === id) || { date: today(), job, miles: '', hours: '', notes: '' };
    return [id === 'new' ? `New entry: ${v}` : `Edit entry: ${v}`, `<form data-form="log" data-id="${esc(id)}" data-vehicle="${esc(v)}">
      <label>Job<input name="job" list="jobs" required value="${esc(l.job)}" autocomplete="off"></label>
      <datalist id="jobs">${jobsOf(v).map(j => `<option value="${esc(j)}">`).join('')}</datalist>
      <label>Date (year-month-day)<input name="date" value="${esc(l.date)}" placeholder="${today()}"></label>
      <label>Miles<input name="miles" inputmode="numeric" value="${esc(l.miles)}"></label>
      <label>Hours<input name="hours" inputmode="decimal" value="${esc(l.hours)}"></label>
      <label>Notes<textarea name="notes" rows="3">${esc(l.notes)}</textarea></label>
      <button class="main">Save</button></form>
      ${id === 'new' ? '<p class="note">To add a photo, save first, then open the entry.</p>' : photoBlock('l:' + id) + `<button class="danger" data-delete="log" data-id="${esc(id)}">Delete entry</button>`}`];
  },
  spec(v, id) {
    const s = data.specs.find(x => x.id === id) || {};
    return [id === 'new' ? `New detail: ${v}` : s.item || 'Detail', `<form data-form="specs" data-id="${esc(id)}" data-vehicle="${esc(v)}">
      <label>Name<input name="item" required value="${esc(s.item)}"></label>
      <label>Value<input name="value" value="${esc(s.value)}"></label>
      <label>Notes<textarea name="notes" rows="3">${esc(s.notes)}</textarea></label>
      <label>Also show with this job (optional)<input name="job" list="jobs" value="${esc(s.job)}" autocomplete="off"></label>
      <datalist id="jobs">${jobsOf(v).map(j => `<option value="${esc(j)}">`).join('')}</datalist>
      <button class="main">Save</button></form>
      ${id === 'new' ? '' : photoBlock('s:' + id) + `<button class="danger" data-delete="specs" data-id="${esc(id)}">Delete detail</button>`}`];
  },
  interval(v, job) {
    const iv = data.intervals.find(i => i.vehicle === v && same(i.job, job)) || {};
    return [`${v}: ${job}`, `<form data-form="intervals" data-id="${esc(iv.id || 'new')}" data-vehicle="${esc(v)}" data-job="${esc(job)}">
      <label>Every how many miles<input name="everyMiles" inputmode="numeric" value="${esc(iv.everyMiles)}"></label>
      <label>Every how many months<input name="everyMonths" inputmode="numeric" value="${esc(iv.everyMonths)}"></label>
      <label>Where this came from<input name="source" value="${esc(iv.source)}"></label>
      <button class="main">Save</button></form>`];
  },
  vehicle(name) {
    const c = data.vehicles.find(v => v.name === name) || {};
    return [name, `<form data-form="vehicles" data-id="${esc(c.id)}">
      <label>Full name<input name="full" value="${esc(c.full)}"></label>
      <label>Year<input name="year" value="${esc(c.year)}"></label>
      <label>VIN<input name="vin" value="${esc(c.vin)}" autocapitalize="characters"></label>
      <button class="main">Save</button></form>`];
  },
  reading(name) {
    const c = data.vehicles.find(v => v.name === name) || {};
    return [`${name} reading`, `<form data-form="vehicles" data-id="${esc(c.id)}" data-stamp="1">
      <label>Current miles<input name="miles" inputmode="numeric" value="${esc(c.miles)}"></label>
      <label>Current hours<input name="hours" inputmode="decimal" value="${esc(c.hours)}"></label>
      <button class="main">Save</button></form>`];
  },
  newvehicle() {
    return ['Add a vehicle', `<form data-form="vehicles" data-id="new">
      <label>Short name<input name="name" required></label>
      <label>Full name<input name="full"></label>
      <label>Year<input name="year" inputmode="numeric"></label>
      <label>VIN<input name="vin" autocapitalize="characters"></label>
      <button class="main">Save</button></form>`];
  },
  setup() {
    const invite = config ? location.origin + location.pathname + '#setup=' + btoa(JSON.stringify(config)) : '';
    return ['Sync setup', `<form data-form="config">
      <label>Web app link (ends in /exec)<input name="url" type="url" required value="${esc(config?.url)}"></label>
      <label>Passcode<input name="key" required value="${esc(config?.key)}" autocapitalize="off" autocomplete="off"></label>
      <button class="main">Save and sync</button></form>
      ${invite ? `<h2>Add another phone</h2><p class="note">Send this link only to people who should see and edit your records.</p><button class="row" data-share="${esc(invite)}"><b>Share setup link</b></button>` : ''}`];
  }
};

function route() { return location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent); }
function render(fromSync) {
  // A background sync must not wipe what someone is typing.
  if (fromSync && (document.querySelector('form') || $('#q')?.value)) return paintStatus();
  const [name = 'home', ...args] = route();
  const [title, html] = !config && !data.vehicles.length ? screens.setup() : (screens[name] || screens.home)(...args);
  $('#title').textContent = title;
  $('#view').innerHTML = html;
  $('#back').hidden = !route().length;
  paintStatus(); paintPhotos();
}
async function paintPhotos() {
  for (const box of document.querySelectorAll('[data-photos]')) {
    const list = data.photos.filter(p => p.parent === box.dataset.photos);
    const imgs = await Promise.all(list.map(p => get('images', p.id)));
    box.innerHTML = list.map((p, i) => imgs[i] ? `<img src="${imgs[i]}" alt="Photo" data-photo="${esc(p.id)}">` : '<div class="wait">Downloads when online</div>').join('');
  }
}
function search(q) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  $('#homeBody').hidden = !!terms.length;
  if (!terms.length) return $('#results').innerHTML = '';
  const hit = (...f) => { const s = f.join(' ').toLowerCase(); return terms.every(t => s.includes(t)); };
  const out = [
    ...data.specs.filter(s => s.value && hit(s.vehicle, s.item, s.value, s.notes, s.job)).map(s => row(link('spec', s.vehicle, s.id), `${s.vehicle}: ${s.item}`, [s.value, s.notes].filter(Boolean).join('\n'))),
    ...data.log.filter(l => hit(l.vehicle, l.job, l.date, l.miles, l.notes)).sort(byNewest).map(l => row(link('entry', l.vehicle, l.id), `${l.vehicle}: ${l.job}`, [logLine(l), l.notes].filter(Boolean).join('\n'))),
    ...data.vehicles.filter(v => hit(v.name, v.full, v.vin, v.year)).map(v => row(link('vehicle', v.name), v.name, [v.full, v.vin].filter(Boolean).join('\n')))
  ];
  $('#results').innerHTML = out.length ? `<h2>${out.length} found</h2>` + out.slice(0, 80).join('') : '<p class="note">Nothing found.</p>';
}

/* photos are shrunk before saving so they upload over a weak signal */
async function shrink(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.78);
}

/* events */
function readInvite() {
  if (!location.hash.startsWith('#setup=')) return false;
  try {
    const c = JSON.parse(atob(location.hash.slice(7)));
    history.replaceState(null, '', location.pathname);
    if (!isScriptUrl(c.url) || !confirm('Connect this phone to the shared vehicle log?')) return false;
    config = c; put('kv', 'config', c); return true;
  } catch { return false; }
}
const isScriptUrl = u => /^https:\/\/script\.google\.com\/.+\/exec$/.test(u) || /^http:\/\/localhost[:/]/.test(u);

addEventListener('hashchange', () => { if (readInvite()) sync(); render(); scrollTo(0, 0); });
addEventListener('online', sync);
addEventListener('offline', () => setStatus('Offline'));
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
document.addEventListener('input', e => { if (e.target.id === 'q') search(e.target.value); });

document.addEventListener('click', async e => {
  const b = e.target.closest('button, img');
  if (!b) return;
  if (b.id === 'back') return history.length > 1 ? history.back() : location.hash = '';
  if (b.id === 'syncBtn') return !config || status === 'Wrong passcode' || status === 'Synced' && !queue.length && route()[0] !== 'setup' ? location.hash = link('setup') : sync();
  if (b.dataset.go) return location.hash = b.dataset.go;
  if (b.dataset.tab) { tab = b.dataset.tab; return render(); }
  if (b.dataset.share) {
    if (navigator.share) return navigator.share({ title: 'Vehicle log setup', url: b.dataset.share }).catch(() => {});
    await navigator.clipboard.writeText(b.dataset.share); return alert('Link copied');
  }
  if (b.dataset.delete) {
    if (!confirm('Delete this for everyone?')) return;
    await change(b.dataset.delete, b.dataset.id, null, 'delete');
    history.back(); return sync();
  }
  if (b.dataset.photo) {
    const d = document.createElement('dialog');
    d.innerHTML = `<img src="${b.src}" alt="Photo"><div><button data-close>Close</button><button data-remove>Delete photo</button></div>`;
    document.body.append(d); d.showModal();
    d.onclose = () => d.remove();
    d.onclick = async ev => {
      if (ev.target.hasAttribute('data-close')) d.close();
      if (ev.target.hasAttribute('data-remove') && confirm('Delete this photo?')) {
        await change('photos', b.dataset.photo, null, 'delete'); d.close(); paintPhotos(); sync();
      }
    };
  }
});

document.addEventListener('change', async e => {
  const input = e.target.closest('[data-add-photo]');
  if (!input || !input.files[0]) return;
  try {
    const url = await shrink(input.files[0]), id = uid();
    await put('images', id, url);
    await change('photos', id, { parent: input.dataset.addPhoto, added: today() }, 'upsert', url.split(',')[1]);
    input.value = ''; paintPhotos(); paintStatus(); sync();
  } catch { alert('That photo could not be saved.'); }
});

document.addEventListener('submit', async e => {
  e.preventDefault();
  const form = e.target, table = form.dataset.form;
  const fields = Object.fromEntries([...new FormData(form)].map(([k, v]) => [k, v.trim()]));
  if (table === 'config') {
    if (!isScriptUrl(fields.url)) return alert('The link should start with https://script.google.com and end in /exec');
    config = fields; await put('kv', 'config', config); status = '';
    location.hash = ''; render(); return sync();
  }
  if (table === 'vehicles' && form.dataset.id === 'new' && data.vehicles.some(v => same(v.name, fields.name))) return alert('You already have a vehicle with that name.');
  if (form.dataset.vehicle) fields.vehicle = form.dataset.vehicle;
  if (form.dataset.job) fields.job = form.dataset.job;
  if (form.dataset.stamp) fields.read = today();
  // Reuse the existing spelling of a job so history stays together.
  if (table === 'log') fields.job = jobsOf(fields.vehicle).find(j => same(j, fields.job)) || fields.job;
  await change(table, form.dataset.id === 'new' ? uid() : form.dataset.id, fields);
  if (table === 'vehicles' && form.dataset.id === 'new') location.hash = link('v', fields.name); else history.back();
  paintStatus(); sync();
});

(async () => {
  db = await openDb();
  data = Object.assign(empty(), await get('kv', 'data'));
  queue = await get('kv', 'queue') || [];
  config = await get('kv', 'config') || null;
  navigator.storage?.persist?.();
  readInvite();
  render();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
  sync();
})();
