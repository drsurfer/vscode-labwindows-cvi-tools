import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { suite, test } from 'node:test';
import {
  applyIncrementBitmask,
  encodeIncrementVersionBitmask,
  expandCviVersionMacros,
  formatCleanNumericVersionCommas,
  formatNumericVersionDots,
  hasTargetVersionAutoIncrement,
  hasVersionAutoIncrement,
  incrementNumericVersionString,
  incrementReleaseTargetVersionFields,
  normalizeNumericVersionCommas,
  parseNativeTargetSettings,
  parseNumericVersionParts,
  parseNumericVersionSegments,
  writeNativeTargetSettings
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

  test('incrementReleaseTargetVersionFields increments Release numeric versions via Increment Version Numbers bitmask cleanly without + in .prj', () => {
    assert.strictEqual(encodeIncrementVersionBitmask('1,0,0+,0+', '1,0,0,0+'), 140);
    assert.strictEqual(applyIncrementBitmask('1,0,0,0', 140 & 0x0f, '.'), '1.0.0+.0+');
    assert.strictEqual(applyIncrementBitmask('1,0,0,0', (140 >> 4) & 0x0f, '.'), '1.0.0.0+');
    assert.strictEqual(formatCleanNumericVersionCommas('1.0+.0.0+'), '1,0,0,0');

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
          'Numeric File Version = "1,0,0,0"',
          'Numeric Prod Version = "1,0,0,0"',
          'Increment Version Numbers = 140',
          '',
          '[Default Build Config Release]',
          'Config Name = "Release"',
          'Is 64-Bit = False',
          'Is Release = True',
          'Numeric File Version = "1,0,0,0"',
          'Numeric Prod Version = "2,0,1,4"',
          'Increment Version Numbers = 140',
          ''
        ].join('\r\n'),
        'utf8'
      );

      const beforeRel = parseNativeTargetSettings(prjPath, 'release');
      assert.strictEqual(beforeRel.versionInfo.numericFileVersion, '1,0,0+,0+');
      assert.strictEqual(beforeRel.versionInfo.numericProductVersion, '2,0,1,4+');

      const bump1 = incrementReleaseTargetVersionFields(prjPath, 'release');
      assert.strictEqual(bump1.updated, true);
      assert.strictEqual(bump1.changes.length, 2);

      const rawPrj = fs.readFileSync(prjPath, 'utf8');
      assert.ok(rawPrj.includes('Numeric File Version = "1,0,1,1"'), 'Incremented .prj value must remain clean without +');
      assert.ok(rawPrj.includes('Numeric Prod Version = "2,0,1,5"'), 'Incremented .prj product value must remain clean without +');
      assert.ok(rawPrj.includes('Increment Version Numbers = 140'), 'Bitmask must remain preserved in .prj');

      const releaseSettings1 = parseNativeTargetSettings(prjPath, 'release');
      assert.strictEqual(releaseSettings1.versionInfo.numericFileVersion, '1,0,1+,1+');
      assert.strictEqual(releaseSettings1.versionInfo.numericProductVersion, '2,0,1,5+');

      // Saving via writeNativeTargetSettings stores clean commas and encoded Increment Version Numbers
      writeNativeTargetSettings(prjPath, 'debug', {
        ...parseNativeTargetSettings(prjPath, 'debug'),
        outputPath: path.join(tempDir, 'TestApp_dbg.exe'),
        versionInfo: {
          ...parseNativeTargetSettings(prjPath, 'debug').versionInfo,
          numericFileVersion: '1,2+,3,4',
          numericProductVersion: '5+,6,7,8'
        }
      });
      const afterWrite = fs.readFileSync(prjPath, 'utf8');
      assert.ok(afterWrite.includes('Numeric File Version = "1,2,3,4"'));
      assert.ok(afterWrite.includes('Numeric Prod Version = "5,6,7,8"'));
      assert.ok(afterWrite.includes('Increment Version Numbers = 18'), 'Expected bit 1 (2) + bit 4 (16) = 18');

      const niSample = path.resolve(__dirname, '../../../test-fixtures/Console/User Interface Application.prj');
      if (fs.existsSync(niSample)) {
        const sampleRel = parseNativeTargetSettings(niSample, 'release');
        assert.strictEqual(formatNumericVersionDots(sampleRel.versionInfo.numericFileVersion), '1.0.0+.0+');
        assert.strictEqual(formatNumericVersionDots(sampleRel.versionInfo.numericProductVersion), '1.0.0.0+');
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('expandCviVersionMacros expands all CVI date/time specifiers, # modifier, fractional seconds, and %% escaping in single pass', () => {
    const fixed = new Date(2026, 0, 5, 4, 3, 2, 42); // Mon Jan 05 2026 04:03:02.042
    const ctx = {
      mode: 'release64',
      outputPath: 'App64.exe',
      applicationTitle: 'MyApp',
      numericFileVersion: '9,8,7,6',
      numericProductVersion: '4,3,2,1',
      companyName: '100% Corp',
      configName: 'Release64',
      cviYear: '2020',
      cviVer: '20.0.3.49152',
      now: fixed
    };

    assert.strictEqual(
      expandCviVersionMacros('%Y-%m-%d %H:%M:%S.%f|%2f|%5f|%#S.%#3f', ctx),
      '2026-01-05 04:03:02.042|04|04200|2.42'
    );
    assert.strictEqual(
      expandCviVersionMacros('%#Y-%#m-%#d %#H:%#I:%#M %I %w %j|%#j %U|%#U %W|%#W %y|%#y', ctx),
      '2026-1-5 4:4:3 04 1 005|5 01|1 01|1 26|26'
    );
    assert.strictEqual(
      expandCviVersionMacros('%%Y|%%company|%company|%f1.%f2|%p1.%p2 %p|%configname', ctx),
      `%Y|%company|100% Corp|9.8|4.3 ${new Intl.DateTimeFormat(undefined, { hour: 'numeric', hour12: true }).formatToParts(fixed).find((p) => p.type === 'dayPeriod')?.value ?? 'AM'}|Release64`
    );

    const localeRes = expandCviVersionMacros('%a|%A|%b|%B|%x|%X|%c|%z|%Z', ctx);
    const parts = localeRes.split('|');
    assert.strictEqual(parts.length, 9);
    assert.ok(parts.every((p, idx) => idx >= 7 || p.length > 0), 'Expected non-empty locale date/time/day/month segments');
  });

  test('expandCviVersionMacros preserves user-visible casing for %configname and %rel_dbg including custom configs', () => {
    const fixed = new Date(2026, 5, 1, 9, 5, 3, 0);
    assert.strictEqual(
      expandCviVersionMacros('%configname|%rel_dbg|%arch', {
        mode: 'debug64',
        outputPath: 'App64.exe',
        applicationTitle: 'App',
        numericFileVersion: '1,0,0,0',
        numericProductVersion: '1,0,0,0',
        now: fixed
      }),
      'Debug64|Debug|x64'
    );
    assert.strictEqual(
      expandCviVersionMacros('%configname|%rel_dbg|%arch', {
        mode: 'debug64',
        configName: 'TestConfig',
        is64Bit: true,
        isRelease: false,
        outputPath: 'App64_test.exe',
        applicationTitle: 'App',
        numericFileVersion: '1,0,0,0',
        numericProductVersion: '1,0,0,0',
        now: fixed
      }),
      'TestConfig|Debug|x64'
    );
    assert.strictEqual(
      expandCviVersionMacros('%configname|%rel_dbg|%arch', {
        mode: 'release',
        outputPath: 'App.exe',
        applicationTitle: 'App',
        numericFileVersion: '1,0,0,0',
        numericProductVersion: '1,0,0,0',
        now: fixed
      }),
      'Release|Release|x86'
    );
  });

  test('formatWindowsLocalTime/Date/DateTime respect Windows Control Panel regional patterns', async () => {
    const {
      formatWindowsLocalTime,
      formatWindowsLocalDate,
      formatWindowsLocalDateTime
    } = await import('../../utils/win32Utils');
    const d = new Date(2026, 11, 9, 14, 5, 3, 0); // 2026-12-09 14:05:03
    const itCfg = { localeName: 'it-IT', shortDate: 'dd/MM/yyyy', timeFormat: 'HH:mm:ss' };
    assert.strictEqual(formatWindowsLocalTime(d, itCfg), '14:05:03');
    assert.strictEqual(formatWindowsLocalDate(d, itCfg), '09/12/2026');
    assert.strictEqual(formatWindowsLocalDateTime(d, itCfg), '09/12/2026 14:05:03');

    const usCfg = { localeName: 'en-US', shortDate: 'M/d/yyyy', timeFormat: 'h:mm:ss tt', amDesignator: 'AM', pmDesignator: 'PM' };
    assert.strictEqual(formatWindowsLocalTime(d, usCfg), '2:05:03 PM');
    assert.strictEqual(formatWindowsLocalDate(d, usCfg), '12/9/2026');
    assert.strictEqual(formatWindowsLocalDateTime(d, usCfg), '12/9/2026 2:05:03 PM');
  });
});
