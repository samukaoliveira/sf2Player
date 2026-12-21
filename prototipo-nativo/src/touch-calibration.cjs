'use strict';

function solveLinearSystem(matrix, values) {
  const n = values.length;
  const m = matrix.map((row, i) => [...row, values[i]]);
  for (let i = 0; i < n; i++) {
    let pivot = i;
    for (let j = i + 1; j < n; j++) if (Math.abs(m[j][i]) > Math.abs(m[pivot][i])) pivot = j;
    if (Math.abs(m[pivot][i]) < 1e-10) throw new Error('Pontos insuficientes ou mal distribuídos.');
    [m[i], m[pivot]] = [m[pivot], m[i]];
    const divisor = m[i][i];
    for (let k = i; k <= n; k++) m[i][k] /= divisor;
    for (let j = 0; j < n; j++) if (j !== i) {
      const factor = m[j][i];
      for (let k = i; k <= n; k++) m[j][k] -= factor * m[i][k];
    }
  }
  return m.map(row => row[n]);
}

function basis(point, degree) {
  const x = point.rawX / 4095;
  const y = point.rawY / 4095;
  return degree === 2 ? [x * x, y * y, x * y, x, y, 1] : [x, y, 1];
}

function fitAxis(points, axis, degree) {
  const rows = points.map(point => basis(point, degree));
  const n = rows[0].length;
  const normal = Array.from({ length: n }, () => Array(n).fill(0));
  const rhs = Array(n).fill(0);
  points.forEach((point, index) => {
    const row = rows[index];
    for (let i = 0; i < n; i++) {
      rhs[i] += row[i] * point[axis];
      for (let j = 0; j < n; j++) normal[i][j] += row[i] * row[j];
    }
  });
  return solveLinearSystem(normal, rhs);
}

function fitDegree(points, degree) {
  const x = fitAxis(points, 'targetX', degree);
  const y = fitAxis(points, 'targetY', degree);
  return degree === 2 ? [...x, ...y] : [x[0] / 4095, x[1] / 4095, x[2], y[0] / 4095, y[1] / 4095, y[2]];
}

const MAX_VALIDATION_ERROR_PX = 45;

function fit(points, width = 480, height = 320, validationPoints = null) {
  if (points.length < 6) throw new Error('Pontos insuficientes.');
  const affine = fitDegree(points, 1);
  const affineRms = Math.sqrt(points.reduce((sum, point) => sum + errorPixels(point, affine, width, height) ** 2, 0) / points.length);
  if (affineRms <= 8) return affine;

  // Resistive touch panels often bend near the edges. A quadratic mapping
  // can help at the edges. Prefer it only when the separate validation points
  // show that it predicts the real screen better than an affine transform.
  const candidates = [{ matrix: affine }];
  if (points.length >= 8) {
    try {
      const polynomial = fitDegree(points, 2);
      const [xx, yy, xy, x, y] = polynomial;
      const [yx, yyy, yxy, yx1, yy1] = polynomial.slice(6);
      const jacobian = (2 * xx * 0.5 + xy * 0.5 + x) * (2 * yyy * 0.5 + yxy * 0.5 + yy1)
        - (2 * yy * 0.5 + xy * 0.5 + y) * (2 * yx * 0.5 + yxy * 0.5 + yx1);
      const polynomialRms = Math.sqrt(points.reduce((sum, point) =>
        sum + errorPixels(point, polynomial, width, height) ** 2, 0) / points.length);
      if (polynomial.every(Number.isFinite) && Math.abs(jacobian) >= 1 &&
          polynomialRms < affineRms * 0.8) candidates.push({ matrix: polynomial });
    } catch (_) {
      // The affine candidate remains usable if the quadratic points are degenerate.
    }
  }

  if (!Array.isArray(validationPoints) || validationPoints.length === 0) return candidates.at(-1).matrix;
  const scored = candidates.map(candidate => {
    const errors = validationPoints.map(point => errorPixels(point, candidate.matrix, width, height));
    return {
      ...candidate,
      rms: Math.sqrt(errors.reduce((sum, error) => sum + error * error, 0) / errors.length),
      max: Math.max(...errors)
    };
  });
  const withinLimit = scored.filter(candidate => candidate.max <= MAX_VALIDATION_ERROR_PX);
  const pool = withinLimit.length ? withinLimit : scored;
  pool.sort((a, b) => withinLimit.length
    ? a.rms - b.rms || a.max - b.max
    : a.max - b.max || a.rms - b.rms);
  return pool[0].matrix;
}

function errorPixels(point, matrix, width, height) {
  let x, y;
  if (matrix.length === 12) {
    const bx = basis(point, 2);
    x = bx.reduce((sum, value, i) => sum + value * matrix[i], 0);
    y = bx.reduce((sum, value, i) => sum + value * matrix[i + 6], 0);
  } else {
    x = matrix[0] * point.rawX + matrix[1] * point.rawY + matrix[2];
    y = matrix[3] * point.rawX + matrix[4] * point.rawY + matrix[5];
  }
  return Math.hypot((x - point.targetX) * (width - 1) / 4095, (y - point.targetY) * (height - 1) / 4095);
}

module.exports = { fit, errorPixels, MAX_VALIDATION_ERROR_PX };
