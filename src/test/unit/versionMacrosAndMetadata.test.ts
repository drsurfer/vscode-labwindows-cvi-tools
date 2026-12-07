import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { suite, test } from 'node:test';
import {
  expandCviVersionMacros,
  formatNumericVersionDots,
  hasTargetVersionAutoIncrement,
  hasVersionAutoIncrement,
  incrementNumericVersionString,
  incrementReleaseTargetVersionFields,
  normalizeNumericVersionCommas,
  parseNativeTargetSettings,
  parseNumericVersionParts,
  parseNumericVersionSegments
} from '../../model/cviTargetSettings';
import { parseCompanyNameFromRc, probeCviCompanyName } from '../../utils/cviCompanyProbe';
import { parsePeFixedFileVersion, parsePeVersionStringValue, readPeFileVersion } from '../../utils/peVersionReader';

function createSyntheticVersionInfoBuffer(
  major: number,
  minor: number,
  build: number,
  revision: number,
  companyName: string
): Buffer {
  // Build VS_VERSIONINFO tree with VS_FIXEDFILEINFO + StringFileInfo/040904b0/CompanyName
  const pad4 = (len: number): number => (len + 3) & ~3;
  const encodeBlock = (
    key: string,
    type: number,
    valueBuf: Buffer,
    children: Buffer[]
  ): Buffer => {
    const keyBuf = Buffer.from(`${key}\0`, 'utf16le');
    const valOff = pad4(6 + keyBuf.length);
    const valueLen = type === 1 ? valueBuf.length / 2 : valueBuf.length;
    const childStart = pad4(valOff + valueBuf.length);
    const totalChildren = children.reduce((acc, c) => pad4(acc) + c.length, 0);
    const totalLen = childStart + totalChildren;
    const out = Buffer.alloc(totalLen, 0);
    out.writeUInt16LE(totalLen, 0);
    out.writeUInt16LE(valueLen, 2);
    out.writeUInt16LE(type, 4);
    keyBuf.copy(out, 6);
    valueBuf.copy(out, valOff);
    let cursor = childStart;
    for (const child of children) {
      cursor = pad4(cursor);
      child.copy(out, cursor);
      cursor += child.length;
    }
    return out;
  };

  const fixed = Buffer.alloc(52, 0);
  fixed.writeUInt32LE(0xfeef04bd, 0);
  fixed.writeUInt32LE(0x00010000, 4);
  fixed.writeUInt32LE(((major & 0xffff) << 16) | (minor & 0xffff), 8);
  fixed.writeUInt32LE(((build & 0xffff) << 16) | (revision & 0xffff), 12);

  const compEntry = encodeBlock('CompanyName', 1, Buffer.from(`${companyName}\0`, 'utf16le'), []);
  const langTable = encodeBlock('040904b0', 1, Buffer.alloc(0), [compEntry]);
  const sfi = encodeBlock('StringFileInfo', 1, Buffer.alloc(0), [langTable]);
  return encodeBlock('VS_VERSION_INFO', 0, fixed, [sfi]);
}

suite('PE Version Reader, Company Probe, and Numeric Version Auto-Increment Tests', () => {
  test('readPeFileVersion extracts 4-part PE FileVersion from synthetic VS_VERSIONINFO and real Windows EXEs', () => {
    const synthetic = createSyntheticVersionInfoBuffer(20, 0, 3, 49152, 'Megaris s.r.l.');
    assert.strictEqual(parsePeFixedFileVersion(synthetic), '20.0.3.49152');
    assert.strictEqual(parsePeVersionStringValue(synthetic, 'CompanyName'), 'Megaris s.r.l.');

    if (process.platform === 'win32') {
      const nodeVer = readPeFileVersion(process.execPath);
      assert.ok(nodeVer && /^\d+\.\d+\.\d+\.\d+$/.test(nodeVer), `Expected 4-part node.exe version, got ${nodeVer}`);

      const cviExe = 'C:\\Program Files (x86)\\National Instruments\\CVI2020\\cvi.exe';
      if (fs.existsSync(cviExe)) {
        const cviVer = readPeFileVersion(cviExe);
        assert.ok(cviVer && /^20\.0\.\d+\.\d+$/.test(cviVer), `Expected 4-part CVI 2020 version, got ${cviVer}`);
      }
    }
  });

  test('parseCompanyNameFromRc decodes escaped values and handles blank or missing entries', () => {
    const rcNormal = '            VALUE "CompanyName", "Megaris s.r.l.\\0"\n';
    assert.strictEqual(parseCompanyNameFromRc(rcNormal), 'Megaris s.r.l.');

    const rcEscaped = 'VALUE "CompanyName", "Acme \\"NI\\" \\\\ Tools\\0"';
    assert.strictEqual(parseCompanyNameFromRc(rcEscaped), 'Acme "NI" \\ Tools');

    const rcEmpty = 'VALUE "CompanyName", "\\0"';
    assert.strictEqual(parseCompanyNameFromRc(rcEmpty), '');

    assert.strictEqual(parseCompanyNameFromRc('VALUE "FileVersion", "1.0\\0"'), undefined);
  });

  test('probeCviCompanyName fails gracefully when compile.exe is absent without leaving temp folders', async () => {
    const beforeDirs = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('cvi-company-probe-')));
    const res = await probeCviCompanyName({
      root: 'C:\\nonexistent\\cvi',
      label: 'CVI',
      source: 'manual'
    });
    assert.strictEqual(res.ok, false);
    const afterDirs = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('cvi-company-probe-'));
    assert.deepStrictEqual(
      afterDirs.filter((n) => !beforeDirs.has(n)),
      [],
      'No cvi-company-probe temp folder should remain'
    );
  });

  test('numeric version + parsing preserves markers across dot/comma conversion and expands pre-increment %f/%p macros', () => {
    const segs = parseNumericVersionSegments('1.0+.0.0+');
    assert.deepStrictEqual(segs, [
      { value: 1, increment: false },
      { value: 0, increment: true },
      { value: 0, increment: false },
      { value: 0, increment: true }
    ]);

    assert.deepStrictEqual(parseNumericVersionParts('1.0+.0.0+'), ['1', '0', '0', '0']);
    assert.deepStrictEqual(parseNumericVersionParts('2+,3,4+,5'), ['2', '3', '4', '5']);

    assert.strictEqual(normalizeNumericVersionCommas('1.0+.0.0+'), '1,0+,0,0+');
    assert.strictEqual(formatNumericVersionDots('1,0+,0,0+'), '1.0+.0.0+');

    assert.strictEqual(hasVersionAutoIncrement('1.0+.0.0+'), true);
    assert.strictEqual(hasVersionAutoIncrement('1.0.0.0'), false);
    assert.strictEqual(hasTargetVersionAutoIncrement({ numericFileVersion: '1,0,0,0', numericProductVersion: '1,0,0,1+' }), true);

    assert.strictEqual(incrementNumericVersionString('1,0+,0,0+', ','), '1,1+,0,1+');
    assert.strictEqual(incrementNumericVersionString('1.1+.0.1+', '.'), '1.2+.0.2+');
    assert.strictEqual(incrementNumericVersionString('2+,3,4+,5', '.'), '3+.3.5+.5');
    assert.strictEqual(incrementNumericVersionString('1,2,3,4', ','), undefined);

    const expanded = expandCviVersionMacros('%f1.%f2.%f3.%f4|%p1.%p2.%p3.%p4|%company|%cvi_ver', {
      mode: 'release',
      outputPath: 'App.exe',
      applicationTitle: 'App',
      numericFileVersion: '1.0+.0.0+',
      numericProductVersion: '2+.3.4+.5',
      cviVer: '20.0.3.49152'
    });
    assert.strictEqual(expanded, '1.0.0.0|2.3.4.5||20.0.3.49152');
  });

  test('incrementReleaseTargetVersionFields increments Release numeric versions in .prj without altering Debug', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-autoinc-prj-'));
    try {
      const prjPath = path.join(tempDir, 'TestApp.prj');
      fs.writeFileSync(
        prjPath,
        [
          '[Project Header]',
          'Version = 2000',
          'Target Type = "Executable"',
          '',
          '[Default Build Config Debug]',
          'Config Name = "Debug"',
          'Is 64-Bit = False',
          'Is Release = False',
          'Numeric File Version = "1,0+,0,0+"',
          'Numeric Prod Version = "1,0,0,0"',
          '',
          '[Default Build Config Release]',
          'Config Name = "Release"',
          'Is 64-Bit = False',
          'Is Release = True',
          'Numeric File Version = "1,0+,0,0+"',
          'Numeric Prod Version = "2,0+,1,4+"',
          ''
        ].join('\r\n'),
        'utf8'
      );

      const bump1 = incrementReleaseTargetVersionFields(prjPath, 'release');
      assert.strictEqual(bump1.updated, true);
      assert.strictEqual(bump1.changes.length, 2);

      const releaseSettings1 = parseNativeTargetSettings(prjPath, 'release');
      assert.strictEqual(releaseSettings1.versionInfo.numericFileVersion, '1,1+,0,1+');
      assert.strictEqual(releaseSettings1.versionInfo.numericProductVersion, '2,1+,1,5+');

      const debugSettings = parseNativeTargetSettings(prjPath, 'debug');
      assert.strictEqual(debugSettings.versionInfo.numericFileVersion, '1,0+,0,0+');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
