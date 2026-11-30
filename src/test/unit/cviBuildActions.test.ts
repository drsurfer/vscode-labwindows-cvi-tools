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

  test('CviBuildStepService generates BuildStep.bat and customBuild.bat with @set header, @pushd and error tracking', async () => {
    const { CviBuildStepService } = await import('../../services/cviBuildStepService');
    const { getDefaultMacroContext } = await import('../../services/cviMacroService');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_step_runner_test_'));
    const prjDir = path.join(tempDir, 'MyProj');
    fs.mkdirSync(prjDir, { recursive: true });
    const prjPath = path.join(prjDir, 'MyProj.prj');
    const targetPath = path.join(prjDir, 'bin', 'MyProj.exe');
    const outputDir = path.join(prjDir, '.build');

    const context = getDefaultMacroContext({
      cviDir: 'C:\\FakeCvi',
      projectPath: prjPath,
      targetPath,
      buildConfig: 'Debug',
      buildEngine: 'NINJA'
    });

    const outputLines: string[] = [];
    const mockChannel = {
      append: (s: string) => outputLines.push(s),
      appendLine: (s: string) => outputLines.push(s + '\n')
    } as any;

    const stepService = new CviBuildStepService();
    const ok = await stepService.executeStep({
      stepType: 'custom',
      actions: ['@echo Running Custom Action in %CVIPROJNAME%'],
      context,
      outputChannel: mockChannel,
      outputDir
    });

    assert.strictEqual(ok, true);

    // Verify runner script BuildStep.bat exists
    const runnerPath = path.join(outputDir, 'BuildStep.bat');
    assert.ok(fs.existsSync(runnerPath), 'BuildStep.bat must exist');
    const runnerContent = fs.readFileSync(runnerPath, 'utf8');
    assert.ok(runnerContent.includes('@call %1.bat > %1.out 2>&1'), 'must redirect stderr 2>&1');
    assert.ok(runnerContent.includes('@exit /b %errorlevel%'), 'runner must use exit /b');
    assert.ok(runnerContent.includes('Build Step failed for %1'));
    assert.ok(runnerContent.includes('Build Step complete for %1'));

    // Verify customBuild.bat exists
    const customBatPath = path.join(outputDir, 'customBuild.bat');
    assert.ok(fs.existsSync(customBatPath), 'customBuild.bat must exist');
    const customContent = fs.readFileSync(customBatPath, 'utf8');
    assert.ok(customContent.includes('@set CVIBUILDENGINE=NINJA'), 'must set CVIBUILDENGINE=NINJA');
    assert.ok(customContent.includes('@set CVIPROJNAME=MyProj.prj'), 'must set CVIPROJNAME');
    assert.ok(customContent.includes('@pushd "%CVIPROJDIR%"'), 'must include @pushd');
    assert.ok(customContent.includes('@setlocal'), 'must include @setlocal');
    assert.ok(customContent.includes('@set _some_build_step_failed=0'), 'must initialize _some_build_step_failed=0');
    assert.ok(customContent.includes('@if %errorlevel% neq 0 @set _some_build_step_failed=1'), 'must track errors');
    assert.ok(customContent.includes('@endlocal'), 'must include @endlocal');
    assert.ok(customContent.includes('@popd'), 'must include @popd');
    assert.ok(customContent.includes('@exit /b %_some_build_step_failed%'), 'must exit with error flag');

    // Verify customBuild.out was generated and output streamed
    const customOutPath = path.join(outputDir, 'customBuild.out');
    assert.ok(fs.existsSync(customOutPath), 'customBuild.out must exist');
    const combinedOutput = outputLines.join('');
    assert.ok(combinedOutput.includes('Running Custom Action in MyProj'), 'output channel must contain streamed output');
    assert.ok(combinedOutput.includes('Build Step complete for customBuild'), 'output channel must contain runner completion');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('isNinjaNoWorkOutput detects up-to-date Ninja runs accurately', async () => {
    const { isNinjaNoWorkOutput } = await import('../../services/cviDiscreteBuildService');
    assert.strictEqual(isNinjaNoWorkOutput('ninja: no work to do.\r\n', ''), true);
    assert.strictEqual(isNinjaNoWorkOutput('', 'Ninja: No work to do.\n'), true);
    assert.strictEqual(isNinjaNoWorkOutput('[1/3] RC resources.in.rc\n[2/3] LINK app.exe\n', ''), false);
    assert.strictEqual(isNinjaNoWorkOutput('', ''), false);
  });
});
