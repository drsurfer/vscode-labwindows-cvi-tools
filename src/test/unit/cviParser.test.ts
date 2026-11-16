import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as path from 'path';
import * as fs from 'fs';
import { CviParser } from '../../model/cviParser';

describe('CviParser Unit Tests', () => {
  const parser = new CviParser();
  const testPrjPath = path.resolve(__dirname, '../../../ni/test_new/test_new_prj.prj');

  test('successfully parses real CVI .prj file', () => {
    if (!fs.existsSync(testPrjPath)) {
      return; // Skip if test fixture not present
    }
    const prj = parser.parseProject(testPrjPath);
    assert.ok(prj, 'Project should not be null');
    assert.strictEqual(prj.name, 'test_new_prj');
    assert.strictEqual(prj.targetType, 'Executable');
    assert.ok(prj.files.length > 0, 'Project should contain files');

    // Check that source file test.c is included
    const hasTestC = prj.files.some((f: any) => (f.absolutePath || '').toLowerCase().endsWith('test.c'));
    assert.ok(hasTestC, 'Project should contain test.c');
  });

  test('resolves build configuration target path correctly', () => {
    if (!fs.existsSync(testPrjPath)) {
      return;
    }
    const targetDebug = parser.getTargetPath(testPrjPath, 'Debug');
    assert.ok(targetDebug, 'Debug target path should be defined');
    assert.ok(targetDebug.endsWith('.exe'), 'Target path should end with .exe');

    const targetDebug64 = parser.getTargetPath(testPrjPath, 'Debug64');
    assert.ok(targetDebug64, 'Debug64 target path should be defined');
    assert.ok(targetDebug64.endsWith('.exe'), 'Debug64 target should end with .exe');
  });
});
