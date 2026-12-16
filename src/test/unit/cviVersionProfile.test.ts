import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import { mockVscode } from '../setup';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  CVI_2015_PROFILE,
  CVI_2017_PROFILE,
  CVI_2019_PROFILE,
  CVI_2020_PROFILE,
  CVI_2026_PROFILE,
  notifyUnrecognizedCviVersionOnce,
  resetUnrecognizedCviVersionNotifications,
  resolveCviVersionProfile
} from '../../model/cviVersionProfile';
import { CviParser } from '../../model/cviParser';
import { CviInstallationService } from '../../services/cviInstallationService';
import { ensureBundledCviLibraryPack } from '../../services/cviLibraryPackService';
import { CviBuildService } from '../../services/cviBuildService';
import { resolveUirTemplateVersion } from '../../services/cviTemplateService';
import { MockOutputChannel } from '../mockVscode';

describe('CVI Version Profile & Multi-Version Compatibility Unit Tests', () => {
  test('resolveCviVersionProfile resolves 2015, 2017, 2019, 2020, and SP1 (1501/1701) explicitly', () => {
    const res2015ByPrj = resolveCviVersionProfile({ formatVersion: 1500 });
    assert.strictEqual(res2015ByPrj.recognized, true);
    assert.strictEqual(res2015ByPrj.profile, CVI_2015_PROFILE);
    assert.strictEqual(res2015ByPrj.numericVersion, 1500);
    assert.strictEqual(res2015ByPrj.profile.displayName, 'LabWindows/CVI 2015 SP1');
    assert.strictEqual(res2015ByPrj.profile.numericVersion, 1501);
    assert.strictEqual(res2015ByPrj.profile.requiresDefaultOpenMpDefine, true);
    assert.strictEqual(res2015ByPrj.profile.supportsNoBuiltinFunctions, false);
    assert.strictEqual(res2015ByPrj.profile.supportsLinkProjectFlag, false);
    assert.strictEqual(res2015ByPrj.profile.supportsEncodingFlag, false);

    const res2015ByInst = resolveCviVersionProfile({
      installation: { root: 'C:\\Program Files (x86)\\National Instruments\\CVI2015', label: 'CVI2015' }
    });
    assert.strictEqual(res2015ByInst.recognized, true);
    assert.strictEqual(res2015ByInst.profile, CVI_2015_PROFILE);
    assert.strictEqual(res2015ByInst.numericVersion, 1501);

    const res2015Sp1ByPrj = resolveCviVersionProfile({ formatVersion: 1501 });
    assert.strictEqual(res2015Sp1ByPrj.recognized, true);
    assert.strictEqual(res2015Sp1ByPrj.profile, CVI_2015_PROFILE);
    assert.strictEqual(res2015Sp1ByPrj.numericVersion, 1501);
    assert.strictEqual(notifyUnrecognizedCviVersionOnce('C:\\Proj\\Sp15.cws', res2015Sp1ByPrj), false);

    const res2015Sp1WithBaseDir = resolveCviVersionProfile({
      installation: { root: 'C:\\Program Files (x86)\\National Instruments\\CVI2015', label: 'CVI2015' },
      formatVersion: 1501
    });
    assert.strictEqual(res2015Sp1WithBaseDir.recognized, true);
    assert.strictEqual(res2015Sp1WithBaseDir.profile, CVI_2015_PROFILE);
    assert.strictEqual(res2015Sp1WithBaseDir.numericVersion, 1501);

    const res2015Sp1BySemver = resolveCviVersionProfile({
      installation: { root: 'C:\\Program Files (x86)\\National Instruments\\CVI2015', label: 'CVI2015', version: '15.0.1' }
    });
    assert.strictEqual(res2015Sp1BySemver.recognized, true);
    assert.strictEqual(res2015Sp1BySemver.profile, CVI_2015_PROFILE);
    assert.strictEqual(res2015Sp1BySemver.numericVersion, 1501);

    const res2017ByPrj = resolveCviVersionProfile({ formatVersion: 1700 });
    assert.strictEqual(res2017ByPrj.recognized, true);
    assert.strictEqual(res2017ByPrj.profile, CVI_2017_PROFILE);
    assert.strictEqual(res2017ByPrj.profile.requiresDefaultOpenMpDefine, false);
    assert.strictEqual(res2017ByPrj.profile.supportsEncodingFlag, false);
    assert.strictEqual(res2017ByPrj.profile.supportsNoBuiltinFunctions, false);
    assert.strictEqual(res2017ByPrj.profile.supportsLinkProjectFlag, false);

    const res2017Sp1ByPrj = resolveCviVersionProfile({
      installation: { root: 'C:\\Program Files (x86)\\National Instruments\\CVI2017', label: 'CVI2017' },
      formatVersion: 1701
    });
    assert.strictEqual(res2017Sp1ByPrj.recognized, true);
    assert.strictEqual(res2017Sp1ByPrj.profile, CVI_2017_PROFILE);
    assert.strictEqual(res2017Sp1ByPrj.numericVersion, 1701);

    const res2017ByInst = resolveCviVersionProfile({
      installation: { root: 'C:\\Program Files (x86)\\National Instruments\\CVI2017', label: 'CVI2017' }
    });
    assert.strictEqual(res2017ByInst.recognized, true);
    assert.strictEqual(res2017ByInst.profile, CVI_2017_PROFILE);

    const res2019ByPrj = resolveCviVersionProfile({ formatVersion: 1900 });
    assert.strictEqual(res2019ByPrj.recognized, true);
    assert.strictEqual(res2019ByPrj.profile, CVI_2019_PROFILE);
    assert.strictEqual(res2019ByPrj.profile.supportsEncodingFlag, false);
    assert.strictEqual(res2019ByPrj.profile.supportsDecoratePathNames, false);
    assert.strictEqual(res2019ByPrj.profile.supportsAsciiInIdentifiers, false);
    assert.strictEqual(res2019ByPrj.profile.supportsNoBuiltinFunctions, true);
    assert.strictEqual(res2019ByPrj.profile.supportsLinkProjectFlag, true);

    const res2019ByInst = resolveCviVersionProfile({
      installation: { root: 'C:\\Program Files (x86)\\National Instruments\\CVI2019', label: 'CVI2019', version: '19.0' }
    });
    assert.strictEqual(res2019ByInst.recognized, true);
    assert.strictEqual(res2019ByInst.profile, CVI_2019_PROFILE);
    assert.strictEqual(res2019ByInst.numericVersion, 1900);

    const res2020ByPrj = resolveCviVersionProfile({ formatVersion: 2000 });
    assert.strictEqual(res2020ByPrj.recognized, true);
    assert.strictEqual(res2020ByPrj.profile, CVI_2020_PROFILE);
    assert.strictEqual(res2020ByPrj.profile.supportsEncodingFlag, true);
    assert.strictEqual(res2020ByPrj.profile.supportsNoBuiltinFunctions, true);
    assert.strictEqual(res2020ByPrj.profile.supportsLinkProjectFlag, true);

    const resDefault = resolveCviVersionProfile();
    assert.strictEqual(resDefault.recognized, true);
    assert.strictEqual(resDefault.profile, CVI_2020_PROFILE);
  });

  test('resolveCviVersionProfile falls back to 2020 and marks unrecognized for unsupported older versions (e.g. 1200/1300)', () => {
    const res1300 = resolveCviVersionProfile({ formatVersion: 1300 });
    assert.strictEqual(res1300.recognized, false);
    assert.strictEqual(res1300.profile, CVI_2020_PROFILE);
    assert.strictEqual(res1300.numericVersion, 1300);

    const res2013Inst = resolveCviVersionProfile({
      installation: { root: 'C:\\Program Files (x86)\\National Instruments\\CVI2013', label: 'CVI2013', version: '13.0' }
    });
    assert.strictEqual(res2013Inst.recognized, false);
    assert.strictEqual(res2013Inst.profile, CVI_2020_PROFILE);
    assert.strictEqual(res2013Inst.numericVersion, 1300);

    const res1200 = resolveCviVersionProfile({ formatVersion: 1200 });
    assert.strictEqual(res1200.recognized, false);
    assert.strictEqual(res1200.profile, CVI_2020_PROFILE);

    const res1200WithCvi2020Dir = resolveCviVersionProfile({
      formatVersion: 1200,
      cviDir: '/c/Program Files (x86)/National Instruments/CVI2020'
    });
    assert.strictEqual(res1200WithCvi2020Dir.recognized, true);
    assert.strictEqual(res1200WithCvi2020Dir.profile, CVI_2020_PROFILE);
    assert.strictEqual(res1200WithCvi2020Dir.numericVersion, 2000);
    assert.strictEqual(notifyUnrecognizedCviVersionOnce('C:\\Proj\\test_new_ws.cws', res1200WithCvi2020Dir), false);
  });

  test('notifyUnrecognizedCviVersionOnce warns and logs once per project and version', () => {
    resetUnrecognizedCviVersionNotifications();
    const out = new MockOutputChannel('LabWindows/CVI');
    const warnings: string[] = [];

    const res = resolveCviVersionProfile({ formatVersion: 1200 });
    const first = notifyUnrecognizedCviVersionOnce('C:\\Proj\\Legacy12.prj', res, out, (m) => warnings.push(m));
    const second = notifyUnrecognizedCviVersionOnce('C:\\Proj\\Legacy12.prj', res, out, (m) => warnings.push(m));
    assert.strictEqual(first, true);
    assert.strictEqual(second, false);
    assert.strictEqual(warnings.length, 1);
    assert.ok(warnings[0].includes('1200'));
    assert.ok(warnings[0].includes('2020'));
    assert.strictEqual(out.lines.length, 1);

    resetUnrecognizedCviVersionNotifications();
    const afterReset = notifyUnrecognizedCviVersionOnce('C:\\Proj\\Legacy12.prj', res, out, (m) => warnings.push(m));
    assert.strictEqual(afterReset, true);
    assert.strictEqual(warnings.length, 2);
  });

  test('resolveUirTemplateVersion maps auto and explicit preferences to cvi2017-2019 or cvi2020 and consolidated files exist', () => {
    assert.strictEqual(resolveUirTemplateVersion('auto', 'C:\\Program Files (x86)\\National Instruments\\CVI2015'), 'cvi2017-2019');
    assert.strictEqual(resolveUirTemplateVersion('auto', 'C:\\Program Files (x86)\\National Instruments\\CVI2017'), 'cvi2017-2019');
    assert.strictEqual(resolveUirTemplateVersion('auto', 'C:\\Program Files (x86)\\National Instruments\\CVI2019'), 'cvi2017-2019');
    assert.strictEqual(resolveUirTemplateVersion('auto', 'C:\\Program Files (x86)\\National Instruments\\CVI2020'), 'cvi2020');
    assert.strictEqual(resolveUirTemplateVersion('cvi2015', 'C:\\CVI2020'), 'cvi2017-2019');
    assert.strictEqual(resolveUirTemplateVersion('cvi2017-2019', 'C:\\CVI2020'), 'cvi2017-2019');
    assert.strictEqual(resolveUirTemplateVersion('cvi2012', 'C:\\CVI2020'), 'cvi2017-2019');
    assert.strictEqual(resolveUirTemplateVersion('cvi2020', 'C:\\CVI2017'), 'cvi2020');

    const templatesDir = path.resolve(__dirname, '../../../data/templates');
    assert.ok(fs.existsSync(path.join(templatesDir, 'blank-cvi2017-2019.uir')), 'blank-cvi2017-2019.uir must exist');
    assert.ok(fs.existsSync(path.join(templatesDir, 'blank-cvi2020.uir')), 'blank-cvi2020.uir must exist');
    assert.strictEqual(fs.existsSync(path.join(templatesDir, 'blank-cvi2012.uir')), false, 'blank-cvi2012.uir must be removed');
  });

  test('CviInstallationService.describe resolves bin/clang/3.3/clang.exe over legacy clang-cc.exe and 2.9/clang.exe', () => {
    const tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cvi2017_install_mock_')));
    const clangDir = path.join(tempRoot, 'CVI2017', 'bin', 'clang');
    fs.mkdirSync(path.join(clangDir, '2.9'), { recursive: true });
    fs.mkdirSync(path.join(clangDir, '3.3'), { recursive: true });
    fs.writeFileSync(path.join(clangDir, 'clang-cc.exe'), '');
    fs.writeFileSync(path.join(clangDir, '2.9', 'clang.exe'), '');
    fs.writeFileSync(path.join(clangDir, '3.3', 'clang.exe'), '');

    try {
      const service = new CviInstallationService(new MockOutputChannel('Test') as any);
      const described = service.describe(path.join(tempRoot, 'CVI2017'), 'scan');

      const expectedClang = path.win32.join(tempRoot, 'CVI2017', 'bin', 'clang', '3.3', 'clang.exe');
      assert.strictEqual(described.clangExe, expectedClang);
      assert.strictEqual(described.clangCcExe, expectedClang);
      assert.ok(!described.clangCcExe?.toLowerCase().endsWith('clang-cc.exe'));
      assert.ok(!described.clangCcExe?.includes(`${path.sep}2.9${path.sep}`));
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('compilerArgumentsForProject appends -debuglevel=3/2/1 for compile.exe based on .cws debugging level', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_compile_args_'));
    const prjPath = path.join(tempDir, 'Test.prj');
    const cwsPath = path.join(tempDir, 'Test.cws');

    fs.writeFileSync(prjPath, `[Project Header]\nVersion = 1700\nTarget Type = "Executable"\n\n[Default Build Config Debug]\nConfig Name = "Debug"\nIs 64-Bit = False\nIs Release = False\n`, 'utf8');
    fs.writeFileSync(cwsPath, `[Workspace Header]\nVersion = 1700\nNumber of Projects = 1\nActive Project = 1\nProject 0001 = "Test.prj"\n\n[Default Build Config 0001 Debug]\nDebugging Level = "Extended"\n`, 'utf8');

    try {
      const parser = new CviParser();
      const projectRef = {
        index: 1,
        name: 'Test',
        relativePath: 'Test.prj',
        absolutePath: prjPath,
        exists: true
      };
      const fakeWorkspaces = {
        currentWorkspace: { path: cwsPath, name: 'Test', activeProjectIndex: 1, projects: [projectRef] },
        activeProjectRef: projectRef
      } as any;
      const stubOutput = new MockOutputChannel('Test') as any;
      const buildService = new CviBuildService(
        parser,
        fakeWorkspaces,
        {} as any,
        {} as any,
        {} as any,
        stubOutput,
        stubOutput,
        {} as any
      );

      // Extended -> -debuglevel=3
      const extendedRes = buildService.compilerArgumentsForProject(projectRef, false, projectRef);
      assert.ok(extendedRes.args.includes('-debug'));
      assert.ok(extendedRes.args.includes('-debuglevel=3'), `Expected -debuglevel=3, got: ${extendedRes.args.join(' ')}`);

      // Standard -> -debuglevel=2
      const opts = parser.getNativeBuildOptions(prjPath, cwsPath, 'debug');
      parser.setNativeBuildOptions(prjPath, cwsPath, 'debug', { ...opts, debuggingLevel: 'Standard' });
      const standardRes = buildService.compilerArgumentsForProject(projectRef, false, projectRef);
      assert.ok(standardRes.args.includes('-debuglevel=2'), `Expected -debuglevel=2, got: ${standardRes.args.join(' ')}`);

      // None -> -debuglevel=1
      parser.setNativeBuildOptions(prjPath, cwsPath, 'debug', { ...opts, debuggingLevel: 'None' });
      const noneRes = buildService.compilerArgumentsForProject(projectRef, false, projectRef);
      assert.ok(noneRes.args.includes('-debuglevel=1'), `Expected -debuglevel=1, got: ${noneRes.args.join(' ')}`);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('resolveCviVersionProfile resolves CVI 2026 (2600) cleanly without unrecognized-version warnings', () => {
    resetUnrecognizedCviVersionNotifications();
    const resByPrj = resolveCviVersionProfile({ formatVersion: 2600 });
    assert.strictEqual(resByPrj.recognized, true);
    assert.strictEqual(resByPrj.profile, CVI_2026_PROFILE);
    assert.strictEqual(resByPrj.numericVersion, 2600);
    assert.strictEqual(resByPrj.profile.supportsEncodingFlag, true);
    assert.strictEqual(resByPrj.profile.supportsDecoratePathNames, true);
    assert.strictEqual(resByPrj.profile.supportsAsciiInIdentifiers, true);
    assert.strictEqual(resByPrj.profile.supportsNoBuiltinFunctions, true);
    assert.strictEqual(resByPrj.profile.supportsLinkProjectFlag, true);
    assert.strictEqual(resByPrj.profile.requiresDefaultOpenMpDefine, false);

    const resByInst = resolveCviVersionProfile({
      installation: { root: 'C:\\Program Files (x86)\\National Instruments\\CVI2026', label: 'CVI2026' }
    });
    assert.strictEqual(resByInst.recognized, true);
    assert.strictEqual(resByInst.profile, CVI_2026_PROFILE);
    assert.strictEqual(resByInst.numericVersion, 2600);
    assert.strictEqual(notifyUnrecognizedCviVersionOnce('C:\\Proj\\Test2026.cws', resByPrj), false);
    assert.strictEqual(resolveUirTemplateVersion('auto', 'C:\\Program Files (x86)\\National Instruments\\CVI2026'), 'cvi2020');
  });

  test('CviInstallationService caches described installations and ensureBundledCviLibraryPack writes fast seed stamp', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi_startup_cache_'));
    const installDir = path.join(tempRoot, 'CVI2026');
    const storageDir = path.join(tempRoot, 'globalStorage');
    const repoRoot = path.resolve(__dirname, '../../..');

    fs.mkdirSync(path.join(installDir, 'bin', 'clang', '3.3'), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'bin', 'clang', '3.3', 'clang.exe'), '');

    try {
      const out = new MockOutputChannel('Test') as any;
      const service = new CviInstallationService(out);
      const first = service.describe(installDir, 'scan');
      const second = service.describe(installDir, 'scan');
      assert.strictEqual(first, second, 'Cached describe() must return the memoized installation object within TTL');

      service.invalidateCache();
      const third = service.describe(installDir, 'scan');
      assert.notStrictEqual(first, third, 'invalidateCache() must force fresh discovery');

      const fakeCtx = {
        extensionUri: mockVscode.Uri.file(repoRoot),
        globalStorageUri: mockVscode.Uri.file(storageDir)
      } as any;
      ensureBundledCviLibraryPack(fakeCtx, out);
      const stampPath = path.join(storageDir, 'packs', '.pack-seed.stamp');
      assert.ok(fs.existsSync(stampPath), 'Seed stamp must be created after seeding bundled packs');

      const linesBeforeSecondRun = out.lines.length;
      ensureBundledCviLibraryPack(fakeCtx, out);
      assert.strictEqual(out.lines.length, linesBeforeSecondRun, 'Stamped second run must hit fast-path with zero pack re-seeding or logging');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
