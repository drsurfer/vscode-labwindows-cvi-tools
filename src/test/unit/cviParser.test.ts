import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { CviParser } from '../../model/cviParser';
import { CviProjectSettingsService } from '../../services/cviProjectSettingsService';
import { buildCompanionCodeWorkspaceDocument } from '../../services/cviWorkspaceService';
import { getProjectBuildDirectory } from '../../utils/pathUtils';
import { MockOutputChannel } from '../mockVscode';

describe('CviParser Unit Tests', () => {
  const parser = new CviParser();
  const testPrjPath = path.resolve(__dirname, '../../../test-fixtures/test_new/test_new_prj.prj');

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

  test('moveFilesToFolderInProject assigns correct Folder Id and generates FolderEx hierarchy', () => {
    if (!fs.existsSync(testPrjPath)) {
      return;
    }
    const tempDir = fs.mkdtempSync(path.join(path.dirname(testPrjPath), '.test_tmp_'));
    const tempPrj = path.join(tempDir, 'test.prj');
    fs.copyFileSync(testPrjPath, tempPrj);

    try {
      // Move File 0001 into a nested folder 'Include Files/Config'
      const moved = parser.moveFilesToFolderInProject(tempPrj, ['File 0001'], 'Include Files/Config');
      assert.strictEqual(moved, 1, 'Should have moved 1 file');

      const content = fs.readFileSync(tempPrj, 'utf8');
      assert.ok(content.includes('Folder = "Include Files/Config"'), 'File 0001 should have Folder set');
      assert.ok(content.includes('Folder Id = '), 'File 0001 must have Folder Id set');

      // Verify the assigned Folder Id matches the index in [Folders]
      const folderIdMatch = content.match(/\[File 0001\][\s\S]*?Folder Id\s*=\s*(\d+)/i);
      assert.ok(folderIdMatch, 'Must find Folder Id on File 0001');
      const folderId = folderIdMatch[1];

      // Verify [Folders] has Folder <id> = "Include Files/Config"
      const folderMatch = content.match(new RegExp(`Folder ${folderId}\\s*=\\s*"Include Files/Config"`, 'i'));
      assert.ok(folderMatch, `[Folders] must contain Folder ${folderId} = "Include Files/Config"`);

      // Verify FolderEx <id> = "Config"
      const folderExMatch = content.match(new RegExp(`FolderEx ${folderId}\\s*=\\s*"Config"`, 'i'));
      assert.ok(folderExMatch, `[Folders] must contain FolderEx ${folderId} = "Config"`);

      // Verify FolderEx <id> Parent exists and points to "Include Files"
      const parentMatch = content.match(new RegExp(`FolderEx ${folderId} Parent\\s*=\\s*(\\d+)`, 'i'));
      assert.ok(parentMatch, 'Nested folder must have FolderEx Parent');
      const parentId = parentMatch[1];
      const parentFolderMatch = content.match(new RegExp(`Folder ${parentId}\\s*=\\s*"Include Files"`, 'i'));
      assert.ok(parentFolderMatch, `Parent folder ID must point to "Include Files"`);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('moveFilesToFolderInProject to root removes Folder Id and sets Not In A Folder', () => {
    if (!fs.existsSync(testPrjPath)) {
      return;
    }
    const tempDir = fs.mkdtempSync(path.join(path.dirname(testPrjPath), '.test_tmp_'));
    const tempPrj = path.join(tempDir, 'test.prj');
    fs.copyFileSync(testPrjPath, tempPrj);

    try {
      // First move to a folder
      parser.moveFilesToFolderInProject(tempPrj, ['File 0001'], 'Source Files');
      let content = fs.readFileSync(tempPrj, 'utf8');
      assert.ok(content.includes('Folder = "Source Files"'));
      assert.ok(/\[File 0001\][\s\S]*?Folder Id\s*=/i.test(content));

      // Now move to root
      const moved = parser.moveFilesToFolderInProject(tempPrj, ['File 0001'], '');
      assert.strictEqual(moved, 1);

      content = fs.readFileSync(tempPrj, 'utf8');
      const file1SectionMatch = content.match(/\[File 0001\][^[]*/i);
      const file1Section = file1SectionMatch ? file1SectionMatch[0] : '';
      assert.ok(file1Section.includes('Folder = "Not In A Folder"'), 'Root file should have Folder = "Not In A Folder"');
      assert.strictEqual(/Folder Id\s*=/i.test(file1Section), false, 'Root file must NOT have Folder Id');

      // Also verify via parseProject
      const parsedPrj = parser.parseProject(tempPrj);
      const file1 = parsedPrj.files.find(f => f.sectionName === 'File 0001');
      assert.strictEqual(file1?.folder, '');
      assert.strictEqual(file1?.folderId, undefined);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('addFilesToProject sets Folder Id when folder is provided and omits it at root', () => {
    if (!fs.existsSync(testPrjPath)) {
      return;
    }
    const tempDir = fs.mkdtempSync(path.join(path.dirname(testPrjPath), '.test_tmp_'));
    const tempPrj = path.join(tempDir, 'test.prj');
    fs.copyFileSync(testPrjPath, tempPrj);

    try {
      const dummyFile1 = path.join(tempDir, 'dummy_folder.h');
      const dummyFile2 = path.join(tempDir, 'dummy_root.h');
      fs.writeFileSync(dummyFile1, '// header 1');
      fs.writeFileSync(dummyFile2, '// header 2');

      // Add dummyFile1 into 'Headers/Special'
      parser.addFilesToProject(tempPrj, [dummyFile1], 'Headers/Special');
      // Add dummyFile2 into root
      parser.addFilesToProject(tempPrj, [dummyFile2], '');

      const content = fs.readFileSync(tempPrj, 'utf8');

      // Check dummyFile1 has Folder and Folder Id
      assert.ok(content.includes('Folder = "Headers/Special"'));
      const dummy1SectionMatch = content.match(/\[File \d+\][^[]*?dummy_folder\.h[^[]*/i);
      const dummy1Section = dummy1SectionMatch ? dummy1SectionMatch[0] : '';
      assert.ok(/Folder Id\s*=\s*\d+/i.test(dummy1Section), 'dummy_folder.h section must have Folder Id');

      // Check dummyFile2 has Folder = "Not In A Folder" and NO Folder Id
      const dummy2SectionMatch = content.match(/\[File \d+\][^[]*?dummy_root\.h[^[]*/i);
      const dummy2Section = dummy2SectionMatch ? dummy2SectionMatch[0] : '';
      assert.ok(dummy2Section.includes('Folder = "Not In A Folder"'));
      assert.strictEqual(/Folder Id\s*=/i.test(dummy2Section), false, 'dummy_root.h must NOT have Folder Id');

      // Check parsed project
      const parsedPrj = parser.parseProject(tempPrj);
      const parsedDummy1 = parsedPrj.files.find(f => (f.relativePath || f.absolutePath || '').includes('dummy_folder.h'));
      assert.strictEqual(parsedDummy1?.folder, 'Headers/Special');
      assert.ok(typeof parsedDummy1?.folderId === 'number');

      const parsedDummy2 = parsedPrj.files.find(f => (f.relativePath || f.absolutePath || '').includes('dummy_root.h'));
      assert.strictEqual(parsedDummy2?.folder, '');
      assert.strictEqual(parsedDummy2?.folderId, undefined);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('concurrentCompiles defaults to host logical cores and is clamped to [1, maxCores]', () => {
    if (!fs.existsSync(testPrjPath)) {
      return;
    }
    const tempDir = fs.mkdtempSync(path.join(path.dirname(testPrjPath), '.test_tmp_concur_'));
    const tempPrj = path.join(tempDir, 'test_concur.prj');
    fs.copyFileSync(testPrjPath, tempPrj);

    try {
      const opts = parser.getNativeBuildOptions(tempPrj, undefined, 'debug');
      const maxCores = Math.max(1, require('os').cpus()?.length || 4);
      assert.ok(opts.concurrentCompiles >= 1, 'Default concurrentCompiles should be at least 1');
      assert.ok(opts.concurrentCompiles <= maxCores, 'Default concurrentCompiles should not exceed maxCores');

      // Test setting invalid 0 -> should clamp to 1
      opts.concurrentCompiles = 0;
      parser.setNativeBuildOptions(tempPrj, undefined, 'debug', opts);
      const reloaded1 = parser.getNativeBuildOptions(tempPrj, undefined, 'debug');
      assert.ok(reloaded1.concurrentCompiles >= 1, 'concurrentCompiles should never be 0');

      // Test setting excessive 999 -> should clamp to maxCores
      opts.concurrentCompiles = 999;
      parser.setNativeBuildOptions(tempPrj, undefined, 'debug', opts);
      const reloaded2 = parser.getNativeBuildOptions(tempPrj, undefined, 'debug');
      assert.strictEqual(reloaded2.concurrentCompiles, maxCores, 'concurrentCompiles should be clamped to maxCores');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('parses [Include Paths] section with relative and absolute paths', () => {
    const tempDir = fs.mkdtempSync(path.join(process.cwd(), '.test_tmp_inc_'));
    const tempPrj = path.join(tempDir, 'test_inc.prj');
    const prjContent = [
      '[Project Header]',
      'Version = 2000',
      'Target Type = "Executable"',
      '',
      '[Include Paths]',
      'Include Path 1 Is Rel = True',
      'Include Path 1 Rel To = "Project"',
      'Include Path 1 Rel Path = "../_MegaLib"',
      'Include Path 1 = "/d/Megaris/dev_CVI/_MegaLib"',
      'Include Path 2 Is Rel = False',
      'Include Path 2 = "/c/program files (x86)/national instruments/cvi2013/sdk/lib"',
      ''
    ].join('\r\n');
    fs.writeFileSync(tempPrj, prjContent, 'utf8');

    try {
      const prj = parser.parseProject(tempPrj);
      assert.ok(Array.isArray(prj.includePaths), 'includePaths should be an array');
      assert.strictEqual(prj.includePaths.length, 2);
      assert.strictEqual(prj.includePaths[0], path.resolve(tempDir, '../_MegaLib'));
      assert.strictEqual(prj.includePaths[1].toLowerCase(), path.normalize('c:/program files (x86)/national instruments/cvi2013/sdk/lib').toLowerCase());
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('preserves CVI 2017 Version = 1700 formatVersion without injecting 2020 Encoding key on save', () => {
    const srcPrj = path.resolve(__dirname, '../../../test-fixtures/exe_2017/Test.prj');
    const srcCws = path.resolve(__dirname, '../../../test-fixtures/exe_2017/test.cws');
    if (!fs.existsSync(srcPrj) || !fs.existsSync(srcCws)) {
      return;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi2017_roundtrip_'));
    const tempPrj = path.join(tempDir, 'Test.prj');
    const tempCws = path.join(tempDir, 'test.cws');
    fs.copyFileSync(srcPrj, tempPrj);
    fs.copyFileSync(srcCws, tempCws);

    try {
      const parsedPrj = parser.parseProject(tempPrj);
      const parsedCws = parser.parseWorkspace(tempCws);
      const standalone = parser.parseStandaloneProject(tempPrj);

      assert.strictEqual(parsedPrj.formatVersion, 1700);
      assert.strictEqual(parsedCws.formatVersion, 1700);
      assert.strictEqual(standalone.formatVersion, 1700);

      const opts = parser.getNativeBuildOptions(tempPrj, tempCws, 'debug');
      assert.strictEqual(opts.debuggingLevel, 'Extended');
      parser.setNativeBuildOptions(tempPrj, tempCws, 'debug', { ...opts, debuggingLevel: 'Standard' });

      const targetSettings = parser.getNativeTargetSettings(tempPrj, 'debug');
      assert.strictEqual(targetSettings.usingLoadExternalModule, true);
      parser.setNativeTargetSettings(tempPrj, 'debug', targetSettings);

      const savedPrj = fs.readFileSync(tempPrj, 'latin1');
      const savedCws = fs.readFileSync(tempCws, 'latin1');
      assert.ok(savedPrj.includes('Version = 1700'), 'Modified .prj must preserve Version = 1700');
      assert.ok(savedCws.includes('Version = 1700'), 'Modified .cws must preserve Version = 1700');
      assert.ok(!/^Encoding\s*=/m.test(savedPrj), 'Modified 2017 .prj must not inject Encoding = key');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('buildCompanionCodeWorkspaceDocument includes multi-project folders, extension recommendations, and preserves user settings', () => {
    const cwsPath = 'D:\\Work\\MainSuite\\Suite.cws';
    const workspace = {
      path: cwsPath,
      name: 'Suite',
      activeProjectIndex: 1,
      projects: [
        {
          index: 1,
          name: 'App',
          relativePath: 'App\\App.prj',
          absolutePath: 'D:\\Work\\MainSuite\\App\\App.prj',
          exists: true
        },
        {
          index: 2,
          name: 'SharedLib',
          relativePath: '..\\SharedLib\\SharedLib.prj',
          absolutePath: 'D:\\Work\\SharedLib\\SharedLib.prj',
          exists: true
        }
      ]
    };

    const existingJson = JSON.stringify({
      folders: [{ name: 'CustomDocs', path: '../Docs' }],
      settings: { 'editor.tabSize': 4 },
      launch: {
        version: '0.2.0',
        configurations: [
          { name: 'Stale CVI', type: 'cvi', request: 'launch' },
          { name: 'Custom Script', type: 'node', request: 'launch' }
        ]
      },
      extensions: { recommendations: ['ms-vscode.hexeditor'] }
    });

    const singleRootDoc = buildCompanionCodeWorkspaceDocument(cwsPath, workspace, 'windows1252', existingJson, 'Debug64');
    assert.strictEqual(singleRootDoc.folders[0].name, 'Suite');
    assert.strictEqual(singleRootDoc.folders[0].path, '.');
    assert.strictEqual(
      singleRootDoc.folders.some((f) => f.path === '../SharedLib'),
      false,
      'External sibling .prj directory must be excluded by default to avoid recurring Workspace Trust prompts'
    );
    assert.ok(singleRootDoc.folders.some((f) => f.path === '../Docs'), 'Existing user folder must be preserved');

    const multiRootDoc = buildCompanionCodeWorkspaceDocument(cwsPath, workspace, 'windows1252', existingJson, 'Debug64', true);
    assert.strictEqual(multiRootDoc.folders[0].name, 'Suite');
    assert.strictEqual(multiRootDoc.folders[0].path, '.');
    assert.ok(multiRootDoc.folders.some((f) => f.path === '../SharedLib'), 'External sibling .prj directory must be included when opted in');
    assert.ok(multiRootDoc.folders.some((f) => f.path === '../Docs'), 'Existing user folder must be preserved');
    assert.strictEqual(singleRootDoc.settings['editor.tabSize'], 4);
    assert.strictEqual(singleRootDoc.settings['files.encoding'], 'windows1252');
    assert.strictEqual(singleRootDoc.settings['debug.showInStatusBar'], 'never');
    assert.strictEqual(singleRootDoc.settings['C_Cpp.configurationWarnings'], 'disabled');
    assert.strictEqual(singleRootDoc.settings['C_Cpp.default.cppStandard'], 'c++14');
    assert.strictEqual(singleRootDoc.settings['labwindowsCvi.workspaceFile'], 'Suite.cws');
    assert.strictEqual(singleRootDoc.launch.version, '0.2.0');
    assert.strictEqual(singleRootDoc.launch.configurations.length, 2, 'Managed CVI config should replace stale CVI entry while preserving user configs');
    assert.deepStrictEqual(singleRootDoc.launch.configurations[0], { name: 'Debug App (Debug64)', type: 'cvi', request: 'launch' });
    assert.deepStrictEqual(singleRootDoc.launch.configurations[1], { name: 'Custom Script', type: 'node', request: 'launch' });
    assert.ok(singleRootDoc.extensions.recommendations.includes('drsurfer.labwindows-cvi-tools'));
    assert.ok(singleRootDoc.extensions.recommendations.includes('ms-vscode.cpptools'));
    assert.ok(singleRootDoc.extensions.recommendations.includes('ms-vscode.hexeditor'));
  });

  test('reads and writes native .cws [Build Dependencies xxxx] and resolves build order without creating labwindows-cvi-build.json', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-deps-cws-'));
    try {
      const libPrj = path.join(tmpDir, 'LibA.prj');
      const appPrj = path.join(tmpDir, 'AppMain.prj');
      const cwsPath = path.join(tmpDir, 'Suite.cws');
      fs.writeFileSync(libPrj, '[Project Header]\nVersion = 2000\nTarget Type = "Static Library"\n', 'utf8');
      fs.writeFileSync(appPrj, '[Project Header]\nVersion = 2000\nTarget Type = "Executable"\n', 'utf8');
      fs.writeFileSync(
        cwsPath,
        [
          '[Workspace Header]',
          'Version = 2000',
          'Number of Projects = 2',
          'Active Project = 2',
          'Project 0001 = "LibA.prj"',
          'Project 0002 = "AppMain.prj"',
          '',
          '[Build Dependencies 0001]',
          'Number of Dependencies = 0',
          '',
          '[Build Dependencies 0002]',
          'Number of Dependencies = 1',
          'Dependency 0001 = 1',
          ''
        ].join('\n'),
        'utf8'
      );

      assert.deepStrictEqual(parser.getWorkspaceBuildDependencies(cwsPath, 1), []);
      assert.deepStrictEqual(parser.getWorkspaceBuildDependencies(cwsPath, 2), [1]);

      const workspace = parser.parseWorkspace(cwsPath);
      const fakeWorkspaces = {
        currentWorkspace: workspace,
        activeProjectRef: workspace.projects[1]
      } as any;
      const mainOut = new MockOutputChannel('CVI');
      const traceOut = new MockOutputChannel('CVI Build Trace');
      const settingsSvc = new CviProjectSettingsService(fakeWorkspaces, parser, mainOut as any, traceOut as any);
      const order = settingsSvc.getBuildOrder(workspace.projects[1]);
      assert.deepStrictEqual(order.map((p) => p.name), ['LibA', 'AppMain']);

      // Save dependencies natively back into .cws (clear then set AppMain -> LibA)
      const currentSettings = settingsSvc.getSettings(workspace.projects[1], 'debug');
      settingsSvc.setSettings(workspace.projects[1], { ...currentSettings, dependencies: [] }, 'debug');
      assert.deepStrictEqual(parser.getWorkspaceBuildDependencies(cwsPath, 2), []);

      const libKey = settingsSvc.dependencyKey(workspace.projects[0]);
      settingsSvc.setSettings(workspace.projects[1], { ...currentSettings, dependencies: [libKey] }, 'debug');
      assert.deepStrictEqual(parser.getWorkspaceBuildDependencies(cwsPath, 2), [1]);
      assert.strictEqual(
        mainOut.lines.some((line) => line.includes('Project build settings saved natively')),
        false,
        'Native settings save message must not be emitted to main output channel'
      );
      assert.ok(
        traceOut.lines.some((line) => line.includes('Project build settings saved natively: AppMain')),
        'Native settings save message should go to trace channel'
      );

      const cwsText = fs.readFileSync(cwsPath, 'utf8');
      assert.ok(cwsText.includes('Number of Dependencies = 1'));
      assert.ok(cwsText.includes('Dependency 0001 = 1'));
      assert.strictEqual(
        fs.existsSync(path.join(tmpDir, '.vscode', 'labwindows-cvi-build.json')),
        false,
        'Native CWS dependency storage must not create .vscode/labwindows-cvi-build.json'
      );
      assert.strictEqual(
        getProjectBuildDirectory(appPrj, 'debug'),
        path.join(tmpDir, '.build.AppMain', 'debug'),
        'Build output directory must be isolated per project name'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('moveProjectBefore and removeProjectFromWorkspace remap .cws indices, collapsed flags, active project, and dependencies', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-reorder-cws-'));
    try {
      const prjA = path.join(tmpDir, 'Alpha.prj');
      const prjB = path.join(tmpDir, 'Beta.prj');
      const prjC = path.join(tmpDir, 'Gamma.prj');
      const cwsPath = path.join(tmpDir, 'Suite.cws');
      for (const p of [prjA, prjB, prjC]) {
        fs.writeFileSync(p, '[Project Header]\nVersion = 2000\nTarget Type = "Executable"\n', 'utf8');
      }
      fs.writeFileSync(
        cwsPath,
        [
          '[Workspace Header]',
          'Version = 2000',
          'Number of Projects = 3',
          'Project 0001 = "Alpha.prj"',
          'Project 0001 Collapsed = True',
          'Project 0002 = "Beta.prj"',
          'Project 0002 Folder "Source Files" Collapsed = False',
          'Project 0003 = "Gamma.prj"',
          'Active Project = 2',
          '',
          '[Project Header 0001]',
          'Tag = "A"',
          '',
          '[Build Dependencies 0001]',
          'Number of Dependencies = 0',
          '',
          '[Project Header 0002]',
          'Tag = "B"',
          '',
          '[Build Dependencies 0002]',
          'Number of Dependencies = 1',
          'Dependency 0001 = 1',
          '',
          '[Default Build Config 0002 Debug]',
          'Generate Browse Info = True',
          '',
          '[Project Header 0003]',
          'Tag = "C"',
          '',
          '[Build Dependencies 0003]',
          'Number of Dependencies = 2',
          'Dependency 0001 = 1',
          'Dependency 0002 = 2',
          ''
        ].join('\r\n'),
        'utf8'
      );

      // Move Project 3 (Gamma) before Project 1 (Alpha) -> [Gamma(1), Alpha(2), Beta(3)]
      assert.strictEqual(parser.moveProjectBefore(cwsPath, 3, 1), true);
      let ws = parser.parseWorkspace(cwsPath);
      assert.deepStrictEqual(ws.projects.map((p) => p.name), ['Gamma', 'Alpha', 'Beta']);
      assert.strictEqual(ws.activeProjectIndex, 3, 'Active Project (was Beta=2) should track moved index 3');
      assert.deepStrictEqual(parser.getWorkspaceBuildDependencies(cwsPath, 1), [2, 3], 'Gamma should now depend on Alpha(2) and Beta(3)');
      assert.deepStrictEqual(parser.getWorkspaceBuildDependencies(cwsPath, 2), [], 'Alpha should have 0 deps');
      assert.deepStrictEqual(parser.getWorkspaceBuildDependencies(cwsPath, 3), [2], 'Beta should depend on Alpha(2)');

      let raw = fs.readFileSync(cwsPath, 'utf8');
      assert.ok(raw.includes('Project 0002 Collapsed = True'), 'Alpha collapsed flag must move to 0002');
      assert.ok(raw.includes('Project 0003 Folder "Source Files" Collapsed = False'), 'Beta folder collapsed flag must move to 0003');
      assert.ok(raw.includes('[Default Build Config 0003 Debug]'), 'Per-project config section must move with Beta to 0003');

      // Move Project 1 (Gamma) to the end (targetIndex = undefined) -> [Alpha(1), Beta(2), Gamma(3)]
      assert.strictEqual(parser.moveProjectBefore(cwsPath, 1, undefined), true);
      ws = parser.parseWorkspace(cwsPath);
      assert.deepStrictEqual(ws.projects.map((p) => p.name), ['Alpha', 'Beta', 'Gamma']);
      assert.strictEqual(ws.activeProjectIndex, 2);
      assert.deepStrictEqual(parser.getWorkspaceBuildDependencies(cwsPath, 3), [1, 2]);

      // Remove Project 2 (Beta) -> [Alpha(1), Gamma(2)], Gamma dep on Beta dropped, dep on Alpha(1) kept
      parser.removeProjectFromWorkspace(cwsPath, 2);
      ws = parser.parseWorkspace(cwsPath);
      assert.deepStrictEqual(ws.projects.map((p) => p.name), ['Alpha', 'Gamma']);
      assert.deepStrictEqual(parser.getWorkspaceBuildDependencies(cwsPath, 2), [1]);
      raw = fs.readFileSync(cwsPath, 'utf8');
      assert.strictEqual(raw.includes('0003'), false, 'No stale 0003 sections or entries should remain after removal');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
