import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import '../setup';
import { CviParser } from '../../model/cviParser';
import { detectLibraryBitness } from '../../providers/cviTreeProvider';
import { normalizeOutputText } from '../../utils/textUtils';

describe('CVI Library Management & Output Normalization Tests', () => {
  const tmpDir = path.join(os.tmpdir(), `cvi_lib_test_${Date.now()}`);

  test('setup test directory', () => {
    fs.mkdirSync(tmpDir, { recursive: true });
  });

  test('synchronizeProjectLibraries toggles paired libraries and converts 32/64-bit paths', () => {
    const prjPath = path.join(tmpDir, 'test_libs.prj');
    const initialPrj = `[Project Header]
Version = 2000
Number of Files = 4
Target Type = "Executable"

[File 0001]
File Type = "Library"
Res Id = 1
Path Is Rel = True
Path Rel To = "Project"
Path Rel Path = "../libDev/msvc/libDev.lib"
Path = "/d/Megaris/dev_CVI/libDev/msvc/libDev.lib"
Exclude = False
Folder = "Library Files"

[File 0002]
File Type = "Library"
Res Id = 2
Path Is Rel = True
Path Rel To = "Project"
Path Rel Path = "../libDev/msvc/libDev_debug.lib"
Path = "/d/Megaris/dev_CVI/libDev/msvc/libDev_debug.lib"
Exclude = True
Folder = "Library Files"

[File 0003]
File Type = "Library"
Res Id = 3
Path Is Rel = True
Path Rel To = "CVI"
Path Rel Path = "sdk/lib/msvc/WinSpool.Lib"
Path = "/C/Program Files (x86)/Windows Kits/8.1/Lib/winv6.3/um/x86/WinSpool.Lib"
Exclude = False
Folder = "Common"

[File 0004]
File Type = "Library"
Res Id = 4
Path Is Rel = True
Path Rel To = "CVI"
Path Rel Path = "sdk/lib/msvc64/WinMM.Lib"
Path = "/C/Program Files (x86)/Windows Kits/8.1/Lib/winv6.3/um/x64/WinMM.Lib"
Exclude = False
Folder = "Lib"
`;

    fs.writeFileSync(prjPath, initialPrj, 'utf8');
    const parser = new CviParser();

    // 1. Switch to Debug64 (isDebug = true, is64 = true)
    const resDebug64 = parser.synchronizeProjectLibraries(prjPath, true, true);
    assert.strictEqual(resDebug64.changed, true);
    assert.deepStrictEqual(resDebug64.included, ['libDev_debug.lib']);
    assert.deepStrictEqual(resDebug64.excluded, ['libDev.lib']);
    assert.strictEqual(resDebug64.convertedPaths.length, 3); // libDev.lib, libDev_debug.lib, WinSpool.Lib

    const contentDebug64 = fs.readFileSync(prjPath, 'utf8');
    // In Debug: libDev_debug must be Exclude = False, libDev must be Exclude = True
    assert.match(contentDebug64, /libDev\.lib"[\r\n]+Exclude = True/);
    assert.match(contentDebug64, /libDev_debug\.lib"[\r\n]+Exclude = False/);
    // In 64-bit: msvc should have become msvc64
    assert.match(contentDebug64, /msvc64\/libDev\.lib/);
    assert.match(contentDebug64, /msvc64\/libDev_debug\.lib/);
    assert.match(contentDebug64, /msvc64\/WinSpool\.Lib/);
    assert.match(contentDebug64, /msvc64\/WinMM\.Lib/);
    assert.match(contentDebug64, /um\/x64\/WinMM\.Lib/);
    assert.match(contentDebug64, /Path = "\/C\/Program Files \(x86\)\/Windows Kits\/8\.1\/Lib\/winv6\.3\/um\/x64\/WinMM\.Lib"/);
    const parsedWinMm64 = parser.parseProject(prjPath).files.find((file) => file.id === 4);
    assert.ok(parsedWinMm64?.absolutePath.replace(/\\/g, '/').includes('/um/x64/WinMM.Lib'));

    // 2. Switch to Release64 (isDebug = false, is64 = true)
    const resRelease64 = parser.synchronizeProjectLibraries(prjPath, false, true);
    assert.strictEqual(resRelease64.changed, true);
    assert.deepStrictEqual(resRelease64.included, ['libDev.lib']);
    assert.deepStrictEqual(resRelease64.excluded, ['libDev_debug.lib']);
    // Paths are already msvc64, so convertedPaths should be empty
    assert.strictEqual(resRelease64.convertedPaths.length, 0);

    const contentRelease64 = fs.readFileSync(prjPath, 'utf8');
    assert.match(contentRelease64, /libDev\.lib"[\r\n]+Exclude = False/);
    assert.match(contentRelease64, /libDev_debug\.lib"[\r\n]+Exclude = True/);
    assert.match(contentRelease64, /msvc64\/libDev\.lib/);

    // 3. Switch back to Release 32-bit (isDebug = false, is64 = false)
    const resRelease32 = parser.synchronizeProjectLibraries(prjPath, false, false);
    assert.strictEqual(resRelease32.changed, true);
    assert.strictEqual(resRelease32.convertedPaths.length, 4); // msvc64 -> msvc and x64 -> x86

    const contentRelease32 = fs.readFileSync(prjPath, 'utf8');
    assert.match(contentRelease32, /libDev\.lib"[\r\n]+Exclude = False/);
    assert.match(contentRelease32, /libDev_debug\.lib"[\r\n]+Exclude = True/);
    assert.match(contentRelease32, /msvc\/libDev\.lib/);
    assert.match(contentRelease32, /msvc\/libDev_debug\.lib/);
    assert.match(contentRelease32, /msvc\/WinSpool\.Lib/);
    assert.match(contentRelease32, /msvc\/WinMM\.Lib/);
    assert.match(contentRelease32, /um\/x86\/WinMM\.Lib/);
    assert.match(contentRelease32, /Path = "\/c\/Program Files \(x86\)\/Windows Kits\/8\.1\/Lib\/winv6\.3\/um\/x86\/WinMM\.Lib"/);
    const parsedWinMm32 = parser.parseProject(prjPath).files.find((file) => file.id === 4);
    assert.ok(parsedWinMm32?.absolutePath.replace(/\\/g, '/').includes('/um/x86/WinMM.Lib'));

    // 4. Calling again with same configuration should report changed: false
    const resNoop = parser.synchronizeProjectLibraries(prjPath, false, false);
    assert.strictEqual(resNoop.changed, false);
  });

  test('detectLibraryBitness correctly resolves 32-bit vs 64-bit from paths and headers', () => {
    assert.strictEqual(detectLibraryBitness('d:/my/path/msvc64/mylib.lib'), '64 bit');
    assert.strictEqual(detectLibraryBitness('d:/my/path/msvc/mylib.lib'), '32 bit');
    assert.strictEqual(detectLibraryBitness('d:/my/x64/mylib.lib'), '64 bit');
    assert.strictEqual(detectLibraryBitness('d:/my/x86/mylib.lib'), '32 bit');
    assert.strictEqual(detectLibraryBitness('d:/my/mylib64.lib'), '64 bit');
    assert.strictEqual(detectLibraryBitness('d:/my/mylib64_debug.lib'), '64 bit');

    // Test binary archive COFF parsing
    const fakeLib64 = path.join(tmpDir, 'binary64.lib');
    const buf64 = Buffer.alloc(256);
    buf64.write('!<arch>\n', 0, 8, 'ascii');
    // Member header: 60 bytes
    buf64.write('/               ', 8, 16, 'ascii'); // member name
    buf64.write('0           ', 24, 12, 'ascii');
    buf64.write('0     ', 36, 6, 'ascii');
    buf64.write('0     ', 42, 6, 'ascii');
    buf64.write('0       ', 48, 8, 'ascii');
    buf64.write('10        ', 56, 10, 'ascii'); // size = 10
    buf64.write('`\n', 66, 2, 'ascii');
    // First member data: 10 bytes (offset 68..78)
    // Next member header at offset 78 (aligned to 2)
    buf64.write('test.obj/       ', 78, 16, 'ascii');
    buf64.write('0           ', 94, 12, 'ascii');
    buf64.write('0     ', 106, 6, 'ascii');
    buf64.write('0     ', 112, 6, 'ascii');
    buf64.write('0       ', 118, 8, 'ascii');
    buf64.write('20        ', 126, 10, 'ascii');
    buf64.write('`\n', 136, 2, 'ascii');
    // Object header at offset 138: Machine = 0x8664 (AMD64)
    buf64.writeUInt16LE(0x8664, 138);

    fs.writeFileSync(fakeLib64, buf64);
    assert.strictEqual(detectLibraryBitness(fakeLib64), '64 bit');

    // 32-bit binary
    const fakeLib32 = path.join(tmpDir, 'binary32.lib');
    const buf32 = Buffer.from(buf64);
    buf32.writeUInt16LE(0x014c, 138); // i386
    fs.writeFileSync(fakeLib32, buf32);
    assert.strictEqual(detectLibraryBitness(fakeLib32), '32 bit');
  });

  test('normalizeOutputText strips abnormal carriage returns preventing double spacing', () => {
    assert.strictEqual(normalizeOutputText(''), '');
    // Standard Windows \r\n normalized to \n
    assert.strictEqual(normalizeOutputText('line 1\r\nline 2\r\n'), 'line 1\nline 2\n');
    // Abnormal \r\r\n from redirected subprocesses
    assert.strictEqual(normalizeOutputText('line 1\r\r\nline 2\r\r\n'), 'line 1\nline 2\n');
    // Triple \r\r\r\n
    assert.strictEqual(normalizeOutputText('line 1\r\r\r\nline 2\r\r\r\n'), 'line 1\nline 2\n');
    // Unix \n untouched
    assert.strictEqual(normalizeOutputText('line 1\nline 2\n'), 'line 1\nline 2\n');
  });

  test('cleanup test directory', () => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  });
});
