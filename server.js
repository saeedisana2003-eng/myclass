const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'classflow.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

// Multi-teacher mode: Supabase Auth accounts, one data row per teacher.
// Set in Render > Environment:
//   SUPABASE_URL, SUPABASE_SECRET_KEY (sb_secret_..., server only),
//   SUPABASE_PUBLISHABLE_KEY (sb_publishable_..., safe to expose to browser)
// Legacy SUPABASE_SERVICE_ROLE_KEY / SUPABASE_ANON_KEY are also accepted.
// Without Supabase env vars the app runs in local single-user dev mode.
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_SERVER_KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || '';
const supabaseConfigured = Boolean(SUPABASE_URL && SUPABASE_SERVER_KEY);
const authRequired = supabaseConfigured;

const COLLECTIONS = ['classes','students','enrollments','grades','activityTypes','activities','notes','events','assignments','assignmentStatus','attendance'];

function defaultState() {
  return {
    classes: [], students: [], enrollments: [], grades: [], activities: [],
    notes: [], events: [], assignments: [], assignmentStatus: [], attendance: [],
    activityTypes: [
      {id:'at1',name:'مشارکت در کلاس',kind:'positive',points:2,description:''},
      {id:'at2',name:'پاسخ درست',kind:'positive',points:2,description:''},
      {id:'at3',name:'انجام تکلیف',kind:'positive',points:1,description:''},
      {id:'at4',name:'فعالیت اضافه',kind:'positive',points:3,description:''},
      {id:'at5',name:'کمک به هم‌کلاسی',kind:'positive',points:2,description:''},
      {id:'at6',name:'خلاقیت',kind:'positive',points:3,description:''},
      {id:'at7',name:'کار گروهی',kind:'positive',points:2,description:''},
      {id:'at8',name:'پیشرفت تحصیلی',kind:'positive',points:3,description:''},
      {id:'at9',name:'انجام ندادن تکلیف',kind:'negative',points:2,description:''},
      {id:'at10',name:'آماده نبودن',kind:'negative',points:1,description:''},
      {id:'at11',name:'عدم مشارکت در فعالیت',kind:'negative',points:1,description:''},
      {id:'at12',name:'نقض قوانین کلاس',kind:'negative',points:2,description:''}
    ],
    settings: { language:'fa', theme:'light', palette:'green', academicYear:'۱۴۰۵-۱۴۰۶', scale:20, weights:{continuous:30,term1:30,term2:40} }
  };
}

function supabaseHeaders(extra) {
  // New sb_secret_ keys are not JWTs: only in the apikey header.
  // Legacy service_role JWTs go in apikey + Authorization.
  const headers = { apikey: SUPABASE_SERVER_KEY, 'Content-Type': 'application/json' };
  if (!SUPABASE_SERVER_KEY.startsWith('sb_')) headers.Authorization = 'Bearer ' + SUPABASE_SERVER_KEY;
  return Object.assign(headers, extra || {});
}

async function supabaseFetch(urlPath, options) {
  // Retry transient network failures (seen in practice: dropped connections).
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      return await fetch(SUPABASE_URL + urlPath, Object.assign({}, options, { signal: controller.signal }));
    } catch (e) {
      lastError = e;
      if (attempt < 2) await new Promise(r => setTimeout(r, 600 * (attempt + 1)));
    } finally { clearTimeout(timer); }
  }
  throw lastError;
}

// Auth proxy: the browser talks only to this server (same origin). Direct
// browser -> *.supabase.co calls fail for many users in Iran (filtering /
// unreliable routing), which showed up as a generic login error even though
// the keys and endpoints were correct. The server forwards to Supabase Auth
// with the publishable key in the apikey header only (sb_ keys are not JWTs
// and must never be sent as Authorization: Bearer).
const AUTH_ROUTES = {
  '/api/auth/signup':  { method: 'POST', path: '/auth/v1/signup' },
  '/api/auth/login':   { method: 'POST', path: '/auth/v1/token?grant_type=password' },
  '/api/auth/refresh': { method: 'POST', path: '/auth/v1/token?grant_type=refresh_token' },
  '/api/auth/recover': { method: 'POST', path: '/auth/v1/recover' },
  '/api/auth/logout':  { method: 'POST', path: '/auth/v1/logout', userToken: true },
  '/api/auth/user':    { method: 'GET',  path: '/auth/v1/user', userToken: true },
  '/api/auth/password':{ method: 'PUT',  path: '/auth/v1/user', userToken: true }
};
async function handleAuthProxy(req, res, pathname) {
  const route = AUTH_ROUTES[pathname];
  if (!route || req.method !== route.method) return send(res, 404, { error: 'Not found' });
  if (!authRequired) return send(res, 400, { msg: 'Auth is not configured on the server' });
  const body = route.method === 'GET' ? null : await readBody(req).catch(() => ({}));
  const headers = { 'Content-Type': 'application/json', apikey: SUPABASE_PUBLISHABLE_KEY || SUPABASE_SERVER_KEY };
  if (route.userToken) {
    const auth = String(req.headers.authorization || '');
    if (auth.startsWith('Bearer ')) headers.Authorization = auth;
  }
  try {
    const upstream = await supabaseFetch(route.path, {
      method: route.method, headers,
      body: body === null ? undefined : JSON.stringify(body)
    });
    const text = await upstream.text();
    let data; try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { msg: text.slice(0, 300) }; }
    return send(res, upstream.status, data);
  } catch (e) {
    console.error('auth proxy error:', e.message);
    return send(res, 502, { msg: 'Could not reach the login service; try again', error_code: 'upstream_unreachable' });
  }
}

// ---- per-teacher state cache ----
const userStates = new Map(); // userId -> { state, saving, dirty, timer, loaded }

async function loadUserState(userId) {
  let entry = userStates.get(userId);
  if (entry && entry.loaded) return entry;
  entry = entry || { state: defaultState(), saving: false, dirty: false, timer: null, loaded: false };
  userStates.set(userId, entry);
  const res = await supabaseFetch('/rest/v1/myclass_user_state?user_id=eq.' + encodeURIComponent(userId) + '&select=data', {
    method: 'GET', headers: supabaseHeaders()
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error('Supabase load failed: ' + res.status + ' ' + text.slice(0, 200));
  }
  const rows = await res.json();
  if (Array.isArray(rows) && rows.length && rows[0].data && Array.isArray(rows[0].data.classes)) {
    entry.state = Object.assign(defaultState(), rows[0].data);
  } else {
    entry.state = defaultState();
    await pushUserState(userId, entry);
  }
  entry.loaded = true;
  return entry;
}

async function pushUserState(userId, entry) {
  if (entry.saving) { entry.dirty = true; return; }
  entry.saving = true;
  entry.dirty = false;
  try {
    const res = await supabaseFetch('/rest/v1/myclass_user_state?on_conflict=user_id', {
      method: 'POST',
      headers: supabaseHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify({ user_id: userId, data: entry.state, updated_at: new Date().toISOString() })
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.error('Supabase save failed:', res.status, text.slice(0, 300));
      entry.dirty = true;
    }
  } catch (e) {
    console.error('Supabase save error:', e.message);
    entry.dirty = true;
  } finally {
    entry.saving = false;
    if (entry.dirty) scheduleUserSave(userId, entry, 3000);
  }
}

function scheduleUserSave(userId, entry, delay) {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => pushUserState(userId, entry), delay == null ? 500 : delay);
}

// ---- local single-user dev mode ----
let localState = null;
function loadLocal() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(DATA_FILE)) {
      localState = Object.assign(defaultState(), JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
      return;
    }
  } catch (e) { console.error('local load error', e.message); }
  localState = defaultState();
  saveLocal();
}
function saveLocal() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(localState, null, 2));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) { console.error('local save error', e.message); }
}

// ---- auth: verify the teacher JWT with Supabase Auth ----
const tokenCache = new Map(); // sha256(token) -> { user, expires }
async function verifyUser(req) {
  const auth = String(req.headers.authorization || '');
  if (!auth.startsWith('Bearer ') || auth.length < 20) return null;
  const token = auth.slice(7).trim();
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const cached = tokenCache.get(hash);
  if (cached && cached.expires > Date.now()) return cached.user;
  try {
    const res = await supabaseFetch('/auth/v1/user', {
      method: 'GET',
      headers: { apikey: SUPABASE_PUBLISHABLE_KEY || SUPABASE_SERVER_KEY, Authorization: 'Bearer ' + token }
    });
    if (!res.ok) return null;
    const user = await res.json();
    if (!user || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(user.id || '')) return null;
    tokenCache.set(hash, { user, expires: Date.now() + 60 * 1000 });
    if (tokenCache.size > 500) tokenCache.clear();
    return user;
  } catch (e) {
    console.error('auth verify error:', e.message);
    return null;
  }
}

function send(res, code, body, type) {
  const data = type ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': type || 'application/json; charset=utf-8' });
  res.end(data);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = '';
    req.on('data', c => { chunks += c; if (chunks.length > 5e6) req.destroy(); });
    req.on('end', () => { try { resolve(chunks ? JSON.parse(chunks) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function stats(state) {
  const active = state.classes.filter(c => c.status !== 'archived');
  const recorded = state.grades.filter(g => g.status !== 'absent' && typeof g.value === 'number');
  const avg = recorded.length ? recorded.reduce((s,g)=>s+g.value,0)/recorded.length : null;
  return {
    activeClasses: active.length,
    totalStudents: state.students.length,
    overallAverage: avg,
    positiveActivities: state.activities.filter(a=>a.kind==='positive').length,
    negativeActivities: state.activities.filter(a=>a.kind==='negative').length,
    totalGrades: recorded.length
  };
}

const MIME = { '.html':'text/html; charset=utf-8', '.css':'text/css', '.js':'text/javascript', '.json':'application/json', '.png':'image/png', '.svg':'image/svg+xml', '.ico':'image/x-icon' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);
  try {
    if (parts[0] === 'api') {
      if (url.pathname === '/api/health' && req.method === 'GET') {
        return send(res, 200, { ok: true, storage: supabaseConfigured ? 'supabase' : 'local', auth: authRequired ? 'multi-teacher' : 'local' });
      }
      if (url.pathname === '/api/config' && req.method === 'GET') {
        // Only public values: the publishable key is designed for browsers.
        return send(res, 200, {
          authRequired,
          supabaseUrl: authRequired ? SUPABASE_URL : '',
          publishableKey: authRequired ? SUPABASE_PUBLISHABLE_KEY : ''
        });
      }

      if (url.pathname.startsWith('/api/auth/')) return handleAuthProxy(req, res, url.pathname);

      // Resolve whose data this request touches.
      let entry, save;
      if (authRequired) {
        const user = await verifyUser(req);
        if (!user) return send(res, 401, { error: 'Login required' });
        entry = await loadUserState(user.id);
        save = () => scheduleUserSave(user.id, entry);
      } else {
        if (!localState) loadLocal();
        entry = { get state() { return localState; }, set state(v) { localState = v; } };
        save = saveLocal;
      }
      const state = entry.state;

      if (url.pathname === '/api/state' && req.method === 'GET') return send(res, 200, state);
      if (url.pathname === '/api/stats' && req.method === 'GET') return send(res, 200, stats(state));
      if (url.pathname === '/api/backup' && req.method === 'GET') return send(res, 200, state);
      if (url.pathname === '/api/restore' && req.method === 'POST') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || !Array.isArray(body.classes)) return send(res, 400, { error: 'Invalid backup file' });
        entry.state = Object.assign(defaultState(), body);
        save();
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/api/settings' && req.method === 'PUT') {
        const body = await readBody(req);
        state.settings = Object.assign({}, state.settings, body);
        save();
        return send(res, 200, state.settings);
      }
      const col = parts[1];
      if (!COLLECTIONS.includes(col)) return send(res, 404, { error: 'Not found' });
      if (req.method === 'GET' && parts.length === 2) return send(res, 200, state[col]);
      if (req.method === 'POST' && parts.length === 2) {
        const body = await readBody(req);
        if (col === 'grades' && body.status !== 'absent') {
          const v = Number(body.value);
          if (!isFinite(v) || v < 0 || v > (state.settings.scale || 20)) return send(res, 400, { error: 'Grade out of range' });
          body.value = v;
        }
        const item = Object.assign({}, body, { id: body.id || crypto.randomUUID(), createdAt: new Date().toISOString() });
        state[col].push(item);
        save();
        return send(res, 201, item);
      }
      if (parts.length === 3) {
        const idx = state[col].findIndex(x => x.id === parts[2]);
        if (idx < 0) return send(res, 404, { error: 'Not found' });
        if (req.method === 'PUT') {
          const body = await readBody(req);
          if (col === 'grades' && body.status !== 'absent' && body.value !== undefined) {
            const v = Number(body.value);
            if (!isFinite(v) || v < 0 || v > (state.settings.scale || 20)) return send(res, 400, { error: 'Grade out of range' });
            body.value = v;
          }
          state[col][idx] = Object.assign({}, state[col][idx], body, { id: parts[2], updatedAt: new Date().toISOString() });
          save();
          return send(res, 200, state[col][idx]);
        }
        if (req.method === 'DELETE') {
          const removed = state[col].splice(idx, 1)[0];
          if (col === 'classes') {
            state.enrollments = state.enrollments.filter(e => e.classId !== removed.id);
            state.grades = state.grades.filter(g => g.classId !== removed.id);
            state.activities = state.activities.filter(a => a.classId !== removed.id);
            state.attendance = state.attendance.filter(a => a.classId !== removed.id);
            state.assignments = state.assignments.filter(a => a.classId !== removed.id);
            state.events = state.events.filter(e => e.classId !== removed.id);
          }
          if (col === 'students') {
            state.enrollments = state.enrollments.filter(e => e.studentId !== removed.id);
            state.grades = state.grades.filter(g => g.studentId !== removed.id);
            state.activities = state.activities.filter(a => a.studentId !== removed.id);
            state.notes = state.notes.filter(n => n.studentId !== removed.id);
            state.attendance = state.attendance.filter(a => a.studentId !== removed.id);
            state.assignmentStatus = state.assignmentStatus.filter(a => a.studentId !== removed.id);
          }
          save();
          return send(res, 200, { ok: true });
        }
      }
      return send(res, 405, { error: 'Method not allowed' });
    }
    let file = url.pathname === '/' ? '/index.html' : url.pathname;
    const full = path.join(PUBLIC_DIR, path.normalize(file));
    if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')), MIME['.html']);
    }
    return send(res, 200, fs.readFileSync(full), MIME[path.extname(full)] || 'application/octet-stream');
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: e.message });
  }
});

if (!authRequired) {
  loadLocal();
  console.log('Storage: local single-user dev mode (Supabase env vars not set)');
} else if (!SUPABASE_PUBLISHABLE_KEY) {
  console.log('WARNING: SUPABASE_PUBLISHABLE_KEY is not set; teachers cannot log in until it is added in Render > Environment');
}
server.listen(PORT, () => console.log('MyClass listening on ' + PORT));
