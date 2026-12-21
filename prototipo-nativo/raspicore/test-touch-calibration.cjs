'use strict';
const assert = require('node:assert/strict');
const { fit, errorPixels, MAX_VALIDATION_ERROR_PX } = require('../src/touch-calibration.cjs');

// A rotated, mirrored panel with offsets and slight skew, in normalized units.
const expected = [0.025, -1.1, 4320, 1.13, -0.02, -290];
function point(x, y) {
  return { rawX: x, rawY: y,
    targetX: expected[0] * x + expected[1] * y + expected[2],
    targetY: expected[3] * x + expected[4] * y + expected[5] };
}
const samples = [];
for (const x of [500, 2000, 3500]) for (const y of [500, 2000, 3500]) samples.push(point(x, y));
const matrix = fit(samples);
for (let i = 0; i < 6; i++) assert.ok(Math.abs(matrix[i] - expected[i]) < 1e-8);
assert.ok(errorPixels(point(1250, 2750), matrix, 480, 320) < 1e-8);
const incorrectTouch = { ...point(1250, 2750), rawX: 2000 };
assert.ok(errorPixels(incorrectTouch, matrix, 480, 320) > 30);
assert.throws(() => fit([point(1, 1), point(2, 2), point(3, 3), point(4, 4)]));
assert.throws(() => fit(samples.slice(0, 3)));

// Regression from a real 480x320 calibration. The quadratic model fit the
// nine training taps better but put all four held-out taps 54–72 px away.
const fitPixels = [
  [2465, 685, 38, 51], [1316, 2084, 240, 51], [2710, 3638, 441, 51],
  [1647, 640, 38, 166], [1049, 2218, 240, 166], [1681, 3705, 441, 166],
  [625, 842, 38, 284], [541, 2377, 240, 284], [586, 3649, 441, 284]
];
const validationPixels = [
  [2019, 1270, 129, 102], [2138, 2956, 350, 102],
  [1092, 1235, 129, 230], [976, 2913, 350, 230]
];
function calibrationPoint([rawX, rawY, x, y]) {
  return { rawX, rawY, targetX: x * 4095 / 479, targetY: y * 4095 / 319 };
}
const calibrated = fit(fitPixels.map(calibrationPoint), 480, 320,
  validationPixels.map(calibrationPoint));
assert.equal(calibrated.length, 6, 'holdout should select the affine model');
assert.ok(Math.max(...validationPixels.map(calibrationPoint)
  .map(point => errorPixels(point, calibrated, 480, 320))) <= MAX_VALIDATION_ERROR_PX);
console.log('Calibração: ajuste, validação e pontos degenerados verificados.');
