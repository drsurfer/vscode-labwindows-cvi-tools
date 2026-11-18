import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CviParser } from '../../model/cviParser';

describe('CviParser Build Actions Unit Tests', () => {
  const parser = new CviParser();

  test('parses C-escaped backslashes and quotes from .prj build actions', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_action_test_'));
    const prjPath = path.join(tempDir, 'TestProject.prj');

    const prjContent = `[Project Header]
Version = 2000
Target Type = "Executable"

[Debug Custom Build Actions]
Build Action1 = "@nmake /X - /F makefile.mak"

[Debug64 Post-build Actions]
Build Action1 Line0001 = "@ if exist msvc64\\\\MegaLib64_debug.lib move /Y msvc64\\\\MegaLib64_debug.lib msvc6"
Build Action1 Line0002 = "4\\\\MegaLib_debug.lib"

[Release Post-build Actions]
Build Action1 = "copy %CVITARGETNAME% c:\\\\bin"

[Signing Info]
Sign = False
`;
    fs.writeFileSync(prjPath, prjContent, 'utf8');

    // Test Debug (32-bit)
    const debugActions = parser.getProjectBuildActions(prjPath, 'debug');
    assert.strictEqual(debugActions.nativeSectionsPresent, true);
    assert.strictEqual(debugActions.customBuildActions.length, 1);
    assert.strictEqual(debugActions.customBuildActions[0], '@nmake /X - /F makefile.mak');
    assert.strictEqual(debugActions.postBuildActions.length, 0);

    // Test Debug64
    const debug64Actions = parser.getProjectBuildActions(prjPath, 'debug64');
    assert.strictEqual(debug64Actions.nativeSectionsPresent, true);
    assert.strictEqual(debug64Actions.postBuildActions.length, 1);
    assert.strictEqual(
      debug64Actions.postBuildActions[0],
      '@ if exist msvc64\\MegaLib64_debug.lib move /Y msvc64\\MegaLib64_debug.lib msvc64\\MegaLib_debug.lib'
    );

    // Test Release
    const releaseActions = parser.getProjectBuildActions(prjPath, 'release');
    assert.strictEqual(releaseActions.postBuildActions.length, 1);
    assert.strictEqual(releaseActions.postBuildActions[0], 'copy %CVITARGETNAME% c:\\bin');
  });

  test('serializes and preserves C-escaped backslashes when saving build actions', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_action_save_test_'));
    const prjPath = path.join(tempDir, 'SaveTest.prj');

    const prjContent = `[Project Header]
Version = 2000
Target Type = "Executable"

[Signing Info]
Sign = False
`;
    fs.writeFileSync(prjPath, prjContent, 'utf8');

    const commandToSave = '@ if exist msvc64\\MegaLib64_debug.lib move /Y msvc64\\MegaLib64_debug.lib msvc64\\MegaLib_debug.lib';
    parser.setProjectBuildActions(prjPath, 'debug64', {
      preBuildActions: [],
      customBuildActions: ['@nmake /F makefile'],
      postBuildActions: [commandToSave]
    });

    const fileContent = fs.readFileSync(prjPath, 'utf8');
    assert.ok(fileContent.includes('[Debug64 Post-build Actions]'));
    assert.ok(fileContent.includes('msvc64\\\\MegaLib64_debug.lib'));

    // Round-trip verification: read it back
    const reloaded = parser.getProjectBuildActions(prjPath, 'debug64');
    assert.strictEqual(reloaded.postBuildActions.length, 1);
    assert.strictEqual(reloaded.postBuildActions[0], commandToSave);
  });

  test('handles custom build configuration scope names', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_custom_action_test_'));
    const prjPath = path.join(tempDir, 'CustomScopeTest.prj');

    const prjContent = `[Project Header]
Version = 2000
Target Type = "Executable"

[Custom Build Configs]
Num Custom Build Configs = 1

[Custom Build Config 1]
Config Name = "Fast64"
Is 64-Bit = True
Is Release = True

[Fast64 Post-build Actions]
Build Action1 = "echo Fast64 done"

[Signing Info]
Sign = False
`;
    fs.writeFileSync(prjPath, prjContent, 'utf8');

    const actions = parser.getProjectBuildActions(prjPath, 'custom:Fast64' as any);
    assert.strictEqual(actions.postBuildActions.length, 1);
    assert.strictEqual(actions.postBuildActions[0], 'echo Fast64 done');
  });
});
