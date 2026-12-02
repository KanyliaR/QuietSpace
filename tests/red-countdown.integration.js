const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const { test } = require('node:test');
const mysql = require('mysql2/promise');
const { hashPassword, digest } = require('../lib/passwords');

require('dotenv').config({ quiet: true });

test('Admin countdown settings reach device config and are pinned for each incident cycle', async () => {
  const { DB_HOST: host, DB_USER: user, DB_PASSWORD: password } = process.env;
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host), 'Use a loopback MySQL server for this test');
  const database = 'quietspace_countdown_test_' + randomBytes(8).toString('hex');
  const connection = await mysql.createConnection({ host, user, password, multipleStatements: true });
  let created = false, server, appDatabase, migrationPool;
  try {
    await connection.query('CREATE DATABASE ' + database);
    created = true;
    await connection.query('USE ' + database);
    const schema = fs.readFileSync('database/schema.sql', 'utf8')
      .replace('CREATE DATABASE IF NOT EXISTS sound_monitoring;', '').replace('USE sound_monitoring;', '');
    await connection.query(schema);
    const [legacy] = await connection.query("INSERT INTO incidents (room_id,trigger_level,status) VALUES (1,'legacy','resolved')");
    migrationPool = mysql.createPool({ host, user, password, database });
    const { migrate, migrateRedCountdown } = require('../scripts/migrate');
    await migrateRedCountdown(migrationPool);
    await migrate(migrationPool);
    await migrate(migrationPool);
    const [[existing]] = await connection.execute('SELECT trigger_level,status,timer_duration_seconds FROM incidents WHERE id=?',
      [legacy.insertId]);
    assert.deepEqual(existing, { trigger_level: 'legacy', status: 'resolved', timer_duration_seconds: 120 });

    const fixturePassword = randomBytes(16).toString('hex');
    const passwordHash = await hashPassword(fixturePassword);
    for (const [username, role] of [['countdown_admin','admin'], ['countdown_monitor','library_monitor']]) {
      await connection.execute('INSERT INTO staff_users (name,email,username,role,password_hash) VALUES (?,?,?,?,?)',
        [username, username + '@test.invalid', username, role, passwordHash]);
    }
    const devices = new Map();
    async function registerDevice(room) {
      const key = randomBytes(32).toString('hex');
      await connection.execute('INSERT INTO room_devices (room_id,name,key_hash) VALUES (?,?,?)',
        [room, 'Countdown fixture ' + room, digest(key)]);
      devices.set(room, key);
    }
    for (const room of [1, 2, 3]) await registerDevice(room);

    process.env.DB_NAME = database;
    process.env.NODE_ENV = 'test';
    process.env.APP_ORIGIN = '';
    const { app, db } = require('../server');
    appDatabase = db;
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    async function request(path, { method = 'GET', body, cookie, device = false } = {}) {
      const headers = { 'Content-Type': 'application/json', 'X-QuietSpace-Request': '1' };
      if (cookie) headers.Cookie = cookie;
      if (device) headers.Authorization = 'Bearer ' + devices.get(device === true ? 1 : device);
      return fetch(base + path, { method, headers, body: JSON.stringify(body), redirect: 'manual' });
    }
    async function login(username) {
      const response = await request('/api/auth/login', { method: 'POST', body: { username, password: fixturePassword } });
      assert.equal(response.status, 200);
      return response.headers.get('set-cookie').split(';')[0];
    }
    const admin = await login('countdown_admin');
    const monitor = await login('countdown_monitor');
    const config = async (room = 1) => {
      const response = await request('/api/device/config?room_id=' + room, { device: room });
      assert.equal(response.status, 200);
      return response.json();
    };
    const save = (seconds, cookie = admin) => request('/api/settings/red-countdown', {
      method: 'PUT', cookie, body: { redCountdownSeconds: seconds, yellowThreshold: 99, redThreshold: 100 }
    });
    const saveGeneral = body => request('/api/settings', { method: 'PUT', cookie: admin, body });
    async function incident(action, extra = {}) {
      const response = await request('/api/incidents/' + action, {
        method: 'POST', device: true, body: { room_id: 1, request_id: randomUUID(), ...extra }
      });
      assert.ok(response.ok, 'Incident action ' + action + ' returned ' + response.status);
      return response.json();
    }

    for (const room of devices.keys()) assert.equal((await config(room)).redCountdownSeconds, 120);
    assert.equal((await request('/api/settings/red-countdown', { method: 'PUT', body: { redCountdownSeconds: 300 } })).status, 401);
    assert.equal((await save(300, monitor)).status, 403);
    for (const invalid of [0, 119, 121, 150, 601, 660, '300', null, undefined])
      assert.equal((await save(invalid)).status, 400);
    assert.equal((await saveGeneral({ yellowThreshold: 10, redThreshold: 17, redCountdownSeconds: 150 })).status, 400);
    assert.equal((await incident('start', { trigger_level: 'red' })).timer_duration_seconds, 120);
    const oldIncident = (await config()).incident;
    const result = await save(300);
    assert.equal(result.status, 200);
    assert.equal((await result.json()).redCountdownSeconds, 300);
    assert.equal((await (await request('/api/settings', { cookie: admin })).json()).redCountdownSeconds, 300);
    const next = await config();
    assert.equal(next.redCountdownSeconds, 300);
    const [future] = await connection.query("INSERT INTO rooms (room_name,location) VALUES ('Future room','Test library')");
    await registerDevice(future.insertId);
    for (const room of devices.keys()) {
      const roomConfig = await config(room);
      assert.equal(roomConfig.room_id, room);
      assert.equal(roomConfig.redCountdownSeconds, 300);
    }
    assert.deepEqual([next.yellowThreshold, next.redThreshold], [10, 17]);
    assert.deepEqual(next.incident, oldIncident);
    const [[settings]] = await connection.query('SELECT staff_settings FROM system_settings WHERE id=1');
    const savedSettings = typeof settings.staff_settings === 'string' ? JSON.parse(settings.staff_settings) : settings.staff_settings;
    assert.equal(savedSettings.redCountdownSeconds, 300);
    assert.equal((await incident('escalate')).timer_duration_seconds, 300);
    assert.equal((await config()).incident.timer_duration_seconds, 300);
    assert.equal((await saveGeneral({ yellowThreshold: 10, redThreshold: 17 })).status, 200);
    assert.equal((await config()).redCountdownSeconds, 300);
    await incident('resolve');
    assert.equal((await config()).incident, null);
    assert.equal((await incident('start', { trigger_level: 'red' })).timer_duration_seconds, 300);
  } finally {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (appDatabase) await appDatabase.promise().end();
    if (migrationPool) await migrationPool.end();
    try { if (created) await connection.query('DROP DATABASE ' + database); }
    finally { await connection.end(); }
  }
});
