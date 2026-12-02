const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const express = require('express');
const { digest } = require('../lib/passwords');
const { installCalibrationRelay } = require('../lib/calibration-relay');

test('trusted calibration is account-scoped, survives relay and agent restarts, and is revocable', async t => {
  const seed = () => randomBytes(32);
  let key = seed().toString('hex');
  let roomId = 232;
  const grants = new Map();
  let time = Date.now();
  const device = () => ({ id: 1, room_id: roomId, name: 'Pi', room_name: 'Study', key_hash: digest(key) });
  async function startRelay() {
    const app = express();
    app.use(express.json());
    installCalibrationRelay(app, {
      now: () => time,
      admin(req, res, next) {
        const adminId = { 'admin-a': 1, 'admin-a-new': 1, 'admin-b': 2 }[req.get('Test-Staff')];
        if (!adminId) return res.sendStatus(403);
        req.user = { id: adminId };
        req.sessionHash = req.get('Test-Staff');
        next();
      },
      async query(sql, [user, id, room, hash]) {
        if (sql.includes('FROM calibration_credentials')) return user === digest(key) ? [device()] : [];
        if (sql.startsWith('INSERT')) {
          grants.set(user, { id, room, hash });
          return { affectedRows: 1 };
        }
        if (sql.startsWith('DELETE')) {
          if (grants.get(user)?.id === id) grants.delete(user);
          return { affectedRows: 1 };
        }
        assert.match(sql, /FROM calibration_trusted_devices/);
        const grant = grants.get(user);
        return grant?.room === roomId && grant.hash === digest(key) &&
          (id === undefined || id === grant.id) ? [device()] : [];
      }
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    const base = 'http://127.0.0.1:' + server.address().port + '/api/calibration';
    return (path, method = 'GET', body, staff = 'admin-a', credential) => fetch(base + path, {
      method, body: JSON.stringify(body),
      headers: {
        'Content-Type': 'application/json', 'Test-Staff': staff,
        ...(credential ? { Authorization: 'Bearer ' + credential } : {})
      }
    });
  }

  let call = await startRelay();
  const agent = (action, body) => call('/agent/' + action, 'POST', body, '', key);
  const connect = async () => {
    const token = seed().toString('base64url');
    const result = await agent('connect', { pairingDigest: digest(token) });
    assert.equal(result.status, 200);
    return { token, link: (await result.json()).link };
  };
  const tryPair = (token, staff = 'admin-a') => call('/pair', 'POST', { deviceId: 1, token, remember: true }, staff);
  const list = '/trusted-devices';
  const reconnect = (staff = 'admin-a') => call(list + '/1/reconnect', 'POST', undefined, staff);
  const forget = staff => call(list + '/1', 'DELETE', undefined, staff);
  const lease = (session, staff = 'admin-a') => call('/sessions/' + session, 'GET', undefined, staff);

  const first = await connect();
  assert.equal((await call(list, 'GET', undefined, 'monitor')).status, 403);
  assert.equal((await reconnect('security')).status, 403);
  assert.equal((await forget('security')).status, 403);
  assert.equal((await tryPair(first.token, 'monitor')).status, 403);
  assert.equal((await reconnect()).status, 404);
  assert.equal((await tryPair(seed().toString('base64url'))).status, 403);
  assert.equal(grants.size, 0);
  const original = await tryPair(first.token);
  assert.equal(original.status, 200);
  const { session } = await original.json();
  assert.equal((await tryPair(first.token)).status, 409);
  assert.deepEqual(await (await call(list)).json(), [
    { id: 1, room_id: 232, name: 'Pi', room_name: 'Study', online: true }
  ]);
  assert.deepEqual(await (await call(list, 'GET', undefined, 'admin-b')).json(), []);
  assert.equal((await reconnect('admin-b')).status, 404);
  assert.equal((await forget('admin-b')).status, 204);
  assert.equal((await lease(session)).status, 204);

  const refreshed = await reconnect();
  assert.equal(refreshed.status, 200);
  const active = (await refreshed.json()).session;
  assert.notEqual(active, session);
  assert.equal((await lease(session)).status, 410);
  const pending = call('/sessions/' + active + '/command', 'POST', { operation: 'start' });
  const polled = await (await agent('poll', { link: first.link })).json();
  assert.equal(polled.command.operation, 'start');
  assert.equal((await reconnect()).status, 409);
  assert.equal((await agent('result', {
    link: first.link, session: active, id: polled.command.id, status: 200, data: {}
  })).status, 204);
  assert.equal((await pending).status, 200);
  assert.equal((await reconnect()).status, 409);
  assert.equal((await call('/sessions/' + active, 'DELETE')).status, 204);
  assert.equal((await agent('poll', { link: first.link })).status, 410);

  call = await startRelay();
  assert.equal((await (await call(list)).json())[0].online, false);
  assert.equal((await reconnect('admin-a-new')).status, 409);
  await connect();
  const recovered = await reconnect('admin-a-new');
  assert.equal(recovered.status, 200);
  const recoveredId = (await recovered.json()).session;
  assert.equal((await lease(recoveredId, 'admin-a-new')).status, 204);

  roomId = 233;
  assert.equal((await lease(recoveredId, 'admin-a-new')).status, 410);
  assert.equal((await reconnect('admin-a-new')).status, 404);
  time += 8001;
  const moved = await connect();
  assert.equal((await tryPair(moved.token, 'admin-a-new')).status, 200);
  assert.equal((await forget('admin-a')).status, 204);
  assert.equal((await reconnect('admin-a-new')).status, 404);
  assert.equal((await agent('poll', { link: moved.link })).status, 410);
  const newLink = await connect();
  const pairedAgain = await tryPair(newLink.token);
  assert.equal(pairedAgain.status, 200);
  const pairedAgainId = (await pairedAgain.json()).session;
  key = seed().toString('hex');
  assert.equal((await lease(pairedAgainId)).status, 410);
  assert.equal((await reconnect()).status, 404);
});
