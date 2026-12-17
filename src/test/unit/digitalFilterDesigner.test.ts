import { strict as assert } from 'assert';
import '../setup';
import * as path from 'path';
import { describe, test } from 'node:test';

const REPO_ROOT = path.resolve(__dirname, '../../..');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const filter = require(path.join(REPO_ROOT, 'media', 'webviews', 'digital-filter-designer', 'client.js'));

function approxEqual(actual: number, expected: number, eps = 1e-6, label = ''): void {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label ? `${label}: ` : ''}expected ${expected} ± ${eps}, got ${actual}`
  );
}

function evalMagDb(b: number[], a: number[], hz: number, fs: number): number {
  const resp = filter.evalResponseAtHz(b, a, hz, fs);
  return 20 * Math.log10(Math.max(1e-14, resp.mag));
}

describe('Digital Filter Designer Exhaustive Unit Tests', () => {
  test('numeric, coefficient, sinc, window, and normalization helpers handle edge cases', () => {
    assert.strictEqual(filter.clamp(5, 0, 10), 5);
    assert.strictEqual(filter.clamp(-3, 0, 10), 0);
    assert.strictEqual(filter.clamp(25, 0, 10), 10);
    assert.strictEqual(filter.clamp('bad', 2, 8), 2);

    assert.strictEqual(filter.fmt(Number.NaN), 'NaN');
    assert.strictEqual(filter.fmt(1.5, 4), '1.5');
    assert.strictEqual(filter.fmt(0.000123456, 4), '0.0001235');

    assert.strictEqual(filter.parseNumber('1,25', 0), 1.25);
    assert.strictEqual(filter.parseNumber('bad', 42), 42);
    assert.deepStrictEqual(filter.parseCoeffs('0.25, -0.5 1.25e-1; bad'), [0.25, -0.5, 0.125]);
    assert.deepStrictEqual(filter.parseCoeffs('none'), [0]);

    approxEqual(filter.sinc(0), 1, 1e-12, 'sinc(0)');
    approxEqual(filter.sinc(1), 0, 1e-12, 'sinc(1)');
    approxEqual(filter.sinc(0.5), 2 / Math.PI, 1e-9, 'sinc(0.5)');

    assert.strictEqual(filter.windowValue('hamming', 0, 1), 1);
    approxEqual(filter.windowValue('rectangular', 3, 11), 1, 1e-12);
    approxEqual(filter.windowValue('hann', 0, 11), 0, 1e-12);
    approxEqual(filter.windowValue('hann', 5, 11), 1, 1e-12);
    approxEqual(filter.windowValue('blackman', 0, 11), 0, 1e-9);
    approxEqual(filter.windowValue('blackman', 5, 11), 1, 1e-12);
    approxEqual(filter.windowValue('hamming', 0, 11), 0.08, 1e-12);
    approxEqual(filter.windowValue('hamming', 5, 11), 1, 1e-12);

    const norm = filter.normalizeBA([2, 4, 2], [2, -1, 0.5]);
    assert.deepStrictEqual(norm.b, [1, 2, 1]);
    assert.deepStrictEqual(norm.a, [1, -0.5, 0.25]);

    const zeroA0 = filter.normalizeBA([1, 2], [0, 0.5]);
    assert.deepStrictEqual(zeroA0.b, [1, 2]);
    assert.deepStrictEqual(zeroA0.a, [0, 0.5]);
  });

  test('RBJ IIR biquad designs cover all 8 filter types across sample rates, f0, Q, and gain', () => {
    const fs = 48000;
    const f0 = 1000;
    const Q = Math.SQRT1_2;

    // 1. Lowpass: unity at DC, -3 dB at f0 for Butterworth Q = 1/sqrt(2), strong attenuation at Nyquist
    const lp = filter.designBiquad('lowpass', fs, f0, Q, 0);
    assert.strictEqual(lp.b.length, 3);
    assert.strictEqual(lp.a.length, 3);
    approxEqual(lp.a[0], 1, 1e-12);
    approxEqual(evalMagDb(lp.b, lp.a, 0, fs), 0, 1e-4, 'LP DC');
    approxEqual(evalMagDb(lp.b, lp.a, f0, fs), -3.0103, 0.02, 'LP f0');
    assert.ok(evalMagDb(lp.b, lp.a, fs / 2, fs) < -60, 'LP Nyquist must attenuate deeply');

    // 2. Highpass: deep attenuation at DC, -3 dB at f0, ~0 dB near Nyquist
    const hp = filter.designBiquad('highpass', fs, f0, Q, 0);
    assert.ok(evalMagDb(hp.b, hp.a, 0, fs) < -100, 'HP DC');
    approxEqual(evalMagDb(hp.b, hp.a, f0, fs), -3.0103, 0.02, 'HP f0');
    approxEqual(evalMagDb(hp.b, hp.a, fs / 2, fs), 0, 0.02, 'HP Nyquist');

    // 3. Bandpass: 0 dB peak at f0, strong attenuation at DC & Nyquist, narrower bandwidth with higher Q
    const bpWide = filter.designBiquad('bandpass', fs, 2000, 1, 0);
    const bpNarrow = filter.designBiquad('bandpass', fs, 2000, 8, 0);
    approxEqual(evalMagDb(bpWide.b, bpWide.a, 2000, fs), 0, 1e-4, 'BP peak');
    assert.ok(evalMagDb(bpWide.b, bpWide.a, 0, fs) < -100);
    assert.ok(evalMagDb(bpWide.b, bpWide.a, fs / 2, fs) < -100);
    assert.ok(evalMagDb(bpNarrow.b, bpNarrow.a, 1500, fs) < evalMagDb(bpWide.b, bpWide.a, 1500, fs));

    // 4. Notch: 0 dB at DC & Nyquist, deep null at f0
    const notch = filter.designBiquad('notch', fs, 3000, 4, 0);
    approxEqual(evalMagDb(notch.b, notch.a, 0, fs), 0, 1e-4);
    approxEqual(evalMagDb(notch.b, notch.a, fs / 2, fs), 0, 1e-4);
    assert.ok(evalMagDb(notch.b, notch.a, 3000, fs) < -100, 'Notch null');

    // 5. Allpass: ~0 dB magnitude across entire Nyquist spectrum while shifting phase
    const ap = filter.designBiquad('allpass', fs, 4000, 1.5, 0);
    for (const hz of [0, 500, 2000, 4000, 12000, 24000]) {
      approxEqual(evalMagDb(ap.b, ap.a, hz, fs), 0, 1e-5, `AP mag at ${hz}`);
    }
    const apAtCenter = filter.evalResponseAtHz(ap.b, ap.a, 4000, fs);
    approxEqual(Math.abs(apAtCenter.phase), Math.PI, 0.05, 'AP phase near 180 deg at f0');

    // 6. Peaking EQ: +6 dB boost and -6 dB cut at f0, 0 dB at DC and Nyquist
    const peakBoost = filter.designBiquad('peaking', fs, 2500, 2, 6);
    const peakCut = filter.designBiquad('peaking', fs, 2500, 2, -6);
    approxEqual(evalMagDb(peakBoost.b, peakBoost.a, 2500, fs), 6, 1e-4);
    approxEqual(evalMagDb(peakCut.b, peakCut.a, 2500, fs), -6, 1e-4);
    approxEqual(evalMagDb(peakBoost.b, peakBoost.a, 0, fs), 0, 1e-4);
    approxEqual(evalMagDb(peakBoost.b, peakBoost.a, fs / 2, fs), 0, 1e-4);

    // 7. Low shelf & High shelf: +/-9 dB in their shelf regions, 0 dB in opposite extreme
    const ls = filter.designBiquad('lowshelf', fs, 800, 0.7071, 9);
    approxEqual(evalMagDb(ls.b, ls.a, 0, fs), 9, 1e-3, 'Low shelf DC');
    approxEqual(evalMagDb(ls.b, ls.a, fs / 2, fs), 0, 1e-3, 'Low shelf Nyquist');

    const hs = filter.designBiquad('highshelf', fs, 8000, 0.7071, -9);
    approxEqual(evalMagDb(hs.b, hs.a, 0, fs), 0, 1e-3, 'High shelf DC');
    approxEqual(evalMagDb(hs.b, hs.a, fs / 2, fs), -9, 1e-3, 'High shelf Nyquist');

    // Extreme clamping does not produce NaN or unstable coefficients
    const extreme = filter.designBiquad('lowpass', 100, 99999, 0, 0);
    assert.ok(extreme.b.every(Number.isFinite) && extreme.a.every(Number.isFinite));
  });

  test('FIR windowed-sinc designs cover all types, windows, tap clamping, symmetry, and band sorting', () => {
    const fs = 48000;

    for (const win of ['hamming', 'hann', 'blackman', 'rectangular']) {
      const lp = filter.designFir('lowpass', fs, 4000, 8000, 50, win); // even taps 50 -> forced odd 51
      assert.strictEqual(lp.b.length, 51, `Odd tap count enforced for ${win}`);
      assert.deepStrictEqual(lp.a, [1]);
      approxEqual(evalMagDb(lp.b, lp.a, 0, fs), 0, 1e-5, `FIR LP DC ${win}`);
      assert.ok(evalMagDb(lp.b, lp.a, 18000, fs) < -20, `FIR LP stopband ${win}`);
      // Symmetric linear-phase check
      for (let i = 0; i < 25; i++) {
        approxEqual(lp.b[i], lp.b[50 - i], 1e-12, `FIR symmetry idx ${i}`);
      }
    }

    // Tap bounds clamping (min 3, max 501)
    assert.strictEqual(filter.designFir('lowpass', fs, 1000, 2000, 1, 'hamming').b.length, 3);
    assert.strictEqual(filter.designFir('lowpass', fs, 1000, 2000, 999, 'hamming').b.length, 501);

    // Highpass FIR: attenuates DC, passes near Nyquist
    const hp = filter.designFir('highpass', fs, 6000, 12000, 61, 'blackman');
    assert.ok(evalMagDb(hp.b, hp.a, 0, fs) < -40);
    approxEqual(evalMagDb(hp.b, hp.a, fs / 2, fs), 0, 0.2);

    // Bandpass FIR with swapped f0/f1 (8000, 2000) -> same as (2000, 8000)
    const bp1 = filter.designFir('bandpass', fs, 2000, 8000, 65, 'hamming');
    const bp2 = filter.designFir('bandpass', fs, 8000, 2000, 65, 'hamming');
    assert.deepStrictEqual(bp1.b, bp2.b);
    assert.ok(evalMagDb(bp1.b, bp1.a, 5000, fs) > -1);
    assert.ok(evalMagDb(bp1.b, bp1.a, 0, fs) < -30);

    // Notch FIR: nulls center band, passes DC and Nyquist
    const notch = filter.designFir('notch', fs, 3000, 7000, 81, 'blackman');
    approxEqual(evalMagDb(notch.b, notch.a, 0, fs), 0, 0.2);
    assert.ok(evalMagDb(notch.b, notch.a, 5000, fs) < -25);
  });

  test('frequency response, phase unwrapping, axis ticks, and complex arithmetic work consistently', () => {
    const z1 = filter.c(3, 4);
    const z2 = filter.c(1, -2);
    approxEqual(filter.cabs(z1), 5, 1e-12);
    assert.deepStrictEqual(filter.cadd(z1, z2), { re: 4, im: 2 });
    assert.deepStrictEqual(filter.csub(z1, z2), { re: 2, im: 6 });
    assert.deepStrictEqual(filter.cmul(z1, z2), { re: 11, im: -2 });
    const q = filter.cdiv(z1, z2);
    approxEqual(q.re, -1, 1e-12);
    approxEqual(q.im, 2, 1e-12);

    const fir = filter.designFir('lowpass', 48000, 4000, 8000, 31, 'hamming');
    const linResp = filter.freqResponse(fir.b, fir.a, 128, 'linear', 48000);
    const logResp = filter.freqResponse(fir.b, fir.a, 128, 'log', 48000);
    assert.strictEqual(linResp.length, 128);
    assert.strictEqual(logResp.length, 128);
    assert.strictEqual(linResp[0].hz, 0);
    approxEqual(linResp[127].hz, 24000, 1e-9);
    assert.ok(logResp[0].hz > 0 && logResp[1].hz / logResp[0].hz > 1);

    const wrapped = [0, 1.5, 3.0, -3.0, -1.5, 0];
    const unwrapped = filter.unwrap(wrapped);
    for (let i = 1; i < unwrapped.length; i++) {
      assert.ok(unwrapped[i] > unwrapped[i - 1], 'Unwrapped phase should remain monotonic across ±pi boundary');
    }

    const linTicks = filter.makeXTicks(linResp, 'linear');
    const logTicks = filter.makeXTicks(logResp, 'log');
    assert.strictEqual(linTicks.length, 5);
    assert.ok(logTicks.length >= 2);
  });

  test('polynomial root solver, stability evaluation, and second-order Jury triangle handle stable/unstable filters', () => {
    // Degree 0, 1, 2 (real and complex conjugate)
    assert.deepStrictEqual(filter.roots([5]), []);
    const deg1 = filter.roots([2, -1]);
    assert.strictEqual(deg1.length, 1);
    approxEqual(deg1[0].re, 0.5, 1e-10);
    approxEqual(deg1[0].im, 0, 1e-10);

    const deg2Real = filter.roots([1, -0.7, 0.1]); // (z - 0.5)(z - 0.2)
    const realVals = deg2Real.map((r: any) => r.re).sort((a: number, b: number) => a - b);
    approxEqual(realVals[0], 0.2, 1e-10);
    approxEqual(realVals[1], 0.5, 1e-10);

    const deg2Complex = filter.roots([1, 0, 0.25]); // +-0.5j
    approxEqual(filter.cabs(deg2Complex[0]), 0.5, 1e-10);
    approxEqual(filter.cabs(deg2Complex[1]), 0.5, 1e-10);

    // Degree 4 Durand-Kerner roots: (z - 0.5)(z + 0.5)(z - 0.25)(z + 0.25) = z^4 - 0.3125 z^2 + 0.015625
    const deg4 = filter.roots([1, 0, -0.3125, 0, 0.015625]);
    assert.strictEqual(deg4.length, 4);
    const sortedRes = deg4.map((r: any) => r.re).sort((a: number, b: number) => a - b);
    [-0.5, -0.25, 0.25, 0.5].forEach((expected, idx) => approxEqual(sortedRes[idx], expected, 1e-6));

    // High-order guard (> maxDegree = 48)
    const highOrder = new Array(52).fill(0);
    highOrder[0] = 1;
    const skippedInfo = filter.rootInfo(highOrder, 48);
    assert.strictEqual(skippedInfo.skipped, true);
    assert.strictEqual(skippedInfo.degree, 51);

    // Stable RBJ biquad
    const bq = filter.designBiquad('lowpass', 48000, 1000, 0.7071, 0);
    const stableAnalysis = filter.evaluateStability(bq.b, bq.a, 48);
    assert.strictEqual(stableAnalysis.stable, true);
    assert.ok(stableAnalysis.maxPole < 1);
    assert.strictEqual(stableAnalysis.jury.inSecondOrder, true);
    assert.strictEqual(stableAnalysis.jury.juryStable, true);

    // Unstable IIR filter: pole at z = 1.2 -> (1 - 1.2 z^-1) => a = [1, -1.2]
    const unstable1 = filter.evaluateStability([1], [1, -1.2], 48);
    assert.strictEqual(unstable1.stable, false);
    assert.ok(unstable1.maxPole > 1);
    assert.strictEqual(unstable1.jury.inSecondOrder, false);

    // Unstable 2nd-order filter outside Jury triangle: a = [1, -2.5, 1.5] (roots 1.5 and 1.0)
    const unstable2 = filter.evaluateStability([1], [1, -2.5, 1.5], 48);
    assert.strictEqual(unstable2.stable, false);
    assert.strictEqual(unstable2.jury.inSecondOrder, true);
    assert.strictEqual(unstable2.jury.juryStable, false);
  });

  test('buildFilterArtifacts generates valid difference equation, H(z), and C code for FIR and IIR', () => {
    const firArt = filter.buildFilterArtifacts([0.25, 0.5, 0.25], [1]);
    assert.ok(firArt.differenceEquation.includes('y[n] = 0.25 x[n-0] + 0.5 x[n-1] + 0.25 x[n-2]'));
    assert.ok(firArt.transferFunction.includes('H(z) = (0.25 + 0.5 z^-1 + 0.25 z^-2) / (1)'));
    assert.ok(firArt.cImplementation.includes('typedef struct { double x[3]; } FirFilter;'));
    assert.ok(firArt.cImplementation.includes('double fir_step(FirFilter *s, double x)'));

    const iirArt = filter.buildFilterArtifacts([0.5, 1.0, 0.5], [2, -1.0, 0.5]);
    assert.deepStrictEqual(iirArt.normalized.b, [0.25, 0.5, 0.25]);
    assert.deepStrictEqual(iirArt.normalized.a, [1, -0.5, 0.25]);
    assert.ok(iirArt.differenceEquation.includes('- (-0.5) y[n-1] - (0.25) y[n-2]'));
    assert.ok(iirArt.cImplementation.includes('typedef struct { double w[2]; } IirFilter;'));
    assert.ok(iirArt.cImplementation.includes('double iir_step(IirFilter *s, double x)'));
  });
});
