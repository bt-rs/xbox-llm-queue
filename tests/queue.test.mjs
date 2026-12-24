// Offline tests: a stand-in Pithos and a stand-in Xbox Device Portal on this machine. Run: node --test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'xbox-queue-'));
const FILES = path.join(ROOT, 'files');
process.env.XBOX_QUEUE_DIR = ROOT;
fs.mkdirSync(FILES);

const calls = [];
let up = true; // is the stand-in Pithos "running"?
let reply = (body) => `label: ${body.messages[1].content.includes('refund') ? 'billing' : 'other'}`;
const portalCalls = [];
let pithos, portal, Q;

const json = (res, code, value, headers = {}) => {
  res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(value));
};
const readBody = (req) =>
  new Promise((resolve) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
  });
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

before(async () => {
  pithos = http.createServer(async (req, res) => {
    if (!up) return req.socket.destroy();
    if (req.url === '/health') return json(res, 200, { status: 'ok' });
    if (req.headers.authorization !== 'Bearer test-key') return json(res, 401, { error: { message: 'bad key' } });
    if (req.url === '/v1/models') return json(res, 200, { data: [{ id: 'stand-in', meta: { n_ctx: 2600 } }] });
    if (req.url === '/props') return json(res, 200, { is_busy: false });
    const body = JSON.parse(await readBody(req));
    if (req.url === '/tokenize') return json(res, 200, { tokens: new Array(Math.ceil(body.content.length / 4)).fill(1) });
    calls.push(body);
    const text = reply(body);
    const message = typeof text === 'string' ? { content: text } : text;
    json(res, 200, { choices: [{ message, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3 } });
  });
  const apiPort = await listen(pithos);

  // the Device Portal uses a self-signed certificate, so make one here
  const key = path.join(ROOT, 'k.pem');
  const cert = path.join(ROOT, 'c.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=xbox'], { stdio: 'ignore' });
  portal = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    portalCalls.push({ method: req.method, url: req.url, csrf: req.headers['x-csrf-token'] });
    if (req.url === '/api/os/info') return json(res, 200, {}, { 'Set-Cookie': 'CSRF-Token=abc; path=/' });
    if (req.url.startsWith('/api/app/packagemanager')) {
      const p = (n, rel) => ({ Name: 'Pithos.Server', PackageFullName: `Pithos.Server_${n}`, PackageRelativeId: rel, Version: { Major: 0, Minor: n } });
      return json(res, 200, { InstalledPackages: [p(3, 'old'), p(12, 'new'), { Name: 'Other', Version: {} }] });
    }
    up = true;
    json(res, 200, {});
  });
  const portalPort = await listen(portal);
  fs.writeFileSync(path.join(ROOT, 'config.json'), JSON.stringify({ xbox: '127.0.0.1', apiPort, portalPort, apiKey: 'test-key', contextTokens: 16384 }));
  Q = await import(path.join(HERE, 'lib.mjs'));
});

after(() => {
  pithos.closeAllConnections();
  portal.closeAllConnections();
  pithos.close();
  portal.close();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const run = (args, input) =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, args, { cwd: HERE, env: process.env });
    let out = '';
    p.stdout.on('data', (c) => (out += c));
    p.stderr.on('data', (c) => (out += c));
    p.on('close', (code) => resolve({ code, out }));
    p.stdin.end(input || '');
  });
const drain = () => run(['worker.mjs', '--once']);
const setConfig = (change) => {
  const p = path.join(ROOT, 'config.json');
  fs.writeFileSync(p, JSON.stringify({ ...JSON.parse(fs.readFileSync(p, 'utf8')), ...change }));
};
const file = (name, text) => {
  const p = path.join(FILES, name);
  fs.writeFileSync(p, text);
  return p;
};

test('one answer per file, inputs copied first and removed after', async () => {
  const a = file('a.txt', 'I want a refund');
  const b = file('b.txt', 'What are your hours?');
  const job = Q.createJob({ title: 'Sort mail', instructions: 'Label it billing or other.', files: [a, b], mode: 'each' });
  fs.rmSync(a); // the job works from its own copy
  const { code } = await drain();
  assert.equal(code, 0);
  const done = Q.readJob(job.id);
  assert.equal(done.status, 'done');
  assert.equal(done.stats.calls, 2);
  const result = fs.readFileSync(path.join(Q.jobDir(job.id), 'result.md'), 'utf8');
  assert.match(result, /a\.txt\n\nlabel: billing/);
  assert.match(result, /b\.txt\n\nlabel: other/);
  assert.ok(!fs.existsSync(path.join(Q.jobDir(job.id), 'inputs')));
});

test('long input is read in parts, then answered from notes', async () => {
  setConfig({ contextTokens: 3600 });
  calls.length = 0;
  reply = (b) => (b.messages[1].content.includes('<notes>') ? 'FINAL' : '- a fact');
  const long = file('long.txt', Array.from({ length: 900 }, (_, i) => `Line ${i} says something short.`).join('\n'));
  const job = Q.createJob({ title: 'Long', instructions: 'List the facts.', files: [long], maxOutputTokens: 300 });
  await drain();
  assert.equal(Q.readJob(job.id).status, 'done');
  assert.ok(calls.length > 3);
  for (const c of calls) assert.ok(c.messages[1].content.length / 4 + c.max_tokens < 3600, 'a call must fit the window');
  const seen = calls.map((c) => c.messages[1].content).join('\n');
  for (const i of [0, 450, 899]) assert.ok(seen.includes(`Line ${i} says`), `line ${i} was never read`);
  assert.match(fs.readFileSync(path.join(Q.jobDir(job.id), 'result.md'), 'utf8'), /^FINAL/);
  setConfig({ contextTokens: 16384 });
});

test('an interrupted job resumes from its saved steps', async () => {
  const files = ['x1.txt', 'x2.txt', 'x3.txt'].map((n) => file(n, `text of ${n}`));
  const job = Q.createJob({ title: 'Resume', instructions: 'Label it.', files, mode: 'each' });
  setConfig({ autoRelaunch: false });
  let n = 0;
  reply = () => {
    if (++n === 2) up = false; // the console disappears after the second answer
    return `answer ${n}`;
  };
  const first = await drain();
  assert.equal(first.code, 1);
  assert.equal(Q.readJob(job.id).status, 'queued');
  assert.match(Q.readJob(job.id).progress.note, /waiting for the Xbox/);
  up = true;
  await drain();
  assert.equal(Q.readJob(job.id).status, 'done');
  assert.equal(n, 3); // nothing was asked twice
  setConfig({ autoRelaunch: true });
});

test('a stopped app is started again through the Device Portal', async () => {
  reply = () => 'back';
  up = false;
  portalCalls.length = 0;
  const job = Q.createJob({ title: 'Relaunch', instructions: 'Say hi.' });
  await drain();
  assert.equal(Q.readJob(job.id).status, 'done');
  const post = portalCalls.find((c) => c.method === 'POST');
  assert.equal(post.csrf, 'abc');
  assert.ok(post.url.includes(Buffer.from('new').toString('base64')), 'the newest installed version is started');
});

test('an answer the server filed under reasoning is still used', async () => {
  reply = () => ({ content: '', reasoning_content: 'yes' });
  const job = Q.createJob({ title: 'Stray', instructions: 'Yes or no?' });
  await drain();
  assert.match(fs.readFileSync(path.join(Q.jobDir(job.id), 'result.md'), 'utf8'), /^yes/);
});

test('a wrong API key fails the job with the reason', async () => {
  setConfig({ apiKey: 'wrong' });
  const job = Q.createJob({ title: 'Key', instructions: 'Hello' });
  await drain();
  assert.equal(Q.readJob(job.id).status, 'failed');
  assert.match(Q.readJob(job.id).error, /bad key/);
  setConfig({ apiKey: 'test-key' });
});

test('unreadable files are skipped and named', () => {
  const bin = file('photo.png', 'x');
  const nul = file('data.txt', 'a\0b');
  const ok = file('ok.txt', 'fine');
  const job = Q.createJob({ title: 'Skip', instructions: 'Go', files: [bin, nul, ok, '/no/such/file', 'relative.txt'] });
  assert.equal(job.inputs.length, 1);
  assert.deepEqual(job.skipped.map((s) => s.reason).sort(), ['binary file', 'not an absolute path', 'not found', 'unsupported file type .png']);
  assert.throws(() => Q.createJob({ title: 'None', instructions: 'Go', files: [bin] }), /None of the files/);
  assert.throws(() => Q.createJob({ title: 'Empty' }), /instructions are required/);
  job.status = 'cancelled';
  Q.saveJob(job);
});

test('the MCP server queues, lists, cancels and answers', async () => {
  reply = () => 'four';
  const ask = (messages) => run(['server.mjs'], messages.map((m) => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n') + '\n');
  const { out } = await ask([
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'queue_xbox_job', arguments: { title: 'From MCP', instructions: 'Count' } } },
    { id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } },
    { id: 5, method: 'nope' },
  ]);
  const by = Object.fromEntries(out.trim().split('\n').map((l) => JSON.parse(l)).map((m) => [m.id, m]));
  assert.equal(by[1].result.serverInfo.name, 'xbox-llm-queue');
  assert.deepEqual(by[2].result.tools.map((t) => t.name), ['queue_xbox_job', 'ask_xbox', 'xbox_status', 'xbox_jobs', 'xbox_result', 'cancel_xbox_job']);
  assert.match(by[3].result.content[0].text, /Queued Xbox job/);
  assert.equal(by[4].result.isError, true);
  assert.equal(by[5].error.code, -32601);
  await drain();
  const read = await ask([{ id: 1, method: 'tools/call', params: { name: 'xbox_result', arguments: { id: 'from-mcp' } } }]);
  assert.match(JSON.parse(read.out).result.content[0].text, /four/);
  const job = Q.createJob({ title: 'Stop me', instructions: 'x' });
  await ask([{ id: 1, method: 'tools/call', params: { name: 'cancel_xbox_job', arguments: { id: job.id } } }]);
  assert.equal(Q.readJob(job.id).status, 'cancelled');
});

test('job files are readable only by you', { skip: process.platform === 'win32' }, () => {
  const job = Q.createJob({ title: 'Private', instructions: 'x' });
  assert.equal(fs.statSync(Q.jobDir(job.id)).mode & 0o077, 0);
  assert.equal(fs.statSync(path.join(Q.jobDir(job.id), 'job.json')).mode & 0o077, 0);
  job.status = 'cancelled';
  Q.saveJob(job);
});
