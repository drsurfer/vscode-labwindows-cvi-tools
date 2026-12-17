import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { resolveBuildConfigFlags } from '../model/cviBuildOptionsModel';
import { CviParser } from '../model/cviParser';
import { CviBuildMode, modeDescription } from '../model/types';
import { CviBuildService } from '../services/cviBuildService';
import { CviProjectSettingsService } from '../services/cviProjectSettingsService';
import { CviWorkspaceService } from '../services/cviWorkspaceService';
import { normalizeRuntimePath } from '../utils/pathUtils';

interface QuickActionsSummary {
  workspaceName: string;
  projectCount: number;
  projectName: string;
  projectPath: string;
  buildMode: CviBuildMode;
  customConfig?: string;
  targetType: string;
  commandLine: string;
  workingDirectory: string;
  environment: string;
  buildSteps: string;
  dependencies: string;
}

export interface QuickActionNode {
  id?: string;
  label: string;
  description?: string;
  tooltip?: string;
  icon?: string;
  command?: vscode.Command;
  contextValue?: string;
  collapsibleState?: vscode.TreeItemCollapsibleState;
}

export class QuickActionsView implements vscode.TreeDataProvider<QuickActionNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<QuickActionNode | undefined | null | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly workspaces: CviWorkspaceService,
    private readonly builds: CviBuildService,
    private readonly projectSettings: CviProjectSettingsService
  ) {
    this.disposables.push(this.workspaces.onDidChange(() => this.update()));
    this.disposables.push(this.builds.onDidChangeBuilding(() => this.update()));
    this.disposables.push(vscode.debug.onDidStartDebugSession(() => this.update()));
    this.disposables.push(vscode.debug.onDidTerminateDebugSession(() => this.update()));
    if (vscode.window.onDidChangeActiveTextEditor) {
      this.disposables.push(vscode.window.onDidChangeActiveTextEditor(() => this.update()));
    }
    this.disposables.push(vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('labwindowsCvi.buildMode') || e.affectsConfiguration('labwindowsCvi.customBuildConfiguration')) {
        this.update();
      }
    }));
  }

  update(): void {
    this.emitter.fire();
  }

  getTreeItem(element: QuickActionNode): vscode.TreeItem {
    const collapsibleState = element.collapsibleState ?? vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(element.label, collapsibleState);
    item.description = element.description;
    item.tooltip = element.tooltip ?? [element.label, element.description].filter(Boolean).join(' — ');
    item.contextValue = element.contextValue ?? (element.collapsibleState ? 'cviQuickActionGroup' : 'cviQuickActionSummary');
    if (element.icon) {
      item.iconPath = new vscode.ThemeIcon(element.icon);
    }
    item.command = element.command;
    return item;
  }

  getChildren(element?: QuickActionNode): QuickActionNode[] {
    if (element?.id === 'category_tools') {
      return [
        action('Character Table / Converter', 'labwindowsCvi.context.openCharacterTable', 'symbol-string', undefined, 'Open Character table / converter'),
        action('Color Value Picker', 'labwindowsCvi.context.insertColorValue', 'symbol-color', undefined, 'Open Insert color value picker'),
        action('Digital Filter Designer', 'labwindowsCvi.context.openDigitalFilterDesigner', 'pulse', undefined, 'Open Digital filter designer'),
        action('Number / Bit Converter', 'labwindowsCvi.context.openNumberConverter', 'symbol-numeric', undefined, 'Open Number / bit converter'),
        action('Truth Table / FSM Designer', 'labwindowsCvi.context.openTruthTableDesigner', 'table', undefined, 'Open Truth table / FSM designer')
      ];
    }

    const workspace = this.workspaces.currentWorkspace;
    const ref = this.workspaces.activeProjectRef;
    if (!workspace) {
      return [
        info('No workspace loaded', 'Open or create a CVI workspace to display the active target summary.', 'info'),
        action('Open workspace or project…', 'labwindowsCvi.openWorkspace', 'folder-opened'),
        action('Create workspace and project…', 'labwindowsCvi.createWorkspaceProject', 'new-folder'),
        toolsCategoryNode()
      ];
    }
    if (!ref?.exists) {
      return [
        info('No active project', 'Select an existing project in the workspace tree.', 'info'),
        action('Open workspace or project…', 'labwindowsCvi.openWorkspace', 'folder-opened'),
        toolsCategoryNode()
      ];
    }

    const summary = this.createSummary();
    if (!summary) {
      return [];
    }

    // Root level: return Top-Level "Build", "Run", and "Tools" categories
    if (!element) {
      return [
        {
          id: 'category_build',
          label: 'Build',
          icon: 'tools',
          collapsibleState: vscode.TreeItemCollapsibleState.Expanded,
          contextValue: 'cviQuickActionCategory',
          tooltip: 'Build settings, dependency graph actions, and compilation tools'
        },
        {
          id: 'category_run',
          label: 'Run',
          icon: 'play',
          collapsibleState: vscode.TreeItemCollapsibleState.Expanded,
          contextValue: 'cviQuickActionCategory',
          tooltip: 'Debugging and runtime launch options'
        },
        toolsCategoryNode()
      ];
    }

    const isDebugging = Boolean(vscode.debug.activeDebugSession);
    const buildAction = (label: string, command: string, icon: string, description: string | undefined, tooltip: string): QuickActionNode =>
      isDebugging
        ? action(label, command, 'lock', '(Disabled: debugging)', 'Stop the active debug session before building')
        : action(label, command, icon, description, tooltip);

    // Children of "Build" category
    if (element.id === 'category_build') {
      const configLabel = summary.customConfig
        ? `${summary.customConfig} (${modeDescription(summary.buildMode)})`
        : modeDescription(summary.buildMode);

      const isSingleProject = summary.projectCount <= 1;
      const projectOnlyNode: QuickActionNode = isSingleProject
        ? {
            id: 'group_project_only',
            label: 'Project only',
            description: '(Disabled: single project)',
            icon: 'lock',
            collapsibleState: vscode.TreeItemCollapsibleState.None,
            tooltip: 'Project only actions are disabled in single-project workspaces'
          }
        : {
            id: 'group_project_only',
            label: 'Project only',
            icon: 'folder',
            collapsibleState: vscode.TreeItemCollapsibleState.Collapsed,
            tooltip: 'Build, rebuild, or clean active project only (ignoring dependencies)'
          };

      const activeDoc = vscode.window.activeTextEditor?.document;
      const activeFilePath = activeDoc?.uri?.scheme === 'file' ? (activeDoc.fileName || activeDoc.uri.fsPath) : undefined;
      const activeCFileName = activeFilePath && path.win32.extname(activeFilePath).toLowerCase() === '.c'
        ? path.win32.basename(activeFilePath)
        : undefined;
      const compileFileNode: QuickActionNode = activeCFileName
        ? buildAction(
            `Compile ${activeCFileName}`,
            'labwindowsCvi.compileFile',
            this.builds.isBuilding ? 'sync~spin' : 'file-binary',
            this.builds.isBuilding ? 'compiling…' : undefined,
            `Compile ${activeCFileName} (Ctrl+F7)`
          )
        : {
            label: 'Compile active file',
            description: '(No active .c file)',
            icon: 'lock',
            collapsibleState: vscode.TreeItemCollapsibleState.None,
            contextValue: 'cviQuickActionDisabled',
            tooltip: 'Open or focus a C source file (.c) to compile'
          };

      return [
        action('Configuration', 'labwindowsCvi.selectBuildMode', 'settings-gear', configLabel, 'Click to switch configuration (Debug, Release, x64, custom)'),
        action('Target type', 'labwindowsCvi.selectTargetType', 'symbol-enum', summary.targetType, 'Click to switch CVI target type (Executable, DLL, Static Library)'),
        action('Build options…', 'labwindowsCvi.editBuildOptions', 'settings', undefined, 'Click to configure compiler flags, warnings, defines, and stack sizes'),
        action('Target settings…', 'labwindowsCvi.editTargetSettings', 'settings-gear', undefined, 'Click to configure runtime binding, icons, manifests, version info'),
        compileFileNode,
        buildAction('Build', 'labwindowsCvi.build', this.builds.isBuilding ? 'sync~spin' : 'build', this.builds.isBuilding ? 'building…' : undefined, 'Build active project'),
        buildAction('Rebuild', 'labwindowsCvi.rebuild', 'sync', undefined, 'Clean and rebuild active project'),
        buildAction('Clean', 'labwindowsCvi.clean', 'trash', undefined, 'Clean active project and its dependencies'),
        projectOnlyNode,
        action('Cancel build', 'labwindowsCvi.cancelBuild', 'stop-circle', this.builds.isBuilding ? '(Running)' : undefined, 'Cancel currently running build process'),
        buildAction('Batch build', 'labwindowsCvi.batchBuild', 'tasklist', undefined, 'Build or rebuild multiple configurations'),
        action('Build Steps', 'labwindowsCvi.editTargetSettings', 'list-ordered', summary.buildSteps, 'Click to configure pre-build, custom, and post-build actions', ['build']),
        action('Project Dependencies', 'labwindowsCvi.editTargetSettings', 'references', summary.dependencies, 'Click to configure project dependencies', ['dependencies'])
      ];
    }

    // Children of "Project only" sub-menu
    if (element.id === 'group_project_only') {
      return [
        buildAction('Build Project', 'labwindowsCvi.buildProjectOnly', 'build', undefined, 'Build active project only (ignoring dependencies)'),
        buildAction('Rebuild Project', 'labwindowsCvi.rebuildProjectOnly', 'sync', undefined, 'Rebuild active project only (ignoring dependencies)'),
        buildAction('Clean Project', 'labwindowsCvi.cleanProjectOnly', 'trash', undefined, 'Clean active project only (ignoring dependencies)')
      ];
    }

    // Children of "Run" category
    if (element.id === 'category_run') {
      const isExe = summary.targetType === 'Executable';
      const isDebugging = Boolean(vscode.debug.activeDebugSession);
      const effectiveScope = summary.customConfig || summary.buildMode;
      const prjExistsOnDisk = fs.existsSync(summary.projectPath);
      const parsedTarget = prjExistsOnDisk
        ? new CviParser().getTargetPath(summary.projectPath, effectiveScope)
        : undefined;
      const fallbackExe = path.win32.join(path.win32.dirname(summary.projectPath), `${summary.projectName}.exe`);
      const resolvedTargetPath = parsedTarget
        ? normalizeRuntimePath(parsedTarget)
        : fallbackExe;
      const exeName = isExe ? path.win32.basename(resolvedTargetPath) : summary.projectName;
      const exeExists = isExe && fs.existsSync(resolvedTargetPath);
      const isDebugConfig = prjExistsOnDisk
        ? resolveBuildConfigFlags(summary.projectPath, summary.buildMode, summary.customConfig).isDebug
        : summary.buildMode === 'debug' || summary.buildMode === 'debug64';

      const runNode: QuickActionNode = isExe && exeExists && !isDebugging
        ? action('Run', 'labwindowsCvi.run', 'play', exeName, `Run ${exeName}`)
        : {
            label: 'Run',
            description: isDebugging
              ? `${exeName} (debugging)`
              : !isExe
                ? `(Disabled: ${summary.targetType})`
                : `${exeName} (not built)`,
            icon: 'lock',
            collapsibleState: vscode.TreeItemCollapsibleState.None,
            contextValue: 'cviQuickActionDisabled',
            tooltip: isDebugging
              ? 'Debugging session already active'
              : !isExe
                ? `Run is only available for Executable targets (${summary.projectName} is ${summary.targetType})`
                : `Executable not found (${exeName}). Build first before running.`
          };

      const debugNode: QuickActionNode = isExe && isDebugConfig && !isDebugging
        ? action('Debug', 'labwindowsCvi.debugWithVsCode', 'bug', exeName, `Debug ${exeName} with GDB`)
        : {
            label: 'Debug',
            description: isDebugging
              ? `${exeName} (debugging)`
              : !isExe
                ? `(Disabled: ${summary.targetType})`
                : `${exeName} (Release)`,
            icon: 'lock',
            collapsibleState: vscode.TreeItemCollapsibleState.None,
            contextValue: 'cviQuickActionDisabled',
            tooltip: isDebugging
              ? 'Debugging session already active'
              : !isExe
                ? `Debug is disabled for ${summary.targetType} targets`
                : `Switch to a Debug configuration to debug ${exeName}`
          };

      return [
        runNode,
        debugNode,
        action('Command line', 'labwindowsCvi.quickActions.editCommandLine', 'terminal', summary.commandLine, 'Click to edit runtime command-line arguments'),
        action('Working directory', 'labwindowsCvi.quickActions.editWorkingDirectory', 'folder', summary.workingDirectory, 'Click to edit runtime working directory'),
        action('Environment', 'labwindowsCvi.quickActions.editEnvironment', 'symbol-key', summary.environment, 'Click to edit runtime environment options')
      ];
    }

    return [];
  }

  async editCommandLine(): Promise<void> {
    const ref = this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      return;
    }
    const settings = this.projectSettings.getSettings(ref);
    const value = await vscode.window.showInputBox({
      title: `Command-line arguments — ${ref.name}`,
      prompt: 'Enter command-line arguments to pass when executing this target',
      value: settings.run.arguments
    });
    if (value !== undefined) {
      settings.run.arguments = value.trim();
      this.projectSettings.setSettings(ref, settings);
      this.update();
    }
  }

  async editWorkingDirectory(): Promise<void> {
    const ref = this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      return;
    }
    const settings = this.projectSettings.getSettings(ref);
    const value = await vscode.window.showInputBox({
      title: `Working directory — ${ref.name}`,
      prompt: 'Enter working directory for execution (leave empty for project directory)',
      value: settings.run.workingDirectory
    });
    if (value !== undefined) {
      settings.run.workingDirectory = value.trim();
      this.projectSettings.setSettings(ref, settings);
      this.update();
    }
  }

  async editEnvironment(): Promise<void> {
    const ref = this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      return;
    }
    const settings = this.projectSettings.getSettings(ref);
    const value = await vscode.window.showInputBox({
      title: `Environment options — ${ref.name}`,
      prompt: 'Enter environment variables (e.g. VAR1=val;VAR2=val)',
      value: settings.run.environmentOptions
    });
    if (value !== undefined) {
      settings.run.environmentOptions = value.trim();
      this.projectSettings.setSettings(ref, settings);
      this.update();
    }
  }

  dispose(): void {
    this.emitter.dispose();
    for (const disposable of this.disposables) disposable.dispose();
  }

  private createSummary(): QuickActionsSummary | undefined {
    const workspace = this.workspaces.currentWorkspace;
    const ref = this.workspaces.activeProjectRef;
    if (!workspace || !ref?.exists) {
      return undefined;
    }
    const customConfig = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '').trim();
    const effectiveMode: CviBuildMode = (customConfig ? `custom:${customConfig}` : this.builds.buildMode) as CviBuildMode;
    const settings = this.projectSettings.getSettings(ref, effectiveMode);
    const actionCounts = [settings.preBuildActions.length, settings.customBuildActions.length, settings.postBuildActions.length];
    const actionTotal = actionCounts.reduce((sum, count) => sum + count, 0);
    return {
      workspaceName: workspace.name,
      projectCount: workspace.projects.length,
      projectName: ref.name,
      projectPath: ref.absolutePath,
      buildMode: this.builds.buildMode,
      customConfig: customConfig || undefined,
      targetType: this.workspaces.getProject(ref)?.targetType || 'Unknown',
      commandLine: settings.run.arguments.trim() ? settings.run.arguments.trim() : 'None',
      workingDirectory: settings.run.workingDirectory.trim() ? settings.run.workingDirectory.trim() : 'Default',
      environment: settings.run.environmentOptions.trim() ? settings.run.environmentOptions.trim() : 'Default',
      buildSteps: actionTotal === 0 ? 'Empty' : `Pre ${actionCounts[0]} · Custom ${actionCounts[1]} · Post ${actionCounts[2]}`,
      dependencies: (settings.dependencies?.length ?? 0) === 0 ? 'None' : String(settings.dependencies.length)
    };
  }
}

function toolsCategoryNode(): QuickActionNode {
  return {
    id: 'category_tools',
    label: 'Tools',
    icon: 'wrench',
    collapsibleState: vscode.TreeItemCollapsibleState.Collapsed,
    contextValue: 'cviQuickActionCategory',
    tooltip: 'Utility webviews for character tables, color picking, number conversion, truth tables, and digital filters'
  };
}

function info(label: string, description: string, icon: string): QuickActionNode {
  return { label, description, icon };
}

function action(label: string, command: string, icon: string, description?: string, tooltip?: string, commandArgs?: any[]): QuickActionNode {
  return {
    label,
    icon,
    description,
    tooltip: tooltip ?? (description ? `${label}: ${description}` : label),
    contextValue: 'cviQuickActionCommand',
    command: { command, title: label, arguments: commandArgs }
  };
}
