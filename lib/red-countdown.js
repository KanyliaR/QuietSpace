const defaultSeconds = 120;

function validCountdown(seconds) {
  return Number.isInteger(seconds) && seconds >= 120 && seconds <= 600 && seconds % 60 === 0;
}

function countdownSeconds(settings) {
  const values = typeof settings === 'string' ? JSON.parse(settings) : settings;
  return validCountdown(values?.redCountdownSeconds) ? values.redCountdownSeconds : defaultSeconds;
}

module.exports = { countdownSeconds, validCountdown };
