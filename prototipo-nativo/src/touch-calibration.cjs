'use strict';

// Coordinates on both sides of the bridge are in the range 0..4095.
function solveAxis(points, axis) {
  const m = Array.from({ length: 3 }, () => [0, 0, 0, 0]);
  for (const p of points) {
    const v = [p.rawX / 4095, p.rawY / 4095, 1];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) m[i][j] += v[i] * v[j];
      m[i][3] += v[i] * p[axis];
    }
  }
  for (let i = 0; i < 3; i++) {
    let pivot = i;
    for (let j = i + 1; j < 3; j++) if (Math.abs(m[j][i]) > Math.abs(m[pivot][i])) pivot = j;
    if (Math.abs(m[pivot][i]) < 1e-8) throw new Error('Pontos insuficientes ou alinhados.');
    [m[i], m[pivot]] = [m[pivot], m[i]];
    const divisor = m[i][i];
    for (let k = i; k < 4; k++) m[i][k] /= divisor;
    for (let j = 0; j < 3; j++) if (j !== i) {
      const factor = m[j][i];
      for (let k = i; k < 4; k++) m[j][k] -= factor * m[i][k];
    }
  }
  return [m[0][3] / 4095, m[1][3] / 4095, m[2][3]];
}

function fit(points) {
  if (points.length < 4) throw new Error('Pontos insuficientes.');
  const matrix = [...solveAxis(points, 'targetX'), ...solveAxis(points, 'targetY')];
  if (!matrix.every(Number.isFinite) || Math.abs(matrix[0] * matrix[4] - matrix[1] * matrix[3]) < 0.01)
    throw new Error('Matriz inválida ou degenerada.');
  return matrix;
}

function errorPixels(p, m, width, height) {
  const x = m[0] * p.rawX + m[1] * p.rawY + m[2];
  const y = m[3] * p.rawX + m[4] * p.rawY + m[5];
  return Math.hypot((x - p.targetX) * (width - 1) / 4095, (y - p.targetY) * (height - 1) / 4095);
}

module.exports = { fit, errorPixels };
