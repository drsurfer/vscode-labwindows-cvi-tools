import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as vm from 'vm';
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
    const actionsToSave = {
      preBuildActions: ['echo pre one', 'echo pre two'],
      customBuildActions: ['echo custom one', 'echo custom two'],
      postBuildActions: [commandToSave, 'echo post two']
    };
    parser.setProjectBuildActions(prjPath, 'debug64', {
      ...actionsToSave
    });

    const fileContent = fs.readFileSync(prjPath, 'utf8');
    assert.ok(fileContent.includes('[Debug64 Post-build Actions]'));
    assert.ok(fileContent.includes('msvc64\\\\MegaLib64_debug.lib'));
    assert.ok(fileContent.includes('Build Action2 = "echo pre two"'));
    assert.ok(fileContent.includes('Build Action2 = "echo custom two"'));
    assert.ok(fileContent.includes('Build Action2 = "echo post two"'));

    // Round-trip verification: read it back
    const reloaded = parser.getProjectBuildActions(prjPath, 'debug64');
    assert.deepStrictEqual(reloaded.preBuildActions, actionsToSave.preBuildActions);
    assert.deepStrictEqual(reloaded.customBuildActions, actionsToSave.customBuildActions);
    assert.strictEqual(reloaded.postBuildActions.length, 2);
    assert.strictEqual(reloaded.postBuildActions[0], commandToSave);
    assert.strictEqual(reloaded.postBuildActions[1], 'echo post two');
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
      actions: ['@echo Running Custom Action in %CVIPROJNAME%', '@echo Second custom action'],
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
    assert.ok(customContent.includes('@echo Running Custom Action in %CVIPROJNAME%'));
    assert.ok(customContent.includes('@echo Second custom action'));
    assert.ok(customContent.includes('@set CVIBUILDENGINE=NINJA'), 'must set CVIBUILDENGINE=NINJA');
    assert.ok(customContent.includes('@set CVIPROJNAME=MyProj.prj'), 'must set CVIPROJNAME');
    assert.ok(customContent.includes('@set CVITARGETNAME=MyProj.exe'), 'must set CVITARGETNAME with extension');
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

  test('CviBuildStepService conciseMode routes verbose logs to traceChannel and formats indented actions', async () => {
    const { CviBuildStepService } = await import('../../services/cviBuildStepService');
    const { getDefaultMacroContext } = await import('../../services/cviMacroService');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_step_concise_test_'));
    const prjDir = path.join(tempDir, 'App');
    fs.mkdirSync(prjDir, { recursive: true });
    const prjPath = path.join(prjDir, 'App.prj');
    const outputDir = path.join(prjDir, '.build');

    const context = getDefaultMacroContext({
      cviDir: 'C:\\FakeCvi',
      projectPath: prjPath,
      targetPath: path.join(prjDir, 'App.exe'),
      buildConfig: 'Debug64',
      buildEngine: 'NINJA'
    });

    const mainLines: string[] = [];
    const traceLines: string[] = [];
    const mainChannel = {
      append: (s: string) => mainLines.push(s),
      appendLine: (s: string) => mainLines.push(s + '\n')
    } as any;
    const traceChannel = {
      append: (s: string) => traceLines.push(s),
      appendLine: (s: string) => traceLines.push(s + '\n')
    } as any;

    const stepService = new CviBuildStepService();
    const ok = await stepService.executeStep({
      stepType: 'custom',
      actions: ['@echo Custom line 1', '@echo Custom line 2'],
      context,
      outputChannel: mainChannel,
      traceChannel,
      conciseMode: true,
      outputDir
    });

    assert.strictEqual(ok, true);
    const mainText = mainLines.join('');
    const traceText = traceLines.join('');
    assert.ok(mainText.includes(' Custom build actions:\n'), 'concise channel must show step header');
    assert.ok(mainText.includes('  Custom line 1\n'), 'concise channel must indent output lines by 2 spaces');
    assert.ok(!mainText.includes('Build Step complete for'), 'concise channel must suppress runner completion chatter');
    assert.ok(!mainText.includes('[CVI] Running'), 'concise channel must suppress verbose [CVI] Running banner');
    assert.ok(!mainText.includes('[OK] Custom build actions'), 'concise channel must suppress verbose [OK] line');
    assert.ok(traceText.includes('Build Step complete for customBuild'), 'trace channel must keep verbose runner output');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('formatCviShortConfigLabel and createNinjaConciseLineFormatter format tree output while preserving errors', async () => {
    const { formatCviShortConfigLabel, createNinjaConciseLineFormatter } = await import('../../services/cviDiscreteBuildService');
    assert.strictEqual(formatCviShortConfigLabel('debug'), 'Debug');
    assert.strictEqual(formatCviShortConfigLabel('release'), 'Release');
    assert.strictEqual(formatCviShortConfigLabel('debug64'), 'Debug64');
    assert.strictEqual(formatCviShortConfigLabel('release64'), 'Release64');
    assert.strictEqual(formatCviShortConfigLabel('debug64', 'MyCustomCfg'), 'MyCustomCfg');

    const fmt = createNinjaConciseLineFormatter();
    assert.strictEqual(fmt('ninja: no work to do.'), undefined);
    assert.strictEqual(fmt('[1/4] CC d:\\Megaris\\dev_CVI\\_MegaLib\\CenterMessageBox.c'), ' CenterMessageBox.c');
    assert.strictEqual(fmt('[2/4] RC d:\\Megaris\\dev_CVI\\NW_L\\MTX\\.build\\debug64\\resources.in.rc'), undefined);
    assert.strictEqual(fmt('Microsoft (R) Windows (R) Resource Compiler Version 6.3.9600.17200'), undefined);
    assert.strictEqual(fmt('Copyright (C) Microsoft Corporation.  All rights reserved.'), undefined);
    assert.strictEqual(fmt('[3/4] LINK d:\\Megaris\\dev_CVI\\NW_L\\MTX\\.build\\debug64\\MTX64_debug.exe'), ' Link MTX64_debug.exe');
    assert.strictEqual(fmt('[4/4] COPY d:\\src\\MTX64_debug.exe -> d:\\dst\\MTX64_debug.exe'), undefined);
    assert.strictEqual(fmt('FAILED: d:\\proj\\.build\\dumper.obj'), undefined);
    assert.strictEqual(fmt('"C:\\CVI2020\\bin\\clang\\3.3\\clang.exe" -cc1 -emit-obj dumper.c'), undefined);
    assert.strictEqual(fmt('dumper.c:42:5: error: use of undeclared identifier \'foo\''), '  dumper.c:42:5: error: use of undeclared identifier \'foo\'');
    assert.strictEqual(fmt('1 error generated.'), '  1 error generated.');
    assert.strictEqual(fmt('ninja: build stopped: subcommand failed.'), '  ninja: build stopped: subcommand failed.');
  });

  test('resolveDependencyBuildConfiguration matches same-name+bitness+release custom configs and falls back to matching standard mode', async () => {
    const { resolveDependencyBuildConfiguration } = await import('../../model/cviBuildOptionsModel');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-dep-cfg-'));
    const depPrj = path.join(tempDir, 'DepLib.prj');
    fs.writeFileSync(
      depPrj,
      [
        '[Project Header]',
        'Version = 2000',
        'Target Type = "Static Library"',
        '[Custom Build Configs]',
        'Num Custom Build Configs = 2',
        '[Custom Build Config 1]',
        'Config Name = "SpecialBuild"',
        'Is 64-Bit = True',
        'Is Release = False',
        '[Custom Build Config 2]',
        'Config Name = "WrongBitness"',
        'Is 64-Bit = False',
        'Is Release = False'
      ].join('\n'),
      'utf8'
    );

    try {
      const exactMatch = resolveDependencyBuildConfiguration({
        projectPath: depPrj,
        isPrimaryProject: false,
        baseMode: 'debug64',
        customConfig: 'SpecialBuild',
        is64Bit: true,
        isRelease: false
      });
      assert.strictEqual(exactMatch.isCustom, true);
      assert.strictEqual(exactMatch.customName, 'SpecialBuild');
      assert.strictEqual(exactMatch.mode, 'debug64');
      assert.strictEqual(exactMatch.isFallbackStandard, false);

      const bitnessMismatch = resolveDependencyBuildConfiguration({
        projectPath: depPrj,
        isPrimaryProject: false,
        baseMode: 'debug64',
        customConfig: 'WrongBitness',
        is64Bit: true,
        isRelease: false
      });
      assert.strictEqual(bitnessMismatch.isCustom, false);
      assert.strictEqual(bitnessMismatch.mode, 'debug64');
      assert.strictEqual(bitnessMismatch.isFallbackStandard, true);

      const releaseMismatch = resolveDependencyBuildConfiguration({
        projectPath: depPrj,
        isPrimaryProject: false,
        baseMode: 'release64',
        customConfig: 'SpecialBuild',
        is64Bit: true,
        isRelease: true
      });
      assert.strictEqual(releaseMismatch.isCustom, false);
      assert.strictEqual(releaseMismatch.mode, 'release64');
      assert.strictEqual(releaseMismatch.isFallbackStandard, true);

      const missingCustom = resolveDependencyBuildConfiguration({
        projectPath: depPrj,
        isPrimaryProject: false,
        baseMode: 'release',
        customConfig: 'NonExistent',
        is64Bit: false,
        isRelease: true
      });
      assert.strictEqual(missingCustom.isCustom, false);
      assert.strictEqual(missingCustom.mode, 'release');
      assert.strictEqual(missingCustom.isFallbackStandard, true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('BuildSettingsPanel renders sidebar layout, bottom save button, and syncs live config updates without stale controls', async () => {
    const vscode = await import('vscode');
    const { BuildSettingsPanel } = await import('../../views/buildSettingsPanel');
    const { CviParser } = await import('../../model/cviParser');
    const { CviProjectSettingsService } = await import('../../services/cviProjectSettingsService');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-settings-panel-'));
    const prjPath = path.join(tempDir, 'Demo.prj');
    fs.writeFileSync(
      prjPath,
      [
        '[Project Header]',
        'Version = 2000',
        'Target Type = "Executable"',
        '[Default Build Config Debug]',
        'Config Name = "Debug"',
        'Is 64-Bit = False',
        'Is Release = False',
        '[Custom Build Configs]',
        'Num Custom Build Configs = 0'
      ].join('\n'),
      'utf8'
    );

    const postedMessages: any[] = [];
    let onMessageHandler: ((msg: any) => void) | undefined;
    let onDisposeHandler: (() => void) | undefined;
    const fakePanel: any = {
      title: '',
      webview: {
        html: '',
        cspSource: 'vscode-webview:',
        asWebviewUri: (uri: any) => uri,
        postMessage: async (msg: any) => {
          postedMessages.push(msg);
          return true;
        },
        onDidReceiveMessage: (cb: (msg: any) => void) => {
          onMessageHandler = cb;
          return { dispose: () => undefined };
        }
      },
      onDidDispose: (cb: () => void) => {
        onDisposeHandler = cb;
        return { dispose: () => undefined };
      },
      reveal: () => undefined,
      dispose: () => {
        onDisposeHandler?.();
      }
    };

    const origCreateWebviewPanel = (vscode.window as any).createWebviewPanel;
    (vscode.window as any).createWebviewPanel = () => fakePanel;

    const changeListeners: Array<() => void> = [];
    let refreshCount = 0;
    const projectRef = { index: 1, name: 'Demo', relativePath: 'Demo.prj', absolutePath: prjPath, exists: true };
    const fakeWorkspaces: any = {
      currentWorkspace: { path: prjPath, name: 'Demo', activeProjectIndex: 1, projects: [projectRef] },
      activeProjectRef: projectRef,
      onDidChange: (cb: () => void) => {
        changeListeners.push(cb);
        return { dispose: () => undefined };
      },
      refresh: () => {
        refreshCount++;
      }
    };

    try {
      const parser = new CviParser();
      const output = { appendLine: () => undefined, append: () => undefined, show: () => undefined, clear: () => undefined } as any;
      const settingsSvc = new CviProjectSettingsService(fakeWorkspaces, parser, output, output);
      const fakeIcoPath = path.join(tempDir, 'app.ico');
      fs.writeFileSync(fakeIcoPath, Buffer.from([0x00, 0x00, 0x01, 0x00]));
      parser.setNativeTargetSettings(prjPath, 'debug', {
        ...parser.getNativeTargetSettings(prjPath, 'debug'),
        outputPath: path.join(tempDir, 'Demo.exe'),
        iconFile: fakeIcoPath,
        versionInfo: {
          ...parser.getNativeTargetSettings(prjPath, 'debug').versionInfo,
          numericFileVersion: '2,3,4,5'
        }
      });

      const parser2 = parser;
      const panel = new BuildSettingsPanel(fakeWorkspaces, parser2, settingsSvc);
      panel.show(projectRef);

      assert.ok(fakePanel.webview.html.includes('<h1>Target Settings</h1>'), 'Expected Target Settings title without CVI prefix');
      assert.ok(!fakePanel.webview.html.includes('project-badge'), 'Expected project badge pill next to title to be removed');
      assert.ok(!fakePanel.webview.html.includes('id="headerSubtitle"'), 'Expected configuration subtitle line below title to be removed');
      assert.ok(!fakePanel.webview.html.includes('id="targetType"'), 'Expected targetType selector to be removed');
      assert.ok(fakePanel.webview.html.includes('data-settings-page-target="application"'), 'Expected Application tab for Executable target');
      assert.ok(fakePanel.webview.html.includes('Application file'), 'Expected Output file renamed to Application file');
      assert.ok(fakePanel.webview.html.includes('id="iconPreview"'), 'Expected 32x32 icon preview element');
      assert.ok(fakePanel.webview.html.includes('data:image/x-icon;base64,'), 'Expected base64 icon data URI for selected icon');
      assert.ok(fakePanel.webview.html.includes('id="previewSubstitutions"'), 'Expected Preview substitutions checkbox');
      const buildSettingsCss = fs.readFileSync(path.resolve(__dirname, '../../../media/webviews/build-settings/styles.css'), 'utf8');
      const buildSettingsJs = fs.readFileSync(path.resolve(__dirname, '../../../media/webviews/build-settings/client.js'), 'utf8');
      assert.ok(fakePanel.webview.html.includes('<link rel="stylesheet" href='), 'Expected external stylesheet link in Target Settings webview');
      assert.ok(fakePanel.webview.html.includes('id="cvi-initial-state" type="application/json"'), 'Expected JSON initial state tag');
      assert.ok(/<script nonce="[^"]+" src="[^"]*client\.js"><\/script>/.test(fakePanel.webview.html), 'Expected external nonce-gated client.js script tag');
      assert.doesNotThrow(() => new vm.Script(buildSettingsJs), 'Target Settings webview script must compile with zero JS syntax errors');
      assert.ok(buildSettingsJs.includes("split('+')"), 'Expected safe backslash-free + stripping in webview script');
      assert.ok(buildSettingsCss.includes('@media(max-width:900px)'), 'Expected responsive top-tab breakpoint CSS');
      assert.ok(buildSettingsCss.includes('.nav-group{display:contents}'), 'Expected flattened horizontal tab strip on narrow screens');
      assert.ok(fakePanel.webview.html.includes('<label for="iconFile">Application icon file</label><div class="icon-row">'), 'Expected inline icon preview aligned cleanly beside path-control');
      assert.ok(fakePanel.webview.html.includes('value="2.3.4.5"'), 'Expected numeric file version displayed with dots');
      assert.ok(fakePanel.webview.html.includes('TbD:Unsupported'), 'Expected unified TbD:Unsupported notes for Ninja-unsupported features');
      assert.ok(fakePanel.webview.html.includes('Not supported in Ninja Build'), 'Expected tooltip explaining TbD:Unsupported applies to Ninja Build');
      assert.ok(fakePanel.webview.html.includes('data-engine="ninja"'), 'Expected data-engine="ninja" on body by default');
      assert.ok(buildSettingsCss.includes('body[data-engine="legacy"] .unsupported-tag{display:none!important}'), 'Expected CSS hiding TbD:Unsupported tags in Legacy Build');
      assert.ok(!fakePanel.webview.html.includes('(unsupported)'), 'Expected legacy lowercase (unsupported) tag to be unified to TbD:Unsupported');
      assert.ok(fakePanel.webview.html.includes('class="settings-sidebar"'), 'Expected vertical left sidebar markup');
      assert.ok(fakePanel.webview.html.includes('id="saveNowButton"'), 'Expected bottom clickable Save button');
      assert.ok(fakePanel.webview.html.includes('data-settings-page-target="misc"'), 'Expected Misc tab in sidebar');
      assert.ok(!fakePanel.webview.html.includes('data-settings-page-target="overview"'), 'Expected Overview tab to be removed');
      assert.ok(!fakePanel.webview.html.includes('Configuration Settings'), 'Expected Configuration Settings heading to be removed');
      assert.ok(!fakePanel.webview.html.includes('Project &amp; Workspace'), 'Expected Project & Workspace heading to be removed');
      assert.ok(!fakePanel.webview.html.includes('id="scopeStatusPill"'), 'Expected Editing pill to be removed');
      assert.ok(!fakePanel.webview.html.includes('id="section-native-storage"'), 'Expected Native project storage card to be removed');
      assert.ok(!fakePanel.webview.html.includes('build order'), 'Expected build order references to be removed');
      assert.ok(!fakePanel.webview.html.includes('Project-wide'), 'Expected Project-wide charm to be removed');
      assert.ok(!fakePanel.webview.html.includes('Workspace-wide'), 'Expected Workspace-wide charm to be removed');
      assert.ok(fakePanel.webview.html.includes('labwindowsCvi.configureInstallation'), 'Expected CVI path command in Misc');
      assert.ok(fakePanel.webview.html.includes('labwindowsCvi.syncCppTools'), 'Expected IntelliSense Sync command in Misc');
      assert.ok(!fakePanel.webview.html.includes('id="settingsFilter"'), 'Expected filter search input to be removed');
      assert.ok(!fakePanel.webview.html.includes('id="sectionNav"'), 'Expected jump-to-section select to be removed');

      // Saving dot-separated numeric version with '+' auto-increment markers persists clean comma numbers + Increment Version Numbers bitmask
      const updatedBeforeSave = parser.getNativeTargetSettings(prjPath, 'debug');
      const projSettingsForVer = settingsSvc.getSettings(projectRef, 'debug');
      await onMessageHandler?.({
        type: 'save',
        scope: 'debug',
        targetType: updatedBeforeSave.targetType,
        settings: projSettingsForVer,
        nativeTarget: {
          ...updatedBeforeSave,
          versionInfo: { ...updatedBeforeSave.versionInfo, numericFileVersion: '4.5+.6.7+' }
        }
      });
      const prjAfterVerSave = fs.readFileSync(prjPath, 'utf8');
      assert.ok(prjAfterVerSave.includes('Numeric File Version = "4,5,6,7"'), 'Expected clean numeric version without + inside .prj');
      assert.ok(prjAfterVerSave.includes('Increment Version Numbers = 10'), 'Expected Increment Version Numbers bitmask (bit1=2 + bit3=8 = 10) in .prj');
      assert.strictEqual(
        parser.getNativeTargetSettings(prjPath, 'debug').versionInfo.numericFileVersion,
        '4,5+,6,7+',
        'Expected parsed UI numeric version to reconstruct + markers from Increment Version Numbers bitmask'
      );

      // Simulate external custom config creation while panel is already open
      parser.addCustomConfiguration(prjPath, 'FastTest', 'Debug', true, true);
      for (const listener of changeListeners) {
        listener();
      }

      const updateMsg = postedMessages.find((m) => m.type === 'updateConfigurations');
      assert.ok(updateMsg, 'Expected live updateConfigurations message when configurations change externally');
      assert.ok(
        updateMsg.options.some((opt: any) => opt.id === 'custom:FastTest'),
        'Expected newly added FastTest configuration in dropdown options'
      );

      // Saving an unchanged payload should not trigger redundant workspace refresh
      const snapshot = parser.getNativeTargetSettings(prjPath, 'debug');
      const projSettings = settingsSvc.getSettings(projectRef, 'debug');
      onMessageHandler?.({
        type: 'save',
        scope: 'debug',
        targetType: snapshot.targetType,
        settings: projSettings,
        nativeTarget: snapshot
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.strictEqual(refreshCount, 0, 'Expected unchanged save not to trigger full workspace refresh');
      assert.ok(postedMessages.some((m) => m.type === 'saved'), 'Expected saved acknowledgement after fast save');

      panel.dispose();
    } finally {
      (vscode.window as any).createWebviewPanel = origCreateWebviewPanel;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('BuildSettingsPanel isolates per-config Comments (including >80 chars), custom Run/Build steps, and All-Configurations field diffs', async () => {
    const vscode = await import('vscode');
    const { BuildSettingsPanel } = await import('../../views/buildSettingsPanel');
    const { CviParser } = await import('../../model/cviParser');
    const { CviProjectSettingsService } = await import('../../services/cviProjectSettingsService');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-isolation-panel-'));
    const prjPath = path.join(tempDir, 'Iso.prj');
    const cwsPath = path.join(tempDir, 'Iso.cws');
    fs.writeFileSync(
      prjPath,
      [
        '[Project Header]',
        'Version = 2000',
        'Target Type = "Executable"',
        '[Default Build Config Debug]',
        'Config Name = "Debug"',
        'Is 64-Bit = False',
        'Is Release = False',
        'Comments = "Initial Debug Comment"',
        '[Default Build Config Release]',
        'Config Name = "Release"',
        'Is 64-Bit = False',
        'Is Release = True',
        'Comments = "Initial Release Comment"',
        '[Custom Build Configs]',
        'Num Custom Build Configs = 1',
        '[Custom Build Config 1]',
        'Config Name = "Custom64"',
        'Is 64-Bit = True',
        'Is Release = False',
        'Comments = "Initial Custom Comment"',
        '[Create Executable]',
        'Target Type = "Executable"',
        'Executable File_Debug = "Iso_dbg.exe"',
        'Executable File_Release = "Iso.exe"',
        'Executable File_Custom64 = "Iso_custom64.exe"'
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      cwsPath,
      [
        '[Workspace Header]',
        'Version = 2000',
        'Number of Projects = 1',
        'Active Project = 1',
        'Project 0001 = "Iso.prj"',
        '[Default Build Config 0001 Debug]',
        'Command Line Args = "--dbg"',
        '[Custom Build Config 0001 Custom64]',
        'Command Line Args = "--custom64"'
      ].join('\n'),
      'utf8'
    );

    let onMessageHandler: ((msg: any) => Promise<void> | void) | undefined;
    const fakePanel: any = {
      title: '',
      webview: {
        html: '',
        cspSource: 'vscode-webview:',
        asWebviewUri: (uri: any) => uri,
        postMessage: async () => true,
        onDidReceiveMessage: (cb: (msg: any) => void) => {
          onMessageHandler = cb;
          return { dispose: () => undefined };
        }
      },
      onDidDispose: () => ({ dispose: () => undefined }),
      reveal: () => undefined,
      dispose: () => undefined
    };

    const origCreateWebviewPanel = (vscode.window as any).createWebviewPanel;
    (vscode.window as any).createWebviewPanel = () => fakePanel;
    const projectRef = { index: 1, name: 'Iso', relativePath: 'Iso.prj', absolutePath: prjPath, exists: true };
    const fakeWorkspaces: any = {
      currentWorkspace: { path: cwsPath, name: 'Iso', activeProjectIndex: 1, projects: [projectRef] },
      activeProjectRef: projectRef,
      onDidChange: () => ({ dispose: () => undefined }),
      refresh: () => undefined
    };

    try {
      const parser = new CviParser();
      const output = { appendLine: () => undefined, append: () => undefined, show: () => undefined, clear: () => undefined } as any;
      const settingsSvc = new CviProjectSettingsService(fakeWorkspaces, parser, output, output);
      const panel = new BuildSettingsPanel(fakeWorkspaces, parser, settingsSvc);
      panel.show(projectRef);

      // 1. Save a >80-char comment strictly to Debug; Release & Custom64 must remain untouched
      const longComment = 'Very long debug comment that exceeds eighty characters in length to verify CVI Line0001 wrapping';
      const dbgTarget = parser.getNativeTargetSettings(prjPath, 'debug');
      const dbgSettings = settingsSvc.getSettings(projectRef, 'debug');
      await onMessageHandler?.({
        type: 'save',
        scope: 'debug',
        targetType: dbgTarget.targetType,
        settings: dbgSettings,
        nativeTarget: { ...dbgTarget, versionInfo: { ...dbgTarget.versionInfo, comments: longComment } }
      });

      assert.strictEqual(parser.getNativeTargetSettings(prjPath, 'debug').versionInfo.comments, longComment);
      assert.strictEqual(parser.getNativeTargetSettings(prjPath, 'release').versionInfo.comments, 'Initial Release Comment');
      assert.strictEqual(parser.getNativeTargetSettings(prjPath, 'Custom64').versionInfo.comments, 'Initial Custom Comment');

      // 2. Save Build steps & Run & Debug on Custom64; Debug & Release must stay untouched
      await onMessageHandler?.({ type: 'changeScope', scope: 'custom:Custom64', page: 'run' });
      const customTarget = parser.getNativeTargetSettings(prjPath, 'Custom64');
      const customSettings = settingsSvc.getSettings(projectRef, 'custom:Custom64');
      await onMessageHandler?.({
        type: 'save',
        scope: 'custom:Custom64',
        targetType: customTarget.targetType,
        settings: {
          ...customSettings,
          postBuildActions: ['echo custom64-post'],
          run: { ...customSettings.run, arguments: '--custom-updated' }
        },
        nativeTarget: customTarget
      });

      assert.deepStrictEqual(parser.getProjectBuildActions(prjPath, 'custom:Custom64').postBuildActions, ['echo custom64-post']);
      assert.deepStrictEqual(parser.getProjectBuildActions(prjPath, 'debug').postBuildActions, []);
      assert.strictEqual(parser.getWorkspaceRunOptions(cwsPath, 1, 'custom:Custom64').arguments, '--custom-updated');
      assert.strictEqual(parser.getWorkspaceRunOptions(cwsPath, 1, 'debug').arguments, '--dbg');

      // 3. In All Configurations, changing only Company Name must NOT overwrite distinct per-config Comments
      await onMessageHandler?.({ type: 'changeScope', scope: 'all', page: 'version' });
      const allBaseTarget = parser.getNativeTargetSettings(prjPath, 'debug');
      const allBaseSettings = settingsSvc.getSettings(projectRef, 'debug');
      await onMessageHandler?.({
        type: 'save',
        scope: 'all',
        targetType: allBaseTarget.targetType,
        settings: allBaseSettings,
        nativeTarget: { ...allBaseTarget, versionInfo: { ...allBaseTarget.versionInfo, companyName: 'Megaris Updated' } }
      });

      assert.strictEqual(parser.getNativeTargetSettings(prjPath, 'debug').versionInfo.companyName, 'Megaris Updated');
      assert.strictEqual(parser.getNativeTargetSettings(prjPath, 'release').versionInfo.companyName, 'Megaris Updated');
      assert.strictEqual(parser.getNativeTargetSettings(prjPath, 'Custom64').versionInfo.companyName, 'Megaris Updated');
      assert.strictEqual(parser.getNativeTargetSettings(prjPath, 'debug').versionInfo.comments, longComment);
      assert.strictEqual(parser.getNativeTargetSettings(prjPath, 'release').versionInfo.comments, 'Initial Release Comment');
      assert.strictEqual(parser.getNativeTargetSettings(prjPath, 'Custom64').versionInfo.comments, 'Initial Custom Comment');

      panel.dispose();
    } finally {
      (vscode.window as any).createWebviewPanel = origCreateWebviewPanel;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('selectBuildMode and manageConfigurations place active checkmark on the same line (description) without detail', async () => {
    const vscode = await import('vscode');
    const { CviBuildService } = await import('../../services/cviBuildService');
    const { CviConfigurationService } = await import('../../services/cviConfigurationService');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-quickpick-check-'));
    const prjPath = path.join(tempDir, 'PickApp.prj');
    fs.writeFileSync(
      prjPath,
      [
        '[Project Header]',
        'Version = 2000',
        'Target Type = "Executable"',
        '[Custom Build Configs]',
        'Num Custom Build Configs = 1',
        '[Custom Build Config 1]',
        'Config Name = "TestConfig"',
        'Is 64-Bit = True',
        'Is Release = False'
      ].join('\n'),
      'utf8'
    );

    const origShowQuickPick = vscode.window.showQuickPick;
    const origGetConfiguration = vscode.workspace.getConfiguration;
    const capturedLists: any[][] = [];

    (vscode.workspace as any).getConfiguration = () => ({
      get: (key: string, def?: any) => {
        if (key === 'buildMode') return 'debug64';
        if (key === 'customBuildConfiguration') return 'TestConfig';
        return def;
      },
      update: async () => undefined
    });
    (vscode.window as any).showQuickPick = async (items: any[]) => {
      capturedLists.push(items);
      return undefined;
    };

    try {
      const parser = new CviParser();
      const ref: any = { index: 1, name: 'PickApp', relativePath: 'PickApp.prj', absolutePath: prjPath, exists: true };
      const workspaces: any = { activeProjectRef: ref };
      const out = { appendLine: () => undefined, append: () => undefined, show: () => undefined, clear: () => undefined } as any;
      const buildSvc = new CviBuildService(parser, workspaces, {} as any, {} as any, {} as any, out, out, {} as any);
      const cfgSvc = new CviConfigurationService(workspaces, parser);

      await buildSvc.selectBuildMode();
      await cfgSvc.manageConfigurations(ref);

      assert.strictEqual(capturedLists.length, 2);
      for (const list of capturedLists) {
        for (const item of list) {
          assert.strictEqual(item.detail, undefined, `QuickPick item "${item.label}" must not use second-line detail`);
          assert.ok(!String(item.description ?? '').includes('compile.exe'), `QuickPick item "${item.label}" must not contain compile.exe CLI strings`);
          assert.ok(!String(item.description ?? '').includes('-config='), `QuickPick item "${item.label}" must not contain -config= CLI flags`);
        }
        const active = list.find((item) => item.label.includes('TestConfig'));
        assert.ok(active, 'Custom configuration must appear in QuickPick');
        assert.ok(String(active.description ?? '').startsWith('✓ '), 'Active item must show checkmark in description on same line');
      }
    } finally {
      (vscode.window as any).showQuickPick = origShowQuickPick;
      (vscode.workspace as any).getConfiguration = origGetConfiguration;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('addCustomBuildConfig copies matching standard config settings, build actions, and multi-project .cws section', async () => {
    const { addCustomBuildConfig } = await import('../../model/cviBuildOptionsModel');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-new-custom-'));
    const depPrjPath = path.join(tempDir, 'Dep.prj');
    const mainPrjPath = path.join(tempDir, 'Main.prj');
    const cwsPath = path.join(tempDir, 'Work.cws');
    fs.writeFileSync(depPrjPath, '[Project Header]\nVersion = 2000\nTarget Type = "Static Library"\n', 'utf8');
    fs.writeFileSync(
      mainPrjPath,
      [
        '[Project Header]',
        'Version = 2000',
        'Target Type = "Executable"',
        '[Custom Build Configs]',
        'Num Custom Build Configs = 0',
        '[Default Build Config Debug64]',
        'Config Name = "Debug64"',
        'Is 64-Bit = True',
        'Is Release = False',
        'Runtime Support = "Full Runtime Support"',
        'Compiler Defines = "/DMY_CUSTOM_DEF"',
        'Application Title = "MainTitle"',
        '[Create Executable]',
        'Executable File_Debug64 Is Rel = True',
        'Executable File_Debug64 Rel To = "Project"',
        'Executable File_Debug64 Rel Path = "Main64_d.exe"',
        'Executable File_Debug64 = "Main64_d.exe"',
        '[Debug64 Pre-build Actions]',
        'Build Action1 = "echo pre64"',
        '[Debug64 Custom Build Actions]',
        'Build Action1 = "echo custom64"',
        '[Debug64 Post-build Actions]',
        'Build Action1 = "echo post64"'
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      cwsPath,
      [
        '[Workspace Header]',
        'Version = 2000',
        'Number of Projects = 2',
        'Project 0001 = "Dep.prj"',
        'Project 0002 = "Main.prj"',
        '[Default Build Config 0002 Debug64]',
        'Debugging Level = "Extended"',
        'Command Line Args = "--from-debug64"',
        'Batch Build = True',
        '[Build Dependencies 0002]',
        'Number of Dependencies = 1'
      ].join('\n'),
      'utf8'
    );

    try {
      addCustomBuildConfig(mainPrjPath, 'CopiedCfg', undefined, true, false, cwsPath);
      const parser = new CviParser();
      const ts = parser.getNativeTargetSettings(mainPrjPath, 'CopiedCfg');
      assert.strictEqual(ts.runtimeSupport, 'Full Runtime Support');
      assert.strictEqual(ts.applicationTitle, 'MainTitle');
      assert.ok(ts.outputPath.endsWith('Main64_d.exe'));

      const bo = parser.getNativeBuildOptions(mainPrjPath, cwsPath, 'CopiedCfg');
      assert.strictEqual(bo.compilerDefines, '/DMY_CUSTOM_DEF');
      assert.strictEqual(bo.debuggingLevel, 'Extended');

      const actions = parser.getProjectBuildActions(mainPrjPath, 'CopiedCfg');
      assert.deepStrictEqual(actions.preBuildActions, ['echo pre64']);
      assert.deepStrictEqual(actions.customBuildActions, ['echo custom64']);
      assert.deepStrictEqual(actions.postBuildActions, ['echo post64']);

      const run = parser.getWorkspaceRunOptions(cwsPath, 2, 'CopiedCfg');
      assert.strictEqual(run.arguments, '--from-debug64');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('computeTargetSettingsDivergence highlights differing fields in All Configurations and preserves numeric versions when unchanged', async () => {
    const vscode = await import('vscode');
    const { BuildSettingsPanel, computeTargetSettingsDivergence } = await import('../../views/buildSettingsPanel');
    const { CviProjectSettingsService } = await import('../../services/cviProjectSettingsService');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-divergent-ui-'));
    const prjPath = path.join(tempDir, 'DivApp.prj');
    const cwsPath = path.join(tempDir, 'DivApp.cws');
    fs.writeFileSync(
      prjPath,
      [
        '[Project Header]',
        'Version = 2000',
        'Target Type = "Executable"',
        '[Default Build Config Debug]',
        'Config Name = "Debug"',
        'Is 64-Bit = False',
        'Is Release = False',
        'Application Title = "SharedTitle"',
        'Numeric File Version = "1,0,0,1"',
        'Comments = "DbgComment"',
        '[Default Build Config Release]',
        'Config Name = "Release"',
        'Is 64-Bit = False',
        'Is Release = True',
        'Application Title = "SharedTitle"',
        'Numeric File Version = "2,0,0,0"',
        'Comments = "RelComment"',
        '[Default Build Config Debug64]',
        'Config Name = "Debug64"',
        'Is 64-Bit = True',
        'Is Release = False',
        'Application Title = "SharedTitle"',
        'Numeric File Version = "1,0,0,1"',
        'Comments = "DbgComment"',
        '[Default Build Config Release64]',
        'Config Name = "Release64"',
        'Is 64-Bit = True',
        'Is Release = True',
        'Application Title = "SharedTitle"',
        'Numeric File Version = "2,0,0,0"',
        'Comments = "RelComment"',
        '[Create Executable]',
        'Executable File_Debug = "DivApp_d.exe"',
        'Executable File_Release = "DivApp.exe"',
        'Executable File_Debug64 = "DivApp64_d.exe"',
        'Executable File_Release64 = "DivApp64.exe"'
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(cwsPath, '[Workspace Header]\nVersion = 2000\nNumber of Projects = 1\nProject 0001 = "DivApp.prj"\n', 'utf8');

    const parser = new CviParser();
    const projectRef: any = { index: 1, name: 'DivApp', relativePath: 'DivApp.prj', absolutePath: prjPath, exists: true };
    const workspaces: any = {
      currentWorkspace: { path: cwsPath, projects: [projectRef] },
      activeProjectRef: projectRef,
      refresh: () => undefined
    };
    const out = { appendLine: () => undefined, append: () => undefined, show: () => undefined, clear: () => undefined } as any;
    const settingsSvc = new CviProjectSettingsService(workspaces, parser, out);

    const divMap = computeTargetSettingsDivergence([
      { label: 'Debug', target: parser.getNativeTargetSettings(prjPath, 'debug'), settings: settingsSvc.getSettings(projectRef, 'debug') },
      { label: 'Release', target: parser.getNativeTargetSettings(prjPath, 'release'), settings: settingsSvc.getSettings(projectRef, 'release') }
    ]);
    assert.ok(divMap.versionComments, 'Divergent Comments must be flagged');
    assert.ok(divMap.numericFileVersion, 'Divergent Numeric File Version must be flagged');
    assert.strictEqual(divMap.applicationTitle, undefined, 'Identical Application Title must NOT be flagged');

    let onMessageHandler: ((msg: any) => Promise<void> | void) | undefined;
    const postedMessages: any[] = [];
    const origCreateWebviewPanel = vscode.window.createWebviewPanel;
    (vscode.window as any).createWebviewPanel = () => ({
      title: '',
      webview: {
        html: '',
        onDidReceiveMessage: (cb: any) => { onMessageHandler = cb; return { dispose: () => {} }; },
        postMessage: async (msg: any) => { postedMessages.push(msg); return true; }
      },
      onDidDispose: () => ({ dispose: () => {} }),
      reveal: () => undefined,
      dispose: () => undefined
    });

    try {
      const panel = new BuildSettingsPanel(workspaces, parser, settingsSvc);
      panel.show(projectRef);
      await onMessageHandler?.({ type: 'changeScope', scope: 'all', page: 'version' });

      // Edit only Application Title (formatted numericFileVersion has dots "1.0.0.1" vs .prj "1,0,0,1")
      const baseTarget = parser.getNativeTargetSettings(prjPath, 'debug');
      const baseSettings = settingsSvc.getSettings(projectRef, 'debug');
      await onMessageHandler?.({
        type: 'save',
        scope: 'all',
        targetType: baseTarget.targetType,
        settings: baseSettings,
        nativeTarget: {
          ...baseTarget,
          applicationTitle: 'UpdatedSharedTitle',
          versionInfo: {
            ...baseTarget.versionInfo,
            numericFileVersion: '1.0.0.1'
          }
        }
      });

      assert.strictEqual(parser.getNativeTargetSettings(prjPath, 'release').applicationTitle, 'UpdatedSharedTitle');
      assert.strictEqual(parser.getNativeTargetSettings(prjPath, 'release').versionInfo.numericFileVersion, '2,0,0,0', 'Unchanged divergent numeric version must stay preserved');
      assert.strictEqual(parser.getNativeTargetSettings(prjPath, 'release').versionInfo.comments, 'RelComment', 'Unchanged divergent comments must stay preserved');

      const lastSaved = postedMessages.filter((m) => m.type === 'saved').pop();
      assert.ok(lastSaved?.divergentFields?.versionComments, 'Saved payload must report remaining divergent fields');
      panel.dispose();
    } finally {
      (vscode.window as any).createWebviewPanel = origCreateWebviewPanel;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('BuildSettingsPanel renders Static Library (Library page only + Build/Deps/Misc) and Dynamic Link Library (Dynamic Library + TbD:Unsupported + Legacy hiding)', async () => {
    const vscode = await import('vscode');
    const { BuildSettingsPanel } = await import('../../views/buildSettingsPanel');
    const { CviParser } = await import('../../model/cviParser');
    const { CviProjectSettingsService } = await import('../../services/cviProjectSettingsService');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-lib-dll-panel-'));
    const libPrj = path.join(tempDir, 'StaticLib.prj');
    const dllPrj = path.join(tempDir, 'MyDll.prj');
    const cwsPath = path.join(tempDir, 'Suite.cws');
    fs.writeFileSync(
      libPrj,
      [
        '[Project Header]',
        'Version = 2000',
        'Target Type = "Static Library"',
        '[Custom Build Configs]',
        'Num Custom Build Configs = 0',
        '[Default Build Config Debug]',
        'Config Name = "Debug"',
        'Is 64-Bit = False',
        'Is Release = False',
        'Runtime Support = "Full Runtime Support"',
        'Numeric File Version = "3,2,1,0"',
        '[Create Executable]',
        'Executable File_Debug = "StaticLib.lib"'
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      dllPrj,
      [
        '[Project Header]',
        'Version = 2000',
        'Target Type = "Dynamic Link Library"',
        '[Custom Build Configs]',
        'Num Custom Build Configs = 0',
        '[Default Build Config Debug]',
        'Config Name = "Debug"',
        'Is 64-Bit = False',
        'Is Release = False',
        'Use Dflt Import Lib Base Name = True',
        'Where to Copy DLL = "Do not copy"',
        '[Create Executable]',
        'Executable File_Debug = "MyDll.dll"'
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      cwsPath,
      [
        '[Workspace Header]',
        'Version = 2000',
        'Number of Projects = 2',
        'Active Project = 1',
        'Project 0001 = "StaticLib.prj"',
        'Project 0002 = "MyDll.prj"',
        '[Default Build Config 0001 Debug]',
        'Command Line Args = "--keep-me"'
      ].join('\n'),
      'utf8'
    );

    let onMessageHandler: ((msg: any) => Promise<void> | void) | undefined;
    const fakePanel: any = {
      title: '',
      webview: {
        html: '',
        cspSource: 'vscode-webview:',
        asWebviewUri: (uri: any) => uri,
        postMessage: async () => true,
        onDidReceiveMessage: (cb: (msg: any) => void) => {
          onMessageHandler = cb;
          return { dispose: () => undefined };
        }
      },
      onDidDispose: () => ({ dispose: () => undefined }),
      reveal: () => undefined,
      dispose: () => undefined
    };

    const origCreateWebviewPanel = (vscode.window as any).createWebviewPanel;
    const origGetConfiguration = vscode.workspace.getConfiguration;
    let currentEngine = 'ninja';
    (vscode.window as any).createWebviewPanel = () => fakePanel;
    (vscode.workspace as any).getConfiguration = (section?: string) => {
      const base = origGetConfiguration.call(vscode.workspace, section);
      if (section === 'labwindowsCvi') {
        return {
          ...base,
          get: <T>(key: string, defaultValue?: T): T => {
            if (key === 'buildEngine') return currentEngine as unknown as T;
            return base.get<T>(key, defaultValue as T);
          }
        };
      }
      return base;
    };

    try {
      const parser = new CviParser();
      const ws = parser.parseWorkspace(cwsPath);
      const workspaceListeners: Array<() => void> = [];
      const fakeWorkspaces: any = {
        currentWorkspace: ws,
        activeProjectRef: ws.projects[0],
        getProject: (ref: any) => parser.parseProject(ref.absolutePath),
        onDidChange: (cb: () => void) => {
          workspaceListeners.push(cb);
          return { dispose: () => undefined };
        },
        refresh: () => {}
      };
      const out = { appendLine: () => {} } as any;
      const settingsSvc = new CviProjectSettingsService(fakeWorkspaces, parser, out, out);
      const panel = new BuildSettingsPanel(fakeWorkspaces, parser, settingsSvc);

      // 1. Static Library UI + non-destructive partial save
      panel.show(ws.projects[0]);
      const libHtml = fakePanel.webview.html;
      assert.ok(libHtml.includes('data-settings-page-target="library"'), 'Static Library must show Library page');
      assert.ok(libHtml.includes('Library file'), 'Static Library must show Library file label');
      assert.ok(libHtml.includes('data-settings-page-target="build"'), 'Static Library must keep Build steps page');
      assert.ok(libHtml.includes('data-settings-page-target="dependencies"'), 'Static Library must keep Project Dependencies page');
      assert.ok(libHtml.includes('data-settings-page-target="misc"'), 'Static Library must keep Misc page');
      assert.ok(!libHtml.includes('data-settings-page-target="runtime"'), 'Static Library must omit Run-time page');
      assert.ok(!libHtml.includes('data-settings-page-target="version"'), 'Static Library must omit Version & Signing page');
      assert.ok(!libHtml.includes('data-settings-page-target="run"'), 'Static Library must omit Run & Debug page');
      assert.ok(/<script nonce="[^"]+" src="[^"]*client\.js"><\/script>/.test(libHtml), 'Static Library webview must link external client.js with nonce');
      const buildSettingsClientJs = fs.readFileSync(path.resolve(__dirname, '../../../media/webviews/build-settings/client.js'), 'utf8');
      assert.doesNotThrow(() => new vm.Script(buildSettingsClientJs), 'Static Library webview script must compile cleanly');

      const newLibOut = path.join(tempDir, 'CustomStatic.lib');
      await onMessageHandler?.({
        type: 'save',
        scope: 'debug',
        targetType: 'Static Library',
        settings: { preBuildActions: [], customBuildActions: [], postBuildActions: [], dependencies: [] },
        nativeTarget: { targetType: 'Static Library', outputPath: newLibOut }
      });
      const libTargetAfter = parser.getNativeTargetSettings(libPrj, 'debug');
      assert.strictEqual(libTargetAfter.outputPath, newLibOut);
      assert.strictEqual(libTargetAfter.runtimeSupport, 'Full Runtime Support', 'Existing Runtime Support must stay preserved');
      assert.strictEqual(libTargetAfter.versionInfo.numericFileVersion, '3,2,1,0', 'Existing Numeric File Version must stay preserved');
      assert.strictEqual(settingsSvc.getSettings(ws.projects[0], 'debug').run.arguments, '--keep-me', 'Existing .cws run args must stay preserved');

      // 2. Dynamic Link Library UI + serialization + Legacy Build tag hiding
      panel.show(ws.projects[1]);
      const dllHtml = fakePanel.webview.html;
      assert.ok(dllHtml.includes('data-settings-page-target="dynamic-library"'), 'DLL must show Dynamic Library page');
      assert.ok(dllHtml.includes('DLL output path, Import library, DLL copy.'), 'DLL must include Dynamic Library description');
      assert.ok(dllHtml.includes('DLL file'), 'DLL must show DLL file label');
      assert.ok(dllHtml.includes('Use default import library'), 'DLL must show Use default import library checkbox');
      assert.ok(dllHtml.includes('Import library'), 'DLL must show Import library field');
      assert.ok(dllHtml.includes('placeholder="MyDll.lib"'), 'Import library placeholder must propose the DLL base name (MyDll.lib)');
      assert.ok(!dllHtml.includes('placeholder="mylib.lib"'), 'Must never fall back to hardcoded mylib.lib placeholder');
      assert.ok(buildSettingsClientJs.includes('if (!useDflt && !customImportLibBaseName)'), 'Unchecking Use default import library must keep proposed DLL import library name when custom value is empty');
      assert.ok(dllHtml.includes('Where to copy DLL'), 'DLL must show Where to copy DLL dropdown');
      assert.ok(dllHtml.includes('IVI standard root directory + VXIplug&amp;play directory'), 'DLL must include all 6 copy options');
      assert.ok(dllHtml.includes('Custom copy DLL'), 'DLL must show Custom copy DLL field');
      assert.ok(dllHtml.includes('Import Library Additional Paths'), 'DLL must show Import Library Additional Paths section');
      assert.ok(dllHtml.includes('Use IVI subdirectories'), 'DLL must show Use IVI subdirectories checkbox');
      assert.ok(dllHtml.includes('Use VXIplug&amp;play subdirectories'), 'DLL must show Use VXIplug&play subdirectories checkbox');
      assert.ok(dllHtml.includes('data-settings-page-target="runtime"'), 'DLL must show Run-time page');
      assert.ok(dllHtml.includes('data-settings-page-target="version"'), 'DLL must show Version & Signing page');
      assert.ok(dllHtml.includes('data-settings-page-target="build"'), 'DLL must show Build steps page');
      assert.ok(dllHtml.includes('data-settings-page-target="run"'), 'DLL must show Run & Debug page');
      assert.ok(dllHtml.includes('data-engine="ninja"'), 'Expected Ninja engine attribute by default');
      assert.ok(/<script nonce="[^"]+" src="[^"]*client\.js"><\/script>/.test(dllHtml), 'DLL webview must link external client.js with nonce');
      assert.doesNotThrow(() => new vm.Script(buildSettingsClientJs), 'DLL webview script must compile cleanly');

      const dllBefore = parser.getNativeTargetSettings(dllPrj, 'debug');
      const dllSettingsBefore = settingsSvc.getSettings(ws.projects[1], 'debug');
      const customCopyDir = path.join(tempDir, 'CopiedDlls');
      await onMessageHandler?.({
        type: 'save',
        scope: 'debug',
        targetType: 'Dynamic Link Library',
        settings: dllSettingsBefore,
        nativeTarget: {
          ...dllBefore,
          useDefaultImportLibBaseName: false,
          importLibBaseName: 'C:\\IgnoredPath\\MyCustomImp',
          whereToCopyDll: 'Custom directory',
          customDirectoryToCopyDll: customCopyDir,
          useIviSubdirectoriesForImportLibraries: true,
          useVxiPnpSubdirectoriesForImportLibraries: true
        }
      });
      const dllAfter = parser.getNativeTargetSettings(dllPrj, 'debug');
      assert.strictEqual(dllAfter.useDefaultImportLibBaseName, false);
      assert.strictEqual(dllAfter.importLibBaseName, 'MyCustomImp.lib', 'Import Lib Base Name must store filename with .lib only');
      assert.strictEqual(dllAfter.whereToCopyDll, 'Custom directory');
      assert.strictEqual(dllAfter.customDirectoryToCopyDll, customCopyDir);
      assert.strictEqual(dllAfter.useIviSubdirectoriesForImportLibraries, true);
      assert.strictEqual(dllAfter.useVxiPnpSubdirectoriesForImportLibraries, true);

      // Verify Legacy Build sets data-engine="legacy"
      currentEngine = 'compileDriver';
      panel.update();
      assert.ok(fakePanel.webview.html.includes('data-engine="legacy"'), 'Expected data-engine="legacy" when Legacy Build is active');

      // 3. Verify live re-render when Target Type changes while panel is already open (onDidChange & show sameRef)
      parser.setTargetType(dllPrj, 'Static Library');
      for (const cb of workspaceListeners) cb();
      assert.ok(fakePanel.webview.html.includes('data-settings-page-target="library"'), 'Live onDidChange must switch DLL panel to Static Library page');
      assert.ok(!fakePanel.webview.html.includes('data-settings-page-target="runtime"'), 'Live onDidChange must remove Run-time page for Static Library');
      assert.ok(!fakePanel.webview.html.includes('data-settings-page-target="version"'), 'Live onDidChange must remove Version & Signing page for Static Library');
      assert.ok(!fakePanel.webview.html.includes('data-settings-page-target="run"'), 'Live onDidChange must remove Run & Debug page for Static Library');

      parser.setTargetType(dllPrj, 'Dynamic Link Library');
      panel.show(ws.projects[1]);
      assert.ok(fakePanel.webview.html.includes('data-settings-page-target="dynamic-library"'), 'show(sameRef) must re-render when Target Type changed to DLL');
      assert.ok(fakePanel.webview.html.includes('id="whereToCopyDll"'), 'Re-rendered DLL panel must include Where to copy DLL');

      panel.dispose();
    } finally {
      (vscode.window as any).createWebviewPanel = origCreateWebviewPanel;
      (vscode.workspace as any).getConfiguration = origGetConfiguration;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
