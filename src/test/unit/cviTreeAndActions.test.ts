import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import '../setup';
import { mockVscode } from '../setup';
import * as vscode from 'vscode';
import { QuickActionsView } from '../../views/quickActionsView';
import { CviTreeProvider } from '../../providers/cviTreeProvider';
import { CviWorkspace, CviWorkspaceProjectRef, CviProject } from '../../model/types';

describe('CVI Tree Ordering & QuickActionsView Unit Tests', () => {
  test('case-insensitive natural alphabetical sort for files', () => {
    const rawFiles = [
      { name: 'z_last.h' },
      { name: 'alpha.c' },
      { name: 'Alpha1.c' },
      { name: 'ALPHA0.c' },
      { name: 'beta.c' },
      { name: 'Beta.h' },
      { name: '10_header.h' },
      { name: '2_header.h' }
    ];

    const sorted = [...rawFiles].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
    );

    const sortedNames = sorted.map((f) => f.name);
    assert.deepStrictEqual(sortedNames, [
      '2_header.h',
      '10_header.h',
      'alpha.c',
      'ALPHA0.c',
      'Alpha1.c',
      'beta.c',
      'Beta.h',
      'z_last.h'
    ]);
  });

  test('QuickActionsView generates 3-level structure with Build and Run top-level items', () => {
    // Mock CviWorkspaceService
    const mockWorkspace: CviWorkspace = {
      name: 'SampleWorkspace',
      path: 'C:\\test\\sample.cws',
      activeProjectIndex: 0,
      projects: [
        {
          index: 0,
          name: 'ProjectA',
          relativePath: 'ProjectA.prj',
          absolutePath: 'C:\\test\\ProjectA.prj',
          exists: true
        },
        {
          index: 1,
          name: 'ProjectB',
          relativePath: 'ProjectB.prj',
          absolutePath: 'C:\\test\\ProjectB.prj',
          exists: true
        }
      ]
    };

    const mockProjectA: CviProject = {
      name: 'ProjectA',
      path: 'C:\\test\\ProjectA.prj',
      targetType: 'Executable',
      folders: [],
      files: []
    };

    const mockWorkspaces: any = {
      currentWorkspace: mockWorkspace,
      activeProjectRef: mockWorkspace.projects[0],
      getProject: (ref: CviWorkspaceProjectRef) => (ref.name === 'ProjectA' ? mockProjectA : undefined),
      onDidChange: () => ({ dispose: () => {} })
    };

    const mockBuilds: any = {
      buildMode: 'debug',
      isBuilding: false,
      onDidChangeBuilding: () => ({ dispose: () => {} })
    };

    const mockProjectSettings: any = {
      getSettings: () => ({
        preBuildActions: [],
        customBuildActions: [],
        postBuildActions: [],
        dependencies: [],
        run: { arguments: '', workingDirectory: '', environmentOptions: '', externalProcessPath: '' }
      }),
      getRunOptions: () => ({ arguments: '', workingDirectory: '', environmentOptions: '', externalProcessPath: '' })
    };

    const view = new QuickActionsView(mockWorkspaces, mockBuilds, mockProjectSettings);

    // Root children: must contain 'Build', 'Run', and 'Tools' (no legacy root summary node)
    const rootChildren = view.getChildren();
    assert.strictEqual(rootChildren.length, 3, 'Should have Build, Run, and Tools top-level categories');
    assert.strictEqual(rootChildren[0].label, 'Build');
    assert.strictEqual(rootChildren[1].label, 'Run');
    assert.strictEqual(rootChildren[2].label, 'Tools');

    const toolsChildren = view.getChildren(rootChildren[2]);
    assert.deepStrictEqual(
      toolsChildren.map((c) => c.command?.command),
      [
        'labwindowsCvi.context.openCharacterTable',
        'labwindowsCvi.context.insertColorValue',
        'labwindowsCvi.context.openDigitalFilterDesigner',
        'labwindowsCvi.context.openNumberConverter',
        'labwindowsCvi.context.openTruthTableDesigner'
      ]
    );

    // Build children
    const buildChildren = view.getChildren(rootChildren[0]);
    const buildLabels = buildChildren.map((c) => c.label);

    assert.ok(buildLabels.includes('Configuration'), 'Build should have Configuration');
    assert.ok(buildLabels.includes('Target type'), 'Build should have Target type');
    assert.ok(buildLabels.includes('Build'), 'Build should have Build');
    assert.ok(buildLabels.includes('Rebuild'), 'Build should have Rebuild');
    assert.ok(buildLabels.includes('Clean'), 'Build should have Clean');
    assert.ok(buildLabels.includes('Project only'), 'Build should have Project only');
    assert.ok(buildLabels.includes('Cancel build'), 'Build should have Cancel build');
    assert.ok(buildLabels.includes('Batch build'), 'Build should have Batch build');
    assert.ok(buildLabels.includes('Build Steps'), 'Build should have Build Steps');
    assert.ok(buildLabels.includes('Project Dependencies'), 'Build should have Project Dependencies');

    // Make sure 'Prerequisite Check' is NOT in build children
    assert.ok(!buildLabels.includes('Prerequisite Check'), 'Prerequisite Check must be removed from Actions tree');

    // Project only sub-menu with 2 projects in workspace: should be active
    const projectOnlyNode = buildChildren.find((c) => c.label === 'Project only');
    assert.ok(projectOnlyNode, 'Project only node should exist');
    assert.strictEqual(projectOnlyNode.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);

    const projectOnlyChildren = view.getChildren(projectOnlyNode);
    const subLabels = projectOnlyChildren.map((c) => c.label);
    assert.deepStrictEqual(subLabels, ['Build Project', 'Rebuild Project', 'Clean Project']);

    // Run children
    const runChildren = view.getChildren(rootChildren[1]);
    const runLabels = runChildren.map((c) => c.label);
    assert.strictEqual(runLabels[0], 'Run', 'First item under Run must be Run');
    assert.strictEqual(runLabels[1], 'Debug', 'Second item under Run must be Debug');
    assert.ok(runLabels.includes('Command line'));
    assert.ok(runLabels.includes('Working directory'));
    assert.ok(runLabels.includes('Environment'));

    view.dispose();
  });

  test('QuickActionsView exposes Tools submenu even without a loaded workspace', () => {
    const view = new QuickActionsView(
      { currentWorkspace: undefined, activeProjectRef: undefined, onDidChange: () => ({ dispose: () => {} }) } as any,
      { buildMode: 'debug', isBuilding: false, onDidChangeBuilding: () => ({ dispose: () => {} }) } as any,
      { getSettings: () => ({}) } as any
    );
    const roots = view.getChildren();
    const tools = roots.find((n) => n.label === 'Tools');
    assert.ok(tools, 'Tools category must be visible even without a workspace');
    assert.strictEqual(view.getChildren(tools).length, 5);
    view.dispose();
  });

  test('QuickActionsView Run and Debug reflect .exe presence, target type, and Debug vs Release', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-quick-run-'));
    const exePrjPath = path.join(tmpDir, 'MyApp.prj');
    const exeOutPath = path.join(tmpDir, 'MyApp_dbg.exe');
    fs.writeFileSync(
      exePrjPath,
      [
        '[Project Header]',
        'Version = 2000',
        'Target Type = "Executable"',
        '[Create Executable]',
        'Executable File_Debug Rel Path = "MyApp_dbg.exe"',
        'Executable File_Release Rel Path = "MyApp_rel.exe"'
      ].join('\n'),
      'utf8'
    );

    const ws: CviWorkspace = {
      name: 'RunSuite',
      path: path.join(tmpDir, 'RunSuite.cws'),
      activeProjectIndex: 0,
      projects: [{ index: 0, name: 'MyApp', relativePath: 'MyApp.prj', absolutePath: exePrjPath, exists: true }]
    };

    let targetType = 'Executable';
    let buildMode = 'debug';
    const mockWorkspaces: any = {
      currentWorkspace: ws,
      activeProjectRef: ws.projects[0],
      getProject: () => ({ name: 'MyApp', path: exePrjPath, targetType, folders: [], files: [] }),
      onDidChange: () => ({ dispose: () => {} })
    };
    const mockBuilds: any = {
      get buildMode() { return buildMode; },
      isBuilding: false,
      onDidChangeBuilding: () => ({ dispose: () => {} })
    };
    const mockProjectSettings: any = {
      getSettings: () => ({
        preBuildActions: [],
        customBuildActions: [],
        postBuildActions: [],
        dependencies: [],
        run: { arguments: '', workingDirectory: '', environmentOptions: '', externalProcessPath: '' }
      })
    };

    const view = new QuickActionsView(mockWorkspaces, mockBuilds, mockProjectSettings);
    try {
      // 1. EXE Debug when .exe does NOT exist yet -> Run locked, Debug enabled
      let runChildren = view.getChildren(view.getChildren()[1]);
      assert.strictEqual(runChildren[0].label, 'Run');
      assert.strictEqual(runChildren[0].icon, 'lock');
      assert.strictEqual(runChildren[0].command, undefined);
      assert.ok(runChildren[0].description?.includes('MyApp_dbg.exe'));

      assert.strictEqual(runChildren[1].label, 'Debug');
      assert.strictEqual(runChildren[1].icon, 'bug');
      assert.strictEqual(runChildren[1].description, 'MyApp_dbg.exe');
      assert.strictEqual(runChildren[1].command?.command, 'labwindowsCvi.debugWithVsCode');

      // 2. EXE Debug when .exe DOES exist -> both Run and Debug enabled
      fs.writeFileSync(exeOutPath, 'MZ', 'utf8');
      runChildren = view.getChildren(view.getChildren()[1]);
      assert.strictEqual(runChildren[0].label, 'Run');
      assert.strictEqual(runChildren[0].icon, 'play');
      assert.strictEqual(runChildren[0].description, 'MyApp_dbg.exe');
      assert.strictEqual(runChildren[0].command?.command, 'labwindowsCvi.run');

      // 3. Release mode -> Debug locked, Run shows release exe
      buildMode = 'release';
      fs.writeFileSync(path.join(tmpDir, 'MyApp_rel.exe'), 'MZ', 'utf8');
      runChildren = view.getChildren(view.getChildren()[1]);
      assert.strictEqual(runChildren[0].icon, 'play');
      assert.strictEqual(runChildren[0].description, 'MyApp_rel.exe');
      assert.strictEqual(runChildren[1].icon, 'lock');
      assert.strictEqual(runChildren[1].command, undefined);

      // 4. Static Library / DLL -> both Run and Debug disabled with lock icon
      targetType = 'Static Library';
      buildMode = 'debug';
      runChildren = view.getChildren(view.getChildren()[1]);
      assert.strictEqual(runChildren[0].icon, 'lock');
      assert.strictEqual(runChildren[0].command, undefined);
      assert.ok(runChildren[0].description?.includes('Static Library'));
      assert.strictEqual(runChildren[1].icon, 'lock');
      assert.strictEqual(runChildren[1].command, undefined);
      assert.ok(runChildren[1].description?.includes('Static Library'));
    } finally {
      view.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('QuickActionsView disables Project only when workspace has a single project', () => {
    const singleProjWorkspace: CviWorkspace = {
      name: 'SingleWorkspace',
      path: 'C:\\test\\single.cws',
      activeProjectIndex: 0,
      projects: [
        {
          index: 0,
          name: 'OnlyProject',
          relativePath: 'OnlyProject.prj',
          absolutePath: 'C:\\test\\OnlyProject.prj',
          exists: true
        }
      ]
    };

    const mockWorkspaces: any = {
      currentWorkspace: singleProjWorkspace,
      activeProjectRef: singleProjWorkspace.projects[0],
      getProject: () => ({ name: 'OnlyProject', path: 'C:\\test\\OnlyProject.prj', targetType: 'Executable', folders: [], files: [] }),
      onDidChange: () => ({ dispose: () => {} })
    };

    const mockBuilds: any = {
      buildMode: 'debug',
      isBuilding: false,
      onDidChangeBuilding: () => ({ dispose: () => {} })
    };

    const mockProjectSettings: any = {
      getSettings: () => ({
        preBuildActions: [],
        customBuildActions: [],
        postBuildActions: [],
        dependencies: [],
        run: { arguments: '', workingDirectory: '', environmentOptions: '', externalProcessPath: '' }
      }),
      getRunOptions: () => ({ arguments: '', workingDirectory: '', environmentOptions: '', externalProcessPath: '' })
    };

    const view = new QuickActionsView(mockWorkspaces, mockBuilds, mockProjectSettings);
    const rootChildren = view.getChildren();
    const buildChildren = view.getChildren(rootChildren[0]);
    const projectOnlyNode = buildChildren.find((c) => c.label === 'Project only');

    assert.ok(projectOnlyNode, 'Project only node should exist');
    assert.strictEqual(projectOnlyNode.collapsibleState, vscode.TreeItemCollapsibleState.None, 'Project only should not be expandable when disabled');
    assert.ok(projectOnlyNode.description?.includes('Disabled'), 'Description should indicate disabled state');

    view.dispose();
  });

  test('QuickActionsView exposes Tools submenu even without a loaded workspace', () => {
    const view = new QuickActionsView(
      { currentWorkspace: undefined, activeProjectRef: undefined, onDidChange: () => ({ dispose: () => {} }) } as any,
      { buildMode: 'debug', isBuilding: false, onDidChangeBuilding: () => ({ dispose: () => {} }) } as any,
      { getSettings: () => ({}) } as any
    );
    const roots = view.getChildren();
    const tools = roots.find((n) => n.label === 'Tools');
    assert.ok(tools, 'Tools category must be visible even without a workspace');
    assert.strictEqual(view.getChildren(tools).length, 5);
    view.dispose();
  });

  test('QuickActionsView places Compile <file.c> before Build and disables it when no .c file is active', () => {
    const origEditor = (vscode.window as any).activeTextEditor;
    const origOnChange = (vscode.window as any).onDidChangeActiveTextEditor;
    const emitter = new vscode.EventEmitter<any>();
    (vscode.window as any).onDidChangeActiveTextEditor = emitter.event;
    (vscode.window as any).activeTextEditor = undefined;

    const ws: CviWorkspace = {
      name: 'SingleWorkspace',
      path: 'C:\\test\\single.cws',
      activeProjectIndex: 0,
      projects: [{ index: 0, name: 'OnlyProject', relativePath: 'OnlyProject.prj', absolutePath: 'C:\\test\\OnlyProject.prj', exists: true }]
    };
    const mockWorkspaces: any = {
      currentWorkspace: ws,
      activeProjectRef: ws.projects[0],
      getProject: () => ({ name: 'OnlyProject', path: 'C:\\test\\OnlyProject.prj', targetType: 'Executable', folders: [], files: [] }),
      onDidChange: () => ({ dispose: () => {} })
    };
    const mockBuilds: any = {
      buildMode: 'debug64',
      isBuilding: false,
      onDidChangeBuilding: () => ({ dispose: () => {} })
    };
    const mockProjectSettings: any = {
      getSettings: () => ({
        preBuildActions: [],
        customBuildActions: [],
        postBuildActions: [],
        dependencies: [],
        run: { arguments: '', workingDirectory: '', environmentOptions: '', externalProcessPath: '' }
      })
    };

    try {
      const view = new QuickActionsView(mockWorkspaces, mockBuilds, mockProjectSettings);
      let refreshCount = 0;
      const disp = view.onDidChangeTreeData(() => { refreshCount++; });

      // 1. No active editor -> disabled before Build
      let buildChildren = view.getChildren(view.getChildren()[0]);
      let compileIdx = buildChildren.findIndex((c) => c.label === 'Compile active file');
      let buildIdx = buildChildren.findIndex((c) => c.label === 'Build');
      assert.ok(compileIdx >= 0 && buildIdx > compileIdx, 'Compile item must appear immediately before Build');
      assert.strictEqual(buildChildren[compileIdx].icon, 'lock');
      assert.strictEqual(buildChildren[compileIdx].command, undefined);

      // 2. Active .h file -> still disabled
      (vscode.window as any).activeTextEditor = { document: { uri: { scheme: 'file', fsPath: 'C:\\test\\hdr.h' }, fileName: 'C:\\test\\hdr.h' } };
      emitter.fire((vscode.window as any).activeTextEditor);
      assert.strictEqual(refreshCount, 1);
      buildChildren = view.getChildren(view.getChildren()[0]);
      compileIdx = buildChildren.findIndex((c) => c.label === 'Compile active file');
      assert.ok(compileIdx >= 0);
      assert.strictEqual(buildChildren[compileIdx].icon, 'lock');
      assert.strictEqual(buildChildren[compileIdx].command, undefined);

      // 3. Active .c file -> enabled with explicit "Compile controller_rsp.c" label before Build
      (vscode.window as any).activeTextEditor = {
        document: { uri: { scheme: 'file', fsPath: 'C:\\test\\controller_rsp.c' }, fileName: 'C:\\test\\controller_rsp.c' }
      };
      emitter.fire((vscode.window as any).activeTextEditor);
      assert.strictEqual(refreshCount, 2);
      buildChildren = view.getChildren(view.getChildren()[0]);
      compileIdx = buildChildren.findIndex((c) => c.label === 'Compile controller_rsp.c');
      buildIdx = buildChildren.findIndex((c) => c.label === 'Build');
      assert.ok(compileIdx >= 0 && buildIdx > compileIdx, 'Explicit Compile <file.c> node must appear before Build');
      assert.strictEqual(buildChildren[compileIdx].icon, 'file-binary');
      assert.strictEqual(buildChildren[compileIdx].command?.command, 'labwindowsCvi.compileFile');

      disp.dispose();
      view.dispose();
      emitter.dispose();
    } finally {
      (vscode.window as any).activeTextEditor = origEditor;
      (vscode.window as any).onDidChangeActiveTextEditor = origOnChange;
    }
  });

  test('scanCFunctions anchors variable declarations past leading comment blocks (test-fixtures/test_new/test.c panelHandle -> line 26)', () => {
    const origSymbolKind = (mockVscode as any).SymbolKind;
    (mockVscode as any).SymbolKind = origSymbolKind ?? { Constant: 13, Variable: 12, Function: 11, Method: 5, Constructor: 8 };
    try {
      const { scanCFunctions } = require('../../services/cviSymbolService');
      const testCPath = path.resolve(__dirname, '../../../test-fixtures/test_new/test.c');
      if (fs.existsSync(testCPath)) {
        const source = fs.readFileSync(testCPath, 'utf8');
        const symbols = scanCFunctions(source, testCPath);
        const panelHandleSym = symbols.find((s: any) => s.name === 'panelHandle');
        assert.ok(panelHandleSym, 'panelHandle variable symbol must be discovered');
        assert.strictEqual(panelHandleSym.line, 25, 'panelHandle is on line 26 (0-based 25), not inside comment banner line 17');
        assert.strictEqual(panelHandleSym.character, 11, 'panelHandle character offset must point at identifier');
      }

      // Verify substring-in-keyword and comma-separated variable positioning with preceding comments
      const edgeSource = [
        '// leading comment 1',
        '// leading comment 2',
        '/* block comment',
        '   spanning lines */',
        '',
        'static int i = 0, cnt = 1;'
      ].join('\n');
      const edgeSymbols = scanCFunctions(edgeSource, 'edge.c');
      const symI = edgeSymbols.find((s: any) => s.name === 'i');
      const symCnt = edgeSymbols.find((s: any) => s.name === 'cnt');
      assert.strictEqual(symI?.line, 5);
      assert.strictEqual(symI?.character, 11, 'i must resolve to variable identifier, not "static"/"int"');
      assert.strictEqual(symCnt?.line, 5);
      assert.strictEqual(symCnt?.character, 18);
    } finally {
      (mockVscode as any).SymbolKind = origSymbolKind;
    }
  });

  test('CviTreeProvider supports dragging and dropping ProjectNodes to reorder workspace projects', async () => {
    const movedCalls: Array<{ sourceIndex: number; targetIndex: number | undefined }> = [];
    const workspace: CviWorkspace = {
      name: 'Suite',
      path: 'C:\\Work\\Suite.cws',
      activeProjectIndex: 1,
      projects: [
        { index: 1, name: 'Alpha', relativePath: 'Alpha.prj', absolutePath: 'C:\\Work\\Alpha.prj', exists: true },
        { index: 2, name: 'Beta', relativePath: 'Beta.prj', absolutePath: 'C:\\Work\\Beta.prj', exists: true },
        { index: 3, name: 'Gamma', relativePath: 'Gamma.prj', absolutePath: 'C:\\Work\\Gamma.prj', exists: true }
      ]
    };
    const fakeWorkspaces: any = {
      currentWorkspace: workspace,
      onDidChange: () => ({ dispose() {} }),
      moveProjectBefore: async (sourceIndex: number, targetIndex: number | undefined) => {
        movedCalls.push({ sourceIndex, targetIndex });
      }
    };
    const provider = new CviTreeProvider(fakeWorkspaces);

    const store = new Map<string, any>();
    const fakeTransfer: any = {
      set: (mime: string, item: any) => store.set(mime, item),
      get: (mime: string) => store.get(mime)
    };
    const cancelToken: any = { isCancellationRequested: false };

    const gammaNode: any = { kind: 'project', ref: workspace.projects[2] };
    const alphaNode: any = { kind: 'project', ref: workspace.projects[0] };
    const rootNode: any = { kind: 'workspace' };

    provider.handleDrag([gammaNode], fakeTransfer, cancelToken);
    assert.strictEqual(store.size, 1, 'Dragging a ProjectNode in a multi-project .cws must set transfer data');

    // Drop Gamma(3) onto Alpha(1) -> moveProjectBefore(3, 1)
    await provider.handleDrop(alphaNode, fakeTransfer, cancelToken);
    // Drag Alpha(1) and drop onto WorkspaceNode -> moveProjectBefore(1, undefined)
    provider.handleDrag([alphaNode], fakeTransfer, cancelToken);
    await provider.handleDrop(rootNode, fakeTransfer, cancelToken);

    assert.deepStrictEqual(movedCalls, [
      { sourceIndex: 3, targetIndex: 1 },
      { sourceIndex: 1, targetIndex: undefined }
    ]);
  });

  test('CviWorkspaceService moveProjectUp and moveProjectDown reorder .cws projects cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-move-kbd-'));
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
          'Active Project = 1',
          'Project 0001 = "Alpha.prj"',
          'Project 0002 = "Beta.prj"',
          'Project 0003 = "Gamma.prj"',
          ''
        ].join('\r\n'),
        'utf8'
      );

      const { CviParser } = require('../../model/cviParser');
      const { CviWorkspaceService } = require('../../services/cviWorkspaceService');
      const origTrusted = (mockVscode.workspace as any).isTrusted;
      (mockVscode.workspace as any).isTrusted = true;
      const fakeCtx: any = {
        workspaceState: { get: () => undefined, update: async () => {} },
        globalState: { get: () => [], update: async () => {} }
      };
      const out = { appendLine: () => {} } as any;
      const svc = new CviWorkspaceService(fakeCtx, new CviParser(), {} as any, {} as any, out);

      try {
        await svc.load(cwsPath);
        await svc.moveProjectUp(3); // Gamma -> 2
        assert.deepStrictEqual(svc.currentWorkspace?.projects.map((p: any) => p.name), ['Alpha', 'Gamma', 'Beta']);

        await svc.moveProjectDown(1); // Alpha -> 2
        assert.deepStrictEqual(svc.currentWorkspace?.projects.map((p: any) => p.name), ['Gamma', 'Alpha', 'Beta']);

        await svc.moveProjectDown(2); // Alpha -> 3 (end)
        assert.deepStrictEqual(svc.currentWorkspace?.projects.map((p: any) => p.name), ['Gamma', 'Beta', 'Alpha']);
      } finally {
        svc.dispose();
        (mockVscode.workspace as any).isTrusted = origTrusted;
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
