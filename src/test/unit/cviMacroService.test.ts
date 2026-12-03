import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as cp from 'child_process';
import {
  buildCviProcessEnv,
  createProjectMacroContext,
  ensureFilenameWithExtension,
  getDefaultMacroContext,
  CviMacroContext
} from '../../services/cviMacroService';
import { CviBuildStepService } from '../../services/cviBuildStepService';

describe('CviMacroService & Process Environment Injection Unit Tests', () => {
  const context: CviMacroContext = getDefaultMacroContext({
    cviDir: 'C:\\Program Files (x86)\\National Instruments\\CVI2020',
    projectPath: 'D:\\Projects\\MegaLib\\MegaLib.prj',
    targetPath: 'D:\\Projects\\MegaLib\\bin\\Debug\\MegaLib_dbg.lib',
    buildConfig: 'Debug',
    vxiPnpDir: 'C:\\Program Files (x86)\\IVI Foundation\\VISA\\WinNT',
    iviDir: 'C:\\Program Files\\IVI Foundation\\IVI',
    winDir: 'C:\\Windows',
    sysDir: 'C:\\Windows\\System32',
    pubDocsDir: 'C:\\Users\\Public\\Documents\\National Instruments\\CVI',
    sharedDir: 'C:\\Program Files (x86)\\National Instruments\\Shared\\CVI',
    targetFileVer: '2.5.1.0',
    targetProdVer: '3.0.0.0'
  });

  test('buildCviProcessEnv populates all 17 CVI environment variables including CVIBUILDENGINE and full CVITARGETNAME extension', () => {
    const env = buildCviProcessEnv(context);

    assert.strictEqual(env.CVIDIR, 'C:\\Program Files (x86)\\National Instruments\\CVI2020');
    assert.strictEqual(env.CVIPROJDIR, 'D:\\Projects\\MegaLib');
    assert.strictEqual(env.CVIPROJNAME, 'MegaLib.prj');
    assert.strictEqual(env.CVIPROJPATH, 'D:\\Projects\\MegaLib\\MegaLib.prj');
    assert.strictEqual(env.CVITARGETDIR, 'D:\\Projects\\MegaLib\\bin\\Debug');
    assert.strictEqual(env.CVITARGETNAME, 'MegaLib_dbg.lib');
    assert.strictEqual(env.CVITARGETPATH, 'D:\\Projects\\MegaLib\\bin\\Debug\\MegaLib_dbg.lib');
    assert.strictEqual(env.CVIBUILDCONFIG, 'Debug');
    assert.strictEqual(env.CVIBUILDENGINE, 'NINJA');
    assert.strictEqual(env.CVIVXIPNPDIR, 'C:\\Program Files (x86)\\IVI Foundation\\VISA\\WinNT');
    assert.strictEqual(env.CVIIVIDIR, 'C:\\Program Files\\IVI Foundation\\IVI');
    assert.strictEqual(env.CVIWINDIR, 'C:\\Windows');
    assert.strictEqual(env.CVISYSDIR, 'C:\\Windows\\System32');
    assert.strictEqual(env.CVIPUBDOCSDIR, 'C:\\Users\\Public\\Documents\\National Instruments\\CVI');
    assert.strictEqual(env.CVISHAREDDIR, 'C:\\Program Files (x86)\\National Instruments\\Shared\\CVI');
    assert.strictEqual(env.CVITARGETFILEVER, '2.5.1.0');
    assert.strictEqual(env.CVITARGETPRODVER, '3.0.0.0');

    // Extensionless targetName overrides and manual contexts are normalized coherently
    assert.strictEqual(
      ensureFilenameWithExtension('App', 'D:\\Projects\\App\\App.exe'),
      'App.exe'
    );
    const factoryContext = createProjectMacroContext({
      cviDir: 'C:\\FakeCviDir',
      projectPath: 'D:\\Projects\\Thor\\Thor_RC4.prj',
      targetPath: 'D:\\Projects\\Thor\\Thor_RC4.exe',
      buildConfig: 'Release64',
      buildEngine: 'NINJA',
      is64Bit: true,
      targetSettings: {
        versionInfo: {
          numericFileVersion: '1,2,3,4',
          numericProductVersion: '2,0,0,0',
          comments: '',
          companyName: '',
          fileDescription: '',
          fileVersion: '1.2.3.4',
          internalName: '',
          legalCopyright: '',
          legalTrademarks: '',
          originalFilename: '',
          privateBuild: '',
          productName: '',
          productVersion: '',
          specialBuild: ''
        }
      }
    });
    const factoryEnv = buildCviProcessEnv({ ...factoryContext, targetName: 'Thor_RC4' });
    assert.strictEqual(factoryEnv.CVITARGETNAME, 'Thor_RC4.exe');
    assert.strictEqual(factoryEnv.CVITARGETFILEVER, '1.2.3.4');
    assert.strictEqual(factoryEnv.CVITARGETPRODVER, '2.0.0.0');

    const legacyContext = getDefaultMacroContext({
      cviDir: 'C:\\FakeCviDir',
      projectPath: 'D:\\Projects\\MegaLib\\MegaLib.prj',
      targetPath: 'D:\\Projects\\MegaLib\\bin\\Debug\\MegaLib_dbg.lib',
      buildConfig: 'Release',
      buildEngine: 'LEGACY'
    });
    const legacyEnv = buildCviProcessEnv(legacyContext);
    assert.strictEqual(legacyEnv.CVIBUILDENGINE, 'LEGACY');
    assert.strictEqual(legacyEnv.CVITARGETNAME, 'MegaLib_dbg.lib');
  });

  test('cmd.exe natively expands injected CVI environment variables during batch execution', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_env_test_'));
    const testPrjDir = path.join(tempDir, 'TestProject');
    fs.mkdirSync(testPrjDir, { recursive: true });
    const prjPath = path.join(testPrjDir, 'TestProject.prj');
    const targetPath = path.join(testPrjDir, 'bin', 'TestTarget.exe');

    const testContext = getDefaultMacroContext({
      cviDir: 'C:\\FakeCviDir',
      projectPath: prjPath,
      targetPath,
      buildConfig: 'Release',
      buildEngine: 'NINJA'
    });

    const outputLog: string[] = [];
    const mockOutputChannel = {
      append: (text: string) => outputLog.push(text),
      appendLine: (text: string) => outputLog.push(text + '\n')
    } as any;

    const buildStepService = new CviBuildStepService();
    const outputFile = path.join(testPrjDir, 'env_dump.txt');

    // Action uses %CVIPROJNAME%, %CVITARGETNAME% and %CVIBUILDENGINE% without any text replacement
    const actions = [
      `echo PROJ=%CVIPROJNAME% TARGET=%CVITARGETNAME% ENGINE=%CVIBUILDENGINE% > "${outputFile}"`
    ];

    const success = await buildStepService.executeStep({
      stepType: 'post',
      actions,
      context: testContext,
      outputChannel: mockOutputChannel,
      outputDir: path.join(testPrjDir, '.build')
    });

    assert.strictEqual(success, true);
    assert.ok(fs.existsSync(outputFile), 'Output file should have been generated by batch step');

    const content = fs.readFileSync(outputFile, 'utf8').trim();
    assert.strictEqual(content, 'PROJ=TestProject.prj TARGET=TestTarget.exe ENGINE=NINJA');
  });

  test('buildStepService.cancel() aborts running step cleanly and returns false', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_cancel_test_'));
    const testPrjDir = path.join(tempDir, 'CancelProject');
    fs.mkdirSync(testPrjDir, { recursive: true });
    const prjPath = path.join(testPrjDir, 'CancelProject.prj');

    const testContext = getDefaultMacroContext({
      cviDir: 'C:\\FakeCviDir',
      projectPath: prjPath,
      targetPath: path.join(testPrjDir, 'bin', 'Target.exe'),
      buildConfig: 'Debug',
      buildEngine: 'NINJA'
    });

    const outputLog: string[] = [];
    const mockOutputChannel = {
      append: (text: string) => outputLog.push(text),
      appendLine: (text: string) => outputLog.push(text + '\n')
    } as any;

    const buildStepService = new CviBuildStepService();
    const actions = [
      process.platform === 'win32' ? 'ping 127.0.0.1 -n 5 > nul' : 'sleep 5'
    ];

    const stepPromise = buildStepService.executeStep({
      stepType: 'pre',
      actions,
      context: testContext,
      outputChannel: mockOutputChannel,
      outputDir: path.join(testPrjDir, '.build')
    });

    setTimeout(() => {
      buildStepService.cancel();
    }, 150);

    const success = await stepPromise;
    assert.strictEqual(success, false);
  });
});
