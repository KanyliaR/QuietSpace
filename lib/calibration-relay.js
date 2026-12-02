const { randomBytes, timingSafeEqual } = require('node:crypto');
const { digest } = require('./passwords');
const { asyncRoute } = require('./http');

const prefix = '/api/calibration';
const browserSessionLeaseMs = 180_000;
const hex = /^[a-f0-9]{64}$/;
const pairing = /^[A-Za-z0-9_-]{43}$/;
const createId = () => randomBytes(32).toString('hex');
const versionPattern = /^[A-Za-z0-9_-]{1,100}$/;
const invalidatesApproval = new Set(['start', 'reset', 'edit', 'approve', 'restore']);
const operations = new Set(['status', 'data', 'configs', 'start', 'stop', 'reset', 'edit', 'approve', 'restore']);

function approvedVersion(data) {
  const { configurationVersion, yellowThreshold, redThreshold } = data || {};
  if (typeof configurationVersion !== 'string' || !versionPattern.test(configurationVersion) ||
      data.schemaVersion !== 1 || data.source !== 'raspberry-pi-calibration' ||
      data.measurementScale !== 'quietspace-rms-x500' ||
      !Number.isInteger(yellowThreshold) || !Number.isInteger(redThreshold) ||
      yellowThreshold < 0 || yellowThreshold >= redThreshold || redThreshold > 500) return null;
  return { configurationVersion, yellowThreshold, redThreshold };
}

function recordingSummaries(peer, records) {
  if (!Array.isArray(records) || records.length > 30) throw Error('Invalid recording history size');
  return records.map(record => {
    if (!record || !/^[a-f0-9]{32}$/.test(record.id || '') ||
        !/^[a-f0-9]{32}$/.test(record.sessionId || '') ||
        !['quiet','moderate','loud'].includes(record.label) ||
        !['complete','interrupted'].includes(record.status) ||
        !Number.isFinite(Date.parse(record.startedAt)) ||
        !Number.isFinite(record.duration) || record.duration < 0 || record.duration > 120)
      throw Error('Invalid calibration history record');
    const statistics = {};
    for (const field of ['count','mean','min','max','median','p05','p95','sd']) {
      const value = record.statistics?.[field];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 500)
        statistics[field] = value;
    }
    return {id:record.id, sessionId:record.sessionId, label:record.label, startedAt:new Date(record.startedAt).toISOString(),
      duration:record.duration, status:record.status, excluded:record.excluded === true, statistics,
      microphone:typeof record.microphone === 'string' ? record.microphone.slice(0,160) : '',
      deviceId:peer.id, deviceName:peer.name, roomId:peer.room_id, roomName:peer.room_name};
  });
}

function installCalibrationRelay(app, { query, admin, applyThresholds, historyEnabled = false, now = Date.now }) {
  const devices = new Map();
  const sessions = new Map();

  function closeSession(peer) {
    if (!peer.session) return;
    sessions.delete(peer.session.id);
    peer.session = null;
    for (const command of peer.commands.values()) command.finish(410, { error: 'Calibration session ended' });
    peer.wake?.();
  }

  function prune() {
    for (const [id, peer] of devices) {
      if (peer.session?.expires <= now()) closeSession(peer);
      if (peer.seen + 8000 <= now() || (!peer.session && (!peer.proof || peer.pairUntil <= now()))) {
        closeSession(peer);
        devices.delete(id);
      }
    }
  }

  function closeOwner(owner) {
    for (const peer of sessions.values()) {
      if (peer.session.owner === owner) closeSession(peer);
    }
  }

  async function findDevice(hash) {
    const [row] = await query(`SELECT d.id, d.room_id, d.name, r.room_name
      FROM calibration_credentials c JOIN room_devices d ON d.id=c.device_id
      JOIN rooms r ON r.id=d.room_id WHERE c.key_hash=? AND d.enabled=TRUE`, [hash]);
    return row;
  }

  async function trustedDevices(userId, deviceId) {
    return query(`SELECT d.id, d.room_id, d.name, r.room_name, c.key_hash
      FROM calibration_trusted_devices t
      JOIN calibration_credentials c ON c.device_id=t.device_id AND c.key_hash=t.credential_hash
      JOIN room_devices d ON d.id=t.device_id AND d.room_id=t.room_id
      JOIN rooms r ON r.id=d.room_id WHERE t.user_id=? AND d.enabled=TRUE
      ${deviceId === undefined ? 'ORDER BY r.room_name,d.name,d.id' : 'AND d.id=?'}`,
    deviceId === undefined ? [userId] : [userId, deviceId]);
  }

  function matchesPeer(row, peer) {
    return !!peer && row?.room_id === peer.room_id && row.key_hash === peer.credential;
  }

  function openSession(req, res, peer, trusted = false) {
    closeOwner(req.sessionHash);
    const session = {
      id: createId(), owner: req.sessionHash, userId: req.user?.id, trusted,
      expires: now() + browserSessionLeaseMs
    };
    peer.session = session;
    sessions.set(session.id, peer);
    peer.wake?.();
    res.json({ session: session.id });
  }

  function removePeer(peer) {
    closeSession(peer);
    devices.delete(peer.id);
    peer.wake?.();
  }

  async function device(req, res, next) {
    const key = /^Bearer ([a-f0-9]{64})$/.exec(req.get('Authorization') || '')?.[1];
    if (!key) return res.status(401).json({ error: 'Calibration credential required' });
    const hash = digest(key);
    const row = await findDevice(hash);
    if (!row) {
      for (const peer of devices.values()) {
        if (peer.credential === hash) removePeer(peer);
      }
      return res.status(401).json({ error: 'Calibration credential rejected' });
    }
    req.calibrationDevice = row;
    req.calibrationCredential = hash;
    next();
  }

  function activePeer(req, res, next) {
    prune();
    const peer = devices.get(req.calibrationDevice.id);
    if (!peer || peer.link !== req.body?.link || peer.credential !== req.calibrationCredential)
      return res.status(410).json({ error: 'Pi connection expired' });
    if (peer.room_id !== req.calibrationDevice.room_id) {
      removePeer(peer);
      return res.status(410).json({ error: 'Pi room assignment changed' });
    }
    peer.seen = now();
    req.calibrationPeer = peer;
    next();
  }

  app.post(prefix + '/agent/connect', asyncRoute(device), (req, res) => {
    const { id, room_id, name, room_name } = req.calibrationDevice;
    const proof = req.body?.pairingDigest;
    if (typeof proof !== 'string' || !hex.test(proof)) return res.status(400).json({ error: 'Invalid pairing proof' });
    prune();
    const previous = devices.get(id);
    if (previous?.credential === req.calibrationCredential)
      return res.status(409).json({ error: 'Device already connected' });
    if (previous) removePeer(previous);
    const peer = {
      id, room_id, name, room_name, credential: req.calibrationCredential, link: createId(), proof,
      pairUntil: now() + 120000, seen: now(), attempts: 0, commands: new Map(), session: null,
      history: historyEnabled && req.body.historyVersion === 1
    };
    devices.set(id, peer);
    res.json({ link: peer.link, room: room_name, device: name, deviceId: id, roomId: room_id });
  });

  app.post(prefix + '/agent/poll', asyncRoute(device), activePeer, asyncRoute(async (req, res) => {
    const peer = req.calibrationPeer;
    if (peer.wake) return res.status(409).json({ error: 'Poll already open' });
    if (!peer.session || ![...peer.commands.values()].some(command => !command.sent)) {
      await new Promise(resolve => {
        const timer = setTimeout(wake, 2500);
        function wake() {
          clearTimeout(timer);
          res.off('close', wake);
          peer.wake = null;
          resolve();
        }
        peer.wake = wake;
        res.once('close', wake);
      });
    }
    if (res.destroyed) return;
    prune();
    if (devices.get(peer.id) !== peer) return res.status(410).json({ error: 'Pi connection expired' });
    let command = peer.session && [...peer.commands.values()].find(item => !item.sent);
    if (command) {
      const device = await findDevice(peer.credential);
      if (devices.get(peer.id) !== peer || device?.room_id !== peer.room_id) {
        if (devices.get(peer.id) === peer) removePeer(peer);
        return res.status(device ? 410 : 401).json({ error: 'Pi connection is no longer authorized' });
      }
      const session = peer.session;
      if (session?.trusted) {
        const [row] = await trustedDevices(session.userId, peer.id);
        if (peer.session === session && !matchesPeer(row, peer)) closeSession(peer);
      }
      if (res.destroyed) return;
      if (peer.commands.get(command.payload.id) === command && peer.session && !command.sent) command.sent = true;
      else command = null;
    }
    res.json({ session: peer.session?.id || null, command: command ? command.payload : null });
  }));

  app.post(prefix + '/agent/result', asyncRoute(device), activePeer, asyncRoute(async (req, res) => {
    const peer = req.calibrationPeer;
    const command = peer.commands.get(req.body?.id);
    if (!command?.sent || peer.session?.id !== req.body?.session) return res.sendStatus(204);
    const { status, data } = req.body;
    if (![200, 201, 400, 404, 503].includes(status) || !data || typeof data !== 'object')
      return res.status(400).json({ error: 'Invalid calibration result' });
    if (status === 200) {
      const { operation } = command.payload;
      if (operation === 'start') peer.session.recording = true;
      if (operation === 'stop' || operation === 'reset') peer.session.recording = false;
      if (operation === 'data' && Object.hasOwn(data, 'current')) peer.session.recording = !!data.current;
    }
    if (peer.history && command.payload.operation === 'data' && status === 200) {
      let summary;
      try { summary = JSON.stringify(recordingSummaries(peer, data.sessions)); }
      catch { command.finish(400, {error:'Invalid recording history from Pi'}); return res.sendStatus(204); }
      if (peer.historySnapshot !== summary) {
        try {
          await query(`INSERT INTO calibration_recording_history (device_id, recordings) VALUES (?,?)
            ON DUPLICATE KEY UPDATE recordings=?`, [peer.id, summary, summary]);
          peer.historySnapshot = summary;
        } catch {
          data.storageError = 'The Pi has your recordings, but Azure history could not sync.';
        }
      }
    }
    command.finish(status, data);
    res.sendStatus(204);
  }));

  if (historyEnabled) app.get(prefix + '/history', admin, asyncRoute(async (req, res) => {
    const rows = await query('SELECT recordings FROM calibration_recording_history ORDER BY device_id LIMIT 100');
    const recordings = rows.flatMap(row => typeof row.recordings === 'string' ? JSON.parse(row.recordings) : row.recordings);
    res.json(recordings.sort((a,b) => b.startedAt.localeCompare(a.startedAt)));
  }));

  app.get(prefix + '/devices', admin, (req, res) => {
    prune();
    res.json([...devices.values()].filter(peer => peer.proof && !peer.session && !peer.pairing && peer.attempts < 5)
      .map(({ id, room_id, name, room_name }) => ({ id, room_id, name, room_name })));
  });

  app.post(prefix + '/pair', admin, asyncRoute(async (req, res) => {
    prune();
    const { deviceId, token, remember } = req.body || {};
    const peer = devices.get(deviceId);
    if (!peer?.proof || peer.session || peer.pairing || peer.attempts >= 5 ||
        typeof token !== 'string' || !pairing.test(token))
      return res.status(409).json({ error: 'Pi is unavailable or pairing expired' });
    peer.attempts++;
    if (!timingSafeEqual(Buffer.from(peer.proof, 'hex'), Buffer.from(digest(token), 'hex')))
      return res.status(403).json({ error: 'Pairing token does not match the selected Pi' });

    if (remember === true) {
      peer.pairing = true;
      try {
        await query(`INSERT INTO calibration_trusted_devices (user_id,device_id,room_id,credential_hash)
          VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE room_id=?,credential_hash=?`,
        [req.user.id, peer.id, peer.room_id, peer.credential, peer.room_id, peer.credential]);
      } finally {
        peer.pairing = false;
      }
      prune();
      if (devices.get(peer.id) !== peer)
        return res.status(409).json({ error: 'Device remembered. Wait for the Pi to come online, then reconnect.' });
    }
    peer.proof = null;
    openSession(req, res, peer, remember === true);
  }));

  app.get(prefix + '/trusted-devices', admin, asyncRoute(async (req, res) => {
    const rows = await trustedDevices(req.user.id);
    prune();
    res.json(rows.map(({ id, room_id, name, room_name, key_hash }) => ({
      id, room_id, name, room_name, online: matchesPeer({ room_id, key_hash }, devices.get(id))
    })));
  }));

  app.post(prefix + '/trusted-devices/:id/reconnect', admin, asyncRoute(async (req, res) => {
    const deviceId = Number(req.params.id);
    if (!Number.isSafeInteger(deviceId) || deviceId < 1) return res.sendStatus(400);
    const [row] = await trustedDevices(req.user.id, deviceId);
    if (!row) return res.status(404).json({ error: 'Pair with this Pi manually before reconnecting.' });
    prune();
    const peer = devices.get(deviceId);
    if (!matchesPeer(row, peer)) return res.status(409).json({ error: 'The remembered Pi is offline. Start its calibration service and try again.' });
    if (peer.pairing || (peer.session && (peer.session.owner !== req.sessionHash ||
        peer.session.recording || peer.commands.size)))
      return res.status(409).json({ error: 'The Pi already has an active calibration session. Disconnect it first.' });
    if ([...sessions.values()].some(other => other.session.owner === req.sessionHash &&
        (other.session.recording || other.commands.size)))
      return res.status(409).json({ error: 'Finish your current calibration recording first.' });
    peer.proof = null;
    openSession(req, res, peer, true);
  }));

  app.delete(prefix + '/trusted-devices/:id', admin, asyncRoute(async (req, res) => {
    const deviceId = Number(req.params.id);
    if (!Number.isSafeInteger(deviceId) || deviceId < 1) return res.sendStatus(400);
    await query('DELETE FROM calibration_trusted_devices WHERE user_id=? AND device_id=?', [req.user.id, deviceId]);
    const peer = devices.get(deviceId);
    if (peer?.session?.userId === req.user.id) closeSession(peer);
    res.sendStatus(204);
  }));

  app.use(prefix + '/sessions/:id', admin, asyncRoute(async (req, res, next) => {
    prune();
    const peer = sessions.get(req.params.id);
    const session = peer?.session;
    const ended = () => res.status(410).json({ error: 'Calibration session ended' });
    if (!session || session.owner !== req.sessionHash) return ended();
    if (session.trusted && req.method !== 'DELETE') {
      const [row] = await trustedDevices(session.userId, peer.id);
      prune();
      if (peer.session !== session) return ended();
      if (!matchesPeer(row, peer)) {
        closeSession(peer);
        return ended();
      }
    }
    session.expires = now() + browserSessionLeaseMs;
    req.calibrationPeer = peer;
    next();
  }));

  app.get(prefix + '/sessions/:id', (req, res) => res.sendStatus(204));
  app.delete(prefix + '/sessions/:id', (req, res) => {
    closeSession(req.calibrationPeer);
    res.sendStatus(204);
  });

  function requestPi(peer, res, operation, body) {
    if (peer.commands.size >= 4) return Promise.resolve([429, { error: 'Pi is busy' }]);
    const id = createId();
    const captureCommand = operation === 'start' || operation === 'stop';
    return new Promise(resolve => {
      function finish(status, data) {
        clearTimeout(timer);
        peer.commands.delete(id);
        res.off('close', cancel);
        resolve([status, data]);
      }
      function cancel() {
        if (captureCommand) closeSession(peer);
        else finish(410, { error: 'Calibration request cancelled' });
      }
      const timer = setTimeout(() => {
        if (captureCommand) closeSession(peer);
        else finish(504, { error: 'Pi did not respond in time' });
      }, 5000);
      peer.commands.set(id, { payload: { id, operation, body }, finish, sent: false });
      res.once('close', cancel);
      peer.wake?.();
    });
  }

  app.post(prefix + '/sessions/:id/command', asyncRoute(async (req, res) => {
    const { operation, body } = req.body || {};
    if (!operations.has(operation) && !(typeof operation === 'string' && /^configs\/[A-Za-z0-9_-]{1,100}$/.test(operation)))
      return res.status(400).json({ error: 'Unsupported calibration operation' });
    if (body !== undefined && (!body || typeof body !== 'object' || Array.isArray(body) || Buffer.byteLength(JSON.stringify(body)) > 4096))
      return res.status(400).json({ error: 'Invalid calibration command body' });
    const peer = req.calibrationPeer;
    const session = peer.session;
    if (invalidatesApproval.has(operation)) {
      session.approved = null;
      session.approvalGeneration = (session.approvalGeneration || 0) + 1;
    }
    const generation = session.approvalGeneration;
    const [status, data] = await requestPi(peer, res, operation, body);
    if (status === 201 && (operation === 'approve' || operation === 'restore') &&
        peer.session === session && session.approvalGeneration === generation) {
      session.approved = approvedVersion(data);
    }
    if (!res.destroyed) res.status(status).json(data);
  }));

  app.post(prefix + '/sessions/:id/apply', asyncRoute(async (req, res) => {
    const peer = req.calibrationPeer;
    const session = peer.session;
    const approved = session.approved;
    if (!approved || approved.configurationVersion !== req.body?.version)
      return res.status(409).json({ error: 'Approve this calibration version on the paired Pi before applying it' });

    const [status, data] = await requestPi(peer, res, 'configs/' + approved.configurationVersion);
    if (res.destroyed) return;
    if (status !== 200) return res.status(status).json(data);
    const verified = approvedVersion(data);
    if (!verified || verified.configurationVersion !== approved.configurationVersion ||
        verified.yellowThreshold !== approved.yellowThreshold || verified.redThreshold !== approved.redThreshold)
      return res.status(409).json({ error: 'The approved calibration version could not be verified' });

    const stillApproved = () => {
      prune();
      return !res.destroyed && peer.session === session && session.approved === approved;
    };
    if (!stillApproved()) return res.status(410).json({ error: 'Calibration approval is no longer active' });
    const { yellowThreshold, redThreshold } = verified;
    return applyThresholds(req, res, { yellowThreshold, redThreshold }, stillApproved);
  }));

  return { closeOwner };
}
module.exports = { installCalibrationRelay };
