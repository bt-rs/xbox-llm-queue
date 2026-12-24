// Shared code for the job queue: config, job store, file-to-text, and clients for Pithos on the Xbox (its
// OpenAI-compatible server) and the Xbox Device Portal. Jobs live in ~/.xbox-llm-queue/jobs/<id>/ (job.json, inputs/,
// steps/, results/, result.md).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const HOME = os.homedir();
export const ROOT = process.env.XBOX_QUEUE_DIR || path.join(HOME, '.xbox-llm-queue');
export const JOBS = path.join(ROOT, 'jobs');
export const CONFIG_PATH = path.join(ROOT, 'config.json');
// Only if Device Portal authentication is on. Write it yourself (chmod 600): {"user": "...", "password": "..."}.
export const PORTAL_CREDS = path.join(ROOT, 'portal.json');
export const WORKER_LOG = path.join(ROOT, 'worker.log');

export const DEFAULTS = {
  xbox: '', // the console's IP address
  apiPort: 8080,
  portalPort: 11443,
  apiKey: '',
  packageName: 'Pithos.Server',
  contextTokens: 16384,
  defaultMaxOutputTokens: 1200,
  notesTokensPerPart: 900,
  readTokensPerSecond: 120,
  writeTokensPerSecond: 25,
  maxPartTokens: 0, // 0 = use the whole window per call (in our test a 4K cap was no better, and slower)
  autoRelaunch: true,
  relaunchEveryMinutes: 5,
};

const MAX_FILES = 2000;
const MAX_TOTAL_TOKENS = 2_000_000;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'target', '.venv', 'venv', '__pycache__', '.next', 'dist', 'build']);
const TEXTUTIL_EXT = new Set(['.docx', '.doc', '.rtf', '.rtfd', '.odt', '.html', '.htm', '.webarchive']);
const GOOGLE_EXT = new Set(['.gdoc', '.gsheet', '.gslides', '.gdraw', '.gform', '.gmap', '.gsite']);
const BINARY_EXT = new Set(
  ('.png .jpg .jpeg .gif .heic .webp .tif .tiff .bmp .svgz .mp3 .m4a .wav .aiff .flac .mp4 .mov .m4v .avi .zip .gz .tgz .bz2 ' +
    '.xz .7z .rar .dmg .pkg .iso .xlsx .xls .pptx .ppt .key .numbers .pages .psd .ai .sketch .fig .gguf .safetensors .bin .exe ' +
    '.so .dylib .o .a .class .jar .sqlite .db .ttf .otf .woff .woff2 .ico .icns .npy .npz .pt .onnx').split(' '),
);

export function loadConfig() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {}
  return { ...DEFAULTS, ...file };
}

export function writeJSONAtomic(p, obj) {
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

export const jobDir = (id) => path.join(JOBS, id);
export const readJob = (id) => JSON.parse(fs.readFileSync(path.join(jobDir(id), 'job.json'), 'utf8'));
export const saveJob = (job) => writeJSONAtomic(path.join(jobDir(job.id), 'job.json'), job);

export function listJobs() {
  if (!fs.existsSync(JOBS)) return [];
  const out = [];
  for (const id of fs.readdirSync(JOBS)) {
    try {
      out.push(readJob(id));
    } catch {}
  }
  return out.sort((a, b) => a.created.localeCompare(b.created));
}

// Accepts a full id, a unique prefix, or a unique fragment of the id.
export function findJob(ref) {
  const jobs = listJobs();
  const exact = jobs.find((j) => j.id === ref);
  if (exact) return exact;
  const hits = jobs.filter((j) => j.id.startsWith(ref) || j.id.includes(ref));
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw new Error(`No Xbox job matches "${ref}".`);
  throw new Error(`"${ref}" matches ${hits.length} jobs: ${hits.map((j) => j.id).join(', ')}`);
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

export function newJobId(title = '') {
  const d = new Date();
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
  return `${stamp}-${slug || 'job'}-${crypto.randomBytes(2).toString('hex')}`;
}

// Rough count for planning; the worker measures real token counts with the model's tokenizer.
export const estTokens = (s) => Math.ceil(s.length / 3.2);

// ---------- scheduling ----------
// The console does nothing else, so jobs run as soon as they reach the front of the queue.

export function whenItStarts(job, ahead) {
  return ahead ? `after the ${ahead} job${ahead > 1 ? 's' : ''} ahead of it${job.urgent ? ' (urgent: it skips the rest)' : ''}` : 'right away';
}

// ---------- files to text ----------

export function expandInputs(entries = []) {
  const files = [];
  const skipped = [];
  const seen = new Set();
  const add = (f) => {
    if (seen.has(f)) return;
    if (files.length >= MAX_FILES) throw new Error(`More than ${MAX_FILES} files; narrow the folders or patterns.`);
    seen.add(f);
    files.push(f);
  };
  const walk = (dir) => {
    const ents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (ent.name.startsWith('.')) continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(p);
      } else if (ent.isFile()) add(p);
    }
  };
  for (let e of entries) {
    e = String(e).replace(/^~(?=\/|$)/, HOME);
    if (!path.isAbsolute(e)) {
      skipped.push({ path: e, reason: 'not an absolute path' });
      continue;
    }
    let st = null;
    try {
      st = fs.statSync(e);
    } catch {}
    if (st) {
      st.isDirectory() ? walk(e) : add(e);
      continue;
    }
    if (/[*?[{]/.test(e)) {
      const hits = fs.globSync(e).sort();
      if (!hits.length) skipped.push({ path: e, reason: 'pattern matched nothing' });
      for (const f of hits) fs.statSync(f).isDirectory() ? walk(f) : add(f);
      continue;
    }
    skipped.push({ path: e, reason: 'not found' });
  }
  return { files, skipped };
}

function run(program, args, opts, hint) {
  try {
    return execFileSync(program, args, opts);
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`${program} is not installed${hint ? ` (${hint})` : ''}`);
    throw err;
  }
}

export function extractText(file) {
  const ext = path.extname(file).toLowerCase();
  if (GOOGLE_EXT.has(ext)) throw new Error('Google Docs/Sheets/Slides shortcut with no text on disk; export it first');
  if (BINARY_EXT.has(ext)) throw new Error(`unsupported file type ${ext}`);
  const opts = { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] };
  let text;
  if (ext === '.pdf') text = run('pdftotext', ['-enc', 'UTF-8', file, '-'], opts, 'install poppler to read PDFs');
  else if (TEXTUTIL_EXT.has(ext) && process.platform === 'darwin') text = run('/usr/bin/textutil', ['-convert', 'txt', '-stdout', file], opts);
  else if (TEXTUTIL_EXT.has(ext) && !/^\.html?$/.test(ext)) throw new Error(`${ext} files can only be read on a Mac`);
  else {
    const buf = fs.readFileSync(file);
    if (buf.subarray(0, 8192).includes(0)) throw new Error('binary file');
    text = buf.toString('utf8');
  }
  text = text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) throw new Error(ext === '.pdf' ? 'no text in this PDF (a scan needs OCR first)' : 'empty file');
  return text;
}

// Snapshot the inputs as text inside the job folder, so the background worker never needs access to Drive,
// Documents or Desktop (macOS blocks that for background services).
export function createJob(spec, cfg = loadConfig()) {
  const title = String(spec.title || '').trim() || 'Untitled job';
  const instructions = String(spec.instructions || '').trim();
  if (!instructions) throw new Error('instructions are required.');
  const maxOutputTokens = Math.min(Math.max(Number(spec.maxOutputTokens) || cfg.defaultMaxOutputTokens, 100), 4000);
  const id = newJobId(title);
  const dir = jobDir(id);
  fs.mkdirSync(path.join(dir, 'inputs'), { recursive: true, mode: 0o700 });
  try {
    const { files, skipped } = expandInputs(spec.files || []);
    const inputs = [];
    let total = 0;
    files.forEach((f, i) => {
      try {
        const text = extractText(f);
        const stored = `${pad(i + 1, 3)}-${path.basename(f).replace(/[^\w.-]+/g, '_').slice(0, 80)}.txt`;
        fs.writeFileSync(path.join(dir, 'inputs', stored), text);
        const tokens = estTokens(text);
        total += tokens;
        inputs.push({ source: f, stored, tokens });
      } catch (err) {
        skipped.push({ path: f, reason: String(err.message || err).split('\n')[0].slice(0, 160) });
      }
    });
    if ((spec.files || []).length && !inputs.length) {
      throw new Error(`None of the files could be read. ${skipped.map((s) => `${s.path}: ${s.reason}`).join('; ')}`);
    }
    if (total > MAX_TOTAL_TOKENS) {
      throw new Error(`About ${total.toLocaleString()} tokens of input, over the ${MAX_TOTAL_TOKENS.toLocaleString()} limit; split it into several jobs.`);
    }
    const job = {
      id,
      title,
      instructions,
      mode: spec.mode === 'each' && inputs.length > 1 ? 'each' : 'combined',
      maxOutputTokens,
      thinking: Boolean(spec.thinking),
      urgent: Boolean(spec.urgent),
      status: 'queued',
      created: new Date().toISOString(),
      started: null,
      finished: null,
      error: null,
      reviewed: false,
      inputs,
      skipped,
      progress: { stepsDone: 0, note: 'waiting to start' },
      stats: { calls: 0, promptTokens: 0, outputTokens: 0, seconds: 0 },
    };
    job.estimateMinutes = estimateMinutes(cfg, job);
    saveJob(job);
    return job;
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

export function estimateMinutes(cfg, job) {
  const cap = cfg.maxPartTokens || Infinity;
  const usable = cfg.contextTokens - 1800;
  const one = (tok) => {
    const finalBudget = Math.min(usable - job.maxOutputTokens, cap);
    if (tok <= finalBudget) return { read: tok + 300, write: job.maxOutputTokens * 0.6 };
    const parts = Math.ceil(tok / Math.min(usable - cfg.notesTokensPerPart, cap));
    const notes = parts * cfg.notesTokensPerPart * 0.7;
    return { read: tok + notes + 300 * (parts + 1), write: notes + job.maxOutputTokens * 0.6 };
  };
  const inputs = job.inputs.length ? job.inputs : [{ tokens: estTokens(job.instructions) }];
  const groups = job.mode === 'each' ? inputs.map((i) => i.tokens) : [inputs.reduce((s, i) => s + i.tokens, 0)];
  let seconds = 45;
  for (const g of groups) {
    const { read, write } = one(g);
    seconds += read / cfg.readTokensPerSecond + write / cfg.writeTokensPerSecond;
  }
  return Math.max(1, Math.round(seconds / 60));
}

export function describeJob(j) {
  const when = j.finished || j.started || j.created;
  const t = new Date(when).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const bits = [`${j.id}`, j.status + (j.urgent ? ' (urgent)' : ''), `"${j.title}"`];
  if (j.status === 'running' || j.status === 'queued') bits.push(j.progress?.note || '', `est. ~${j.estimateMinutes} min`);
  if (j.status === 'done') bits.push(`finished ${t}${j.reviewed ? '' : ', not reviewed yet'}`);
  if (j.status === 'failed') bits.push(`failed ${t}: ${j.error}`);
  if (j.status === 'cancelled') bits.push(`cancelled ${t}`);
  return bits.filter(Boolean).join(' | ');
}

// ---------- Pithos client (the Xbox's OpenAI-compatible server) ----------

const authHeaders = (cfg) => (cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {});

// timeoutMs = longest silence allowed; a non-streamed answer arrives all at once, so this bounds one model call.
export function postJSON(cfg, urlPath, body, timeoutMs = 15 * 60_000) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const headers = { 'Content-Type': 'application/json', 'Content-Length': data.length, ...authHeaders(cfg) };
    const req = http.request({ host: cfg.xbox, port: cfg.apiPort, path: urlPath, method: 'POST', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          return reject(Object.assign(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 300)}`), { status: res.statusCode }));
        }
        if (res.statusCode >= 400) {
          return reject(Object.assign(new Error(json.error?.message || text.slice(0, 300)), { status: res.statusCode }));
        }
        resolve(json);
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('request timed out')));
    req.end(data);
  });
}

export function getJSON(cfg, urlPath, timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (!cfg.xbox) return resolve(null);
    const req = http.get({ host: cfg.xbox, port: cfg.apiPort, path: urlPath, headers: authHeaders(cfg), timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(res.statusCode < 400 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

export async function health(cfg) {
  return Boolean((await getJSON(cfg, '/health', 4000))?.status === 'ok');
}

// ---------- Xbox Device Portal (restarts Pithos after a reboot, an update or a power cut) ----------

function portalCreds() {
  try {
    const c = JSON.parse(fs.readFileSync(PORTAL_CREDS, 'utf8'));
    return c.user ? c : null;
  } catch {
    return null;
  }
}

function portalRequest(cfg, method, urlPath, cookies, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const headers = {};
    const creds = portalCreds();
    if (creds) headers.Authorization = 'Basic ' + Buffer.from(`${creds.user}:${creds.password}`).toString('base64');
    if (Object.keys(cookies).length) headers.Cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    if (cookies['CSRF-Token']) headers['X-CSRF-Token'] = cookies['CSRF-Token'];
    const opts = { host: cfg.xbox, port: cfg.portalPort, path: urlPath, method, headers, rejectUnauthorized: false, timeout };
    const req = https.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        for (const sc of res.headers['set-cookie'] || []) {
          const kv = sc.split(';')[0];
          const i = kv.indexOf('=');
          if (i > 0) cookies[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
        }
        if (res.statusCode >= 400) return reject(Object.assign(new Error(`Device Portal answered HTTP ${res.statusCode}`), { status: res.statusCode }));
        const text = Buffer.concat(chunks).toString('utf8').replace(/^﻿/, '');
        try {
          resolve(text ? JSON.parse(text) : {});
        } catch {
          resolve({});
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Device Portal did not answer')));
    req.end();
  });
}

const b64 = (s) => Buffer.from(s).toString('base64');

// Start Pithos on the console (same calls as Pithos's own xbox/deploy.py). Works only while a user is signed in.
export async function portalLaunch(cfg) {
  const cookies = {};
  await portalRequest(cfg, 'GET', '/api/os/info', cookies); // sets the CSRF-Token cookie
  const list = await portalRequest(cfg, 'GET', '/api/app/packagemanager/packages', cookies);
  const ver = (p) => ['Major', 'Minor', 'Build', 'Revision'].map((k) => p.Version?.[k] || 0);
  const newer = (a, b) => {
    const x = ver(a);
    const y = ver(b);
    for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return y[i] - x[i];
    return 0;
  };
  const p = (list.InstalledPackages || [])
    .filter((q) => q.Name === cfg.packageName || String(q.PackageFullName || '').startsWith(cfg.packageName + '_'))
    .sort(newer)[0];
  if (!p) throw new Error('Pithos is not installed on the Xbox');
  // the portal holds this request open until the app has started, which can take a minute
  await portalRequest(cfg, 'POST', `/api/taskmanager/app?appid=${b64(p.PackageRelativeId)}&package=${b64(p.PackageFullName)}`, cookies, 120_000);
  return p.PackageFullName;
}

// true = the Device Portal answers (even if it asks for a login), false = no answer at all
export async function portalReachable(cfg) {
  if (!cfg.xbox) return false;
  try {
    await portalRequest(cfg, 'GET', '/api/os/info', {});
    return true;
  } catch (err) {
    return Boolean(err.status);
  }
}
