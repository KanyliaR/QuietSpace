const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const express = require('express');
const { digest } = require('../lib/passwords');
const { installCalibrationRelay } = require('../lib/calibration-relay');

test('relay binds calibration to the registered Pi and its paired admin session', async t => {
  const app = express();
  app.use(express.json());
  const key = randomBytes(32).toString('hex');
  const otherKey = randomBytes(32).toString('hex');
  let enabled = true;
  let clock = Date.now();
  const credentials = new Map([
    [digest(key), { id: 12, room_id: 1, room_name: 'Study 232', name: 'Pi 1' }],
    [digest(otherKey), { id: 13, room_id: 3, room_name: 'Study 234', name: 'Pi 2' }]
  ]);
  const relay = installCalibrationRelay(app, {
    now: () => clock,
    query: async (sql, [hash]) => enabled && credentials.has(hash) ? [credentials.get(hash)] : [],
    admin(req, res, next) {
      const owner = req.get('Test-Admin');
      if (!owner) return res.sendStatus(403);
      req.sessionHash = owner;
      next();
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const base = 'http://127.0.0.1:' + server.address().port + '/api/calibration';
  async function request(path, { method = 'POST', body, owner, credential } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (owner) headers['Test-Admin'] = owner;
    if (credential) headers.Authorization = 'Bearer ' + credential;
    return fetch(base + path, { method, headers, body: JSON.stringify(body) });
  }
  const agent = (action, body, credential = key) => request('/agent/' + action, { body, credential });
  const token = randomBytes(32).toString('base64url');
  const secondToken = randomBytes(32).toString('base64url');
  const proof = { pairingDigest: digest(token) };
  assert.equal((await request('/agent/connect', { body: proof })).status, 401);
  const connection = await (await agent('connect', proof)).json();
  const { link } = connection;
  const otherConnection = await (await agent('connect', { pairingDigest: digest(secondToken) }, otherKey)).json();
  assert.equal(connection.room, 'Study 232');
  assert.equal((await agent('connect', proof)).status, 409);
  assert.equal((await request('/devices', { method: 'GET' })).status, 403);
  const devices = await (await request('/devices', { method: 'GET', owner: 'admin-A' })).json();
  assert.deepEqual(devices.map(device => device.id), [12, 13]);

  const pair = (deviceId, token, owner = 'admin-A') => request('/pair', { owner, body: { deviceId, token } });
  assert.equal((await pair(13, token)).status, 403);
  const paired = await pair(12, token);
  assert.equal(paired.status, 200);
  const { session } = await paired.json();
  assert.equal((await pair(12, token, 'admin-B')).status, 409);
  const path = '/sessions/' + session;
  const command = (operation, body) => request(path + '/command', { owner: 'admin-A', body: { operation, body } });
  assert.equal((await request(path, { method: 'GET', owner: 'admin-B' })).status, 410);
  assert.equal((await command('../readings')).status, 400);

  const pending = command('start', { label: 'quiet', duration: 30, device: 0 });
  const response = await (await agent('poll', { link })).json();
  assert.equal(response.session, session);
  assert.deepEqual(response.command.body, { label: 'quiet', duration: 30, device: 0 });
  const result = { link, session, id: response.command.id, status: 200, data: { microphone: 'USB fixture' } };
  assert.equal((await agent('result', { ...result, link: otherConnection.link }, otherKey)).status, 204);
  assert.equal((await agent('result', result)).status, 204);
  assert.deepEqual(await (await pending).json(), { microphone: 'USB fixture' });

  const waiting = command('data');
  await agent('poll', { link });
  relay.closeOwner('admin-A');
  assert.equal((await waiting).status, 410);
  assert.equal((await agent('poll', { link })).status, 410);
  assert.equal((await request(path, { method: 'GET', owner: 'admin-A' })).status, 410);

  enabled = false;
  assert.equal((await agent('poll', { link: otherConnection.link }, otherKey)).status, 401);
  clock += 8001;
  const afterDisconnect = await (await request('/devices', { method: 'GET', owner: 'admin-A' })).json();
  assert.deepEqual(afterDisconnect, []);

  enabled = true;
  await agent('connect', proof);
  for (let i = 0; i < 5; i++) assert.equal((await pair(12, secondToken)).status, 403);
  assert.equal((await pair(12, token)).status, 409);

  async function connectAndPair() {
    const nextToken = randomBytes(32).toString('base64url');
    const connected = await agent('connect', { pairingDigest: digest(nextToken) });
    assert.equal(connected.status, 200);
    const { link } = await connected.json();
    const paired = await pair(12, nextToken);
    assert.equal(paired.status, 200);
    const { session } = await paired.json();
    return { link, path: '/sessions/' + session };
  }

  // The previously rate-limited pairing window can be discarded after agent inactivity.
  clock += 8000;
  const renewed = await connectAndPair();
  async function advanceWithAgent(link, milliseconds) {
    // Exercise agent liveness without renewing the independent browser lease.
    while (milliseconds > 0) {
      const step = Math.min(milliseconds, 5000);
      clock += step;
      milliseconds -= step;
      assert.equal((await agent('result', { link })).status, 204);
    }
  }
  const keepalive = () => request(renewed.path, { method: 'GET', owner: 'admin-A' });
  await advanceWithAgent(renewed.link, 179999);
  assert.equal((await keepalive()).status, 204);
  await advanceWithAgent(renewed.link, 179999);
  clock++;
  assert.equal((await keepalive()).status, 410);

  const disconnected = await connectAndPair();
  const queued = request(disconnected.path + '/command', {
    owner: 'admin-A', body: { operation: 'data' }
  });
  assert.equal((await agent('poll', { link: disconnected.link })).status, 200);
  assert.equal((await request(disconnected.path, { method: 'DELETE', owner: 'admin-A' })).status, 204);
  assert.equal((await queued).status, 410);
  assert.equal((await agent('poll', { link: disconnected.link })).status, 410);

  const fresh = await (await agent('connect', { pairingDigest: digest(secondToken) }, otherKey)).json();
  // Keep the Pi connected while the independent two-minute pairing window expires.
  for (let i = 0; i < 16; i++) {
    clock += 7400;
    assert.equal((await agent('result', { link:fresh.link }, otherKey)).status, 204);
  }
  clock += 1601;
  assert.equal((await pair(13, secondToken)).status, 409);
});
