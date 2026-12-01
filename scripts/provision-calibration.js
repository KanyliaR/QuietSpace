require('dotenv').config({ quiet: true });
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { pool } = require('./migrate');
const { digest } = require('../lib/passwords');

async function main() {
  const [action, id, output] = process.argv.slice(2);
  if (!/^[1-9]\d{0,9}$/.test(id || '') || Number(id) > 4294967295 ||
      !((action === 'issue' && output) || (action === 'revoke' && !output))) {
    console.error('Usage: node scripts/provision-calibration.js issue DEVICE_ID PRIVATE_OUTPUT_FILE | revoke DEVICE_ID');
    process.exitCode = 1;
    return;
  }

  const db = pool();
  try {
    if (action === 'revoke') {
      const [result] = await db.execute('DELETE FROM calibration_credentials WHERE device_id=?', [id]);
      console.log(result.affectedRows ? 'Calibration credential revoked.' : 'No calibration credential was assigned.');
      return;
    }
    const key = randomBytes(32).toString('hex');
    const fd = fs.openSync(output, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, key + '\n');
      const [result] = await db.execute(`INSERT INTO calibration_credentials (device_id,key_hash)
        SELECT id,? FROM room_devices WHERE id=? AND enabled=TRUE`, [digest(key), id]);
      if (!result.affectedRows) throw Error('Device does not exist or is disabled.');
    } catch (error) {
      fs.unlinkSync(output);
      throw error;
    } finally {
      fs.closeSync(fd);
    }
    console.log('Calibration credential written to the private output file.');
  } finally {
    await db.end();
  }
}

main().catch(() => {
  console.error('Calibration credential operation failed. Check device status, existing credentials, database access, and output file permissions.');
  process.exitCode = 1;
});
