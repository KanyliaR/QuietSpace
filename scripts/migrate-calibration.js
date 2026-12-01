async function migrateCalibration(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS calibration_credentials (
    device_id INT UNSIGNED PRIMARY KEY,
    key_hash CHAR(64) NOT NULL UNIQUE,
    FOREIGN KEY (device_id) REFERENCES room_devices(id) ON DELETE CASCADE)`);
}

module.exports = { migrateCalibration };
