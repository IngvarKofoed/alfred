import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatElapsed, MAX_RECORDING_SECONDS, NOTHING_RECORDED, pickMimeType, recordingProblem } from './recorder';

test('the first supported format wins', () => {
  assert.equal(pickMimeType(() => true), 'audio/webm;codecs=opus');
  assert.equal(pickMimeType((t) => t === 'audio/mp4'), 'audio/mp4');
});

test('no supported format leaves the choice to the browser', () => {
  assert.equal(pickMimeType(() => false), undefined);
});

test('elapsed time is m:ss', () => {
  assert.equal(formatElapsed(0), '0:00');
  assert.equal(formatElapsed(9.9), '0:09');
  assert.equal(formatElapsed(65), '1:05');
  assert.equal(formatElapsed(MAX_RECORDING_SECONDS), '5:00');
});

test('a recording under half a second or without data is rejected', () => {
  assert.equal(recordingProblem(0.4, 1000), NOTHING_RECORDED);
  assert.equal(recordingProblem(2, 0), NOTHING_RECORDED);
  assert.equal(recordingProblem(0.5, 1), undefined);
});
