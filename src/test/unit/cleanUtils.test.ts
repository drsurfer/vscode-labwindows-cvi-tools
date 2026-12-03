import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { executeExtendedClean, matchWorkspaceGlob } from '../../utils/cleanUtils';

describe('CleanUtils and Extended Clean via cvi-clean.json', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-clean-test-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  test('matches wildcards and directory globs correctly', () => {
    const srcDir = path.join(tempDir, 'src', 'generated');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'gen1.c'), '/* test */');
    fs.writeFileSync(path.join(srcDir, 'gen2.c'), '/* test */');
    fs.writeFileSync(path.join(srcDir, 'gen1.h'), '/* test */');
    fs.writeFileSync(path.join(tempDir, 'backup.bak'), 'backup');
    fs.mkdirSync(path.join(tempDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'bin', 'app.exe'), 'exe');

    const bakMatches = matchWorkspaceGlob(tempDir, '*.bak');
    assert.strictEqual(bakMatches.length, 1);
    assert.strictEqual(path.basename(bakMatches[0]), 'backup.bak');

    const cMatches = matchWorkspaceGlob(tempDir, 'src/generated/*.c');
    assert.strictEqual(cMatches.length, 2);

    const binMatches = matchWorkspaceGlob(tempDir, 'bin/');
    assert.strictEqual(binMatches.length, 1);
    assert.strictEqual(path.basename(binMatches[0]), 'bin');
  });

  test('always cleans .build directory even without cvi-clean.json', () => {
    const projectDir = path.join(tempDir, 'myproject');
    const projectBuild = path.join(projectDir, '.build');
    fs.mkdirSync(projectBuild, { recursive: true });
    fs.writeFileSync(path.join(projectBuild, 'artifact.obj'), 'dummy');

    const removed = executeExtendedClean(tempDir, projectDir);
    assert.strictEqual(removed, 1);
    assert.strictEqual(fs.existsSync(projectBuild), false);
  });

  test('cleans isolated .build.<project_name> directory without touching sibling project build directories', () => {
    const sharedDir = path.join(tempDir, 'shared');
    const projA = path.join(sharedDir, 'ProjA.prj');
    const buildA = path.join(sharedDir, '.build.ProjA', 'debug');
    const buildB = path.join(sharedDir, '.build.ProjB', 'debug');
    fs.mkdirSync(buildA, { recursive: true });
    fs.mkdirSync(buildB, { recursive: true });
    fs.writeFileSync(path.join(buildA, 'a.obj'), 'a');
    fs.writeFileSync(path.join(buildB, 'b.obj'), 'b');

    const removed = executeExtendedClean(sharedDir, sharedDir, undefined, projA);
    assert.strictEqual(removed, 1);
    assert.strictEqual(fs.existsSync(path.join(sharedDir, '.build.ProjA')), false, '.build.ProjA must be removed');
    assert.strictEqual(fs.existsSync(buildB), true, 'Sibling .build.ProjB in the same folder must be preserved');
  });

  test('cleans paths configured in .vscode/cvi-clean.json', () => {
    const projectDir = path.join(tempDir, 'myproject');
    const projectBuild = path.join(projectDir, '.build');
    fs.mkdirSync(projectBuild, { recursive: true });

    // Setup .vscode/cvi-clean.json
    const vscodeDir = path.join(tempDir, '.vscode');
    fs.mkdirSync(vscodeDir, { recursive: true });
    const cleanConfig = {
      cleanPaths: [
        'bin/',
        'temp_artifacts/',
        '*.bak',
        'src/generated/*.c',
        'non_existent_folder/'
      ]
    };
    fs.writeFileSync(path.join(vscodeDir, 'cvi-clean.json'), JSON.stringify(cleanConfig, null, 2));

    // Create target files and folders
    const binDir = path.join(tempDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'output.exe'), 'test');

    const tempArtDir = path.join(tempDir, 'temp_artifacts');
    fs.mkdirSync(tempArtDir, { recursive: true });
    fs.writeFileSync(path.join(tempArtDir, 'temp.txt'), 'test');

    const bakFile = path.join(tempDir, 'file.bak');
    fs.writeFileSync(bakFile, 'backup');

    const genDir = path.join(tempDir, 'src', 'generated');
    fs.mkdirSync(genDir, { recursive: true });
    const genFile = path.join(genDir, 'auto.c');
    fs.writeFileSync(genFile, 'int x = 0;');

    const removed = executeExtendedClean(tempDir, projectDir);
    assert.ok(removed >= 5, `Expected at least 5 removed items, got ${removed}`);

    assert.strictEqual(fs.existsSync(projectBuild), false);
    assert.strictEqual(fs.existsSync(binDir), false);
    assert.strictEqual(fs.existsSync(tempArtDir), false);
    assert.strictEqual(fs.existsSync(bakFile), false);
    assert.strictEqual(fs.existsSync(genFile), false);
  });
});
