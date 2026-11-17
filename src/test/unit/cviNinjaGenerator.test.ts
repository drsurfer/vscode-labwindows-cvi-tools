import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { CviParser } from '../../model/cviParser';
import { CviNinjaGenerator } from '../../services/cviNinjaGenerator';
import { CviInstallation, CviWorkspaceProjectRef } from '../../model/types';

describe('CviNinjaGenerator Unit Tests', () => {
  const parser = new CviParser();
  const generator = new CviNinjaGenerator(parser);
  const testPrjPath = path.resolve(__dirname, '../../../ni/test_new/test_new_prj.prj');

  test('generates all discrete build files matching specification', () => {
    if (!fs.existsSync(testPrjPath)) {
      return;
    }

    const project = parser.parseProject(testPrjPath);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_test_'));

    const projectRef: CviWorkspaceProjectRef = {
      index: 0,
      name: 'test_new_prj',
      relativePath: 'test_new_prj.prj',
      absolutePath: testPrjPath,
      exists: true
    };

    const dummyInstallation: CviInstallation = {
      root: 'C:\\Program Files (x86)\\National Instruments\\CVI2020',
      label: 'CVI2020',
      compileExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2020\\bin\\compile.exe',
      ideExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2020\\bin\\cvi.exe',
      clangExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2020\\bin\\clang\\3.3\\clang.exe',
      cvilinkExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2020\\bin\\cvilink.exe',
      rcExe: 'C:\\Program Files (x86)\\National Instruments\\Shared\\MSDTRedistributables\\BuildTools\\8.1\\rc.exe',
      sdkHeaderPath: 'C:\\Program Files (x86)\\National Instruments\\Shared\\MSDTRedistributables\\SDKHeaderFiles\\8.1',
      windowsSdkLibPath32: 'C:\\Program Files (x86)\\Windows Kits\\8.1\\Lib\\winv6.3\\um\\x86',
      source: 'scan'
    };

    const finalTarget = path.join(tempDir, 'test_new_prj.exe');

    const result = generator.generate({
      projectRef,
      project,
      installation: dummyInstallation,
      buildMode: 'debug',
      effectiveConfig: {
        mode: 'debug',
        displayLabel: 'Debug',
        is64Bit: false,
        isRelease: false
      },
      outputDir: tempDir,
      finalTargetPath: finalTarget,
      embedProjectUirs: false
    });

    assert.ok(fs.existsSync(result.ninjaFile), 'build.ninja must be generated');
    assert.ok(fs.existsSync(path.join(tempDir, 'manifest.xml')), 'manifest.xml must be generated');
    assert.ok(fs.existsSync(path.join(tempDir, 'resources.in.rc')), 'resources.in.rc must be generated');
    assert.ok(fs.existsSync(path.join(tempDir, 'CC_options.txt')), 'CC_options.txt must be generated');
    assert.ok(fs.existsSync(path.join(tempDir, 'CC_no_dep_options.txt')), 'CC_no_dep_options.txt must be generated');
    assert.ok(fs.existsSync(path.join(tempDir, 'link_options.txt')), 'link_options.txt must be generated');

    const ninjaContent = fs.readFileSync(result.ninjaFile, 'utf-8');
    assert.ok(ninjaContent.includes('rule compile_c'), 'ninja must contain rule compile_c');
    assert.ok(ninjaContent.includes('rule compile_rc'), 'ninja must contain rule compile_rc');
    assert.ok(ninjaContent.includes('rule link'), 'ninja must contain rule link');
    assert.ok(ninjaContent.includes('rule copy_target'), 'ninja must contain rule copy_target');
    assert.ok(ninjaContent.includes('deps = gcc'), 'ninja must declare deps = gcc for header tracking');
    assert.ok(ninjaContent.includes('debug_flag = -g'), 'ninja must define debug_flag = -g in debug mode');
    assert.ok(ninjaContent.includes('$debug_flag'), 'compile_c rule must pass $debug_flag to clang');

    const rcContent = fs.readFileSync(path.join(tempDir, 'resources.in.rc'), 'utf-8');
    assert.ok(rcContent.includes('VS_VERSION_INFO VERSIONINFO'), 'RC must contain VS_VERSION_INFO');
    assert.ok(rcContent.includes('STRINGTABLE DISCARDABLE'), 'RC must contain STRINGTABLE');

    const linkContent = fs.readFileSync(path.join(tempDir, 'link_options.txt'), 'utf-8');
    assert.ok(linkContent.includes('-entry:_CVIWinMainStartupCodeForDebugging@0'), 'link options must define 32-bit debug entry');
    assert.ok(linkContent.includes('cvistart.lib'), 'link options must include cvistart.lib');
    assert.ok(linkContent.includes('cvi.lib'), 'link options must include cvi.lib');

    // Clean up
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('includes user custom RC file when specified', () => {
    if (!fs.existsSync(testPrjPath)) {
      return;
    }

    const project = parser.parseProject(testPrjPath);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_custom_rc_'));
    const customRcFile = path.join(tempDir, 'my_custom.rc');
    fs.writeFileSync(customRcFile, '// Custom user resources\n100 DIALOG 0, 0, 100, 100\n', 'utf-8');

    const projectRef: CviWorkspaceProjectRef = {
      index: 0,
      name: 'test_new_prj',
      relativePath: 'test_new_prj.prj',
      absolutePath: testPrjPath,
      exists: true
    };

    const dummyInstallation: CviInstallation = {
      root: 'C:\\Program Files (x86)\\National Instruments\\CVI2020',
      label: 'CVI2020',
      source: 'scan'
    };

    generator.generate({
      projectRef,
      project,
      installation: dummyInstallation,
      buildMode: 'debug',
      effectiveConfig: {
        mode: 'debug',
        displayLabel: 'Debug',
        is64Bit: false,
        isRelease: false
      },
      outputDir: tempDir,
      finalTargetPath: path.join(tempDir, 'out.exe'),
      customRcPath: customRcFile
    });

    const rcContent = fs.readFileSync(path.join(tempDir, 'resources.in.rc'), 'utf-8');
    assert.ok(rcContent.includes('#include'), 'resources.in.rc must have an #include statement');
    assert.ok(rcContent.includes('my_custom.rc'), 'resources.in.rc must include the custom rc file');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('embeds project .uir files with UIRFileType syntax when embedProjectUirs is true', () => {
    if (!fs.existsSync(testPrjPath)) {
      return;
    }

    const project = parser.parseProject(testPrjPath);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_uir_test_'));

    const projectRef: CviWorkspaceProjectRef = {
      index: 0,
      name: 'test_new_prj',
      relativePath: 'test_new_prj.prj',
      absolutePath: testPrjPath,
      exists: true
    };

    const dummyInstallation: CviInstallation = {
      root: 'C:\\Program Files (x86)\\National Instruments\\CVI2020',
      label: 'CVI2020',
      source: 'scan'
    };

    generator.generate({
      projectRef,
      project,
      installation: dummyInstallation,
      buildMode: 'debug',
      effectiveConfig: {
        mode: 'debug',
        displayLabel: 'Debug',
        is64Bit: false,
        isRelease: false
      },
      outputDir: tempDir,
      finalTargetPath: path.join(tempDir, 'out.exe'),
      embedProjectUirs: true
    });

    const rcContent = fs.readFileSync(path.join(tempDir, 'resources.in.rc'), 'utf-8');
    assert.ok(rcContent.includes('test.uir UIRFileType'), 'resources.in.rc must include test.uir UIRFileType');

    const ninjaContent = fs.readFileSync(path.join(tempDir, 'build.ninja'), 'utf-8');
    assert.ok(ninjaContent.includes('compile_rc') && ninjaContent.includes('test.uir'), 'build.ninja must include test.uir as dependency for compile_rc');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });
});
