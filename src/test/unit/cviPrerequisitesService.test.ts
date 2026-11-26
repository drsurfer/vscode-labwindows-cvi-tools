import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import * as path from 'path';
import '../setup';
import { CviPrerequisitesService } from '../../services/cviPrerequisitesService';
import { CviInstallationService } from '../../services/cviInstallationService';
import { CviGdbDebugService } from '../../services/cviGdbDebugService';
import { findExecutableOnPath, getWinGetPackagesDirectory } from '../../utils/win32Utils';

describe('CviPrerequisitesService Unit Tests', () => {
  const dummyOutput: any = {
    lines: [] as string[],
    append(val: string) { this.lines.push(val); },
    appendLine(val: string) { this.lines.push(val + '\n'); },
    show() {}
  };

  const dummyContext: any = {
    globalStorageUri: { fsPath: 'C:\\fake\\globalStorage' },
    extensionPath: 'C:\\fake\\extensionPath'
  };

  const dummyInstallationService = new CviInstallationService(dummyOutput);
  const dummyGdbService = new CviGdbDebugService(dummyContext, dummyOutput, dummyOutput);

  const prereqService = new CviPrerequisitesService(
    dummyContext,
    dummyInstallationService,
    dummyGdbService,
    dummyOutput
  );

  test('finds Ninja on current development host', async () => {
    const ninja = await prereqService.findNinja();
    assert.strictEqual(typeof ninja.found, 'boolean');
    if (ninja.found) {
      assert.ok(ninja.path, 'Ninja path must be defined when found');
      assert.ok(ninja.version, 'Ninja version must be reported');
    }
  });

  test('generates and formats complete prerequisites report', async () => {
    const report = await prereqService.analyze();
    assert.ok(report, 'Report should be defined');
    assert.ok(report.timestamp instanceof Date, 'Timestamp should be a Date');
    assert.strictEqual(typeof report.status.coreReady, 'boolean');
    assert.strictEqual(typeof report.status.discreteReady, 'boolean');
    assert.strictEqual(typeof report.status.gdbReady, 'boolean');
    assert.ok(report.status.summary.length > 0, 'Summary must not be empty');

    dummyOutput.lines = [];
    prereqService.logReport(report, dummyOutput);
    const loggedText = dummyOutput.lines.join('');
    assert.ok(loggedText.includes('Environment & Prerequisites Analysis'), 'Log banner must be present');
    assert.ok(loggedText.includes('Ninja Build System'), 'Ninja section must be present');
    assert.ok(loggedText.includes('Microsoft C/C++ Extension'), 'C/C++ section must be present');
    assert.ok(loggedText.includes('SUMMARY:'), 'Summary section must be present');
  });

  test('win32Utils resolves Windows binaries with backslashes', () => {
    const cmdPath = findExecutableOnPath('cmd.exe');
    assert.ok(cmdPath, 'cmd.exe should be found on Windows PATH');
    assert.ok(!cmdPath.includes('/'), 'Resolved Windows path must not contain forward slashes');
    assert.ok(cmdPath.includes('\\'), 'Resolved Windows path must contain backslashes');

    const wingetDir = getWinGetPackagesDirectory();
    assert.ok(wingetDir.includes('WinGet'), 'WinGet packages directory must contain WinGet');
    assert.ok(!wingetDir.includes('/'), 'WinGet packages directory must not contain forward slashes');
  });

  test('Ninja is marked as optional in prerequisites analysis', async () => {
    const report = await prereqService.analyze();
    assert.strictEqual(report.ninja.isOptional, true, 'Ninja must be flagged as optional');
    assert.strictEqual(typeof report.status.debuggingReady, 'boolean');
  });

  test('bundled native toolchain binaries in bin/toolchain are detected as priority 0', async () => {
    const projectRoot = path.win32.resolve(__dirname, '../../../');
    const bundledContext: any = {
      globalStorageUri: { fsPath: 'C:\\fake\\globalStorage' },
      extensionPath: projectRoot
    };
    const bundledGdbService = new CviGdbDebugService(bundledContext, dummyOutput, dummyOutput);
    const bundledPrereqService = new CviPrerequisitesService(
      bundledContext,
      dummyInstallationService,
      bundledGdbService,
      dummyOutput
    );

    const ninja = await bundledPrereqService.findNinja();
    assert.strictEqual(ninja.found, true, 'Bundled ninja.exe must be found');
    assert.ok(ninja.path?.includes('bin\\toolchain\\ninja.exe'), 'Bundled ninja.exe path must match bin/toolchain');

    const gdb = await bundledGdbService.findGdb();
    assert.ok(gdb, 'Bundled gdb.exe must be found');
    assert.ok(gdb?.includes('bin\\toolchain\\gdb.exe'), 'Bundled gdb.exe path must match bin/toolchain');

    const objcopy = await bundledGdbService.findObjcopy();
    assert.ok(objcopy, 'Bundled objcopy.exe must be found');
    assert.ok(objcopy?.includes('bin\\toolchain\\objcopy.exe'), 'Bundled objcopy.exe path must match bin/toolchain');
  });

  test('ensureCpptoolsInCurrentProfile executes without unhandled exceptions', async () => {
    const result = await prereqService.ensureCpptoolsInCurrentProfile();
    assert.strictEqual(typeof result, 'boolean', 'ensureCpptoolsInCurrentProfile must return a boolean');
  });

  test('hasFullDevelopmentSystemLicense returns boolean on host system', () => {
    const hasFds = dummyInstallationService.hasFullDevelopmentSystemLicense();
    assert.strictEqual(typeof hasFds, 'boolean', 'hasFullDevelopmentSystemLicense must return a boolean');
  });

  test('checkOnStartup logs only "LabWindows/CVI Tools ok" without showing output when all prerequisites are satisfied', async () => {
    let showCalled = false;
    const out: any = {
      lines: [] as string[],
      append(val: string) { this.lines.push(val); },
      appendLine(val: string) { this.lines.push(val + '\n'); },
      show() { showCalled = true; }
    };
    const svc = new CviPrerequisitesService(dummyContext, dummyInstallationService, dummyGdbService, out);
    (svc as any).analyze = async () => ({
      timestamp: new Date(),
      cvi: { found: true, installations: [], discreteTools: {} },
      cpptools: { installed: true, enabled: true },
      ninja: { found: true, version: '1.13.2', isOptional: true },
      debugger: { debuggerReady: true },
      status: { coreReady: true, discreteReady: true, gdbReady: true, debuggingReady: true, summary: 'All ok' }
    });

    await svc.checkOnStartup();
    const text = out.lines.join('');
    assert.strictEqual(text.trim(), 'LabWindows/CVI Tools ok');
    assert.strictEqual(showCalled, false, 'Output channel should not be shown automatically when all prerequisites are ok');
  });

  test('checkOnStartup logs full report and shows output when a prerequisite is missing', async () => {
    let showCalled = false;
    const out: any = {
      lines: [] as string[],
      append(val: string) { this.lines.push(val); },
      appendLine(val: string) { this.lines.push(val + '\n'); },
      show() { showCalled = true; }
    };
    const svc = new CviPrerequisitesService(dummyContext, dummyInstallationService, dummyGdbService, out);
    (svc as any).analyze = async () => ({
      timestamp: new Date(),
      cvi: {
        found: true,
        installations: [{ version: '2020', label: 'CVI 2020', rootPath: 'C:\\CVI', clangExe: 'clang.exe', cvilinkExe: 'cvilink.exe', rcExe: 'rc.exe' }],
        discreteTools: {
          clang: { found: true },
          linker: { found: true },
          rc: { found: true },
          sdkHeaders: { found: true },
          sdkLibs32: { found: true },
          sdkLibs64: { found: true }
        }
      },
      cpptools: { installed: true, enabled: true },
      ninja: { found: false, isOptional: true },
      debugger: { debuggerReady: true },
      status: { coreReady: true, discreteReady: false, gdbReady: true, debuggingReady: true, summary: 'Ninja missing' }
    });

    await svc.checkOnStartup();
    const text = out.lines.join('');
    assert.ok(text.includes('Environment & Prerequisites Analysis'), 'Full report banner must be logged on missing prerequisite');
    assert.strictEqual(showCalled, true, 'Output channel must be shown when a prerequisite is missing');
  });

  test('checkPrerequisitesInteractive always logs full report and shows output even when all prerequisites are ok', async () => {
    let showCalled = false;
    const out: any = {
      lines: [] as string[],
      append(val: string) { this.lines.push(val); },
      appendLine(val: string) { this.lines.push(val + '\n'); },
      show() { showCalled = true; }
    };
    const svc = new CviPrerequisitesService(dummyContext, dummyInstallationService, dummyGdbService, out);
    (svc as any).analyze = async () => ({
      timestamp: new Date(),
      cvi: {
        found: true,
        installations: [{ version: '2020', label: 'CVI 2020', rootPath: 'C:\\CVI', clangExe: 'clang.exe', cvilinkExe: 'cvilink.exe', rcExe: 'rc.exe' }],
        discreteTools: {
          clang: { found: true },
          linker: { found: true },
          rc: { found: true },
          sdkHeaders: { found: true },
          sdkLibs32: { found: true },
          sdkLibs64: { found: true }
        }
      },
      cpptools: { installed: true, enabled: true },
      ninja: { found: true, version: '1.13.2', isOptional: true },
      debugger: { debuggerReady: true },
      status: { coreReady: true, discreteReady: true, gdbReady: true, debuggingReady: true, summary: 'All ok' }
    });

    await svc.checkPrerequisitesInteractive();
    const text = out.lines.join('');
    assert.ok(text.includes('Environment & Prerequisites Analysis'), 'Full report must always be logged when invoked manually');
    assert.strictEqual(showCalled, true, 'Output channel must be shown when invoked manually');
  });
});
