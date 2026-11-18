import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as vscode from 'vscode';
import { QuickActionsView } from '../../views/quickActionsView';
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

    // Root children: must contain only 'Build' and 'Run' (no legacy root summary node)
    const rootChildren = view.getChildren();
    assert.strictEqual(rootChildren.length, 2, 'Should only have 2 top-level categories');
    assert.strictEqual(rootChildren[0].label, 'Build');
    assert.strictEqual(rootChildren[1].label, 'Run');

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
    assert.strictEqual(runLabels[0], 'Debug ProjectA', 'Run should dynamically display Debug <projectName>');
    assert.ok(runLabels.includes('Command line'));
    assert.ok(runLabels.includes('Working directory'));
    assert.ok(runLabels.includes('Environment'));

    view.dispose();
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
});
