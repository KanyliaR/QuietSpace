async function migrateCalibrationTrust(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS calibration_trusted_devices (
    user_id INT UNSIGNED NOT NULL,
    device_id INT UNSIGNED NOT NULL,
    room_id INT UNSIGNED NOT NULL,
    credential_hash CHAR(64) NOT NULL,
    PRIMARY KEY (user_id,device_id),
    FOREIGN KEY (user_id) REFERENCES staff_users(id) ON DELETE CASCADE,
    FOREIGN KEY (device_id) REFERENCES calibration_credentials(device_id) ON DELETE CASCADE)`);
}

module.exports = { migrateCalibrationTrust };
