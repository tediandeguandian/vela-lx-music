import assert from 'node:assert/strict'
import { GAIN_MIN_DB, GAIN_MAX_DB, GAIN_PRESETS, clampGainDb, gainFactor, gainFromX, gainRatio } from '../src/utils/gain.js'

assert.equal(clampGainDb(-6), -6)
assert.equal(clampGainDb(-31), GAIN_MIN_DB)
assert.equal(clampGainDb(3), GAIN_MAX_DB)
assert.equal(clampGainDb(NaN), 0)
assert.equal(clampGainDb('-12.4'), -12)

assert.equal(gainFactor(0), 1)
assert.ok(Math.abs(gainFactor(-6) - 0.501187) < 0.0001)
assert.ok(Math.abs(gainFactor(-20) - 0.1) < 0.0001)

assert.equal(gainRatio(0), 1)
assert.equal(gainRatio(GAIN_MIN_DB), 0)
assert.ok(Math.abs(gainRatio(-15) - 0.5) < 1e-9)

assert.equal(gainFromX(28, 28, 376), -30)
assert.equal(gainFromX(404, 28, 376), 0)
assert.equal(gainFromX(-50, 28, 376), -30)
assert.equal(gainFromX(999, 28, 376), 0)
assert.equal(gainFromX(216, 28, 376), -15)

assert.equal(GAIN_PRESETS[0], 0)
assert.equal(GAIN_PRESETS[GAIN_PRESETS.length - 1], GAIN_MIN_DB)
for (let i = 1; i < GAIN_PRESETS.length; i++) assert.ok(GAIN_PRESETS[i] < GAIN_PRESETS[i - 1])

console.log('OK gain')