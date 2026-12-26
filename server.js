const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'classflow.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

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

let state;
function load() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(DATA_FILE)) {
      state = Object.assign(defaultState(), JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
      return;
    }
  } catch (e) { console.error('load error', e.message); }
  state = defaultState();
  save();
}
function save() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
load();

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

function stats() {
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
      if (url.pathname === '/api/state' && req.method === 'GET') return send(res, 200, state);
      if (url.pathname === '/api/stats' && req.method === 'GET') return send(res, 200, stats());
      if (url.pathname === '/api/backup' && req.method === 'GET') return send(res, 200, state);
      if (url.pathname === '/api/restore' && req.method === 'POST') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || !Array.isArray(body.classes)) return send(res, 400, { error: 'Invalid backup file' });
        state = Object.assign(defaultState(), body);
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
            const enr = state.enrollments.filter(e => e.classId === removed.id).map(e => e.id);
            state.enrollments = state.enrollments.filter(e => e.classId !== removed.id);
            state.grades = state.grades.filter(g => g.classId !== removed.id);
            state.activities = state.activities.filter(a => a.classId !== removed.id);
            state.attendance = state.attendance.filter(a => a.classId !== removed.id);
            state.assignments = state.assignments.filter(a => a.classId !== removed.id);
            state.events = state.events.filter(e => e.classId !== removed.id);
            void enr;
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

server.listen(PORT, () => console.log('MyClass listening on ' + PORT));
