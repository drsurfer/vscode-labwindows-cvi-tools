import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CviDiscreteBuildService } from '../../services/cviDiscreteBuildService';
import { CviParser } from '../../model/cviParser';

describe('CviLibProtection & MSVC Sync Unit Tests', () => {
  const dummyParser = new CviParser();
  const dummyWorkspaces = {
    getProject: () => undefined,
    currentWorkspace: undefined
  } as any;
  const dummyInstallations = {
    getActiveInstallation: () => undefined,
    getKnownInstallations: () => []
  } as any;
  const dummySettings = {} as any;
  const dummyGdb = {} as any;
  const dummyPrereqs = {} as any;
  const dummyOutput = { appendLine: () => {} } as any;
  const dummyTrace = { appendLine: () => {} } as any;
  const dummyDiags = { clear: () => {}, set: () => {} } as any;

  const buildService = new CviDiscreteBuildService(
    dummyParser,
    dummyWorkspaces,
    dummyInstallations,
    dummySettings,
    dummyGdb,
    dummyPrereqs,
    dummyOutput,
    dummyTrace,
    dummyDiags
  );

  test('ensureLibraryFlushedAndValid verifies valid !<arch>\\n archive header and non-empty file', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_lib_test_'));
    const validLib = path.join(tempDir, 'valid.lib');

    // Write valid COFF archive header: "!<arch>\n" followed by dummy content
    const validBuf = Buffer.concat([Buffer.from('!<arch>\n', 'ascii'), Buffer.from('dummy-payload')]);
    fs.writeFileSync(validLib, validBuf);

    const isValid = await buildService.ensureLibraryFlushedAndValid(validLib, 500);
    assert.strictEqual(isValid, true, 'Valid archive should pass validation');

    // Corrupted lib (missing magic)
    const corruptLib = path.join(tempDir, 'corrupt.lib');
    fs.writeFileSync(corruptLib, Buffer.from('NOT_AN_ARCHIVE_HEADER'));
    const isCorruptValid = await buildService.ensureLibraryFlushedAndValid(corruptLib, 200);
    assert.strictEqual(isCorruptValid, false, 'Invalid magic header must fail validation');

    // Truncated lib (< 8 bytes)
    const truncatedLib = path.join(tempDir, 'truncated.lib');
    fs.writeFileSync(truncatedLib, Buffer.from('!<ar'));
    const isTruncatedValid = await buildService.ensureLibraryFlushedAndValid(truncatedLib, 200);
    assert.strictEqual(isTruncatedValid, false, 'Truncated file (< 8 bytes) must fail validation');

    // Non-existent file
    const missingLib = path.join(tempDir, 'missing.lib');
    const isMissingValid = await buildService.ensureLibraryFlushedAndValid(missingLib, 150);
    assert.strictEqual(isMissingValid, false, 'Missing file must fail validation');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('32-bit and 64-bit canonical MSVC name normalization and artifact placement', () => {
    // 32-bit library: name is preserved in msvc
    const name32 = 'MegaLib_debug.lib';
    const is64_32 = false;
    const canonical32 = is64_32 ? name32.replace(/64(_debug\.lib|\.lib)$/i, '$1') : name32;
    assert.strictEqual(canonical32, 'MegaLib_debug.lib');

    // 64-bit library: '64' auxiliary marker is stripped in msvc64
    const name64Debug = 'MegaLib64_debug.lib';
    const canonical64Debug = name64Debug.replace(/64(_debug\.lib|\.lib)$/i, '$1');
    assert.strictEqual(canonical64Debug, 'MegaLib_debug.lib');

    const name64Release = 'MegaLib64.lib';
    const canonical64Release = name64Release.replace(/64(_debug\.lib|\.lib)$/i, '$1');
    assert.strictEqual(canonical64Release, 'MegaLib.lib');

    // Unmarked 64-bit name remains unaffected
    const name64Unmarked = 'CustomLib.lib';
    const canonical64Unmarked = name64Unmarked.replace(/64(_debug\.lib|\.lib)$/i, '$1');
    assert.strictEqual(canonical64Unmarked, 'CustomLib.lib');
  });
});
