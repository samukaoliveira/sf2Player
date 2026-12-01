'use strict';
const assert = require('node:assert/strict');
const { fit, errorPixels } = require('../src/touch-calibration.cjs');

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
console.log('Calibração: ajuste, validação e pontos degenerados verificados.');
