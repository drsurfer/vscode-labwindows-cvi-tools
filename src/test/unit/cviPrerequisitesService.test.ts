import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import { CviPrerequisitesService } from '../../services/cviPrerequisitesService';
import { CviInstallationService } from '../../services/cviInstallationService';
import { CviGdbDebugService } from '../../services/cviGdbDebugService';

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
});
