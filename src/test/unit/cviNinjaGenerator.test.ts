import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { CviParser, CviBuildOptions } from '../../model/cviParser';
import { CviNinjaGenerator } from '../../services/cviNinjaGenerator';
import { CviInstallation, CviWorkspaceProjectRef, CviProject } from '../../model/types';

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

  test('generates static library without RC and with clean link options', () => {
    if (!fs.existsSync(testPrjPath)) {
      return;
    }

    const project = parser.parseProject(testPrjPath);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_lib_test_'));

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
      finalTargetPath: path.join(tempDir, 'out.lib'),
      targetType: 'Static Library'
    });

    assert.ok(fs.existsSync(result.ninjaFile), 'build.ninja must be generated');
    assert.strictEqual(fs.existsSync(path.join(tempDir, 'resources.in.rc')), false, 'resources.in.rc must NOT be generated for static lib');
    assert.strictEqual(fs.existsSync(path.join(tempDir, 'manifest.xml')), false, 'manifest.xml must NOT be generated for static lib');

    const ninjaContent = fs.readFileSync(result.ninjaFile, 'utf-8');
    assert.ok(!ninjaContent.includes('rule compile_rc'), 'ninja must NOT contain rule compile_rc for static lib');
    assert.ok(!ninjaContent.includes('resources.res'), 'ninja must NOT link resources.res for static lib');

    const linkContent = fs.readFileSync(path.join(tempDir, 'link_options.txt'), 'utf-8');
    assert.ok(linkContent.includes('-nologo'), 'link options must have -nologo');
    assert.ok(linkContent.includes('-out:'), 'link options must have -out:');
    assert.ok(linkContent.includes('-arch:x86'), 'link options must have -arch:x86');
    assert.ok(!linkContent.includes('-entry:'), 'static lib must not specify an entry point');
    assert.ok(!linkContent.includes('-res:'), 'static lib must not link resources');
    assert.ok(!linkContent.includes('-more:'), 'static lib must not include runtime libraries');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('generates dynamic link library with correct DLL entry point and implib', () => {
    if (!fs.existsSync(testPrjPath)) {
      return;
    }

    const project = parser.parseProject(testPrjPath);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_dll_test_'));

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
      finalTargetPath: path.join(tempDir, 'out.dll'),
      targetType: 'Dynamic Link Library',
      manifestEmbed: true
    });

    assert.ok(fs.existsSync(result.ninjaFile), 'build.ninja must be generated');
    const linkContent = fs.readFileSync(path.join(tempDir, 'link_options.txt'), 'utf-8');
    assert.ok(linkContent.includes('-entry:_CVIDllMainStartupCodeForDebugging@12'), 'DLL 32-bit debug must use _CVIDllMainStartupCodeForDebugging@12');
    assert.ok(linkContent.includes('-implib:'), 'DLL link options must contain -implib');

    const rcContent = fs.readFileSync(path.join(tempDir, 'resources.in.rc'), 'utf-8');
    assert.ok(rcContent.includes('2 24 "') && rcContent.includes('manifest.xml'), 'DLL manifest resource ID must be 2');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('honors manifestEmbed = false and custom iconFile', () => {
    if (!fs.existsSync(testPrjPath)) {
      return;
    }

    const project = parser.parseProject(testPrjPath);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_manifest_icon_test_'));
    const dummyIco = path.join(tempDir, 'custom.ico');
    fs.writeFileSync(dummyIco, 'ico');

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
      manifestEmbed: false,
      iconFile: dummyIco
    });

    const rcContent = fs.readFileSync(path.join(tempDir, 'resources.in.rc'), 'utf-8');
    assert.ok(!rcContent.includes('24 "manifest.xml"'), 'manifest must not be embedded when manifestEmbed is false');
    assert.ok(rcContent.includes('custom.ico'), 'custom icon must be referenced in RC');
    assert.strictEqual(fs.existsSync(path.join(tempDir, 'manifest.xml')), false, 'manifest.xml should not be generated when embed is false');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('resolves and links Function Panel (.fp) files including recursive dependencies', () => {
    const cviRoot = 'C:\\Program Files (x86)\\National Instruments\\CVI2020';
    if (!fs.existsSync(cviRoot)) {
      return;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_fp_test_'));
    const dummyPrjPath = path.join(tempDir, 'fp_test.prj');
    fs.writeFileSync(dummyPrjPath, '[Project]\n');

    const asynctmrFp = path.join(cviRoot, 'toolslib', 'toolbox', 'asynctmr.fp');
    const toolbarFp = path.join(cviRoot, 'toolslib', 'custctrl', 'toolbar.fp');

    const project: any = {
      name: 'fp_test',
      path: dummyPrjPath,
      targetType: 'Executable',
      folders: [],
      files: [
        {
          sectionName: 'File 0001',
          id: 1,
          type: 'Function Panel',
          folder: 'Instrument Files',
          absolutePath: asynctmrFp,
          excluded: false,
          compileIntoObjectFile: false,
          exists: true
        },
        {
          sectionName: 'File 0002',
          id: 2,
          type: 'Function Panel',
          folder: 'Instrument Files',
          absolutePath: toolbarFp,
          excluded: false,
          compileIntoObjectFile: false,
          exists: true
        }
      ]
    };

    const projectRef: CviWorkspaceProjectRef = {
      index: 0,
      name: 'fp_test',
      relativePath: 'fp_test.prj',
      absolutePath: dummyPrjPath,
      exists: true
    };

    const dummyInstallation: CviInstallation = {
      root: cviRoot,
      label: 'CVI2020',
      source: 'scan'
    };

    const options: any = {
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
      finalTargetPath: path.join(tempDir, 'fp_test.exe')
    };

    const fpInfo = generator.resolveFunctionPanels(options);
    assert.ok(fpInfo.objectsAndLibs.length >= 2, 'Should resolve precompiled objects for FP files');

    // Should resolve asynctmr.obj and toolbar.obj
    const hasAsynctmr = fpInfo.objectsAndLibs.some(p => p.toLowerCase().endsWith('asynctmr.obj'));
    const hasToolbar = fpInfo.objectsAndLibs.some(p => p.toLowerCase().endsWith('toolbar.obj'));
    const hasCktoolbr = fpInfo.objectsAndLibs.some(p => p.toLowerCase().endsWith('cktoolbr.obj'));
    assert.ok(hasAsynctmr, 'asynctmr.obj must be resolved');
    assert.ok(hasToolbar, 'toolbar.obj must be resolved');
    assert.ok(hasCktoolbr, 'cktoolbr.obj must be resolved recursively from toolbar.fp');

    // Run generate to verify link_options.txt
    generator.generate(options);
    const linkContent = fs.readFileSync(path.join(tempDir, 'link_options.txt'), 'utf-8');
    assert.ok(linkContent.includes('asynctmr.obj'), 'link_options.txt must contain asynctmr.obj');
    assert.ok(linkContent.includes('toolbar.obj'), 'link_options.txt must contain toolbar.obj');
    assert.ok(linkContent.includes('cktoolbr.obj'), 'link_options.txt must contain cktoolbr.obj');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('resolves custom .fp instrument driver with local .c source file', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_custom_fp_test_'));
    const dummyPrjPath = path.join(tempDir, 'custom_fp_test.prj');
    fs.writeFileSync(dummyPrjPath, '[Project]\n');

    const customFp = path.join(tempDir, 'my_inst.fp');
    const customC = path.join(tempDir, 'my_inst.c');
    fs.writeFileSync(customFp, 'fake fp binary');
    fs.writeFileSync(customC, 'void my_func(void) {}\n');

    const project: any = {
      name: 'custom_fp_test',
      path: dummyPrjPath,
      targetType: 'Executable',
      folders: [],
      files: [
        {
          sectionName: 'File 0001',
          id: 1,
          type: 'Function Panel',
          folder: 'Instrument Files',
          absolutePath: customFp,
          excluded: false,
          compileIntoObjectFile: false,
          exists: true
        }
      ]
    };

    const projectRef: CviWorkspaceProjectRef = {
      index: 0,
      name: 'custom_fp_test',
      relativePath: 'custom_fp_test.prj',
      absolutePath: dummyPrjPath,
      exists: true
    };

    const dummyInstallation: CviInstallation = {
      root: 'C:\\Program Files (x86)\\National Instruments\\CVI2020',
      label: 'CVI2020',
      source: 'scan'
    };

    const options: any = {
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
      finalTargetPath: path.join(tempDir, 'custom_fp_test.exe')
    };

    const fpInfo = generator.resolveFunctionPanels(options);
    assert.strictEqual(fpInfo.sourceFiles.length, 1, 'Should find 1 source file for custom .fp');
    assert.ok(fpInfo.sourceFiles[0].toLowerCase().endsWith('my_inst.c'), 'Source file should be my_inst.c');

    generator.generate(options);

    const ninjaContent = fs.readFileSync(path.join(tempDir, 'build.ninja'), 'utf-8');
    assert.ok(ninjaContent.includes('my_inst.obj: compile_c'), 'build.ninja must have compile_c rule for my_inst.c');

    const linkContent = fs.readFileSync(path.join(tempDir, 'link_options.txt'), 'utf-8');
    assert.ok(linkContent.includes('my_inst.obj'), 'link_options.txt must link my_inst.obj');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('injects custom project includePaths into build.ninja project_includes and CC_options.txt', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_inc_test_'));
    const dummyPrjPath = path.join(tempDir, 'inc_test.prj');
    const customIncDir = path.join(tempDir, 'MyIncludes');
    fs.mkdirSync(customIncDir, { recursive: true });

    const project: any = {
      path: dummyPrjPath,
      name: 'inc_test',
      targetType: 'Executable',
      folders: [],
      files: [],
      includePaths: [customIncDir]
    };

    const projectRef: CviWorkspaceProjectRef = {
      index: 0,
      name: 'inc_test',
      relativePath: 'inc_test.prj',
      absolutePath: dummyPrjPath,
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
      finalTargetPath: path.join(tempDir, 'inc_test.exe')
    });

    const ninjaContent = fs.readFileSync(path.join(tempDir, 'build.ninja'), 'utf-8');
    assert.ok(ninjaContent.includes('project_includes ='), 'build.ninja must define project_includes');
    assert.ok(ninjaContent.includes(customIncDir.replace(/\\/g, '/')), 'build.ninja must include custom include path');
    assert.ok(ninjaContent.includes('$project_includes @"CC_no_dep_options.txt"'), 'compile_c must pass $project_includes');

    const ccContent = fs.readFileSync(path.join(tempDir, 'CC_options.txt'), 'utf-8');
    assert.ok(ccContent.includes(`-I "${customIncDir}"`), 'CC_options.txt must contain -I directive for custom include dir');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('injects user Compiler Defines into build.ninja cvi_defines variable', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_defines_test_'));
    const dummyPrjPath = path.join(tempDir, 'defines_test.prj');

    const project: any = {
      path: dummyPrjPath,
      name: 'defines_test',
      targetType: 'Executable',
      folders: [],
      files: []
    };

    const projectRef: CviWorkspaceProjectRef = {
      index: 0,
      name: 'defines_test',
      relativePath: 'defines_test.prj',
      absolutePath: dummyPrjPath,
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
      finalTargetPath: path.join(tempDir, 'defines_test.exe'),
      compilerDefines: '/DWIN32_LEAN_AND_MEAN /DANTIGRAVITY /DCONTVAL=4 -DMSG="Hello World"'
    });

    const ninjaContent = fs.readFileSync(path.join(tempDir, 'build.ninja'), 'utf-8');
    assert.ok(ninjaContent.includes('-DWIN32_LEAN_AND_MEAN="1"'), 'cvi_defines must contain -DWIN32_LEAN_AND_MEAN="1"');
    assert.ok(ninjaContent.includes('-DANTIGRAVITY="1"'), 'cvi_defines must contain -DANTIGRAVITY="1"');
    assert.ok(ninjaContent.includes('-DCONTVAL="4"'), 'cvi_defines must contain -DCONTVAL="4"');
    assert.ok(ninjaContent.includes('-DMSG="Hello World"'), 'cvi_defines must contain -DMSG="Hello World"');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('handles empty or undefined compilerDefines without emitting extra defines', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_empty_defines_test_'));
    const dummyPrjPath = path.join(tempDir, 'empty_defines.prj');

    const project: any = {
      path: dummyPrjPath,
      name: 'empty_defines',
      targetType: 'Executable',
      folders: [],
      files: []
    };

    const projectRef: CviWorkspaceProjectRef = {
      index: 0,
      name: 'empty_defines',
      relativePath: 'empty_defines.prj',
      absolutePath: dummyPrjPath,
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
      finalTargetPath: path.join(tempDir, 'empty_defines.exe'),
      compilerDefines: ''
    });

    const ninjaContent = fs.readFileSync(path.join(tempDir, 'build.ninja'), 'utf-8');
    assert.ok(ninjaContent.includes('cvi_defines ='), 'build.ninja must have cvi_defines');
    assert.ok(!ninjaContent.includes('-D="1"'), 'cvi_defines must not contain empty symbol flag');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('maps .hh and header files in CC_no_dep_options.txt and includes project subfolders in CC_options.txt', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_hh_test_'));
    const dummyPrjPath = path.join(tempDir, 'test_hh.prj');
    const subDirPath = path.join(tempDir, 'UIconv');
    fs.mkdirSync(subDirPath, { recursive: true });
    const hhFilePath = path.join(subDirPath, 'panel.hh');
    fs.writeFileSync(hhFilePath, '// panel header');

    const project: CviProject = {
      name: 'test_hh',
      path: dummyPrjPath,
      targetType: 'Executable',
      folders: [],
      files: [
        {
          sectionName: 'File 0001',
          id: 1,
          type: 'Other',
          folder: 'UIconv',
          absolutePath: hhFilePath,
          excluded: false,
          compileIntoObjectFile: false,
          exists: true
        }
      ]
    };

    const projectRef: CviWorkspaceProjectRef = {
      index: 0,
      name: 'test_hh',
      relativePath: 'test_hh.prj',
      absolutePath: dummyPrjPath,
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
      finalTargetPath: path.join(tempDir, 'test_hh.exe')
    });

    const ccNoDep = fs.readFileSync(path.join(tempDir, 'CC_no_dep_options.txt'), 'utf-8');
    assert.ok(ccNoDep.includes('-force-include-file "panel.hh";'), 'CC_no_dep_options.txt must map panel.hh even if type is Other');

    const ccOptions = fs.readFileSync(path.join(tempDir, 'CC_options.txt'), 'utf-8');
    assert.ok(ccOptions.includes(subDirPath), 'CC_options.txt must include project subfolder UIconv');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('Release configuration emits optimization flags and omits debugging switches', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_rel_test_'));
    const dummyPrjPath = path.join(tempDir, 'test_rel.prj');
    const project: CviProject = {
      path: dummyPrjPath,
      name: 'test_rel',
      targetType: 'Executable',
      folders: [],
      files: []
    };
    const projectRef: CviWorkspaceProjectRef = {
      index: 0,
      name: 'test_rel',
      relativePath: 'test_rel.prj',
      absolutePath: dummyPrjPath,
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
      buildMode: 'release',
      effectiveConfig: {
        mode: 'release',
        displayLabel: 'Release',
        is64Bit: false,
        isRelease: true
      },
      outputDir: tempDir,
      finalTargetPath: path.join(tempDir, 'test_rel.exe'),
      buildOptions: {
        callingConvention: 'cdecl',
        stackReserve: 1048576,
        stackCommit: 4096,
        imageBaseAddress: '0x00400000',
        optimizationLevel: 'Optimize for speed (level 1)',
        profiling: 'Disabled',
        debuggingLevel: 'None',
        detectUninitializedLocalsRuntime: false,
        compilerDefines: '',
        selectedWarningLevel: 'Common',
        showWarningFlagsInBuildOutput: false,
        enableC99: true,
        enableOpenMP: false,
        compileWithPrecompiledInclude: false,
        precompiledIncludeFile: '',
        disabledWarningIds: [],
        errorWarningIds: [],
        requirePrototypes: true,
        requireReturnValues: true,
        uninitializedLocalsCompile: 'Aggressive',
        enableUnreferencedIdentifiersWarning: true,
        enablePointerMismatchWarning: true,
        enableUnreachableCodeWarning: true,
        enableAssignmentInConditionalWarning: true,
        concurrentCompiles: 4
      }
    });

    const ccOptions = fs.readFileSync(path.join(tempDir, 'CC_options.txt'), 'utf-8');
    assert.ok(ccOptions.includes('-O1'), 'CC_options.txt must contain -O1 for Speed level 1 in Release');
    assert.ok(!ccOptions.includes('-cvi-debugging'), 'CC_options.txt must NOT contain -cvi-debugging in Release');
    assert.ok(!ccOptions.includes('-Wuninitialized-runtime'), 'CC_options.txt must NOT contain -Wuninitialized-runtime in Release');
    assert.ok(!ccOptions.includes('-profiling='), 'CC_options.txt must NOT contain -profiling in Release');

    const linkOptions = fs.readFileSync(path.join(tempDir, 'link_options.txt'), 'utf-8');
    assert.ok(!linkOptions.includes('-debug:2'), 'link_options.txt must NOT contain -debug:2 in Release');
    assert.ok(!linkOptions.includes('-project:'), 'link_options.txt must NOT contain -project: in Release');
    assert.ok(linkOptions.includes('-entry:_CVIWinMainStartupCode@0'), 'link_options.txt must use standard release entry point');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('Debug configuration with Extended debugging and Profiling emits exact compiler and linker switches', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_dbg_test_'));
    const dummyPrjPath = path.join(tempDir, 'test_dbg.prj');
    const project: CviProject = {
      path: dummyPrjPath,
      name: 'test_dbg',
      targetType: 'Executable',
      folders: [],
      files: []
    };
    const projectRef: CviWorkspaceProjectRef = {
      index: 0,
      name: 'test_dbg',
      relativePath: 'test_dbg.prj',
      absolutePath: dummyPrjPath,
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
      finalTargetPath: path.join(tempDir, 'test_dbg.exe'),
      buildOptions: {
        callingConvention: 'cdecl',
        stackReserve: 524288,
        stackCommit: 8192,
        imageBaseAddress: '0x00500000',
        optimizationLevel: 'No optimizations',
        profiling: 'Function Profiling',
        debuggingLevel: 'Extended',
        detectUninitializedLocalsRuntime: true,
        compilerDefines: '',
        selectedWarningLevel: 'Common',
        showWarningFlagsInBuildOutput: false,
        enableC99: true,
        enableOpenMP: true,
        compileWithPrecompiledInclude: false,
        precompiledIncludeFile: '',
        disabledWarningIds: [],
        errorWarningIds: [],
        requirePrototypes: true,
        requireReturnValues: true,
        uninitializedLocalsCompile: 'Aggressive',
        enableUnreferencedIdentifiersWarning: true,
        enablePointerMismatchWarning: true,
        enableUnreachableCodeWarning: true,
        enableAssignmentInConditionalWarning: true,
        concurrentCompiles: 4
      }
    });

    const ccOptions = fs.readFileSync(path.join(tempDir, 'CC_options.txt'), 'utf-8');
    assert.ok(ccOptions.includes('-cvi-debugging=extended'), 'CC_options.txt must contain -cvi-debugging=extended');
    assert.ok(ccOptions.includes('-Wuninitialized-runtime'), 'CC_options.txt must contain -Wuninitialized-runtime');
    assert.ok(ccOptions.includes('-profiling=func'), 'CC_options.txt must contain -profiling=func');
    assert.ok(ccOptions.includes('-cvi-omp'), 'CC_options.txt must contain -cvi-omp');
    assert.ok(ccOptions.includes('-O0'), 'CC_options.txt must contain -O0 in Debug');

    const linkOptions = fs.readFileSync(path.join(tempDir, 'link_options.txt'), 'utf-8');
    assert.ok(linkOptions.includes('-debug:3'), 'link_options.txt must contain -debug:3 for Extended debugging');
    assert.ok(linkOptions.includes(`-project:${dummyPrjPath}`), 'link_options.txt must contain -project: in Debug');
    assert.ok(linkOptions.includes('-entry:_CVIWinMainStartupCodeForDebugging@0'), 'link_options.txt must use ForDebugging entry point');
    assert.ok(linkOptions.includes('-base:0x00500000'), 'link_options.txt must reflect configured imageBaseAddress');
    assert.ok(linkOptions.includes('-stackreserve:524288'), 'link_options.txt must reflect configured stackReserve');
    assert.ok(linkOptions.includes('-stackcommit:8192'), 'link_options.txt must reflect configured stackCommit');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });

  test('generates correct compiler and linker debug flags for None and Standard debugging levels', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-debug-levels-test-'));
    const dummyPrjPath = path.join(tempDir, 'sample.prj');
    fs.writeFileSync(dummyPrjPath, '[Project Header]\nVersion = 2000\n');

    const project: CviProject = {
      path: dummyPrjPath,
      name: 'sample',
      targetType: 'Executable',
      folders: [],
      files: []
    };
    const projectRef: CviWorkspaceProjectRef = {
      index: 0,
      name: 'sample',
      relativePath: 'sample.prj',
      absolutePath: dummyPrjPath,
      exists: true
    };
    const dummyInstallation: CviInstallation = {
      root: 'C:\\Program Files (x86)\\National Instruments\\CVI2020',
      label: 'CVI2020',
      source: 'scan'
    };

    const baseBuildOptions: CviBuildOptions = {
      callingConvention: 'cdecl',
      stackReserve: 1048576,
      stackCommit: 4096,
      imageBaseAddress: '0x00400000',
      optimizationLevel: 'No optimizations',
      profiling: 'Disabled',
      debuggingLevel: 'Standard',
      detectUninitializedLocalsRuntime: false,
      compilerDefines: '',
      selectedWarningLevel: 'None',
      showWarningFlagsInBuildOutput: false,
      enableC99: false,
      enableOpenMP: false,
      compileWithPrecompiledInclude: false,
      precompiledIncludeFile: '',
      disabledWarningIds: [],
      errorWarningIds: [],
      requirePrototypes: false,
      requireReturnValues: false,
      uninitializedLocalsCompile: 'None',
      enableUnreferencedIdentifiersWarning: false,
      enablePointerMismatchWarning: false,
      enableUnreachableCodeWarning: false,
      enableAssignmentInConditionalWarning: false,
      concurrentCompiles: 1
    };

    // 1. None / No run-time checking
    generator.generate({
      project,
      projectRef,
      installation: dummyInstallation,
      buildMode: 'debug',
      effectiveConfig: {
        mode: 'debug',
        displayLabel: 'Debug',
        is64Bit: false,
        isRelease: false
      },
      outputDir: tempDir,
      finalTargetPath: path.join(tempDir, 'sample.exe'),
      buildOptions: {
        ...baseBuildOptions,
        debuggingLevel: 'None'
      }
    });

    const ccNone = fs.readFileSync(path.join(tempDir, 'CC_options.txt'), 'utf-8');
    assert.ok(ccNone.includes('-cvi-debugging=nortc'), 'CC_options.txt must contain -cvi-debugging=nortc for None');
    const linkNone = fs.readFileSync(path.join(tempDir, 'link_options.txt'), 'utf-8');
    assert.ok(linkNone.includes('-debug:1'), 'link_options.txt must contain -debug:1 for None');

    // 2. Standard
    generator.generate({
      project,
      projectRef,
      installation: dummyInstallation,
      buildMode: 'debug',
      effectiveConfig: {
        mode: 'debug',
        displayLabel: 'Debug',
        is64Bit: false,
        isRelease: false
      },
      outputDir: tempDir,
      finalTargetPath: path.join(tempDir, 'sample.exe'),
      buildOptions: {
        ...baseBuildOptions,
        debuggingLevel: 'Standard'
      }
    });

    const ccStd = fs.readFileSync(path.join(tempDir, 'CC_options.txt'), 'utf-8');
    assert.ok(ccStd.includes('-cvi-debugging=standard'), 'CC_options.txt must contain -cvi-debugging=standard for Standard');
    const linkStd = fs.readFileSync(path.join(tempDir, 'link_options.txt'), 'utf-8');
    assert.ok(linkStd.includes('-debug:2'), 'link_options.txt must contain -debug:2 for Standard');

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* ignored */ }
  });
});
