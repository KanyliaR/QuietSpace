const defaultSeconds = 120;

function validCountdown(seconds) {
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 3600;
}

function countdownSeconds(settings) {
  const values = typeof settings === 'string' ? JSON.parse(settings) : settings;
  return validCountdown(values?.redCountdownSeconds) ? values.redCountdownSeconds : defaultSeconds;
}

module.exports = { countdownSeconds, validCountdown };
