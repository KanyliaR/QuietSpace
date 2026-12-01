const assert = require('node:assert/strict');
const { test } = require('node:test');
const { analyticsCsv } = require('../lib/analytics');

const start = Date.parse('2026-11-17T14:00:00Z');
const window = { start, end: start + 3600000 };
const headers = 'room_id,room_name,bucket_start_utc,bucket_end_utc,average_noise_index,reading_count,provenance\r\n';

test('empty analytics exports contain headers without invented readings', () => {
  assert.equal(analyticsCsv([{id:1,room_name:'Room 232'}], [], window), headers);
});

test('analytics exports use actual bucket means and neutralize spreadsheet formulas', () => {
  const rooms = [{id:1,room_name:'=Room "232",\nNorth'}];
  const readings = [8, 12].map((level, i) => ({
    id:i+1, room_id:1, level, status_color:'green', recorded_at:new Date(start+1000*i)
  }));
  assert.equal(analyticsCsv(rooms, readings, window), headers +
    '1,"\'=Room ""232"",\nNorth",2026-11-17T14:00:00.000Z,2026-11-17T15:00:00.000Z,10,2,stored_source_unverified\r\n');
});
