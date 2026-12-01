async function migrateCalibrationHistory(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS calibration_recording_history (
    device_id INT UNSIGNED PRIMARY KEY,
    recordings JSON NOT NULL,
    FOREIGN KEY (device_id) REFERENCES room_devices(id) ON DELETE CASCADE)`);
}

module.exports = { migrateCalibrationHistory };
