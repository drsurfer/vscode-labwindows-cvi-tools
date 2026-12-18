import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { CviParser, CviBuildOptions } from '../../model/cviParser';
import { CviNinjaGenerator, dedupeCompilerOptions, resolveCviVersionMacro, cleanNumericVersion } from '../../services/cviNinjaGenerator';
import { CviInstallation, CviWorkspaceProjectRef, CviProject } from '../../model/types';
import { CviNativeTargetSettings } from '../../model/cviTargetSettings';

describe('CviNinjaGenerator Unit Tests', () => {
  const parser = new CviParser();
  const generator = new CviNinjaGenerator(parser);
  const testPrjPath = path.resolve(__dirname, '../../../test-fixtures/test_new/test_new_prj.prj');

  test('generates all discrete build files matching specification', () => {
    if (!fs.existsSync(testPrjPath)) {
      return;
    }

    const project = parser.parseProject(testPrjPath);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_test_'));
    const fakeCviRoot = path.join(tempDir, 'CVI2020');
    const msvcDir = path.join(fakeCviRoot, 'bin', 'msvc');
    fs.mkdirSync(msvcDir, { recursive: true });
    for (const libName of ['cvistart.lib', 'cvi.lib']) {
      fs.writeFileSync(path.join(msvcDir, libName), 'lib');
    }

    const projectRef: CviWorkspaceProjectRef = {
      index: 0,
      name: 'test_new_prj',
      relativePath: 'test_new_prj.prj',
      absolutePath: testPrjPath,
      exists: true
    };

    const dummyInstallation: CviInstallation = {
      root: fakeCviRoot,
      label: 'CVI2020',
      compileExe: path.join(fakeCviRoot, 'bin', 'compile.exe'),
      ideExe: path.join(fakeCviRoot, 'bin', 'cvi.exe'),
      clangExe: path.join(fakeCviRoot, 'bin', 'clang', '3.3', 'clang.exe'),
      cvilinkExe: path.join(fakeCviRoot, 'bin', 'cvilink.exe'),
      rcExe: 'C:\\Program Files (x86)\\National Instruments\\Shared\\MSDTRedistributables\\BuildTools\\8.1\\rc.exe',
      sdkHeaderPath: 'C:\\Program Files (x86)\\National Instruments\\Shared\\MSDTRedistributables\\SDKHeaderFiles\\8.1',
      windowsSdkLibPath32: 'C:\\Program Files (x86)\\Windows Kits\\8.1\\Lib\\winv6.3\\um\\x86',
      source: 'scan'
    };

    const outDir = path.join(tempDir, 'build');
    fs.mkdirSync(outDir, { recursive: true });
    const finalTarget = path.join(outDir, 'test_new_prj with spaces.exe');

    try {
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
        outputDir: outDir,
        finalTargetPath: finalTarget,
        embedProjectUirs: false
      });

      assert.ok(fs.existsSync(result.ninjaFile), 'build.ninja must be generated');
      assert.ok(fs.existsSync(path.join(outDir, 'manifest.xml')), 'manifest.xml must be generated');
      assert.ok(fs.existsSync(path.join(outDir, 'resources.in.rc')), 'resources.in.rc must be generated');
      assert.ok(fs.existsSync(path.join(outDir, 'CC_options.txt')), 'CC_options.txt must be generated');
      assert.ok(fs.existsSync(path.join(outDir, 'CC_no_dep_options.txt')), 'CC_no_dep_options.txt must be generated');
      assert.ok(fs.existsSync(path.join(outDir, 'link_options.txt')), 'link_options.txt must be generated');

      const ninjaContent = fs.readFileSync(result.ninjaFile, 'utf-8');
      assert.ok(ninjaContent.includes('rule compile_c'), 'ninja must contain rule compile_c');
      assert.ok(ninjaContent.includes('rule compile_rc'), 'ninja must contain rule compile_rc');
      assert.ok(ninjaContent.includes('rule link'), 'ninja must contain rule link');
      assert.ok(ninjaContent.includes('rule copy_target'), 'ninja must contain rule copy_target');
      assert.ok(ninjaContent.includes('command = cmd.exe /d /c copy /y /b $in $out > nul'), 'copy rule must rely on Ninja to quote paths');
      assert.ok(ninjaContent.includes('test_new_prj$ with$ spaces.exe: copy_target'), 'final copy target must support spaces');
      assert.ok(ninjaContent.includes('deps = gcc'), 'ninja must declare deps = gcc for header tracking');
      assert.ok(ninjaContent.includes('debug_flag = -g'), 'ninja must define debug_flag = -g in debug mode');
      assert.ok(ninjaContent.includes('$debug_flag'), 'compile_c rule must pass $debug_flag to clang');

      const rcContent = fs.readFileSync(path.join(outDir, 'resources.in.rc'), 'utf-8');
      assert.ok(rcContent.includes('VS_VERSION_INFO VERSIONINFO'), 'RC must contain VS_VERSION_INFO');
      assert.ok(rcContent.includes('STRINGTABLE DISCARDABLE'), 'RC must contain STRINGTABLE');

      const linkContent = fs.readFileSync(path.join(outDir, 'link_options.txt'), 'utf-8');
      assert.ok(linkContent.includes('-entry:_CVIWinMainStartupCodeForDebugging@0'), 'link options must define 32-bit debug entry');
      assert.ok(linkContent.includes('cvistart.lib'), 'link options must include cvistart.lib');
      assert.ok(linkContent.includes('cvi.lib'), 'link options must include cvi.lib');
    } finally {
      // Clean up
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch { /* ignored */ }
    }
  });

  test('includes user custom RC file when specified', () => {
    if (!fs.existsSync(testPrjPath)) {
      return;
    }

    const project = parser.parseProject(testPrjPath);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_custom_rc_'));
    const resourceDir = path.join(tempDir, 'resource source');
    fs.mkdirSync(resourceDir);
    const customRcFile = path.join(resourceDir, 'my_custom.rc');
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
      outputDir: path.join(tempDir, 'build'),
      finalTargetPath: path.join(tempDir, 'build', 'out.exe'),
      customRcPath: customRcFile
    });

    const rcContent = fs.readFileSync(path.join(tempDir, 'build', 'resources.in.rc'), 'utf-8');
    const ninjaContent = fs.readFileSync(path.join(tempDir, 'build', 'build.ninja'), 'utf-8');
    assert.ok(rcContent.includes('#include'), 'resources.in.rc must have an #include statement');
    assert.ok(rcContent.includes('my_custom.rc'), 'resources.in.rc must include the custom rc file');
    const escapedResourceDir = resourceDir.replace(/\$/g, '$$').replace(/:/g, '$:').replace(/ /g, '$ ');
    assert.ok(ninjaContent.includes(`rc_working_dir = ${escapedResourceDir}`), 'RC working directory must be the custom RC directory');
    assert.ok(ninjaContent.includes('command = cmd.exe /d /c "pushd "$rc_working_dir" && "$cvi_rc"'), 'RC compiler must run from the custom RC directory through cmd.exe');
    const includeLines = rcContent.split(/\r?\n/).filter((line) => line.trim().startsWith('#include'));
    assert.ok(includeLines.length >= 2, 'Expected winver.h and custom rc #include lines');
    for (const incLine of includeLines) {
      assert.ok(!incLine.includes('\\\\'), `Expected single backslashes in #include directive, got: ${incLine}`);
    }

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

  test('honors manifestEmbed = false (ignores user manifest while keeping CVI 2020+ default DPI manifest) and custom iconFile', () => {
    if (!fs.existsSync(testPrjPath)) {
      return;
    }

    const project = parser.parseProject(testPrjPath);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_manifest_icon_test_'));
    const dummyIco = path.join(tempDir, 'custom.ico');
    const customUserManifest = path.join(tempDir, 'user.manifest');
    fs.writeFileSync(dummyIco, 'ico');
    fs.writeFileSync(customUserManifest, '<assembly/>');

    const projectRef: CviWorkspaceProjectRef = {
      index: 0,
      name: 'test_new_prj',
      relativePath: 'test_new_prj.prj',
      absolutePath: testPrjPath,
      exists: true
    };

    const cvi2020Installation: CviInstallation = {
      root: 'C:\\Program Files (x86)\\National Instruments\\CVI2020',
      label: 'CVI2020',
      source: 'scan'
    };

    generator.generate({
      projectRef,
      project,
      installation: cvi2020Installation,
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
      manifestPath: customUserManifest,
      iconFile: dummyIco
    });

    const rc2020 = fs.readFileSync(path.join(tempDir, 'resources.in.rc'), 'utf-8');
    assert.ok(!rc2020.includes('user.manifest'), 'user custom manifest must NOT be embedded when manifestEmbed is false');
    assert.ok(rc2020.includes('1 24 "') && rc2020.includes('manifest.xml'), 'CVI 2020+ default DPI manifest must still be embedded');
    assert.ok(rc2020.includes('custom.ico'), 'custom icon must be referenced in RC');

    // On CVI < 2020 (e.g. CVI2019) in Shared mode with manifestEmbed = false, no default manifest is embedded
    const tempDir2019 = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_manifest_2019_'));
    const cvi2019Installation: CviInstallation = {
      root: 'C:\\Program Files (x86)\\National Instruments\\CVI2019',
      label: 'CVI2019',
      source: 'scan'
    };
    generator.generate({
      projectRef,
      project: { ...project, formatVersion: 1900 },
      installation: cvi2019Installation,
      buildMode: 'debug',
      effectiveConfig: { mode: 'debug', displayLabel: 'Debug', is64Bit: false, isRelease: false },
      outputDir: tempDir2019,
      finalTargetPath: path.join(tempDir2019, 'out.exe'),
      manifestEmbed: false,
      manifestPath: customUserManifest
    });
    const rc2019 = fs.readFileSync(path.join(tempDir2019, 'resources.in.rc'), 'utf-8');
    assert.ok(!rc2019.includes('24 "'), 'CVI 2019 Shared build with manifestEmbed = false must omit manifest resource');
    assert.strictEqual(fs.existsSync(path.join(tempDir2019, 'manifest.xml')), false);

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
      fs.rmSync(tempDir2019, { recursive: true, force: true });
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
          type: 'Unknown',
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

  describe('Predefined Macros Resolution & Ninja Parity Tests', () => {
    test('resolveCviVersionMacro resolves year-based and major.minor versions', () => {
      assert.strictEqual(resolveCviVersionMacro({ root: 'C:\\CVI2026', label: 'CVI2026', source: 'scan' }), '2600');
      assert.strictEqual(resolveCviVersionMacro(undefined, 2600), '2600');
      assert.strictEqual(resolveCviVersionMacro({ root: 'C:\\CVI2020', label: 'CVI2020', source: 'scan' }), '2000');
      assert.strictEqual(resolveCviVersionMacro({ root: 'C:\\CVI2019', label: 'CVI2019', source: 'scan' }), '1900');
      assert.strictEqual(resolveCviVersionMacro({ root: 'C:\\CVI2017', label: 'CVI2017', source: 'scan' }), '1700');
      assert.strictEqual(resolveCviVersionMacro({ root: 'C:\\CVI2015', label: 'CVI2015', source: 'scan' }), '1501');
      assert.strictEqual(resolveCviVersionMacro({ root: 'C:\\CVI2013', label: 'CVI2013', source: 'scan' }), '1300');
      assert.strictEqual(resolveCviVersionMacro({ root: 'C:\\CVI91', version: '9.1', label: 'CVI91', source: 'scan' }), '910');
      assert.strictEqual(resolveCviVersionMacro({ root: 'C:\\CVI301', version: '3.0.1', label: 'CVI301', source: 'scan' }), '301');
      assert.strictEqual(resolveCviVersionMacro(undefined), '2000');
    });

    test('cleanNumericVersion extracts 4-part numeric version string', () => {
      assert.strictEqual(cleanNumericVersion('1.0.0.0+'), '1.0.0.0');
      assert.strictEqual(cleanNumericVersion('2.3.4'), '2.3.4.0');
      assert.strictEqual(cleanNumericVersion('3.0'), '3.0.0.0');
      assert.strictEqual(cleanNumericVersion(undefined), '1.0.0.0');
      assert.strictEqual(cleanNumericVersion('invalid'), '1.0.0.0');
    });

    test('emits exact predefined macros for 32-bit Debug Executable with Console App and FDS', () => {
      const dummyInstallation: CviInstallation = {
        root: 'C:\\Program Files (x86)\\National Instruments\\CVI2020',
        label: 'CVI2020',
        source: 'scan'
      };
      const project: CviProject = {
        name: 'test_macros_32',
        path: 'd:\\test\\test_macros_32.prj',
        targetType: 'Executable',
        folders: [],
        files: []
      };
      const projectRef: CviWorkspaceProjectRef = {
        index: 0,
        name: 'test_macros_32',
        relativePath: 'test_macros_32.prj',
        absolutePath: 'd:\\test\\test_macros_32.prj',
        exists: true
      };
      const targetSettings: CviNativeTargetSettings = {
        targetType: 'Executable',
        outputPath: 'd:\\test\\test.exe',
        applicationTitle: 'Test App',
        iconFile: '',
        runtimeSupport: 'Full Runtime Support',
        runtimeBinding: 'Shared',
        generateSourceDocumentation: 'None',
        manifestEmbed: true,
        manifestPath: '',
        embedProjectUirs: false,
        generateMapFile: false,
        createConsoleApplication: true,
        embedTimestamp: false,
        usingLoadExternalModule: false,
        forcedModules: [],
        useDefaultImportLibBaseName: true,
        importLibBaseName: '',
        whereToCopyDll: 'Do not copy',
        customDirectoryToCopyDll: '',
        useIviSubdirectoriesForImportLibraries: false,
        useVxiPnpSubdirectoriesForImportLibraries: false,
        dllExports: 'Symbols marked as export',
        exportFiles: [],
        addTypeLibToDll: false,
        includeTypeLibHelpLinks: false,
        tlbHelpStyle: 'None',
        typeLibFpFile: '',
        addNiTypeInfoToDll: false,
        useSingleHeaderForNiTypeInfo: false,
        singleHeaderNiTypeInfoFile: '',
        versionInfo: {
          numericFileVersion: '1.2.3.4',
          numericProductVersion: '1.2.3.4',
          comments: '',
          companyName: '',
          fileDescription: '',
          fileVersion: '1.2.3.4+',
          internalName: '',
          legalCopyright: '',
          legalTrademarks: '',
          originalFilename: '',
          privateBuild: '',
          productName: '',
          productVersion: '1.2.3.4+',
          specialBuild: ''
        },
        signing: {
          enabled: false,
          store: '',
          certificate: '',
          timestampUrl: '',
          descriptionUrl: '',
          signDebugBuild: false
        }
      };

      const macros = generator.generatePredefinedMacros({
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
        outputDir: 'd:\\test',
        finalTargetPath: 'd:\\test\\test.exe',
        hasFdsLicense: true,
        targetSettings
      });

      // Essential symbols for 32-bit Debug Executable with FDS & Console
      assert.ok(macros.includes('-D_CVI_="2000"'), 'Must define _CVI_="2000"');
      assert.ok(macros.includes('-D_NI_i386_="1"'), 'Must define _NI_i386_="1"');
      assert.ok(macros.includes('-D_NI_mswin_="1"'), 'Must define _NI_mswin_="1"');
      assert.ok(macros.includes('-D_NI_mswin32_="1"'), 'Must define _NI_mswin32_="1"');
      assert.ok(macros.includes('-D_CVI_DEBUG_="1"'), 'Must define _CVI_DEBUG_="1"');
      assert.ok(macros.includes('-D_CVI_EXE_="1"'), 'Must define _CVI_EXE_="1"');
      assert.ok(macros.includes('-D_CONSOLE="1"'), 'Must define _CONSOLE="1" for console app');
      assert.ok(macros.includes('-D_LINK_CVIRTE_="1"'), 'Must define _LINK_CVIRTE_="1"');
      assert.ok(macros.includes('-D_CVI_FDS_="1"'), 'Must define _CVI_FDS_="1" for FDS license');
      assert.ok(macros.includes('-D_M_IX86="400"'), 'Must define _M_IX86="400"');
      assert.ok(macros.includes('-D_TARGET_FILE_VERSION_="\\"1.2.3.4\\""'), 'Must strip increment symbol');
      assert.ok(macros.includes('-D_TARGET_PRODUCT_VERSION_="\\"1.2.3.4\\""'), 'Must strip increment symbol');
      assert.ok(macros.includes('-D_CVI_CONFIGURATION_NAME_="\\"Debug\\""'), 'Must define standard CVI config name');
      assert.ok(macros.includes('-D_CVI_RTE_SHARED_="1"'), 'Must define _CVI_RTE_SHARED_="1"');

      // Negative assertions
      assert.ok(!macros.includes('-DNDEBUG="1"'), 'Must not define NDEBUG in Debug mode');
      assert.ok(!macros.includes('-D_NI_x64_="1"'), 'Must not define 64-bit macro in 32-bit build');
      assert.ok(!macros.includes('-D_WIN64="1"'), 'Must not define _WIN64 in 32-bit build');
      assert.ok(!macros.includes('-D_CVI_DLL_="1"'), 'Must not define _CVI_DLL_ for Executable');
      assert.ok(!macros.includes('-D_CVI_LIB_="1"'), 'Must not define _CVI_LIB_ for Executable');
    });

    test('emits exact predefined macros for 64-bit Release DLL with Base license and SxS DLL binding', () => {
      const dummyInstallation: CviInstallation = {
        root: 'C:\\Program Files (x86)\\National Instruments\\CVI2019',
        label: 'CVI2019',
        source: 'scan'
      };
      const project: CviProject = {
        name: 'test_dll_64',
        path: 'd:\\test\\test_dll_64.prj',
        targetType: 'Dynamic Link Library',
        folders: [],
        files: []
      };
      const projectRef: CviWorkspaceProjectRef = {
        index: 0,
        name: 'test_dll_64',
        relativePath: 'test_dll_64.prj',
        absolutePath: 'd:\\test\\test_dll_64.prj',
        exists: true
      };
      const targetSettings: any = {
        targetType: 'Dynamic Link Library',
        runtimeSupport: 'Full Runtime Support',
        runtimeBinding: 'Side-by-side',
        createConsoleApplication: false
      };

      const macros = generator.generatePredefinedMacros({
        project,
        projectRef,
        installation: dummyInstallation,
        buildMode: 'release64',
        effectiveConfig: {
          mode: 'release64',
          displayLabel: 'Release64',
          is64Bit: true,
          isRelease: true
        },
        outputDir: 'd:\\test',
        finalTargetPath: 'd:\\test\\test.dll',
        hasFdsLicense: false,
        targetSettings
      });

      assert.ok(macros.includes('-D_CVI_="1900"'), 'Must define _CVI_="1900" for CVI 2019');
      assert.ok(macros.includes('-D_NI_x64_="1"'), 'Must define _NI_x64_="1"');
      assert.ok(macros.includes('-D_NI_mswin64_="1"'), 'Must define _NI_mswin64_="1"');
      assert.ok(macros.includes('-D_WIN64="1"'), 'Must define _WIN64="1"');
      assert.ok(macros.includes('-DWIN64="1"'), 'Must define WIN64="1"');
      assert.ok(macros.includes('-D__WIN64__="1"'), 'Must define __WIN64__="1"');
      assert.ok(macros.includes('-D_M_X64="1"'), 'Must define _M_X64="1"');
      assert.ok(macros.includes('-D_M_AMD64="1"'), 'Must define _M_AMD64="1"');
      assert.ok(macros.includes('-DNDEBUG="1"'), 'Must define NDEBUG="1" in Release mode');
      assert.ok(macros.includes('-D_CVI_DLL_="1"'), 'Must define _CVI_DLL_="1"');
      assert.ok(macros.includes('-D_CVI_BASE_="1"'), 'Must define _CVI_BASE_="1" when FDS is false');
      assert.ok(macros.includes('-D_CVI_RTE_SXS_FOR_DLL_ONLY_="1"'), 'Must define _CVI_RTE_SXS_FOR_DLL_ONLY_="1" for SxS DLL');
      assert.ok(macros.includes('-D_CVI_CONFIGURATION_NAME_="\\"Release64\\""'), 'Must define Release64 config name');

      // Negative assertions
      assert.ok(!macros.includes('-D_CVI_DEBUG_="1"'), 'Must not define _CVI_DEBUG_ in Release');
      assert.ok(!macros.includes('-D_NI_i386_="1"'), 'Must not define 32-bit macro in 64-bit build');
      assert.ok(!macros.includes('-D_M_IX86="400"'), 'Must not define _M_IX86 in 64-bit build');
      assert.ok(!macros.includes('-D_CVI_EXE_="1"'), 'Must not define _CVI_EXE_ for DLL');
      assert.ok(!macros.includes('-D_CONSOLE="1"'), 'Must not define _CONSOLE for DLL');
    });

    test('emits exact predefined macros for Static Library with Instrument Driver support & Profiling', () => {
      const dummyInstallation: CviInstallation = {
        root: 'C:\\Program Files (x86)\\National Instruments\\CVI2017',
        label: 'CVI2017',
        source: 'scan'
      };
      const project: CviProject = {
        name: 'test_lib',
        path: 'd:\\test\\test_lib.prj',
        targetType: 'Static Library',
        folders: [],
        files: []
      };
      const projectRef: CviWorkspaceProjectRef = {
        index: 0,
        name: 'test_lib',
        relativePath: 'test_lib.prj',
        absolutePath: 'd:\\test\\test_lib.prj',
        exists: true
      };
      const targetSettings: any = {
        targetType: 'Static Library',
        runtimeSupport: 'Instrument Driver Support Only'
      };

      const macros = generator.generatePredefinedMacros({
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
        outputDir: 'd:\\test',
        finalTargetPath: 'd:\\test\\test.lib',
        targetSettings,
        buildOptions: {
          profiling: 'User functions',
          enableC99: true
        } as any
      });

      assert.ok(macros.includes('-D_CVI_="1700"'), 'Must define _CVI_="1700" for CVI 2017');
      assert.ok(macros.includes('-D_CVI_LIB_="1"'), 'Must define _CVI_LIB_="1" for Static Library');
      assert.ok(macros.includes('-D_LINK_INSTRSUP_="1"'), 'Must define _LINK_INSTRSUP_="1" for instrument driver support');
      assert.ok(macros.includes('-D_CVI_PROFILE_LEVEL_="1"'), 'Must define _CVI_PROFILE_LEVEL_="1" for User functions');
      assert.ok(!macros.includes('-D_CVI_EXE_="1"'), 'Must not define _CVI_EXE_ for Static Library');
      assert.ok(!macros.includes('-D_CVI_DLL_="1"'), 'Must not define _CVI_DLL_ for Static Library');
      assert.ok(!macros.includes('-D_LINK_CVIRTE_="1"'), 'Must not define _LINK_CVIRTE_ for instrument driver support');
    });

    test('honors Custom configuration name, disabled C99 and UTF-8 encoding', () => {
      const dummyInstallation: CviInstallation = {
        root: 'C:\\Program Files (x86)\\National Instruments\\CVI2020',
        label: 'CVI2020',
        source: 'scan'
      };
      const project: CviProject = {
        name: 'test_custom',
        path: 'd:\\test\\test_custom.prj',
        targetType: 'Executable',
        folders: [],
        files: []
      };
      const projectRef: CviWorkspaceProjectRef = {
        index: 0,
        name: 'test_custom',
        relativePath: 'test_custom.prj',
        absolutePath: 'd:\\test\\test_custom.prj',
        exists: true
      };

      const macros = generator.generatePredefinedMacros({
        project,
        projectRef,
        installation: dummyInstallation,
        buildMode: 'debug',
        effectiveConfig: {
          mode: 'debug',
          customName: 'CustomTargetOpt',
          displayLabel: 'CustomTargetOpt (Debug x86)',
          is64Bit: false,
          isRelease: false
        },
        outputDir: 'd:\\test',
        finalTargetPath: 'd:\\test\\test.exe',
        isUtf8: true,
        buildOptions: {
          enableC99: false,
          profiling: 'User functions and other calls'
        } as any
      });

      assert.ok(macros.includes('-D_CVI_CONFIGURATION_NAME_="\\"CustomTargetOpt\\""'), 'Must emit clean custom configuration name');
      assert.ok(macros.includes('-D_CVI_C99_EXTENSIONS_="0"'), 'Must emit _CVI_C99_EXTENSIONS_="0" when disabled');
      assert.ok(macros.includes('-D_CVI_PROFILE_LEVEL_="2"'), 'Must emit _CVI_PROFILE_LEVEL_="2" for level 2 profiling');
      assert.ok(macros.includes('-DCVI_UTF8="1"'), 'Must emit -DCVI_UTF8="1" when isUtf8 is true');
    });
  });

  describe('CVI 2017 Multi-Version Support & Flag Deduplication Tests', () => {
    const test2017PrjPath = path.resolve(__dirname, '../../../test-fixtures/exe_2017/Test.prj');
    const test2017CwsPath = path.resolve(__dirname, '../../../test-fixtures/exe_2017/test.cws');

    test('dedupeCompilerOptions removes duplicate switches and duplicate -I paths while preserving order', () => {
      const input = [
        '-fsigned-char',
        '-cvi-no-builtin-functions',
        '-I "C:\\Work\\Include"',
        '-fsigned-char',
        '-i "c:/work/include"',
        '-cvi-no-builtin-functions',
        '-Wuninitialized'
      ];
      assert.deepStrictEqual(dedupeCompilerOptions(input), [
        '-fsigned-char',
        '-cvi-no-builtin-functions',
        '-I "C:\\Work\\Include"',
        '-Wuninitialized'
      ]);
    });

    test('generates CVI 2017 Ninja, CC_options.txt, link_options.txt and 32/64-bit macros without 2020-only flags', () => {
      if (!fs.existsSync(test2017PrjPath) || !fs.existsSync(test2017CwsPath)) {
        return;
      }

      const project = parser.parseProject(test2017PrjPath);
      const workspace = parser.parseWorkspace(test2017CwsPath);
      assert.strictEqual(project.formatVersion, 1700);
      assert.strictEqual(workspace.formatVersion, 1700);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi2017_ninja_test_'));
      const buildOptions = parser.getNativeBuildOptions(test2017PrjPath, test2017CwsPath, 'debug');
      const targetSettings = parser.getNativeTargetSettings(test2017PrjPath, 'debug');

      const dummyInstallation: CviInstallation = {
        root: 'C:\\Program Files (x86)\\National Instruments\\CVI2017',
        label: 'CVI2017',
        version: '17.0',
        clangExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2017\\bin\\clang\\3.3\\clang.exe',
        clangCcExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2017\\bin\\clang\\3.3\\clang.exe',
        rcExe: 'rc.exe',
        cvilinkExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2017\\bin\\cvilink.exe',
        source: 'scan'
      };

      const projectRef: CviWorkspaceProjectRef = {
        index: 1,
        name: 'Test',
        relativePath: 'Test.prj',
        absolutePath: test2017PrjPath,
        exists: true
      };

      try {
        // 32-bit Debug generation
        const out32 = path.join(tempDir, 'Debug');
        const { ninjaFile } = generator.generate({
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
          outputDir: out32,
          finalTargetPath: path.join(tempDir, 'Test.exe'),
          buildOptions,
          targetSettings,
          isUtf8: true // Must still be ignored in CVI 2017 (CVI_UTF8 unsupported in 2017)
        });

        const ninjaContent = fs.readFileSync(ninjaFile, 'utf8');
        const ccOptions = fs.readFileSync(path.join(out32, 'CC_options.txt'), 'utf8');
        const linkOptions = fs.readFileSync(path.join(out32, 'link_options.txt'), 'utf8');

        assert.ok(ninjaContent.includes('# Profile: LabWindows/CVI 2017'));
        assert.ok(!ninjaContent.includes('-cvi-file-encoding=ansi'), 'CVI 2017 must not emit -cvi-file-encoding=ansi');
        assert.ok(!ninjaContent.includes('-fcvi-decorate-path-names'), 'CVI 2017 must not emit -fcvi-decorate-path-names');
        assert.ok(ninjaContent.includes('-D_CVI_="1700"'), 'CVI 2017 must define _CVI_="1700"');
        assert.ok(!ninjaContent.includes('-DCVI_UTF8="1"'), 'CVI 2017 must not define CVI_UTF8');

        assert.ok(!ccOptions.includes('-fascii-in-identifiers'), 'CVI 2017 CC_options.txt must omit -fascii-in-identifiers');
        assert.ok(!ccOptions.includes('-cvi-no-builtin-functions'), 'CVI 2017 CC_options.txt must omit -cvi-no-builtin-functions');
        const ccTokens = ccOptions.trim().split(/\s+/);
        const flagCounts = new Map<string, number>();
        for (const tok of ccTokens) {
          if (tok.startsWith('-') && tok !== '-I') {
            flagCounts.set(tok, (flagCounts.get(tok) ?? 0) + 1);
          }
        }
        for (const [flag, count] of flagCounts.entries()) {
          assert.strictEqual(count, 1, `Duplicate compiler flag in CC_options.txt: ${flag}`);
        }

        assert.ok(linkOptions.includes('-debug:3'), 'Extended debug level from test.cws must emit -debug:3');
        assert.ok(linkOptions.includes('-loadextmod'), 'Using LoadExternalModule = True in Test.prj must emit -loadextmod');
        assert.ok(!linkOptions.includes('-project:'), 'CVI 2017 link_options.txt must omit -project:');

        // 64-bit Debug generation: verify exact Debug64/CallCC.bat predefined macros parity
        const macros64 = generator.generatePredefinedMacros({
          project,
          projectRef,
          installation: dummyInstallation,
          buildMode: 'debug64',
          effectiveConfig: {
            mode: 'debug64',
            displayLabel: 'Debug64',
            is64Bit: true,
            isRelease: false
          },
          outputDir: path.join(tempDir, 'Debug64'),
          finalTargetPath: path.join(tempDir, 'Test_64.exe'),
          buildOptions,
          targetSettings,
          isUtf8: true
        });
        for (const expected of [
          '-D_CVI_="1700"',
          '-D_NI_x64_="1"',
          '-D_NI_mswin_="1"',
          '-D_NI_mswin64_="1"',
          '-D_WIN32="1"',
          '-DWIN32="1"',
          '-D__WIN32__="1"',
          '-D_WIN64="1"',
          '-DWIN64="1"',
          '-D__WIN64__="1"',
          '-D_M_X64="1"',
          '-D_M_AMD64="1"',
          '-D_CVI_DEBUG_="1"'
        ]) {
          assert.ok(macros64.includes(expected), `Missing CVI 2017 64-bit macro ${expected}`);
        }
        assert.ok(!macros64.includes('-DCVI_UTF8="1"'), 'CVI 2017 64-bit must not emit CVI_UTF8');

        // CVI 2017 Real-time only runtime support macro
        const rtMacros = generator.generatePredefinedMacros({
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
          outputDir: out32,
          finalTargetPath: path.join(tempDir, 'Test.exe'),
          targetSettings: { ...targetSettings, runtimeSupport: 'Real-time only' },
          buildOptions
        });
        assert.ok(rtMacros.includes('-D_LINK_CVI_LVRT_="1"'), 'Real-time only must emit _LINK_CVI_LVRT_="1"');
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    test('generates CVI 2019 Ninja, CC_options.txt (-cvi-no-builtin-functions), link_options.txt (-project:) and 32/64-bit macros', () => {
      const test2019PrjPath = path.resolve(__dirname, '../../../test-fixtures/exe_2019/test_2019.prj');
      const test2019CwsPath = path.resolve(__dirname, '../../../test-fixtures/exe_2019/test_2019.cws');
      if (!fs.existsSync(test2019PrjPath) || !fs.existsSync(test2019CwsPath)) {
        return;
      }

      const project = parser.parseProject(test2019PrjPath);
      const workspace = parser.parseWorkspace(test2019CwsPath);
      assert.strictEqual(project.formatVersion, 1900);
      assert.strictEqual(workspace.formatVersion, 1900);

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi2019_ninja_test_'));
      const buildOptions = parser.getNativeBuildOptions(test2019PrjPath, test2019CwsPath, 'debug');
      const targetSettings = parser.getNativeTargetSettings(test2019PrjPath, 'debug');

      const dummyInstallation: CviInstallation = {
        root: 'C:\\Program Files (x86)\\National Instruments\\CVI2019',
        label: 'CVI2019',
        version: '19.0',
        clangExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2019\\bin\\clang\\3.3\\clang.exe',
        clangCcExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2019\\bin\\clang\\3.3\\clang.exe',
        rcExe: 'rc.exe',
        cvilinkExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2019\\bin\\cvilink.exe',
        source: 'scan'
      };

      const projectRef: CviWorkspaceProjectRef = {
        index: 1,
        name: 'test_2019',
        relativePath: 'test_2019.prj',
        absolutePath: test2019PrjPath,
        exists: true
      };

      try {
        const out32 = path.join(tempDir, 'Debug');
        const { ninjaFile } = generator.generate({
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
          outputDir: out32,
          finalTargetPath: path.join(tempDir, 'test_2019.exe'),
          buildOptions,
          targetSettings,
          isUtf8: true // unsupported pre-2020 -> omitted
        });

        const ninjaContent = fs.readFileSync(ninjaFile, 'utf8');
        const ccOptions = fs.readFileSync(path.join(out32, 'CC_options.txt'), 'utf8');
        const linkOptions = fs.readFileSync(path.join(out32, 'link_options.txt'), 'utf8');

        assert.ok(ninjaContent.includes('# Profile: LabWindows/CVI 2019'));
        assert.ok(!ninjaContent.includes('-cvi-file-encoding=ansi'), 'CVI 2019 must omit -cvi-file-encoding=ansi');
        assert.ok(!ninjaContent.includes('-fcvi-decorate-path-names'), 'CVI 2019 must omit -fcvi-decorate-path-names');
        assert.ok(ninjaContent.includes('-D_CVI_="1900"'), 'CVI 2019 must define _CVI_="1900"');
        assert.ok(!ninjaContent.includes('-DCVI_UTF8="1"'), 'CVI 2019 must not define CVI_UTF8');

        assert.ok(!ccOptions.includes('-fascii-in-identifiers'), 'CVI 2019 CC_options.txt must omit -fascii-in-identifiers');
        assert.ok(ccOptions.includes('-cvi-no-builtin-functions'), 'CVI 2019 CC_options.txt must include -cvi-no-builtin-functions');

        assert.ok(linkOptions.includes('-loadextmod'), 'Using LoadExternalModule = True in test_2019.prj must emit -loadextmod');
        assert.ok(linkOptions.includes(`-project:${test2019PrjPath}`), 'CVI 2019 Debug link_options.txt must include -project:');

        const macros64 = generator.generatePredefinedMacros({
          project,
          projectRef,
          installation: dummyInstallation,
          buildMode: 'debug64',
          effectiveConfig: {
            mode: 'debug64',
            displayLabel: 'Debug64',
            is64Bit: true,
            isRelease: false
          },
          outputDir: path.join(tempDir, 'Debug64'),
          finalTargetPath: path.join(tempDir, 'test_2019_64.exe'),
          buildOptions,
          targetSettings,
          isUtf8: true
        });
        assert.ok(macros64.includes('-D_CVI_="1900"'));
        assert.ok(macros64.includes('-D_NI_x64_="1"'));
        assert.ok(macros64.includes('-D_M_AMD64="1"'));
        assert.ok(!macros64.includes('-DCVI_UTF8="1"'));
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    test('preserves mtimes across unchanged generate() calls and adds implicit lib/rc/option deps', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_mtime_test_'));
      try {
        const prjDir = tempDir;
        const cPath = path.join(prjDir, 'main.c');
        const libPath = path.join(prjDir, 'upstream.lib');
        const customRc = path.join(prjDir, 'app.rc');
        const prjPath = path.join(prjDir, 'app.prj');
        fs.writeFileSync(cPath, 'int main(void) { return 0; }\n');
        fs.writeFileSync(libPath, '!<arch>\n');
        fs.writeFileSync(customRc, '// custom rc\n');

        const project: CviProject = {
          name: 'app',
          path: prjPath,
          targetType: 'Executable',
          folders: [],
          files: [
            {
              sectionName: 'File 0001',
              id: 1,
              type: 'CSource',
              folder: '',
              absolutePath: cPath,
              excluded: false,
              compileIntoObjectFile: true,
              exists: true
            },
            {
              sectionName: 'File 0002',
              id: 2,
              type: 'Library',
              folder: '',
              absolutePath: libPath,
              excluded: false,
              compileIntoObjectFile: false,
              exists: true
            }
          ]
        };

        const genOpts = {
          projectRef: {
            index: 0,
            name: 'app',
            relativePath: 'app.prj',
            absolutePath: prjPath,
            exists: true
          },
          project,
          installation: {
            root: 'C:\\Program Files (x86)\\National Instruments\\CVI2020',
            label: 'CVI2020',
            source: 'scan' as const
          },
          buildMode: 'debug64' as const,
          effectiveConfig: {
            mode: 'debug64' as const,
            displayLabel: 'Debug x64',
            is64Bit: true,
            isRelease: false
          },
          outputDir: path.join(tempDir, '.build', 'debug64'),
          finalTargetPath: path.join(tempDir, 'app.exe'),
          compilerDefines: 'FOO=1'
        };

        generator.generate(genOpts);

        const outDir = genOpts.outputDir;
        const trackedFiles = [
          'manifest.xml',
          'resources.in.rc',
          'CC_options.txt',
          'CC_no_dep_options.txt',
          'link_options.txt',
          'build.ninja'
        ].map((f) => path.join(outDir, f));

        const initialMtimes = new Map<string, number>(
          trackedFiles.map((f) => [f, fs.statSync(f).mtimeMs])
        );

        // Settle filesystem timestamp granularity then regenerate unchanged
        await new Promise((r) => setTimeout(r, 30));
        generator.generate(genOpts);

        for (const f of trackedFiles) {
          assert.strictEqual(
            fs.statSync(f).mtimeMs,
            initialMtimes.get(f),
            `${path.basename(f)} mtime must not change when inputs are unchanged`
          );
        }

        const ninjaText = fs.readFileSync(path.join(outDir, 'build.ninja'), 'utf-8');
        assert.ok(ninjaText.includes('upstream.lib'), 'link rule must implicitly track existing .lib inputs');
        assert.ok(ninjaText.includes('app.rc'), 'compile_rc must implicitly track project .rc includes');
        assert.ok(ninjaText.includes('CC_options.txt'), 'compile_c must implicitly track CC_options.txt');
        assert.ok(ninjaText.includes('link_options.txt'), 'link must implicitly track link_options.txt');

        // Changing defines updates only build.ninja (and preserves resources.in.rc / manifest.xml mtimes)
        await new Promise((r) => setTimeout(r, 30));
        generator.generate({ ...genOpts, compilerDefines: 'FOO=2' });
        assert.strictEqual(
          fs.statSync(path.join(outDir, 'resources.in.rc')).mtimeMs,
          initialMtimes.get(path.join(outDir, 'resources.in.rc')),
          'resources.in.rc mtime must stay unchanged when only defines change'
        );
        assert.ok(
          fs.statSync(path.join(outDir, 'build.ninja')).mtimeMs > (initialMtimes.get(path.join(outDir, 'build.ninja')) ?? 0),
          'build.ninja mtime must update when compilerDefines change'
        );
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    test('generates CVI 2015 SP1 Ninja, CC_options.txt (without -fno-complex), link_options.txt, all 4 configs macros, and clang probe', (t) => {
      const test2015PrjPath = path.resolve(__dirname, '../../../test-fixtures/exe_2015/Test2015SP1.prj');
      const test2015CwsPath = path.resolve(__dirname, '../../../test-fixtures/exe_2015/Test2015SP1.cws');
      if (!fs.existsSync(test2015PrjPath) || !fs.existsSync(test2015CwsPath)) {
        t.skip('Optional local test-fixtures/exe_2015 Test2015SP1 fixture not present; skipping.');
        return;
      }

      const project = parser.parseProject(test2015PrjPath);
      const workspace = parser.parseWorkspace(test2015CwsPath);
      assert.strictEqual(project.formatVersion, 1501);
      assert.strictEqual(workspace.formatVersion, 1501);

      const dummyInstallation: CviInstallation = {
        root: 'C:\\Program Files (x86)\\National Instruments\\CVI2015',
        label: 'CVI2015',
        version: '2015',
        clangExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2015\\bin\\clang\\3.3\\clang.exe',
        clangCcExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2015\\bin\\clang\\3.3\\clang.exe',
        rcExe: 'rc.exe',
        cvilinkExe: 'C:\\Program Files (x86)\\National Instruments\\CVI2015\\bin\\cvilink.exe',
        source: 'scan'
      };
      const projectRef: CviWorkspaceProjectRef = {
        index: 1,
        name: 'Test2015SP1',
        relativePath: 'Test2015SP1.prj',
        absolutePath: test2015PrjPath,
        exists: true
      };

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi2015sp1_ninja_test_'));
      try {
        const modes = [
          { mode: 'debug' as const, label: 'Debug', is64Bit: false, isRelease: false },
          { mode: 'release' as const, label: 'Release', is64Bit: false, isRelease: true },
          { mode: 'debug64' as const, label: 'Debug64', is64Bit: true, isRelease: false },
          { mode: 'release64' as const, label: 'Release64', is64Bit: true, isRelease: true }
        ];

        for (const cfg of modes) {
          const outDir = path.join(tempDir, cfg.label);
          const buildOptions = parser.getNativeBuildOptions(test2015PrjPath, test2015CwsPath, cfg.mode);
          const targetSettings = parser.getNativeTargetSettings(test2015PrjPath, cfg.mode);
          const { ninjaFile } = generator.generate({
            projectRef,
            project,
            installation: dummyInstallation,
            buildMode: cfg.mode,
            effectiveConfig: {
              mode: cfg.mode,
              displayLabel: cfg.label,
              is64Bit: cfg.is64Bit,
              isRelease: cfg.isRelease
            },
            outputDir: outDir,
            finalTargetPath: path.join(outDir, 'Test2015SP1.exe'),
            buildOptions,
            targetSettings,
            isUtf8: true // Must still be ignored on CVI 2015 SP1
          });

          const ninjaContent = fs.readFileSync(ninjaFile, 'utf8');
          const ccOptions = fs.readFileSync(path.join(outDir, 'CC_options.txt'), 'utf8');
          const linkOptions = fs.readFileSync(path.join(outDir, 'link_options.txt'), 'utf8');

          assert.ok(ninjaContent.includes('# Profile: LabWindows/CVI 2015 SP1'), `${cfg.label}: unexpected profile`);
          assert.ok(ninjaContent.includes('-D_CVI_="1501"'), `${cfg.label}: missing _CVI_="1501"`);
          assert.ok(ninjaContent.includes('-D_OPENMP="200505"'), `${cfg.label}: CVI 2015 SP1 must emit _OPENMP="200505"`);
          assert.ok(!ninjaContent.includes('-cvi-file-encoding=ansi'), `${cfg.label}: must omit -cvi-file-encoding=ansi`);
          assert.ok(!ninjaContent.includes('-fcvi-decorate-path-names'), `${cfg.label}: must omit -fcvi-decorate-path-names`);
          assert.ok(!ninjaContent.includes('-DCVI_UTF8="1"'), `${cfg.label}: must omit CVI_UTF8`);

          assert.ok(!ccOptions.includes('-fno-complex'), `${cfg.label}: CVI 2015 SP1 CC_options.txt must omit -fno-complex`);
          assert.ok(!ccOptions.includes('-fascii-in-identifiers'), `${cfg.label}: must omit -fascii-in-identifiers`);
          assert.ok(!ccOptions.includes('-cvi-no-builtin-functions'), `${cfg.label}: must omit -cvi-no-builtin-functions`);
          if (cfg.isRelease) {
            assert.ok(ccOptions.includes('-O2'), `${cfg.label}: Release must include -O2`);
            assert.ok(ninjaContent.includes('-DNDEBUG="1"'), `${cfg.label}: Release must define NDEBUG="1"`);
          } else {
            assert.ok(ccOptions.includes('-cvi-debugging=standard'), `${cfg.label}: Debug must include -cvi-debugging=standard`);
            assert.ok(ninjaContent.includes('-D_CVI_DEBUG_="1"'), `${cfg.label}: Debug must define _CVI_DEBUG_="1"`);
          }

          assert.ok(!linkOptions.includes('-project:'), `${cfg.label}: CVI 2015 SP1 link_options.txt must omit -project:`);
          assert.ok(linkOptions.includes('-loadextmod'), `${cfg.label}: Test2015SP1.prj sets Using LoadExternalModule = True`);
          assert.ok(linkOptions.includes(cfg.is64Bit ? '-arch:x64' : '-arch:x86'));
        }

        // Verify CVI2015 toolchain folder defaults _CVI_ to 1501 (SP1) while preserving 1701 SP1
        assert.strictEqual(resolveCviVersionMacro(dummyInstallation, 1501), '1501');
        assert.strictEqual(resolveCviVersionMacro(dummyInstallation, 1700), '1501');
        assert.strictEqual(resolveCviVersionMacro(undefined, 1500), '1500');
        assert.strictEqual(resolveCviVersionMacro(undefined, 1501), '1501');
        assert.strictEqual(resolveCviVersionMacro(undefined, 1701), '1701');
        assert.strictEqual(
          resolveCviVersionMacro({
            root: 'C:\\Program Files (x86)\\National Instruments\\CVI2017',
            label: 'CVI2017',
            version: '2017',
            source: 'scan'
          }, 1701),
          '1701'
        );

        // Verify real host Clang -cc1 --help probe when CVI2020 is installed on disk
        const hostClang2020 = 'C:\\Program Files (x86)\\National Instruments\\CVI2020\\bin\\clang\\3.3\\clang.exe';
        if (fs.existsSync(hostClang2020)) {
          const { probeClangCc1Flags } = require('../../services/cviNinjaGenerator');
          const probed = probeClangCc1Flags(hostClang2020) as Set<string> | undefined;
          assert.ok(probed && probed.size > 0, 'probeClangCc1Flags must parse real clang.exe -cc1 --help flags');
          assert.ok(probed.has('-cvi-no-builtin-functions'));
          assert.ok(probed.has('-cvi-file-encoding'));
          assert.strictEqual(probed.has('-fno-complex'), false);
        }

        // Verify CVI 2026 fixture (test-fixtures/exe_2026/test_2026.prj) if present locally
        const fixture2026 = path.resolve(__dirname, '../../../test-fixtures/exe_2026/test_2026.prj');
        const cws2026 = path.resolve(__dirname, '../../../test-fixtures/exe_2026/test_2026.cws');
        if (fs.existsSync(fixture2026) && fs.existsSync(cws2026)) {
          const prj2026 = parser.parseProject(fixture2026);
          const ws2026 = parser.parseWorkspace(cws2026);
          assert.strictEqual(prj2026.formatVersion, 2600);
          assert.strictEqual(ws2026.formatVersion, 2600);

          const inst2026: CviInstallation = {
            root: path.join(tempDir, 'CVI2026'),
            label: 'CVI2026',
            version: '2026',
            clangExe: path.join(tempDir, 'CVI2026', 'bin', 'clang', '3.3', 'clang.exe'),
            clangCcExe: path.join(tempDir, 'CVI2026', 'bin', 'clang', '3.3', 'clang.exe'),
            cvilinkExe: path.join(tempDir, 'CVI2026', 'bin', 'cvilink.exe'),
            rcExe: 'rc.exe',
            source: 'scan'
          };
          fs.mkdirSync(path.join(inst2026.root, 'bin', 'msvc'), { recursive: true });
          const ref2026: CviWorkspaceProjectRef = {
            index: 1,
            name: 'test_2026',
            relativePath: 'test_2026.prj',
            absolutePath: fixture2026,
            exists: true
          };
          const out2026 = path.join(tempDir, 'CVI2026_Out');
          const { ninjaFile } = generator.generate({
            projectRef: ref2026,
            project: prj2026,
            installation: inst2026,
            buildMode: 'debug',
            effectiveConfig: { mode: 'debug', displayLabel: 'Debug', is64Bit: false, isRelease: false },
            outputDir: out2026,
            finalTargetPath: path.join(out2026, 'test_2026.exe'),
            buildOptions: parser.getNativeBuildOptions(fixture2026, cws2026, 'debug'),
            targetSettings: parser.getNativeTargetSettings(fixture2026, 'debug')
          });

          const ninjaContent2026 = fs.readFileSync(ninjaFile, 'utf8');
          const ccOptions2026 = fs.readFileSync(path.join(out2026, 'CC_options.txt'), 'utf8');
          const linkOptions2026 = fs.readFileSync(path.join(out2026, 'link_options.txt'), 'utf8');

          assert.ok(ninjaContent2026.includes('# Profile: LabWindows/CVI 2026'));
          assert.ok(ninjaContent2026.includes('-D_CVI_="2600"'));
          assert.ok(ninjaContent2026.includes('-cvi-file-encoding=ansi'));
          assert.ok(ninjaContent2026.includes('-fcvi-decorate-path-names'));
          assert.ok(ccOptions2026.includes('-fascii-in-identifiers'));
          assert.ok(ccOptions2026.includes('-cvi-no-builtin-functions'));
          assert.strictEqual(ccOptions2026.includes('-fno-complex'), false);
          assert.ok(linkOptions2026.includes('-project:'));
        }

        // Verify multi-line Compiler Defines Line0001 / Line0002 reconstruction & build.ninja emission
        const mlDir = path.join(tempDir, 'multiline_defines');
        fs.mkdirSync(mlDir, { recursive: true });
        const mlPrjPath = path.join(mlDir, 'MultiDefines.prj');
        fs.writeFileSync(
          mlPrjPath,
          [
            '[Project Header]',
            'Version = 2000',
            'Target Type = "Executable"',
            'Number of Files = 1',
            '[File 0001]',
            'File Type = "CSource"',
            'Path Is Rel = True',
            'Path Rel To = "Project"',
            'Path Rel Path = "main.c"',
            'Exclude = False',
            '[Default Build Config Debug]',
            'Config Name = "Debug"',
            'Is 64-Bit = False',
            'Is Release = False',
            'Compiler Defines Line0001 = "/DWIN32_LEAN_AND_MEAN /D_WIN32_WINNT=_WIN32_WINNT_WIN10 /DTHOR_CONTROLS_REVX /DT"',
            'Compiler Defines Line0002 = "HOR_DEBUG"'
          ].join('\n'),
          'utf8'
        );
        fs.writeFileSync(path.join(mlDir, 'main.c'), 'int main(void) { return 0; }\n', 'utf8');
        const mlOpts = parser.getNativeBuildOptions(mlPrjPath, undefined, 'debug');
        assert.strictEqual(
          mlOpts.compilerDefines,
          '/DWIN32_LEAN_AND_MEAN /D_WIN32_WINNT=_WIN32_WINNT_WIN10 /DTHOR_CONTROLS_REVX /DTHOR_DEBUG'
        );
        const mlGenOut = path.join(tempDir, 'ml_ninja_out');
        const mlRes = generator.generate({
          projectRef: { index: 1, name: 'MultiDefines', relativePath: 'MultiDefines.prj', absolutePath: mlPrjPath, exists: true },
          project: parser.parseProject(mlPrjPath),
          installation: {
            root: path.join(tempDir, 'CVI2026'),
            label: 'CVI2026',
            version: '2026',
            clangExe: 'clang.exe',
            cvilinkExe: 'cvilink.exe',
            rcExe: 'rc.exe',
            source: 'scan'
          },
          buildMode: 'debug',
          effectiveConfig: { mode: 'debug', displayLabel: 'Debug', is64Bit: false, isRelease: false },
          outputDir: mlGenOut,
          finalTargetPath: path.join(mlDir, 'MultiDefines.exe'),
          buildOptions: mlOpts
        });
        const mlNinja = fs.readFileSync(mlRes.ninjaFile, 'utf8');
        assert.ok(mlNinja.includes('-DWIN32_LEAN_AND_MEAN="1"'), 'Must emit reconstructed first define');
        assert.ok(mlNinja.includes('-D_WIN32_WINNT="_WIN32_WINNT_WIN10"'), 'Must emit reconstructed value define');
        assert.ok(mlNinja.includes('-DTHOR_CONTROLS_REVX="1"'), 'Must emit define before wrap split');
        assert.ok(mlNinja.includes('-DTHOR_DEBUG="1"'), 'Must emit split /DT + HOR_DEBUG define');

        // Also roundtrip long defines (>80 chars) via setNativeBuildOptions
        parser.setNativeBuildOptions(mlPrjPath, undefined, 'debug', mlOpts);
        const mlSavedText = fs.readFileSync(mlPrjPath, 'utf8');
        assert.ok(mlSavedText.includes('Compiler Defines Line0001 = '), 'Long Compiler Defines must persist via Line0001');
        assert.ok(mlSavedText.includes('Compiler Defines Line0002 = '), 'Long Compiler Defines must persist via Line0002');
        assert.strictEqual(parser.getNativeBuildOptions(mlPrjPath, undefined, 'debug').compilerDefines, mlOpts.compilerDefines);

        const thorPrjPath = 'd:\\Megaris\\dev_CVI\\Thor\\src_2023\\Thor_RC4.prj';
        if (fs.existsSync(thorPrjPath)) {
          const thorDebugOpts = parser.getNativeBuildOptions(thorPrjPath, undefined, 'debug');
          assert.ok(thorDebugOpts.compilerDefines.includes('/DTHOR_DEBUG'), 'Thor_RC4.prj Debug must reconstruct /DTHOR_DEBUG');
          assert.ok(thorDebugOpts.compilerDefines.includes('/DTHOR_CONTROLS_REVX'), 'Thor_RC4.prj Debug must reconstruct /DTHOR_CONTROLS_REVX');
        }
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    test('Executable Runtime options (-console, -timestamp, instrsup*.lib, SxS 1/2 24 manifests) and Version Info RC resources match NI artifacts', () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_ninja_runtime_rc_'));
      try {
        const fakeCviRoot = path.join(tempDir, 'CVI2020');
        const msvc64Dir = path.join(fakeCviRoot, 'bin', 'msvc64');
        fs.mkdirSync(msvc64Dir, { recursive: true });
        for (const libName of ['cvistart.lib', 'cvi.lib', 'instrsup_start.lib', 'instrsup.lib']) {
          fs.writeFileSync(path.join(msvc64Dir, libName), 'lib');
        }

        const prjPath = path.join(tempDir, 'MyApp.prj');
        fs.writeFileSync(
          prjPath,
          [
            '[Project Header]',
            'Version = 2000',
            'Target Type = "Executable"',
            '[Default Build Config Debug64]',
            'Config Name = "Debug64"',
            'Is 64-Bit = True',
            'Is Release = False',
            'Application Title = "Custom App Title"',
            'Runtime Support = "Instrument Driver Support Only"',
            'Runtime Binding = "Side-by-side"',
            'Create Console Application = True',
            'Embed Timestamp = False',
            'Manifest Embed = False',
            'Numeric File Version = "2,3,4,5"',
            'Numeric Prod Version = "6,7,8,9"',
            'Comments = "Build %configname %arch"',
            'Company Name = "%company"',
            'File Description = "%application (%rel_dbg)"',
            'File Version = "%f1.%f2.%f3.%f4"',
            'Internal Name = "%basename"',
            'Legal Copyright = "All rights reserved"',
            'Original Filename = "%filename"',
            'Product Name = "Suite"',
            'Product Version = "%p1.%p2"',
            '[Create Executable]',
            'Target Type = "Executable"',
            `Executable File_Debug64 = "${path.join(tempDir, 'MyApp64.exe').replace(/\\/g, '\\\\')}"`
          ].join('\n'),
          'utf8'
        );
        const srcFile = path.join(tempDir, 'main.c');
        fs.writeFileSync(srcFile, 'int main(void) { return 0; }\n', 'utf8');

        const parsedProj = {
          filePath: prjPath,
          formatVersion: 2000,
          targetType: 'Executable',
          files: [{ type: 'CSource' as const, absolutePath: srcFile, excluded: false, folder: '' }],
          includePaths: [],
          userLibraries: [],
          customBuildActions: []
        };
        const projRef: CviWorkspaceProjectRef = { index: 1, name: 'MyApp', relativePath: 'MyApp.prj', absolutePath: prjPath, exists: true };
        const fakeInst: CviInstallation = {
          root: fakeCviRoot,
          label: 'CVI2020',
          version: '2020',
          clangExe: 'clang.exe',
          cvilinkExe: 'cvilink.exe',
          rcExe: 'rc.exe',
          source: 'scan'
        };

        const outExecOnly = path.join(tempDir, 'out_exec_only');
        const tsSettings = parser.getNativeTargetSettings(prjPath, 'debug64');
        generator.generate({
          projectRef: projRef,
          project: parsedProj as any,
          installation: fakeInst,
          buildMode: 'debug64',
          effectiveConfig: { mode: 'debug64', displayLabel: 'Debug64', is64Bit: true, isRelease: false },
          outputDir: outExecOnly,
          finalTargetPath: path.join(tempDir, 'MyApp64.exe'),
          manifestEmbed: tsSettings.manifestEmbed,
          manifestPath: tsSettings.manifestPath,
          targetSettings: tsSettings
        });

        const linkOpts = fs.readFileSync(path.join(outExecOnly, 'link_options.txt'), 'utf8');
        assert.ok(!linkOpts.includes('-timestamp'), 'Must omit -timestamp when embedTimestamp is false');
        assert.ok(linkOpts.includes('\n-console\n'), 'Must pass -console flag when createConsoleApplication is true');
        assert.ok(linkOpts.includes('instrsup_start.lib'), 'Must link instrsup_start.lib for Instrument Driver Support Only');
        assert.ok(linkOpts.includes('instrsup.lib'), 'Must link instrsup.lib for Instrument Driver Support Only');
        assert.ok(!linkOpts.includes('cvistart.lib'), 'Must NOT link cvistart.lib for Instrument Driver Support Only');

        const manifestXml = fs.readFileSync(path.join(outExecOnly, 'manifest.xml'), 'utf8');
        assert.ok(manifestXml.includes('name="ni.cvi.rte"'), 'Side-by-side manifest must contain NI SxS dependencies');
        assert.ok(manifestXml.includes('<dpiAware>False</dpiAware>'), 'CVI 2020 Side-by-side manifest must retain DPI-unaware element');

        const rcText = fs.readFileSync(path.join(outExecOnly, 'resources.in.rc'), 'utf8');
        assert.ok(rcText.includes('2 24 "'), 'Side-by-side (executable only) must use resource ID 2 for manifest');
        assert.ok(rcText.includes('65535  "Custom App Title"'), 'STRINGTABLE 65535 must use Application Title');
        assert.ok(rcText.includes('FILEVERSION 2,3,4,5'), 'Must emit comma-separated FILEVERSION');
        assert.ok(rcText.includes('PRODUCTVERSION 6,7,8,9'), 'Must emit comma-separated PRODUCTVERSION');
        assert.ok(!rcText.includes('VALUE "CompanyName"'), 'Unprobed %company must fall back to empty string and omit empty CompanyName');
        assert.ok(!rcText.includes('(unsupported)'), 'Must not emit (unsupported) fallback for %company');
        assert.ok(rcText.includes('VALUE "Comments", "Build Debug64 x64\\0"'), 'Comments must expand macros');
        assert.ok(rcText.includes('VALUE "FileDescription", "Custom App Title (Debug)\\0"'), 'FileDescription must expand %application and %rel_dbg');
        assert.ok(rcText.includes('VALUE "FileVersion", "2.3.4.5\\0"'), 'FileVersion must expand %f1..%f4');
        assert.ok(rcText.includes('VALUE "ProductVersion", "6.7\\0"'), 'ProductVersion must expand %p1.%p2');
        assert.ok(!rcText.includes('Megaris s.r.l.'), 'Must contain zero hardcoded company strings');
        assert.ok(!rcText.includes('Copyright 2026'), 'Must contain zero hardcoded copyright strings');

        // Also check Side-by-side For Application + embedTimestamp = true + probed company & 4-part cviVer + '+' version markers
        const outEntireApp = path.join(tempDir, 'out_entire_app');
        generator.generate({
          projectRef: projRef,
          project: parsedProj as any,
          installation: {
            ...fakeInst,
            cviFileVersion: '20.0.3.49152',
            companyName: 'Acme Test Corp'
          },
          buildMode: 'debug64',
          effectiveConfig: { mode: 'debug64', displayLabel: 'Debug64', is64Bit: true, isRelease: false },
          outputDir: outEntireApp,
          finalTargetPath: path.join(tempDir, 'MyApp64.exe'),
          manifestEmbed: false,
          targetSettings: {
            ...tsSettings,
            embedTimestamp: true,
            runtimeBinding: 'Side-by-side For Application',
            versionInfo: {
              ...tsSettings.versionInfo,
              numericFileVersion: '1,0+,0,0+',
              comments: '%cvi_ver',
              fileVersion: '%f1.%f2.%f3.%f4'
            }
          }
        });
        const linkEntire = fs.readFileSync(path.join(outEntireApp, 'link_options.txt'), 'utf8').split(/\r?\n/);
        const archIdx = linkEntire.indexOf('-arch:x64');
        assert.strictEqual(linkEntire[archIdx + 1], '-timestamp', 'Must emit -timestamp immediately after -arch');
        const rcEntire = fs.readFileSync(path.join(outEntireApp, 'resources.in.rc'), 'utf8');
        assert.ok(rcEntire.includes('1 24 "'), 'Side-by-side For Application must use resource ID 1 for manifest');
        assert.ok(rcEntire.includes('VALUE "CompanyName", "Acme Test Corp\\0"'), 'Probed companyName must expand into CompanyName');
        assert.ok(rcEntire.includes('VALUE "Comments", "20.0.3.49152\\0"'), '4-part PE version must expand into %cvi_ver');
        assert.ok(rcEntire.includes('FILEVERSION 1,0,0,0'), 'FILEVERSION must strip + auto-increment markers');
        assert.ok(rcEntire.includes('VALUE "FileVersion", "1.0.0.0\\0"'), '%f1..%f4 must expand pre-increment numbers without +');

        // Custom DLL Import Library name and Where to Copy DLL resolution
        const dllPrjPath = path.join(tempDir, 'CustomDll.prj');
        fs.writeFileSync(
          dllPrjPath,
          '[Project Header]\nVersion = 2000\nTarget Type = "Dynamic Link Library"\n[Custom Build Configs]\nNum Custom Build Configs = 0\n[Default Build Config Debug]\nConfig Name = "Debug"\nIs 64-Bit = False\nIs Release = False\n[Create Executable]\nExecutable File_Debug = "CustomDll.dll"\n',
          'utf8'
        );
        const dllOutDir = path.join(tempDir, 'out_dll_implib');
        const dllProjectRef: CviWorkspaceProjectRef = {
          index: 1,
          name: 'CustomDll',
          relativePath: 'CustomDll.prj',
          absolutePath: dllPrjPath,
          exists: true
        };
        generator.generate({
          projectRef: dllProjectRef,
          project: {
            ...parsedProj,
            name: 'CustomDll',
            targetType: 'Dynamic Link Library',
            path: dllPrjPath
          } as any,
          installation: fakeInst,
          buildMode: 'debug',
          effectiveConfig: { mode: 'debug', displayLabel: 'Debug', is64Bit: false, isRelease: false },
          outputDir: dllOutDir,
          finalTargetPath: path.join(tempDir, 'CustomDll.dll'),
          targetType: 'Dynamic Link Library',
          targetSettings: {
            ...tsSettings,
            targetType: 'Dynamic Link Library',
            outputPath: path.join(tempDir, 'CustomDll.dll'),
            useDefaultImportLibBaseName: false,
            importLibBaseName: 'CustomImpName.lib'
          }
        });
        const dllLinkOpts = fs.readFileSync(path.join(dllOutDir, 'link_options.txt'), 'utf8');
        const dllBuildNinja = fs.readFileSync(path.join(dllOutDir, 'build.ninja'), 'utf8');
        assert.ok(dllLinkOpts.includes(`-implib:${path.join(dllOutDir, 'CustomImpName.lib')}`), 'link_options.txt must use custom import library name');
        assert.ok(!dllBuildNinja.includes('CustomImpName.lib: copy_target'), 'build.ninja must not mandate import library copy so zero-export DLLs never fail Ninja');

        // Verify DLL export pipeline (emit_hdefs + prelink + -def: + -ignoreexports) when cviprelink.exe is configured
        const fakePrelinkExe = path.join(tempDir, 'fake_cviprelink.exe');
        fs.writeFileSync(fakePrelinkExe, '', 'utf8');
        const exportHeaderPath = path.join(tempDir, 'api.h');
        fs.writeFileSync(exportHeaderPath, 'int Hello(int x);\n', 'utf8');
        const dllExportOutDir = path.join(tempDir, 'out_dll_prelink');
        generator.generate({
          projectRef: dllProjectRef,
          project: {
            ...parsedProj,
            name: 'CustomDll',
            targetType: 'Dynamic Link Library',
            path: dllPrjPath,
            files: [
              { type: 'CSource', path: 'main.c', absolutePath: path.join(tempDir, 'main.c'), folder: '', excluded: false },
              { type: 'Include', path: 'api.h', absolutePath: exportHeaderPath, folder: '', excluded: false }
            ]
          } as any,
          installation: { ...fakeInst, cviprelinkExe: fakePrelinkExe },
          buildMode: 'debug',
          effectiveConfig: { mode: 'debug', displayLabel: 'Debug', is64Bit: false, isRelease: false },
          outputDir: dllExportOutDir,
          finalTargetPath: path.join(tempDir, 'CustomDll.dll'),
          targetType: 'Dynamic Link Library',
          targetSettings: {
            ...tsSettings,
            targetType: 'Dynamic Link Library',
            outputPath: path.join(tempDir, 'CustomDll.dll'),
            useDefaultImportLibBaseName: true,
            importLibBaseName: '',
            dllExports: 'Include File Symbols',
            exportFiles: ['api.h']
          }
        });
        const prelinkTxt = fs.readFileSync(path.join(dllExportOutDir, 'prelink_options.txt'), 'utf8');
        const exportNinja = fs.readFileSync(path.join(dllExportOutDir, 'build.ninja'), 'utf8');
        const exportLinkOpts = fs.readFileSync(path.join(dllExportOutDir, 'link_options.txt'), 'utf8');
        assert.ok(prelinkTxt.includes(`-inhdef ${path.join(dllExportOutDir, 'api.h.hdefs')}`), 'prelink_options.txt must reference generated .hdefs');
        assert.ok(prelinkTxt.includes(`-outdef ${path.join(dllExportOutDir, 'CustomDll.dll.defs')}`), 'prelink_options.txt must output .dll.defs');
        assert.ok(prelinkTxt.includes(`-indefprot ${path.join(dllExportOutDir, 'main.obj.cvidefprots')}`), 'prelink_options.txt must include .cvidefprots');
        assert.ok(prelinkTxt.includes('-addNITypeInfo'), 'Debug prelink_options.txt must include -addNITypeInfo');
        assert.ok(exportNinja.includes('rule emit_hdefs') && exportNinja.includes('-cvi-emit-exports'), 'build.ninja must run clang -cc1 -cvi-emit-exports for export headers');
        assert.ok(exportNinja.includes('rule prelink') && exportNinja.includes('resources.out.rc'), 'build.ninja must wire prelink and resources.out.rc');
        assert.ok(exportLinkOpts.includes(`-def:${path.join(dllExportOutDir, 'CustomDll.dll.defs')}`), 'link_options.txt must pass -def:<dll>.defs');
        assert.ok(exportLinkOpts.includes('-ignoreexports'), 'Include File Symbols must pass -ignoreexports');
        assert.ok(exportLinkOpts.includes('-embedSourceInfo'), 'Debug DLL link_options.txt must include -embedSourceInfo');

        // Verify Symbols marked as export with no header files omits -outdef, -def:, and -ignoreexports
        const markedOutDir = path.join(tempDir, 'out_dll_marked');
        generator.generate({
          projectRef: dllProjectRef,
          project: {
            ...parsedProj,
            name: 'CustomDll',
            targetType: 'Dynamic Link Library',
            path: dllPrjPath,
            files: []
          } as any,
          installation: { ...fakeInst, cviprelinkExe: fakePrelinkExe },
          buildMode: 'release64',
          effectiveConfig: { mode: 'release64', displayLabel: 'Release64', is64Bit: true, isRelease: true },
          outputDir: markedOutDir,
          finalTargetPath: path.join(tempDir, 'CustomDll.dll'),
          targetType: 'Dynamic Link Library',
          targetSettings: {
            ...tsSettings,
            targetType: 'Dynamic Link Library',
            outputPath: path.join(tempDir, 'CustomDll.dll'),
            dllExports: 'Symbols marked as export',
            exportFiles: []
          }
        });
        const markedPrelink = fs.readFileSync(path.join(markedOutDir, 'prelink_options.txt'), 'utf8');
        const markedLink = fs.readFileSync(path.join(markedOutDir, 'link_options.txt'), 'utf8');
        assert.ok(!markedPrelink.includes('-outdef'), 'Symbols marked as export must omit -outdef');
        assert.ok(!markedPrelink.includes('-addNITypeInfo'), 'Release prelink without Add NI Type Info must omit -addNITypeInfo');
        assert.ok(!markedLink.includes('-def:') && !markedLink.includes('-ignoreexports'), 'Symbols marked as export must omit -def: and -ignoreexports');

        // Verify syncDllImportLibrary for exported DLLs and degenerate zero-export DLLs
        const { syncDllImportLibrary, resolveDllCopyDestinations } = require('../../services/cviDiscreteBuildService');
        const syncIntermedLib = path.join(dllOutDir, 'CustomImpName.lib');
        const finalDllPath = path.join(tempDir, 'CustomDll.dll');
        fs.writeFileSync(syncIntermedLib, 'MOCK-LIB', 'utf8');
        const withExportsRes = syncDllImportLibrary({
          projectDir: tempDir,
          outputDir: dllOutDir,
          finalTargetPath: finalDllPath,
          is64Bit: false,
          didBuildTarget: true,
          targetSettings: { ...tsSettings, useDefaultImportLibBaseName: false, importLibBaseName: 'CustomImpName.lib' }
        });
        assert.strictEqual(withExportsRes.hasImportLib, true);
        assert.ok(fs.existsSync(path.join(tempDir, 'CustomImpName.lib')), 'syncDllImportLibrary must copy import library to target directory');
        assert.ok(fs.existsSync(path.join(tempDir, 'msvc', 'CustomImpName.lib')), 'syncDllImportLibrary must copy 32-bit import library to msvc/');

        // Degenerate zero-export DLL: intermediate .lib is absent; stale copies must be removed without error
        fs.rmSync(syncIntermedLib, { force: true });
        const noExportsRes = syncDllImportLibrary({
          projectDir: tempDir,
          outputDir: dllOutDir,
          finalTargetPath: finalDllPath,
          is64Bit: false,
          didBuildTarget: true,
          targetSettings: { ...tsSettings, useDefaultImportLibBaseName: false, importLibBaseName: 'CustomImpName.lib' }
        });
        assert.strictEqual(noExportsRes.hasImportLib, false);
        assert.ok(!fs.existsSync(path.join(tempDir, 'CustomImpName.lib')), 'Stale target import library must be removed on zero-export DLL');
        assert.ok(!fs.existsSync(path.join(tempDir, 'msvc', 'CustomImpName.lib')), 'Stale msvc import library must be removed on zero-export DLL');
        const macroCtx = {
          winDir: 'C:\\Windows',
          sysDir: 'C:\\Windows\\System32',
          iviDir: 'C:\\Program Files\\IVI Foundation\\IVI',
          vxiPnpDir: 'C:\\Program Files (x86)\\IVI Foundation\\VISA\\WinNT'
        };
        assert.deepStrictEqual(resolveDllCopyDestinations({ whereToCopyDll: 'Do not copy', projectDir: tempDir, is64Bit: false, macroContext: macroCtx }), []);
        assert.deepStrictEqual(resolveDllCopyDestinations({ whereToCopyDll: 'Windows system directory', projectDir: tempDir, is64Bit: false, macroContext: macroCtx }), ['C:\\Windows\\SysWOW64']);
        assert.deepStrictEqual(resolveDllCopyDestinations({ whereToCopyDll: 'Windows system directory', projectDir: tempDir, is64Bit: true, macroContext: macroCtx }), ['C:\\Windows\\System32']);
        assert.deepStrictEqual(resolveDllCopyDestinations({ whereToCopyDll: 'IVI standard root directory', projectDir: tempDir, is64Bit: false, macroContext: macroCtx }), ['C:\\Program Files\\IVI Foundation\\IVI\\bin']);
        assert.deepStrictEqual(resolveDllCopyDestinations({ whereToCopyDll: 'VXIplug&play directory', projectDir: tempDir, is64Bit: false, macroContext: macroCtx }), ['C:\\Program Files (x86)\\IVI Foundation\\VISA\\WinNT\\bin']);
        assert.deepStrictEqual(
          resolveDllCopyDestinations({ whereToCopyDll: 'IVI standard root directory + VXIplug&play directory', projectDir: tempDir, is64Bit: false, macroContext: macroCtx }),
          ['C:\\Program Files\\IVI Foundation\\IVI\\bin', 'C:\\Program Files (x86)\\IVI Foundation\\VISA\\WinNT\\bin']
        );
        assert.deepStrictEqual(
          resolveDllCopyDestinations({ whereToCopyDll: 'Custom directory', customDirectoryToCopyDll: 'dist\\bin', projectDir: tempDir, is64Bit: false, macroContext: macroCtx }),
          [path.resolve(tempDir, 'dist\\bin')]
        );
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
