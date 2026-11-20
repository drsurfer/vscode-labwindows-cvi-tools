import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import * as vscode from 'vscode';
import { CviBuildMode, CviWorkspaceProjectRef, modeDescription } from '../model/types';
import { CviParser } from '../model/cviParser';
import { CviInstallation, CviWorkspace } from '../model/types';
import { CviInstallationService } from './cviInstallationService';
import { CviProjectSettingsService } from './cviProjectSettingsService';
import { CviWorkspaceService } from './cviWorkspaceService';
import { CviGdbDebugService } from './cviGdbDebugService';
import { CviDiscreteBuildService } from './cviDiscreteBuildService';
import { CviBuildStepService } from './cviBuildStepService';
import { getDefaultMacroContext } from './cviMacroService';
import { normalizeRuntimePath } from '../utils/pathUtils';
import { normalizeOutputText } from '../utils/textUtils';
import { executeExtendedClean } from '../utils/cleanUtils';


type CviBuildLogDetail = 'compact' | 'normal' | 'verbose';

interface ParsedCviDiagnostic {
  severity: 'error' | 'warning' | 'note';
  file?: string;
  line?: number;
  column?: number;
  code?: string;
  message: string;
  sourceLine?: string;
  hint?: string;
  toolLabel: string;
  rawLine: string;
}

interface CviToolRunResult {
  success: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  logText: string;
  logFile: string;
  durationMs: number;
  diagnostics: ParsedCviDiagnostic[];
}

export function formatConfigurationLabel(mode: string, customConfig?: string): string {
  const trimmed = customConfig?.trim();
  if (trimmed) {
    return trimmed;
  }
  switch (mode) {
    case 'debug':
      return 'Debug x86';
    case 'release':
      return 'Release x86';
    case 'debug64':
      return 'Debug x64';
    case 'release64':
      return 'Release x64';
    default:
      return mode;
  }
}

export function formatCviDiagnosticConcise(diagnostic: ParsedCviDiagnostic): string {
  if (diagnostic.rawLine && /line\s+\d+/i.test(diagnostic.rawLine)) {
    return diagnostic.rawLine.trim();
  }
  const fileStr = diagnostic.file ? `"${diagnostic.file}"` : '<unknown>';
  const lineStr = diagnostic.line !== undefined ? `, line ${diagnostic.line}` : '';
  const colStr = diagnostic.column !== undefined ? `, column ${diagnostic.column}` : '';
  const sevStr = diagnostic.severity === 'error' ? 'error' : diagnostic.severity === 'warning' ? 'warning' : 'note';
  return `${fileStr}${lineStr}${colStr}: ${sevStr}: ${diagnostic.message}`;
}

interface CviBuildReport {
  label: string;
  startedAt: Date;
  startedMs: number;
  toolRuns: number;
  errors: ParsedCviDiagnostic[];
  warnings: ParsedCviDiagnostic[];
  notes: ParsedCviDiagnostic[];
  failedAt?: string;
  projectTotal: number;
  projectBuilt: number;
  isLegacy?: boolean;
  projectName?: string;
  configLabel?: string;
}

export class CviBuildService {
  private discreteBuilds?: CviDiscreteBuildService;

  constructor(
    private readonly parser: CviParser,
    private readonly workspaces: CviWorkspaceService,
    private readonly installations: CviInstallationService,
    private readonly projectSettings: CviProjectSettingsService,
    private readonly gdbService: CviGdbDebugService,
    private readonly output: vscode.OutputChannel,
    private readonly traceOutput: vscode.OutputChannel,
    private readonly diagnostics: vscode.DiagnosticCollection
  ) {}

  public setDiscreteBuildService(discreteBuilds: CviDiscreteBuildService): void {
    this.discreteBuilds = discreteBuilds;
  }

  get buildEngine(): 'ninja' | 'compileDriver' {
    return vscode.workspace.getConfiguration('labwindowsCvi').get<'ninja' | 'compileDriver'>('buildEngine', 'ninja');
  }

  private currentReport: CviBuildReport | undefined;
  private readonly buildStepService = new CviBuildStepService();
  private _isBuilding = false;
  private _abortRequested = false;
  private _buildingProject: string | undefined = undefined;
  private activeChildProcess?: any;
  private readonly _onDidChangeBuilding = new vscode.EventEmitter<{ isBuilding: boolean; projectPath?: string; label?: string }>();
  public readonly onDidChangeBuilding = this._onDidChangeBuilding.event;

  cancelBuild(): void {
    if (!this.isBuilding) {
      return;
    }
    this._abortRequested = true;
    this.discreteBuilds?.cancelBuild();
    this.buildStepService.cancel();
    if (this.activeChildProcess?.pid) {
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(this.activeChildProcess.pid), '/T', '/F']);
        } else {
          this.activeChildProcess.kill('SIGTERM');
        }
      } catch (err: any) {
        this.traceOutput.appendLine(`[CVI] Error stopping compiler process: ${err?.message || err}`);
      }
    }
  }

  public get isBuilding(): boolean {
    return this._isBuilding || (this.discreteBuilds?.isBuilding ?? false);
  }

  public get buildingProjectPath(): string | undefined {
    return this._buildingProject || this.discreteBuilds?.buildingProjectPath;
  }

  get buildMode(): CviBuildMode {
    return vscode.workspace.getConfiguration('labwindowsCvi').get<CviBuildMode>('buildMode', 'debug');
  }

  async chooseBuildAction(projectRef?: CviWorkspaceProjectRef): Promise<void> {
    const engineName = this.buildEngine === 'ninja' ? 'Ninja' : 'Compile.exe';
    const selected = await vscode.window.showQuickPick([
      { label: '$(tools) Build', value: 'build', description: `Build target using ${engineName}` },
      { label: '$(sync) Rebuild', value: 'rebuild', description: `Full clean rebuild using ${engineName}` },
      { label: '$(trash) Clean generated target and artifacts', value: 'clean', description: 'Clean generated files without touching source files' },
      { label: '$(tasklist) Batch Build...', value: 'batch', description: 'Build or rebuild multiple configurations sequentially' }
    ], { title: `LabWindows/CVI build action (${engineName})` });
    
    if (!selected) {
      return;
    }
    
    if (selected.value === 'clean') {
      await this.clean(projectRef);
    } else if (selected.value === 'batch') {
      await this.batchBuildModal(projectRef);
    } else {
      await this.build(selected.value === 'rebuild', projectRef);
    }
  }

  async chooseRunAction(projectRef?: CviWorkspaceProjectRef): Promise<void> {
    const selected = await vscode.window.showQuickPick([
      { label: '$(play) Build and run', value: 'buildRun', description: 'Build the active target and launch the resulting executable' },
      { label: '$(run) Run without build', value: 'runOnly', description: 'Launch the existing target without invoking compile.exe' },
      { label: '$(debug) Build and Debug in VS Code (Native GDB)', value: 'debugVsCode', description: 'Build and start native VS Code debugger (GDB with DWARF symbols)' }
    ], { title: 'LabWindows/CVI run action' });
    if (!selected) {
      return;
    }
    if (selected.value === 'runOnly') {
      await this.runWithoutBuild(projectRef);
    } else if (selected.value === 'debugVsCode') {
      await this.debugWithVsCode(projectRef);
    } else {
      await this.buildAndRun(projectRef);
    }
  }

  async selectBuildMode(): Promise<void> {
    const activeRef = this.workspaces.activeProjectRef;
    const customConfigs = activeRef?.exists ? this.parser.getCustomConfigurations(activeRef.absolutePath) : [];
    const currentCustom = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '').trim();
    const currentMode = this.buildMode;

    interface BuildModePickItem extends vscode.QuickPickItem {
      value: CviBuildMode;
      customConfigName?: string;
      isManageAction?: boolean;
    }

    const items: BuildModePickItem[] = [
      {
        label: `$(gear) Debug x86`,
        description: 'compile.exe -debug',
        detail: !currentCustom && currentMode === 'debug' ? '✓ Currently active' : undefined,
        value: 'debug'
      },
      {
        label: `$(rocket) Release x86`,
        description: 'compile.exe -release',
        detail: !currentCustom && currentMode === 'release' ? '✓ Currently active' : undefined,
        value: 'release'
      },
      {
        label: `$(gear) Debug x64`,
        description: 'compile.exe -debug64',
        detail: !currentCustom && currentMode === 'debug64' ? '✓ Currently active' : undefined,
        value: 'debug64'
      },
      {
        label: `$(rocket) Release x64`,
        description: 'compile.exe -release64',
        detail: !currentCustom && currentMode === 'release64' ? '✓ Currently active' : undefined,
        value: 'release64'
      }
    ];

    if (customConfigs.length > 0) {
      items.push({
        label: 'Custom Build Configurations',
        kind: vscode.QuickPickItemKind.Separator,
        value: 'debug'
      } as any);

      for (const c of customConfigs) {
        const baseMode: CviBuildMode = c.is64Bit ? (c.isRelease ? 'release64' : 'debug64') : (c.isRelease ? 'release' : 'debug');
        const isActive = currentCustom.toLowerCase() === c.name.toLowerCase();
        items.push({
          label: `$(layers) ${c.name}`,
          description: `${c.is64Bit ? 'x64' : 'x86'} ${c.isRelease ? 'Release' : 'Debug'} (-config="${c.name}")`,
          detail: isActive ? '✓ Currently active' : undefined,
          value: baseMode,
          customConfigName: c.name
        });
      }
    }

    items.push({
      label: 'Management',
      kind: vscode.QuickPickItemKind.Separator,
      value: 'debug'
    } as any);

    items.push({
      label: '$(tools) Manage Configurations...',
      description: 'Add, duplicate, rename, or delete build configurations',
      value: 'debug',
      isManageAction: true
    });

    const selected = await vscode.window.showQuickPick(items, { title: 'Select LabWindows/CVI Build Configuration' });
    if (!selected) {
      return;
    }

    if (selected.isManageAction) {
      void vscode.commands.executeCommand('labwindowsCvi.manageConfigurations');
      return;
    }

    const config = vscode.workspace.getConfiguration('labwindowsCvi');
    const target = (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0)
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;

    if (selected.customConfigName) {
      await config.update('buildMode', selected.value, target);
      await config.update('customBuildConfiguration', selected.customConfigName, target);
      vscode.window.showInformationMessage(`Active configuration: ${selected.customConfigName} (${selected.value}).`);
    } else {
      await config.update('buildMode', selected.value, target);
      await config.update('customBuildConfiguration', '', target);
      vscode.window.showInformationMessage(`Active configuration: ${selected.label}.`);
    }
    this.workspaces.synchronizeLibrariesForWorkspace();
    this.workspaces.refresh();
  }

  async build(rebuild = false, projectRef?: CviWorkspaceProjectRef, singleProjectOnly = false): Promise<boolean> {
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing active CVI project is available for build.');
      return false;
    }
    if (this.isBuilding) {
      vscode.window.showWarningMessage('A LabWindows/CVI build is already in progress.');
      return false;
    }

    if (this.buildEngine === 'ninja' && this.discreteBuilds) {
      return await this.discreteBuilds.build(rebuild, ref, singleProjectOnly);
    }

    const installation = await this.requireCompiler();
    if (!installation?.compileExe) {
      return false;
    }

    const title = `${rebuild ? 'Rebuilding' : 'Building'} ${ref.name}${singleProjectOnly ? ' (Project only)' : ''}`;
    this._isBuilding = true;
    this._abortRequested = false;
    this._buildingProject = ref.absolutePath;
    this._onDidChangeBuilding.fire({ isBuilding: true, projectPath: ref.absolutePath, label: title });
    void vscode.commands.executeCommand('setContext', 'labwindowsCvi.isBuilding', true);

    try {
      return await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `LabWindows/CVI: ${title}...`,
          cancellable: true
        },
        async (progress, token) => {
          token.onCancellationRequested(() => {
            this.cancelBuild();
          });
          return await this.executeBuild(rebuild, ref, installation, progress, singleProjectOnly);
        }
      );
    } finally {
      this._isBuilding = false;
      this._buildingProject = undefined;
      void vscode.commands.executeCommand('setContext', 'labwindowsCvi.isBuilding', false);
      this._onDidChangeBuilding.fire({ isBuilding: false });
    }
  }

  private async executeBuild(
    rebuild: boolean,
    ref: CviWorkspaceProjectRef,
    installation: CviInstallation,
    progress?: vscode.Progress<{ message?: string; increment?: number }>,
    singleProjectOnly = false
  ): Promise<boolean> {
    const customConfig = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '').trim();
    const configLabel = formatConfigurationLabel(this.buildMode, customConfig);
    const report = this.beginOutput(`${rebuild ? 'Rebuild' : 'Build'} ${ref.name}${singleProjectOnly ? ' (Project only)' : ''}`, true, ref.name, configLabel, 'Build Status');
    let success = false;
    let failedAt = '';
    try {
      const order = singleProjectOnly ? [ref] : this.projectSettings.getBuildOrder(ref);
      report.projectTotal = order.length;

      this.appendSection('BUILD ORDER', this.traceOutput);
      for (const item of order) {
        this.traceOutput.appendLine(`  ${item.name}`);
      }
      this.traceOutput.appendLine('');
      this.traceOutput.appendLine(`[CVI] Build order: ${order.map((item) => item.name).join(' -> ')}`);
      this.traceOutput.appendLine('');

      const autoDebugLibraries = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('autoDebugLibraries', true);
      if (autoDebugLibraries) {
        const isDebug = this.buildMode === 'debug' || this.buildMode === 'debug64';
        const is64 = this.buildMode === 'debug64' || this.buildMode === 'release64';
        let anyChanged = false;
        for (const item of order) {
          const result = this.parser.synchronizeProjectLibraries(item.absolutePath, isDebug, is64);
          if (result.changed) {
            anyChanged = true;
            const msgParts: string[] = [];
            if (result.included.length > 0) {
              msgParts.push(`included: ${result.included.join(', ')}`);
            }
            if (result.excluded.length > 0) {
              msgParts.push(`excluded: ${result.excluded.join(', ')}`);
            }
            if (result.convertedPaths.length > 0) {
              msgParts.push(`paths converted: ${result.convertedPaths.map((c) => `${c.file} -> ${c.to}`).join(', ')}`);
            }
            this.traceOutput.appendLine(`[CVI] Auto libraries sync (${item.name} - ${this.buildMode}): ${msgParts.join(' | ')}`);
          }
        }
        if (anyChanged) {
          this.workspaces.refresh();
        }
      }

      for (let i = 0; i < order.length; i++) {
        if (this._abortRequested) {
          this.traceOutput.appendLine('\nBuild cancelled.');
          vscode.window.showInformationMessage('Build cancelled.');
          return false;
        }
        const item = order[i];
        progress?.report({ message: `Compiling ${item.name} (${i + 1}/${order.length})...` });
        const cwd = path.dirname(item.absolutePath);
        const { args: compilerArgs, effective } = this.compilerArgumentsForProject(item, rebuild, ref);
        const effectiveModeForActions = (effective.customName ? `custom:${effective.customName}` : effective.mode) as CviBuildMode;
        const settings = this.projectSettings.getSettings(item, effectiveModeForActions);
        const project = this.workspaces.getProject(item);
        const targetPath = this.parser.getTargetPath(item.absolutePath, effective.customName || effective.mode);
        const normTarget = targetPath ? normalizeRuntimePath(targetPath) : path.join(cwd, `${item.name}.exe`);
        const targetSettings = this.parser.getNativeTargetSettings(item.absolutePath, effective.customName || effective.mode);
        const nativeBuildActions = this.projectSettings.hasNativeBuildActions(item, effectiveModeForActions);
        const outputDir = path.join(cwd, '.build', (effective.customName || effective.mode).replace(/[^a-zA-Z0-9_\-]/g, '_'));

        const macroContext = getDefaultMacroContext({
          cviDir: installation.root,
          projectPath: item.absolutePath,
          targetPath: normTarget,
          buildConfig: effective.displayLabel,
          buildEngine: 'LEGACY',
          targetFileVer: targetSettings.versionInfo.fileVersion || targetSettings.versionInfo.numericFileVersion?.replace(/,/g, '.'),
          targetProdVer: targetSettings.versionInfo.productVersion || targetSettings.versionInfo.numericProductVersion?.replace(/,/g, '.')
        });

        this.appendSection('PROJECT / TOOLCHAIN', this.traceOutput);
        this.traceOutput.appendLine(`  Project   : ${item.name}`);
        this.traceOutput.appendLine(`  Project   : ${item.absolutePath}`);
        this.traceOutput.appendLine(`  Config    : ${effective.displayLabel}`);
        this.traceOutput.appendLine(`  Target    : ${normTarget}`);
        this.traceOutput.appendLine(`  Type      : ${project?.targetType ?? '<unknown>'}`);
        this.traceOutput.appendLine(`  Compiler  : ${installation.compileExe}`);
        this.traceOutput.appendLine(`  Sources   : ${project ? countCompiledSources(project.files) : 0}`);
        this.traceOutput.appendLine(`  Actions   : ${nativeBuildActions ? 'native CVI .prj actions executed by compile.exe' : `extension-managed (Custom: ${settings.customBuildActions.length}, Pre: ${settings.preBuildActions.length}, Post: ${settings.postBuildActions.length})`}`);
        this.traceOutput.appendLine('');

        // In Rebuild mode, clean MUST occur strictly BEFORE any build steps
        if (rebuild) {
          this.traceOutput.appendLine(`  [Rebuild] Cleaning previous build artifacts for ${item.name}...`);
          if (fs.existsSync(outputDir)) {
            try {
              fs.rmSync(outputDir, { recursive: true, force: true });
              this.traceOutput.appendLine(`  [OK] Cleaned ${outputDir}`);
            } catch (err: any) {
              this.traceOutput.appendLine(`  [!] Warning removing ${outputDir}: ${err?.message || err}`);
            }
          }
          if (fs.existsSync(normTarget)) {
            try {
              fs.rmSync(normTarget, { force: true });
              this.traceOutput.appendLine(`  [OK] Cleaned target: ${normTarget}`);
            } catch { /* ignored */ }
          }
          if (project?.targetType === 'Static Library') {
            const is64 = effective.mode === 'debug64' || effective.mode === 'release64';
            const msvcSubdir = is64 ? 'msvc64' : 'msvc';
            const msvcDir = path.join(cwd, msvcSubdir);
            const rootFileName = path.basename(normTarget);
            const canonicalName = is64 ? rootFileName.replace(/64(_debug\.lib|\.lib)$/i, '$1') : rootFileName;
            const msvcTarget = path.join(msvcDir, canonicalName);
            const auxTarget = path.join(msvcDir, rootFileName);
            try { if (fs.existsSync(msvcTarget)) { fs.rmSync(msvcTarget, { force: true }); this.traceOutput.appendLine(`  [OK] Cleaned ${msvcSubdir} target: ${msvcTarget}`); } } catch { /* ignored */ }
            try { if (fs.existsSync(auxTarget)) { fs.rmSync(auxTarget, { force: true }); } } catch { /* ignored */ }
          }
        }

        if (nativeBuildActions) {
          this.traceOutput.appendLine(`[CVI] Native CVI build steps detected for ${item.name}; compile.exe will execute the .prj pre-build, custom and post-build actions.`);
          this.traceOutput.appendLine('');
        } else {
          if (settings.customBuildActions.length > 0) {
            const customOk = await this.buildStepService.executeStep({
              stepType: 'custom',
              actions: settings.customBuildActions,
              context: macroContext,
              outputChannel: this.traceOutput,
              outputDir
            });
            if (this._abortRequested) {
              this.traceOutput.appendLine('\nBuild cancelled.');
              vscode.window.showInformationMessage('Build cancelled.');
              return false;
            }
            if (!customOk) {
              failedAt = `Custom build actions — ${item.name}`;
              this.recordSyntheticFailure(failedAt, 'A custom build action returned a failure status. Check the action output above and the configured command in CVI Project Build Settings.');
              return false;
            }
          }
          if (settings.preBuildActions.length > 0) {
            const preOk = await this.buildStepService.executeStep({
              stepType: 'pre',
              actions: settings.preBuildActions,
              context: macroContext,
              outputChannel: this.traceOutput,
              outputDir
            });
            if (this._abortRequested) {
              this.traceOutput.appendLine('\nBuild cancelled.');
              vscode.window.showInformationMessage('Build cancelled.');
              return false;
            }
            if (!preOk) {
              failedAt = `Pre-build actions — ${item.name}`;
              this.recordSyntheticFailure(failedAt, 'A pre-build action returned a failure status. Check the action output above and the configured command in CVI Project Build Settings.');
              return false;
            }
          }
        }

        const args: string[] = [item.absolutePath, ...compilerArgs];
        const result = await this.runCviCompile(installation.compileExe!, args, cwd, `${rebuild ? 'Rebuild' : 'Build'} ${item.name} (${effective.displayLabel})`);
        if (this._abortRequested) {
          this.traceOutput.appendLine('\nBuild cancelled.');
          vscode.window.showInformationMessage('Build cancelled.');
          return false;
        }
        if (!result.success) {
          failedAt = this.currentReport?.failedAt ?? `${rebuild ? 'Rebuild' : 'Build'} ${item.name}`;
          return false;
        }
        report.projectBuilt += 1;

        if ((effective.mode === 'debug' || effective.mode === 'debug64') && targetPath && project?.targetType !== 'Static Library') {
          if (fs.existsSync(normTarget)) {
            await this.gdbService.enableDwarfSymbols(normTarget);
          }
        }

        if (project?.targetType === 'Static Library' && fs.existsSync(normTarget)) {
          const is64 = effective.mode === 'debug64' || effective.mode === 'release64';
          const msvcSubdir = is64 ? 'msvc64' : 'msvc';
          const msvcDir = path.join(cwd, msvcSubdir);
          fs.mkdirSync(msvcDir, { recursive: true });

          const rootFileName = path.basename(normTarget);
          const canonicalName = is64 ? rootFileName.replace(/64(_debug\.lib|\.lib)$/i, '$1') : rootFileName;
          const msvcTargetPath = path.join(msvcDir, canonicalName);

          try {
            fs.copyFileSync(normTarget, msvcTargetPath);
            if (is64 && rootFileName !== canonicalName) {
              const auxFile = path.join(msvcDir, rootFileName);
              if (fs.existsSync(auxFile)) {
                try { fs.rmSync(auxFile, { force: true }); } catch { /* ignored */ }
              }
            }
            this.traceOutput.appendLine(`  [OK] Static library synchronized to ${path.join(msvcSubdir, canonicalName)}`);
          } catch (err: any) {
            this.traceOutput.appendLine(`\n[!] Warning copying library to ${msvcSubdir}: ${err?.message || err}`);
          }
        }

        if (!nativeBuildActions && settings.postBuildActions.length > 0) {
          const postOk = await this.buildStepService.executeStep({
            stepType: 'post',
            actions: settings.postBuildActions,
            context: macroContext,
            outputChannel: this.traceOutput,
            outputDir
          });
          if (this._abortRequested) {
            this.traceOutput.appendLine('\nBuild cancelled.');
            vscode.window.showInformationMessage('Build cancelled.');
            return false;
          }
          if (!postOk) {
            failedAt = `Post-build actions — ${item.name}`;
            this.recordSyntheticFailure(failedAt, 'A post-build action returned a failure status. Check the action output above and the configured command in CVI Project Build Settings.');
            return false;
          }
        }
      }

      success = true;
      vscode.window.showInformationMessage(`${rebuild ? 'Rebuild' : 'Build'} completed successfully.`);
      return true;
    } finally {
      this.finishOutput(report, success, failedAt);
    }
  }

  async clean(projectRef?: CviWorkspaceProjectRef, singleProjectOnly = false): Promise<void> {
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing active CVI project is available to clean.');
      return;
    }
    if (this.isBuilding) {
      vscode.window.showWarningMessage('A LabWindows/CVI build is already in progress.');
      return;
    }

    if (this.buildEngine === 'ninja' && this.discreteBuilds) {
      await this.discreteBuilds.clean(ref, singleProjectOnly);
      return;
    }

    const order = singleProjectOnly ? [ref] : this.projectSettings.getBuildOrder(ref);
    this._isBuilding = true;
    this._buildingProject = ref.absolutePath;
    this._onDidChangeBuilding.fire({ isBuilding: true, projectPath: ref.absolutePath, label: `Cleaning ${ref.name}${singleProjectOnly ? ' (Project only)' : ''}` });
    void vscode.commands.executeCommand('setContext', 'labwindowsCvi.isBuilding', true);

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `LabWindows/CVI: Cleaning ${ref.name}...`,
          cancellable: false
        },
        async () => {
          const customConfig = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '').trim();
          const configLabel = formatConfigurationLabel(this.buildMode, customConfig);
          const report = this.beginOutput(`Clean ${ref.name}${singleProjectOnly ? ' (Project only)' : ''}`, true, ref.name, configLabel, 'Clean Status');
          let success = true;
          let totalRemoved = 0;
          const workspaceRoot = this.workspaces.currentWorkspace?.path ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
          try {
            for (const item of order) {
              const project = this.workspaces.getProject(item);
              const projectDir = path.dirname(item.absolutePath);
              totalRemoved += executeExtendedClean(workspaceRoot, projectDir, this.traceOutput);
              const effective = this.resolveProjectEffectiveBuildConfig(item, ref);
              const target = this.parser.getTargetPath(item.absolutePath, effective.customName || effective.mode);
              const candidates = new Set<string>();
              if (target) {
                candidates.add(target);
                candidates.add(replaceExtension(target, '.cdb'));
                candidates.add(replaceExtension(target, '.pdb'));
                if (project?.targetType === 'Dynamic Link Library') {
                  candidates.add(replaceExtension(target, '.lib'));
                }
              }

              this.appendSection(`CLEAN GENERATED TARGET — ${item.name}`, this.traceOutput);
              this.traceOutput.appendLine(`  Project   : ${item.name}`);
              this.traceOutput.appendLine(`  Target    : ${target ? normalizeRuntimePath(target) : '<not resolved from .prj>'}`);
              this.traceOutput.appendLine(`  Type      : ${project?.targetType ?? '<unknown>'}`);
              this.traceOutput.appendLine('');

              for (const candidate of candidates) {
                if (!fs.existsSync(candidate)) {
                  continue;
                }
                try {
                  fs.rmSync(candidate, { force: true });
                  this.traceOutput.appendLine(`  [OK] Deleted: ${candidate}`);
                  totalRemoved += 1;
                } catch (error) {
                  success = false;
                  const message = error instanceof Error ? error.message : String(error);
                  this.traceOutput.appendLine(`  [X] Unable to delete ${candidate}: ${message}`);
                  this.recordSyntheticFailure(`Clean ${item.name}`, `Unable to delete ${candidate}: ${message}`);
                }
              }
            }
            if (totalRemoved === 0) {
              this.traceOutput.appendLine('  No generated target file was found. Source files and referenced libraries were not modified.');
            }
            vscode.window.showInformationMessage(`Clean completed: ${totalRemoved} generated file(s) removed.`);
          } finally {
            this.finishOutput(report, success, success ? '' : `Clean ${ref.name}`);
          }
        }
      );
    } finally {
      this._isBuilding = false;
      this._buildingProject = undefined;
      void vscode.commands.executeCommand('setContext', 'labwindowsCvi.isBuilding', false);
      this._onDidChangeBuilding.fire({ isBuilding: false });
    }
  }

  async batchBuildModal(projectRef?: CviWorkspaceProjectRef): Promise<void> {
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing active CVI project is available for batch build.');
      return;
    }
    if (this._isBuilding) {
      vscode.window.showWarningMessage('A LabWindows/CVI build is already in progress.');
      return;
    }

    // 1. Define the 4 standard profiles
    const modeItems: Array<{ label: string; description: string; mode: CviBuildMode; isCustom?: boolean; customName?: string }> = [
      { label: 'Debug (D32)', description: '32-bit Debug configuration', mode: 'debug' },
      { label: 'Release (R32)', description: '32-bit Release configuration', mode: 'release' },
      { label: 'Debug64 (D64)', description: '64-bit Debug configuration', mode: 'debug64' },
      { label: 'Release64 (R64)', description: '64-bit Release configuration', mode: 'release64' }
    ];

    // 2. Read the .prj file to find custom configurations
    try {
      const prjContent = fs.readFileSync(ref.absolutePath, 'utf-8');
      const customRegex = /^\[Build Config \d+ (.+)\]$/gm;
      const standardConfigs = ['Debug', 'Release', 'Debug64', 'Release64'];
      let match;
      
      while ((match = customRegex.exec(prjContent)) !== null) {
        const configName = match[1].trim();
        // Add to the list only the configurations that are not already among the standard ones
        if (!standardConfigs.includes(configName)) {
          modeItems.push({
            label: `Custom: ${configName}`,
            description: `Custom build configuration from .prj`,
            mode: 'release', // Fallback base mode, will be ignored by -config
            isCustom: true,
            customName: configName
          });
        }
      }
    } catch (e) {
      this.output.appendLine(`[CVI] Could not parse custom configs from ${ref.absolutePath}`);
    }

    const selected = await vscode.window.showQuickPick(modeItems, {
      canPickMany: true,
      placeHolder: 'Select the build modes to compile sequentially'
    });

    if (!selected || selected.length === 0) {
      return;
    }

    const actionChoice = await vscode.window.showQuickPick(
      [
        { label: 'Build', description: 'Sequential incremental build', action: 'build', rebuild: false },
        { label: 'Rebuild', description: 'Sequential full rebuild (Rebuild All)', action: 'rebuild', rebuild: true },
        { label: 'Clean', description: 'Sequential clean of generated files and build artifacts', action: 'clean', rebuild: false }
      ],
      { placeHolder: 'Select the batch build action' }
    );

    if (!actionChoice) {
      return;
    }

    const useNinja = this.buildEngine === 'ninja' && Boolean(this.discreteBuilds);
    let installation = undefined;
    if (!useNinja && actionChoice.action !== 'clean') {
      installation = await this.requireCompiler();
      if (!installation?.compileExe) {
        return;
      }
    }

    // Save the original state to restore it at the end
    const originalMode = this.buildMode;
    const originalCustomConfig = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '');
    let successCount = 0;

    const actionTitle = actionChoice.action === 'clean' ? 'CLEAN' : 'BUILD';
    this.output.show(true);
    this.output.appendLine('='.repeat(80));
    this.output.appendLine(` CVI BATCH ${actionTitle} (${useNinja ? 'NINJA' : 'COMPILE.EXE'}) | ${ref.name}`);
    this.output.appendLine('='.repeat(80));
    this.output.appendLine('');

    this._isBuilding = true;
    this._buildingProject = ref.absolutePath;
    this._onDidChangeBuilding.fire({ isBuilding: true, projectPath: ref.absolutePath, label: `Batch ${actionChoice.label}ing ${ref.name}` });
    void vscode.commands.executeCommand('setContext', 'labwindowsCvi.isBuilding', true);

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `LabWindows/CVI: Batch ${actionChoice.label}ing ${ref.name}...`,
          cancellable: false
        },
        async (progress) => {
          for (let i = 0; i < selected.length; i++) {
            const item = selected[i];
            const configLabel = item.isCustom ? item.customName! : item.mode.toUpperCase();
            progress.report({ message: `[${i + 1}/${selected.length}] ${configLabel}...` });
            this.output.appendLine(`--- [Batch ${actionChoice.label}] Setting build mode to: ${configLabel} ---`);
            
            // set the base buildMode
            await vscode.workspace.getConfiguration('labwindowsCvi').update('buildMode', item.mode, vscode.ConfigurationTarget.Workspace);
            
            // Set the customBuildConfiguration if necessary, otherwise clear it
            const customValue = item.isCustom ? item.customName : '';
            await vscode.workspace.getConfiguration('labwindowsCvi').update('customBuildConfiguration', customValue, vscode.ConfigurationTarget.Workspace);
            
            this.workspaces.synchronizeLibrariesForWorkspace();
            this.workspaces.refresh();
            
            let ok = false;
            if (actionChoice.action === 'clean') {
              if (useNinja && this.discreteBuilds) {
                await this.discreteBuilds.clean(ref, false);
              } else {
                await this.clean(ref, false);
              }
              ok = true;
            } else if (useNinja && this.discreteBuilds) {
              ok = await this.discreteBuilds.build(actionChoice.rebuild, ref);
            } else if (installation) {
              ok = await this.executeBuild(actionChoice.rebuild, ref, installation, progress);
            }
            if (!ok) {
              if (this._abortRequested) {
                return;
              }
              this.output.appendLine(`\n[CVI] !!! Batch ${actionChoice.label} aborted: failed on ${configLabel} !!!`);
              vscode.window.showErrorMessage(`LabWindows/CVI: Batch ${actionChoice.label} failed on ${configLabel} configuration.`);
              return;
            }
            successCount++;
          }

          this.output.appendLine('');
          this.output.appendLine('='.repeat(80));
          this.output.appendLine(` BATCH ${actionTitle} COMPLETED SUCCESSFULLY (${successCount}/${selected.length} configurations)`);
          this.output.appendLine('='.repeat(80));
          vscode.window.showInformationMessage(`LabWindows/CVI: Batch ${actionChoice.label} completed successfully (${successCount} configurations).`);
        }
      );
    } finally {
      // Restore everything as it was before the batch
      await vscode.workspace.getConfiguration('labwindowsCvi').update('buildMode', originalMode, vscode.ConfigurationTarget.Workspace);
      await vscode.workspace.getConfiguration('labwindowsCvi').update('customBuildConfiguration', originalCustomConfig, vscode.ConfigurationTarget.Workspace);
      this.workspaces.synchronizeLibrariesForWorkspace();
      this.workspaces.refresh();
      this._isBuilding = false;
      this._buildingProject = undefined;
      void vscode.commands.executeCommand('setContext', 'labwindowsCvi.isBuilding', false);
      this._onDidChangeBuilding.fire({ isBuilding: false });
    }
  }

  async compileFile(filePath: string, projectRef?: CviWorkspaceProjectRef): Promise<boolean> {
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing CVI project is available to provide compiler options.');
      return false;
    }
    if (this._isBuilding) {
      vscode.window.showWarningMessage('A LabWindows/CVI build is already in progress.');
      return false;
    }
    if (path.extname(filePath).toLowerCase() !== '.c') {
      vscode.window.showErrorMessage('Compile File is available only for C source files.');
      return false;
    }
    if (!fs.existsSync(filePath)) {
      vscode.window.showErrorMessage(`Source file not found: ${filePath}`);
      return false;
    }
    const installation = await this.requireCompiler();
    if (!installation?.compileExe) {
      return false;
    }

    const baseName = path.basename(filePath);
    this._isBuilding = true;
    this._buildingProject = ref.absolutePath;
    this._onDidChangeBuilding.fire({ isBuilding: true, projectPath: ref.absolutePath, label: `Compiling ${baseName}` });
    void vscode.commands.executeCommand('setContext', 'labwindowsCvi.isBuilding', true);

    try {
      return await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `LabWindows/CVI: Compiling ${baseName}...`,
          cancellable: false
        },
        async () => {
          const customConfig = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '').trim();
          const configLabel = formatConfigurationLabel(this.buildMode, customConfig);
          const report = this.beginOutput(`Compile ${baseName}`, true, baseName, configLabel, 'Build Status');
          let success = false;
          try {
            const { args: compilerArgs, effective } = this.compilerArgumentsForProject(ref, false, ref);
            this.appendSection('SOURCE / TOOLCHAIN', this.traceOutput);
            this.traceOutput.appendLine(`  Source    : ${filePath}`);
            this.traceOutput.appendLine(`  Project   : ${ref.absolutePath}`);
            this.traceOutput.appendLine(`  Config    : ${effective.displayLabel}`);
            this.traceOutput.appendLine(`  Compiler  : ${installation.compileExe}`);
            this.traceOutput.appendLine('');

            const args = [filePath, ref.absolutePath, ...compilerArgs];
            const result = await this.runCviCompile(installation.compileExe!, args, path.dirname(ref.absolutePath), `Compile ${baseName} (${effective.displayLabel})`);
            success = result.success;
            if (success) {
              vscode.window.showInformationMessage(`${baseName} compiled successfully.`);
            }
            return success;
          } finally {
            this.finishOutput(report, success, success ? '' : `Compile ${baseName}`);
          }
        }
      );
    } finally {
      this._isBuilding = false;
      this._buildingProject = undefined;
      void vscode.commands.executeCommand('setContext', 'labwindowsCvi.isBuilding', false);
      this._onDidChangeBuilding.fire({ isBuilding: false });
    }
  }

  async run(projectRef?: CviWorkspaceProjectRef): Promise<void> {
    await this.buildAndRun(projectRef);
  }

  async buildAndRun(projectRef?: CviWorkspaceProjectRef): Promise<void> {
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing CVI project is available to build and run.');
      return;
    }
    const success = await this.build(false, ref);
    if (!success) {
      return;
    }
    await this.runWithoutBuild(ref);
  }

  async runWithoutBuild(projectRef?: CviWorkspaceProjectRef): Promise<void> {
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing CVI project is available to run.');
      return;
    }
    const project = this.workspaces.getProject(ref);
    const run = this.projectSettings.getSettings(ref).run;
    const effective = this.resolveProjectEffectiveBuildConfig(ref, ref);
    const targetPath = this.parser.getTargetPath(ref.absolutePath, effective.customName || effective.mode);
    const useExternalHost = project?.targetType === 'Dynamic Link Library' && run.externalProcessPath.trim().length > 0;
    const rawExecutablePath = useExternalHost ? run.externalProcessPath.trim() : targetPath;
    if (!rawExecutablePath) {
      vscode.window.showErrorMessage(`The output target for ${ref.name} could not be resolved from the CVI project.`);
      return;
    }
    const executablePath = normalizeRuntimePath(rawExecutablePath);
    if (executablePath !== rawExecutablePath) {
      this.output.appendLine(`[CVI] Normalized runtime path: ${rawExecutablePath} -> ${executablePath}`);
    }
    if (path.extname(executablePath).toLowerCase() !== '.exe') {
      vscode.window.showErrorMessage(`The selected target is ${path.basename(executablePath)}, not an executable. Configure an external executable for DLL debugging in CVI Project Build Settings.`);
      return;
    }
    if (!fs.existsSync(executablePath)) {
      if (useExternalHost) {
        vscode.window.showErrorMessage(`The external executable configured for DLL debugging does not exist: ${executablePath}`);
        this.output.appendLine(`[CVI] DLL external executable not found: ${executablePath}`);
      } else {
        vscode.window.showErrorMessage(`The executable does not exist: ${executablePath}. Use Build and Run to create the target before launching it.`);
        this.output.appendLine(`[CVI] Executable not found: ${executablePath}`);
      }
      return;
    }
    const fallbackArgs = vscode.workspace.getConfiguration('labwindowsCvi').get<string[]>('runArguments', []);
    const args = run.arguments.trim() ? this.projectSettings.parseArguments(run.arguments) : fallbackArgs;
    const configuredCwd = run.workingDirectory.trim();
    const cwd = configuredCwd ? normalizeRuntimePath(configuredCwd) : path.dirname(executablePath);
    if (configuredCwd && cwd !== configuredCwd) {
      this.output.appendLine(`[CVI] Normalized working directory: ${configuredCwd} -> ${cwd}`);
    }
    if (!fs.existsSync(cwd)) {
      vscode.window.showErrorMessage(`The configured working directory does not exist: ${cwd}`);
      return;
    }
    const child = spawn(executablePath, args, { cwd, env: this.projectSettings.parseEnvironment(run.environmentOptions), detached: true, shell: false, stdio: 'ignore' });
    child.unref();
    this.output.appendLine(`[CVI] Started ${executablePath} ${args.map(renderArgument).join(' ')}`);
  }

  async prepareDebugConfiguration(projectRef?: CviWorkspaceProjectRef): Promise<vscode.DebugConfiguration | undefined> {
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing CVI project is available for debugging.');
      return undefined;
    }
    if (this.buildMode === 'release' || this.buildMode === 'release64') {
      const debugMode: CviBuildMode = this.buildMode === 'release64' ? 'debug64' : 'debug';
      const answer = await vscode.window.showWarningMessage(
        `The active build mode is ${this.buildMode}. Switch to ${debugMode}, build the project and launch the VS Code debugger?`,
        'Switch and Debug', 'Cancel'
      );
      if (answer !== 'Switch and Debug') {
        return undefined;
      }
      await vscode.workspace.getConfiguration('labwindowsCvi').update('buildMode', debugMode, vscode.ConfigurationTarget.Workspace);
    }

    const success = await this.build(false, ref);
    if (!success) {
      return undefined;
    }

    const project = this.workspaces.getProject(ref);
    const run = this.projectSettings.getSettings(ref).run;
    const effective = this.resolveProjectEffectiveBuildConfig(ref, ref);
    const targetPath = this.parser.getTargetPath(ref.absolutePath, effective.customName || effective.mode);
    const useExternalHost = project?.targetType === 'Dynamic Link Library' && run.externalProcessPath.trim().length > 0;
    const rawExecutablePath = useExternalHost ? run.externalProcessPath.trim() : targetPath;
    if (!rawExecutablePath) {
      vscode.window.showErrorMessage(`The output target for ${ref.name} could not be resolved from the CVI project.`);
      return undefined;
    }
    const executablePath = normalizeRuntimePath(rawExecutablePath);
    if (!fs.existsSync(executablePath)) {
      vscode.window.showErrorMessage(`The executable does not exist: ${executablePath}`);
      return undefined;
    }

    // Verify cpptools extension
    const cppExt = vscode.extensions.getExtension('ms-vscode.cpptools') || vscode.extensions.getExtension('ms-vscode.cpptools-extension-pack');
    if (!cppExt) {
      const answer = await vscode.window.showWarningMessage(
        'Native debugging in VS Code requires the "C/C++" extension (ms-vscode.cpptools). Would you like to install it now?',
        'Install Extension', 'Cancel'
      );
      if (answer === 'Install Extension') {
        await vscode.commands.executeCommand('workbench.extensions.installExtension', 'ms-vscode.cpptools');
      }
      return undefined;
    }

    const envObj = this.projectSettings.parseEnvironment(run.environmentOptions);
    const envList = Object.entries(envObj).map(([name, value]) => ({ name, value }));
    const workingDir = run.workingDirectory.trim() ? normalizeRuntimePath(run.workingDirectory.trim()) : path.dirname(executablePath);
    const argsList = run.arguments.trim() ? this.projectSettings.parseArguments(run.arguments) : [];

          const is64 = this.buildMode === 'debug64' || this.buildMode === 'release64';
      const gdbPath = await this.gdbService.ensureGdb(is64);
      if (!gdbPath) {
        return undefined;
      }

      // Ensure DWARF symbols are enabled via objcopy and stoppoint FDE is injected for 32-bit
      await this.gdbService.enableDwarfSymbols(executablePath);

      // Clean up previous dump file
      const dumpPathNormalized = path.join(os.tmpdir(), 'cvi_res_dump.txt').replace(/\\/g, '/');
      const trapScriptPath = path.join(os.tmpdir(), 'cvi_gdb_exit_trap.gdb').replace(/\\/g, '/');
      try {
        if (fs.existsSync(dumpPathNormalized)) fs.unlinkSync(dumpPathNormalized);
      } catch { /* ignore */ }

      // Find return address of main for silent leak detection trap
      const mainRetAddr = await this.gdbService.findMainReturnAddress(executablePath, gdbPath);
      // In GDB, 32-bit symbol table has one leading underscore (_CVI_Resource_DumpToFile, _SetCurrentDebuggingLevel),
      // while 64-bit has two (__CVI_Resource_DumpToFile, __SetCurrentDebuggingLevel).
      const dumpSymbol = is64 ? '__CVI_Resource_DumpToFile' : '_CVI_Resource_DumpToFile';
      let gdbTrapScript = 'set breakpoint pending on\n';

      // Python silent startup hook to initialize CVI tracking level 3 at main
      // and silent internal hook to capture DebugPrintf output via OutputDebugStringA
      // without stopping or interfering with MIEngine DAP session state
      gdbTrapScript += `python
import gdb, struct

class _CviTrackingInitBp(gdb.Breakpoint):
    def stop(self):
        for sym in ["_SetCurrentDebuggingLevel", "__SetCurrentDebuggingLevel"]:
            try:
                gdb.parse_and_eval("(void)" + sym + "(3)")
                break
            except Exception:
                pass
        return False
try:
    _CviTrackingInitBp("main")
except Exception:
    pass

class _CviDebugPrintfHook(gdb.Breakpoint):
    def __init__(self, spec):
        super().__init__(spec, internal=True)

    def stop(self):
        try:
            frame = gdb.newest_frame()
            arch = frame.architecture().name()
            inferior = gdb.selected_inferior()
            if '64' in arch:
                try:
                    str_ptr = int(frame.read_register('rcx'))
                except Exception:
                    str_ptr = int(gdb.parse_and_eval('(unsigned long long)$rcx'))
            else:
                try:
                    esp = int(frame.read_register('esp'))
                except Exception:
                    esp = int(gdb.parse_and_eval('(unsigned long)$esp'))
                str_ptr = struct.unpack('<I', inferior.read_memory(esp + 4, 4))[0]
            if str_ptr != 0:
                mem = inferior.read_memory(str_ptr, 4096)
                null_idx = bytes(mem).find(b'\\0')
                if null_idx != -1:
                    mem = mem[:null_idx]
                raw_bytes = bytes(mem)
                try:
                    msg = raw_bytes.decode('utf-8')
                except UnicodeDecodeError:
                    msg = raw_bytes.decode('latin1', 'replace')
                for line in msg.splitlines():
                    if line:
                        gdb.write('[CVI_DEBUG_PRINTF] ' + line + '\\n', gdb.STDOUT)
        except Exception:
            pass
        return False

for sym in ['KERNELBASE!OutputDebugStringA', 'OutputDebugStringA']:
    try:
        _CviDebugPrintfHook(sym)
        break
    except Exception:
        pass

class _CviDumpResourcesCmd(gdb.Command):
    """Dump CVI active resources into file using a persistent VirtualAlloc buffer to prevent CRT heap leaks."""
    def __init__(self):
        super().__init__("cvi_dump_resources", gdb.COMMAND_USER)
        self.buf_addr = None

    def invoke(self, arg, from_tty):
        path_str = arg.strip().strip('"').strip("'")
        if not path_str:
            return
        if self.buf_addr is None:
            # Allocate non-CRT memory via Windows VirtualAlloc so cvirte.dll does not track it as a leak
            try:
                res = gdb.parse_and_eval("(void*)VirtualAlloc(0, 512, 0x3000, 4)")
                self.buf_addr = int(res)
            except Exception:
                for alloc_fn in ["malloc", "_malloc", "CVI_Alloc"]:
                    try:
                        res = gdb.parse_and_eval("(void*)" + alloc_fn + "(512)")
                        self.buf_addr = int(res)
                        break
                    except Exception:
                        pass
        if self.buf_addr:
            try:
                raw = (path_str + '\\0').encode('utf-8')
                gdb.selected_inferior().write_memory(self.buf_addr, raw)
                for dump_fn in ["__CVI_Resource_DumpToFile", "_CVI_Resource_DumpToFile"]:
                    try:
                        gdb.parse_and_eval("(int)" + dump_fn + "((const char*)" + str(self.buf_addr) + ")")
                        return
                    except Exception:
                        pass
            except Exception:
                pass
        # Fallback to direct string evaluation if memory write is unsupported
        for dump_fn in ["__CVI_Resource_DumpToFile", "_CVI_Resource_DumpToFile"]:
            try:
                gdb.parse_and_eval('(int)' + dump_fn + '("' + path_str + '")')
                return
            except Exception:
                pass

try:
    _CviDumpResourcesCmd()
except Exception:
    pass
end
`;

      // Silently hook main return and CloseCVIRTE for leak detection dump
      if (mainRetAddr) {
        this.output.appendLine(`[CVI Debug] Configured silent exit leak trap at main return: ${mainRetAddr}`);
        gdbTrapScript += `break *${mainRetAddr}\ncommands\nsilent\ncvi_dump_resources "${dumpPathNormalized}"\ncontinue\nend\n`;
      }
      gdbTrapScript += `break CloseCVIRTE\ncommands\nsilent\ncvi_dump_resources "${dumpPathNormalized}"\ncontinue\nend\n`;

      const breakOnRuntimeErrors = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('debug.breakOnRuntimeErrors', true);
      if (breakOnRuntimeErrors) {
        this.output.appendLine('[CVI Debug] Configured break interception for CVI runtime and library errors.');
        if (is64) {
          const hookOffset = 247;
          const msgExpr = '(char*)$rdx';
          const sevExpr = '$rcx';

          gdbTrapScript += `break ReportUPError\ncommands\nsilent\ntb *ReportUPError+${hookOffset}\ncommands\nsilent\nprintf "\\n================================================================================\\n"\nif ${sevExpr} == 1\nprintf " [LABWINDOWS/CVI FATAL RUN-TIME ERROR]\\n A FATAL run-time memory error occurred in user code!\\n"\nelse\nprintf " [LABWINDOWS/CVI RUN-TIME CHECK ERROR]\\n Execution paused because a LabWindows/CVI Run-Time Check failed!\\n"\nend\nprintf "\\n CVI Error: %s\\n\\n", ${msgExpr}\nprintf " Offending line is highlighted in the VS Code editor.\\n"\nprintf " Check Call Stack and Variables in VS Code to inspect the state.\\n================================================================================\\n\\n"\nreturn\nend\ncontinue\nend\n`;
        } else {
          // 32-bit x86: ReportUPError is cdecl. Intercept at entry point safely without stack distortion
          gdbTrapScript += `break ReportUPError\ncommands\nprintf "\\n================================================================================\\n [LABWINDOWS/CVI RUN-TIME CHECK ERROR]\\n Execution paused because a LabWindows/CVI Run-Time Check failed!\\n Check Call Stack and Variables in VS Code to inspect the offending line.\\n================================================================================\\n\\n"\nend\n`;
        }
        gdbTrapScript += `break _UPLibReportError\ncommands\nprintf "\\n================================================================================\\n [LABWINDOWS/CVI LIBRARY ERROR]\\n Execution paused: A LabWindows/CVI library function reported a run-time error.\\n Check Call Stack in VS Code to identify the library call.\\n================================================================================\\n\\n"\nend\n`;
        gdbTrapScript += `break _UPLibBreakpoint\ncommands\nprintf "\\n================================================================================\\n [LABWINDOWS/CVI BREAKPOINT]\\n Execution paused: Breakpoint() triggered from LabWindows/CVI code.\\n================================================================================\\n\\n"\nend\n`;
        gdbTrapScript += `break CVIAssert\ncommands\nprintf "\\n================================================================================\\n [LABWINDOWS/CVI ASSERTION FAILURE]\\n Execution paused: A LabWindows/CVI assertion (CVIAssert) failed.\\n Check the offending condition and Call Stack in VS Code.\\n================================================================================\\n\\n"\nend\n`;
      }
      fs.writeFileSync(trapScriptPath, gdbTrapScript, 'utf8');

      const setupCommands: any[] = [
        {
          description: 'Set debugger target architecture',
          text: is64 ? 'set architecture i386:x86-64' : 'set architecture i386',
          ignoreFailures: true
        },
        {
          description: 'Enable pretty-printing for gdb',
          text: '-enable-pretty-printing',
          ignoreFailures: true
        },
        {
          description: 'Do not stop on DLL load/unload events',
          text: 'set stop-on-solib-events 0',
          ignoreFailures: true
        },
        {
          description: 'Allow pending breakpoints for shared libraries',
          text: 'set breakpoint pending on',
          ignoreFailures: true
        },
        {
          description: 'Disable thread creation/exit log spam',
          text: 'set print thread-events off',
          ignoreFailures: true
        },
        {
          description: 'Disable kernel debug event noise',
          text: 'set debugevents off',
          ignoreFailures: true
        },
        {
          description: 'Disable kernel exception event trapping on break',
          text: 'set debugexceptions off',
          ignoreFailures: true
        },
        {
          description: 'Keep breakpoints always inserted',
          text: 'set breakpoint always-inserted on',
          ignoreFailures: true
        },
        {
          description: 'Install silent exit resource trap',
          text: `source ${trapScriptPath}`,
          ignoreFailures: true
        }
      ];



      const toolchainDataDir = path.win32.join(path.win32.dirname(gdbPath), 'share', 'gdb');
      const hasDataDir = fs.existsSync(toolchainDataDir);

      const debugConfig: vscode.DebugConfiguration = {
        name: `CVI Debug (GDB): ${ref.name}`,
        type: 'cppdbg',
        request: 'launch',
        targetArchitecture: is64 ? 'x64' : 'x86',
        cviArchitecture: is64 ? 'x64' : 'x86',
        program: executablePath,
        args: argsList,
        stopAtEntry: false,
        cwd: workingDir,
        environment: envList,
        externalConsole: true,
        MIMode: 'gdb',
        miDebuggerPath: gdbPath,
        ...(hasDataDir ? { miDebuggerArgs: `--data-directory="${toolchainDataDir}"` } : {}),
        unknownBreakpointHandling: 'stop',
        logging: {
          programOutput: true,
          exceptions: false,
          moduleLoad: false
        },
        setupCommands
      };

      this.output.appendLine(`[CVI Debug] Prepared VS Code native debugging session (GDB) for ${executablePath}...`);
      this.output.appendLine(`  Debugger : ${gdbPath}`);
      return debugConfig;
  }

  async debugWithVsCode(projectRef?: CviWorkspaceProjectRef): Promise<boolean> {
    const debugConfig = await this.prepareDebugConfiguration(projectRef);
    if (!debugConfig) {
      return false;
    }
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    return await vscode.debug.startDebugging(workspaceFolder, debugConfig);
  }

  async openWorkspaceInCvi(): Promise<void> {
    const workspace = this.workspaces.currentWorkspace;
    if (!workspace) {
      vscode.window.showErrorMessage('No CVI workspace is loaded.');
      return;
    }
    await this.openInCvi(workspace.path, workspace);
  }
  async openProjectInCvi(projectPath: string): Promise<void> { await this.openInCvi(projectPath, this.workspaces.currentWorkspace); }
  async prepareDllImportLibraryGeneration(headerPath: string): Promise<void> {
    if (path.extname(headerPath).toLowerCase() !== '.h' || !fs.existsSync(headerPath)) {
      vscode.window.showErrorMessage('Generate DLL Import Library is available only for an existing header file.');
      return;
    }
    const selected = await vscode.window.showOpenDialog({
      title: 'Select the DLL used to generate the CVI import library',
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { 'Dynamic Link Library': ['dll'] }
    });
    if (!selected?.[0]) {
      return;
    }
    await vscode.env.clipboard.writeText(selected[0].fsPath);
    await this.openInCvi(headerPath, this.workspaces.currentWorkspace, true);
    void vscode.window.showInformationMessage(
      'The header is open in LabWindows/CVI and the DLL path has been copied to the clipboard. In CVI, use Options > Generate DLL Import Library, then paste the DLL path when prompted.',
      'OK'
    );
  }

  async openPanelInCvi(panelPath: string): Promise<void> {
    if (!fs.existsSync(panelPath)) {
      vscode.window.showErrorMessage(`Panel not found: ${panelPath}`);
      return;
    }
    await this.openInCvi(panelPath, this.workspaces.currentWorkspace, true);
  }

  private beginOutput(
    label: string,
    isLegacy = false,
    projectName?: string,
    configLabel?: string,
    headerVerb = 'Build Status'
  ): CviBuildReport {
    const report: CviBuildReport = {
      label,
      startedAt: new Date(),
      startedMs: Date.now(),
      toolRuns: 0,
      errors: [],
      warnings: [],
      notes: [],
      projectTotal: 0,
      projectBuilt: 0,
      isLegacy,
      projectName,
      configLabel
    };
    this.currentReport = report;
    this.diagnostics.clear();
    this.output.clear();
    this.traceOutput.clear();
    this.output.show(true);

    if (isLegacy) {
      const targetLabel = projectName ? `${projectName}` : label;
      const effectiveConfig = configLabel || formatConfigurationLabel(this.buildMode);
      this.output.appendLine(`${headerVerb} (${targetLabel}, ${effectiveConfig})`);

      const detail = this.logDetail();
      this.traceOutput.appendLine('='.repeat(80));
      this.traceOutput.appendLine(` CVI BUILD (LEGACY) |  ${label}`);
      this.traceOutput.appendLine('='.repeat(80));
      this.traceOutput.appendLine(`  Target    : ${targetLabel}`);
      this.traceOutput.appendLine(`  Config    : ${effectiveConfig}`);
      this.traceOutput.appendLine(`  Mode      : ${this.buildMode}`);
      this.traceOutput.appendLine(`  Started   : ${formatDateTime(report.startedAt)}`);
      this.traceOutput.appendLine(`  Log detail: ${detail}`);
      this.traceOutput.appendLine('='.repeat(80));
      this.traceOutput.appendLine('');
    } else {
      const detail = this.logDetail();
      this.output.appendLine('='.repeat(80));
      this.output.appendLine(` CVI BUILD  |  ${label}`);
      this.output.appendLine('='.repeat(80));
      this.output.appendLine(`  Mode      : ${this.buildMode}`);
      this.output.appendLine(`  Started   : ${formatDateTime(report.startedAt)}`);
      this.output.appendLine(`  Log detail: ${detail}`);
      this.output.appendLine('');
      this.output.appendLine('  Full compile.exe commands, CVI log files and raw tool output are available in:');
      this.output.appendLine('  Output -> LabWindows/CVI Build Trace');
      this.output.appendLine('');

      this.traceOutput.appendLine('='.repeat(80));
      this.traceOutput.appendLine(` CVI BUILD TRACE  |  ${label}`);
      this.traceOutput.appendLine('='.repeat(80));
      this.traceOutput.appendLine(`Mode    : ${this.buildMode}`);
      this.traceOutput.appendLine(`Started : ${formatDateTime(report.startedAt)}`);
      this.traceOutput.appendLine('');
    }
    return report;
  }

  private finishOutput(report: CviBuildReport, success: boolean, failedAt?: string): void {
    if (this.currentReport !== report) {
      return;
    }
    if (this._abortRequested) {
      this.currentReport = undefined;
      return;
    }
    const durationMs = Date.now() - report.startedMs;

    if (report.isLegacy) {
      // In Legacy mode (compile.exe):
      // Emit diagnostics between header and final status only if there are error/warning messages:
      const diagnostics = [...report.errors, ...report.warnings];
      for (const diag of diagnostics) {
        this.output.appendLine(formatCviDiagnosticConcise(diag));
      }
      this.output.appendLine(success ? 'Success' : 'Failure');

      // Trace output receives all execution details:
      this.traceOutput.appendLine('');
      this.traceOutput.appendLine('='.repeat(80));
      this.traceOutput.appendLine(success ? ' BUILD TRACE ENDED: SUCCESS' : ' BUILD TRACE ENDED: FAILURE');
      this.traceOutput.appendLine(`  Duration   : ${formatDuration(durationMs)}`);
      this.traceOutput.appendLine(`  Tool runs  : ${report.toolRuns}`);
      if (report.projectTotal > 0) {
        this.traceOutput.appendLine(`  Projects   : ${report.projectBuilt}/${report.projectTotal}`);
      }
      this.traceOutput.appendLine(`  Errors     : ${report.errors.length}`);
      this.traceOutput.appendLine(`  Warnings   : ${report.warnings.length}`);
      if (!success) {
        const firstError = report.errors[0];
        this.traceOutput.appendLine(`  Failed at  : ${failedAt || report.failedAt || 'unknown step'}`);
        if (firstError) {
          this.traceOutput.appendLine('  First error:');
          const location = formatDiagnosticLocation(firstError);
          if (location) {
            this.traceOutput.appendLine(`      ${location}`);
          }
          this.traceOutput.appendLine(`      ${firstError.message}`);
        }
      }
      this.traceOutput.appendLine('='.repeat(80));
      this.currentReport = undefined;
      return;
    }

    this.output.appendLine('');
    this.output.appendLine('='.repeat(80));
    this.output.appendLine(success ? ' BUILD SUCCEEDED' : ' BUILD FAILED');
    this.output.appendLine('='.repeat(80));
    this.output.appendLine(`  Duration   : ${formatDuration(durationMs)}`);
    this.output.appendLine(`  Tool runs  : ${report.toolRuns}`);
    if (report.projectTotal > 0) {
      this.output.appendLine(`  Projects   : ${report.projectBuilt}/${report.projectTotal}`);
    }
    this.output.appendLine(`  Errors     : ${report.errors.length}`);
    this.output.appendLine(`  Warnings   : ${report.warnings.length}`);
    if (!success) {
      const firstError = report.errors[0];
      this.output.appendLine(`  Failed at  : ${failedAt || report.failedAt || 'unknown step'}`);
      if (firstError) {
        this.output.appendLine('  First error:');
        const location = formatDiagnosticLocation(firstError);
        if (location) {
          this.output.appendLine(`      ${location}`);
        }
        this.output.appendLine(`      ${firstError.message}`);
      }
      this.output.appendLine('');
      this.output.appendLine('  Next steps:');
      this.output.appendLine('    1. Fix the first ERROR block above; later diagnostics may be consequences.');
      this.output.appendLine('    2. Open View -> Problems for clickable CVI build diagnostics when a source location is available.');
      this.output.appendLine('    3. Use Output -> LabWindows/CVI Build Trace for full compile.exe commands, raw output and retained CVI log paths.');
    }
    this.output.appendLine('='.repeat(80));

    this.traceOutput.appendLine('');
    this.traceOutput.appendLine('='.repeat(80));
    this.traceOutput.appendLine(success ? ' BUILD TRACE ENDED: SUCCESS' : ' BUILD TRACE ENDED: FAILURE');
    this.traceOutput.appendLine(`Duration: ${formatDuration(durationMs)}`);
    this.traceOutput.appendLine('='.repeat(80));
    this.currentReport = undefined;
  }

  private appendSection(title: string, targetOutput: vscode.OutputChannel = this.output): void {
    const line = `--- ${title} ${'-'.repeat(Math.max(1, 76 - title.length))}`;
    targetOutput.appendLine(line);
  }

  private logDetail(): CviBuildLogDetail {
    const value = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('buildLogDetail', 'normal');
    return value === 'compact' || value === 'normal' || value === 'verbose' ? value : 'normal';
  }

  showBuildProblems(): void {
    void vscode.commands.executeCommand('workbench.actions.view.problems');
  }

  showFullBuildTrace(): void {
    this.traceOutput.show(true);
  }

  private async requireCompiler(): Promise<CviInstallation | undefined> {
    let installation = this.installations.getActiveInstallation(this.workspaces.currentWorkspace?.cviDir);
    if (!installation?.compileExe) {
      installation = await this.installations.selectInstallation(this.workspaces.currentWorkspace?.cviDir);
    }
    if (!installation?.compileExe) {
      vscode.window.showErrorMessage('compile.exe was not found. Select the correct LabWindows/CVI installation directory.');
      return undefined;
    }
    return installation;
  }

  resolveProjectEffectiveBuildConfig(
    item: CviWorkspaceProjectRef,
    activeRef?: CviWorkspaceProjectRef
  ): { mode: CviBuildMode; customName?: string; displayLabel: string } {
    const config = vscode.workspace.getConfiguration('labwindowsCvi');
    const activeCustom = config.get<string>('customBuildConfiguration', '').trim();
    const baseMode = this.buildMode;
    const is64Bit = baseMode.toLowerCase().endsWith('64');
    const isRelease = baseMode.toLowerCase().startsWith('release');
    const standardLabel = modeDescription(baseMode);

    if (!activeCustom) {
      return { mode: baseMode, displayLabel: standardLabel };
    }

    const currentActive = activeRef ?? this.workspaces.activeProjectRef;
    const isActive = currentActive
      ? item.absolutePath.toLowerCase() === currentActive.absolutePath.toLowerCase()
      : true;

    if (isActive) {
      return {
        mode: baseMode,
        customName: activeCustom,
        displayLabel: `${activeCustom} (${standardLabel})`
      };
    }

    // For secondary projects: check if a custom config with same name, bitness, and mode exists
    try {
      const customs = this.parser.getCustomConfigurations(item.absolutePath);
      const matching = customs.find(
        (c) =>
          c.name.toLowerCase() === activeCustom.toLowerCase() &&
          c.is64Bit === is64Bit &&
          c.isRelease === isRelease
      );
      if (matching) {
        return {
          mode: baseMode,
          customName: matching.name,
          displayLabel: `${matching.name} (${standardLabel})`
        };
      }
    } catch {
      // Ignore parsing errors on secondary projects
    }

    // Otherwise, build secondary project using its standard configuration matching same bitness & mode
    return {
      mode: baseMode,
      displayLabel: `${standardLabel} (Standard fallback)`
    };
  }

  compilerArgumentsForProject(
    item: CviWorkspaceProjectRef,
    rebuild: boolean,
    activeRef?: CviWorkspaceProjectRef
  ): { args: string[]; effective: { mode: CviBuildMode; customName?: string; displayLabel: string } } {
    const effective = this.resolveProjectEffectiveBuildConfig(item, activeRef);
    const config = vscode.workspace.getConfiguration('labwindowsCvi');
    const extraArguments = config.get<string[]>('extraCompilerArguments', []);
    const args: string[] = [`-${effective.mode}`];
    if (rebuild) args.push('-rebuild');
    if (effective.customName) {
      args.push(`-config=${effective.customName}`);
    }
    args.push(...extraArguments);
    return { args, effective };
  }

  private commonCompilerArguments(rebuild: boolean): string[] {
    const ref = this.workspaces.activeProjectRef ?? { absolutePath: '', name: '', index: 0, relativePath: '', exists: false };
    return this.compilerArgumentsForProject(ref, rebuild).args;
  }

  private async runCviCompile(compileExe: string, args: string[], cwd: string, label: string): Promise<CviToolRunResult> {
    const logFile = this.createBuildLogPath(cwd, label);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    try { fs.rmSync(logFile, { force: true }); } catch { /* ignored */ }
    const allArgs = [...args, '-log', logFile];
    const started = Date.now();
    const detail = this.logDetail();

    this.traceOutput.appendLine(`--- ${label} ${'-'.repeat(Math.max(1, 76 - label.length))}`);
    this.traceOutput.appendLine(`Tool             : ${compileExe}`);
    this.traceOutput.appendLine(`Working directory: ${cwd}`);
    this.traceOutput.appendLine(`Arguments        : ${allArgs.map(renderArgument).join(' ')}`);
    this.traceOutput.appendLine(`CVI log file     : ${logFile}`);
    this.traceOutput.appendLine('');

    if (detail === 'verbose') {
      this.output.appendLine(`  [RUN] ${label}`);
      this.output.appendLine(`      Tool      : ${compileExe}`);
      this.output.appendLine(`      Arguments : ${allArgs.map(renderArgument).join(' ')}`);
      this.output.appendLine(`      Log file  : ${logFile}`);
      this.output.appendLine('');
    }

    return await new Promise<CviToolRunResult>((resolve) => {
      let stdout = '';
      let stderr = '';
      let logText = '';
      let logOffset = 0;
      let closed = false;
      const drainLog = (): void => {
        if (this._abortRequested || !fs.existsSync(logFile)) return;
        try {
          const data = fs.readFileSync(logFile);
          if (data.length > logOffset) {
            const chunk = data.subarray(logOffset).toString();
            this.traceOutput.append(chunk);
            logText += chunk;
            logOffset = data.length;
          }
        } catch { /* log file may be temporarily locked by CVI */ }
      };
      const timer = setInterval(drainLog, 150);
      const finish = (code: number | null, launchError?: Error): void => {
        if (closed) return;
        closed = true;
        this.activeChildProcess = undefined;
        clearInterval(timer);
        drainLog();
        if (this._abortRequested) {
          resolve({ success: false, code: code ?? -1, stdout: '', stderr: '', logText: '', logFile, durationMs: Date.now() - started, diagnostics: [] });
          return;
        }
        const durationMs = Date.now() - started;
        const combinedOutput = [stdout, stderr, logText].filter(Boolean).join('\n');
        const diagnostics = launchError
          ? [{ severity: 'error' as const, message: `Unable to start ${compileExe}: ${launchError.message}`, toolLabel: label, rawLine: launchError.message, hint: 'Check that the LabWindows/CVI installation path is valid and that compile.exe can be launched from VS Code.' }]
          : parseCviDiagnostics(combinedOutput, label, cwd);
        const result: CviToolRunResult = { success: !launchError && code === 0, code, stdout, stderr, logText, logFile, durationMs, diagnostics };
        this.recordToolResult(label, compileExe, allArgs, cwd, result);
        if (launchError) {
          vscode.window.showErrorMessage(`Unable to start LabWindows/CVI compiler: ${launchError.message}`);
        } else if (code !== 0) {
          vscode.window.showErrorMessage(`${label} failed. Open the LabWindows/CVI output channel for details.`);
        }
        resolve(result);
      };
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CVIBUILDENGINE: 'LEGACY'
      };
      const child = spawn(compileExe, allArgs, { cwd, env, windowsHide: true, shell: false });
      this.activeChildProcess = child;
      child.stdout.on('data', (data: Buffer) => {
        if (this._abortRequested) return;
        const text = normalizeOutputText(data.toString());
        stdout += text;
        this.traceOutput.append(text);
      });
      child.stderr.on('data', (data: Buffer) => {
        if (this._abortRequested) return;
        const text = normalizeOutputText(data.toString());
        stderr += text;
        this.traceOutput.append(text);
      });
      child.on('error', (error) => finish(null, error));
      child.on('close', (code) => finish(code));
    });
  }

  private recordToolResult(label: string, executable: string, args: string[], cwd: string, result: CviToolRunResult): void {
    const report = this.currentReport;
    if (report) {
      report.toolRuns += 1;
      const errors = result.diagnostics.filter((item) => item.severity === 'error');
      const warnings = result.diagnostics.filter((item) => item.severity === 'warning');
      const notes = result.diagnostics.filter((item) => item.severity === 'note');
      report.errors.push(...errors);
      report.warnings.push(...warnings);
      report.notes.push(...notes);
      if (!result.success && !report.failedAt) {
        report.failedAt = label;
      }
      this.publishCurrentDiagnostics(report);
    }

    this.traceOutput.appendLine('');
    this.traceOutput.appendLine('stdout:');
    this.traceOutput.appendLine(result.stdout.trimEnd() || '  <empty>');
    this.traceOutput.appendLine('');
    this.traceOutput.appendLine('stderr:');
    this.traceOutput.appendLine(result.stderr.trimEnd() || '  <empty>');
    this.traceOutput.appendLine('');
    this.traceOutput.appendLine('CVI log file:');
    this.traceOutput.appendLine(`  ${result.logFile}`);
    this.traceOutput.appendLine('');
    this.traceOutput.appendLine('CVI log content captured by extension:');
    this.traceOutput.appendLine(result.logText.trimEnd() || '  <empty>');
    this.traceOutput.appendLine('');
    this.traceOutput.appendLine(`Exit code: ${String(result.code)}`);
    this.traceOutput.appendLine(`Duration : ${formatDuration(result.durationMs)}`);
    this.traceOutput.appendLine('');

    const isLegacy = Boolean(report?.isLegacy);
    const targetChannel = isLegacy ? this.traceOutput : this.output;

    const status = result.success ? '[OK]' : '[X]';
    const detail = result.code !== 0 && result.code !== null ? `exit code ${result.code}, ${formatDuration(result.durationMs)}` : formatDuration(result.durationMs);
    const line = `  ${status} ${label}${result.success ? '' : ' FAILED'} (${detail})`;
    if (!result.success || this.logDetail() !== 'compact') {
      targetChannel.appendLine(line);
    }

    if (this.logDetail() === 'verbose') {
      const raw = [result.stdout, result.stderr, result.logText].filter(Boolean).join('\n').trimEnd();
      if (raw.length > 0) {
        targetChannel.appendLine('      Raw output:');
        targetChannel.appendLine(indentBlock(raw, '      '));
      }
    }

    if (!result.success) {
      this.renderDiagnostics(result.diagnostics, result.stdout, result.stderr, result.logText, targetChannel);
    } else if (result.diagnostics.some((item) => item.severity === 'warning') && this.logDetail() !== 'compact') {
      this.renderDiagnostics(result.diagnostics.filter((item) => item.severity === 'warning'), result.stdout, result.stderr, result.logText, targetChannel);
    }
  }

  private recordSyntheticFailure(label: string, message: string): void {
    const report = this.currentReport;
    if (!report) {
      return;
    }
    const diagnostic: ParsedCviDiagnostic = {
      severity: 'error',
      message,
      toolLabel: label,
      rawLine: message,
      hint: 'Check the configured build action command, working directory and environment options.'
    };
    report.errors.push(diagnostic);
    if (!report.failedAt) {
      report.failedAt = label;
    }
  }

  private renderDiagnostics(
    diagnostics: ParsedCviDiagnostic[],
    stdout: string,
    stderr: string,
    logText: string,
    targetOutput: vscode.OutputChannel = this.output
  ): void {
    const errors = diagnostics.filter((item) => item.severity === 'error');
    const warnings = diagnostics.filter((item) => item.severity === 'warning');
    const relevant = [...errors, ...warnings];
    if (relevant.length === 0) {
      const raw = [stdout, stderr, logText].filter(Boolean).join('\n').trim();
      if (raw.length > 0) {
        targetOutput.appendLine('  ------------------------------------------------------------------------------');
        targetOutput.appendLine('  Raw tool output excerpt:');
        targetOutput.appendLine(indentBlock(raw.split(/\r?\n/).slice(0, 24).join('\n'), '      '));
      }
      targetOutput.appendLine('');
      return;
    }

    targetOutput.appendLine('  ------------------------------------------------------------------------------');
    relevant.forEach((diagnostic, index) => {
      const tag = diagnostic.severity === 'warning' ? 'WARNING' : 'ERROR';
      targetOutput.appendLine(`  [X] ${tag} ${index + 1}/${relevant.length}`);
      const location = formatDiagnosticLocation(diagnostic);
      if (location) {
        targetOutput.appendLine(`      Location : ${location}`);
      }
      if (diagnostic.code) {
        targetOutput.appendLine(`      Code     : ${diagnostic.code}`);
      }
      targetOutput.appendLine(`      Message  : ${diagnostic.message}`);
      if (diagnostic.sourceLine) {
        targetOutput.appendLine(`      Source   : ${diagnostic.sourceLine.trim()}`);
      }
      if (diagnostic.hint) {
        targetOutput.appendLine('      Hint     : ' + diagnostic.hint.replace(/\n/g, '\n                 '));
      }
      targetOutput.appendLine('');
    });
    targetOutput.appendLine('  Full command, complete CVI log path and unfiltered output:');
    targetOutput.appendLine('  Output -> LabWindows/CVI Build Trace');
    targetOutput.appendLine('');
  }

  private publishCurrentDiagnostics(report: CviBuildReport): void {
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const item of [...report.errors, ...report.warnings]) {
      if (!item.file) {
        continue;
      }
      const normalizedFile = this.resolveProjectFilePath(item.file);
      const zeroLine = Math.max(0, (item.line ?? 1) - 1);
      const zeroColumn = Math.max(0, (item.column ?? 1) - 1);
      const range = new vscode.Range(zeroLine, zeroColumn, zeroLine, Math.max(zeroColumn + 1, zeroColumn + (item.sourceLine?.trim().length ?? 1)));
      const severity = item.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error;
      const diagnostic = new vscode.Diagnostic(range, item.hint ? `${item.message}\n\nHint: ${item.hint}` : item.message, severity);
      diagnostic.source = 'CVI Build';
      if (item.code) {
        diagnostic.code = item.code;
      }
      const existing = byFile.get(normalizedFile) ?? [];
      existing.push(diagnostic);
      byFile.set(normalizedFile, existing);
    }
    this.diagnostics.clear();
    for (const [filePath, values] of byFile) {
      this.diagnostics.set(vscode.Uri.file(filePath), values);
    }
  }

  private resolveProjectFilePath(rawFile: string): string {
    const normalized = normalizeRuntimePath(rawFile);
    if (fs.existsSync(normalized)) {
      return normalized;
    }
    const baseName = path.basename(normalized).toLowerCase();
    const refs: CviWorkspaceProjectRef[] = [];
    if (this.workspaces.activeProjectRef) {
      refs.push(this.workspaces.activeProjectRef);
    }
    for (const ref of this.workspaces.currentWorkspace?.projects ?? []) {
      if (!refs.some((r) => r.absolutePath === ref.absolutePath)) {
        refs.push(ref);
      }
    }
    for (const ref of refs) {
      const project = this.workspaces.getProject(ref);
      const matched = project?.files.find((f) => path.basename(f.absolutePath).toLowerCase() === baseName);
      if (matched) {
        return normalizeRuntimePath(matched.absolutePath);
      }
    }
    return normalized;
  }

  private createBuildLogPath(cwd: string, label: string): string {
    const root = this.projectSettings.getConfigurationPath();
    const base = root ? path.dirname(root) : path.join(cwd, '.vscode');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safe = label.replace(/[^A-Za-z0-9_-]+/g, '-');
    return path.join(base, 'cvi-build-logs', `${stamp}-${safe}.log`);
  }

  private async openInCvi(filePath: string, workspace?: CviWorkspace, allowExternalFallback = false): Promise<void> {
    let installation = this.installations.getActiveInstallation(workspace?.cviDir);
    if (!installation?.ideExe) installation = await this.installations.selectInstallation(workspace?.cviDir);
    if (installation?.ideExe) {
      const child = spawn(installation.ideExe, [filePath], { cwd: path.dirname(filePath), detached: true, shell: false, stdio: 'ignore' });
      child.unref();
      return;
    }
    if (allowExternalFallback && await vscode.env.openExternal(vscode.Uri.file(filePath))) return;
    vscode.window.showErrorMessage('cvi.exe was not found. Select the correct LabWindows/CVI installation directory.');
  }
}


function countCompiledSources(files: Array<{ absolutePath: string; excluded: boolean; compileIntoObjectFile: boolean }>): number {
  return files.filter((file) => !file.excluded && file.compileIntoObjectFile && path.extname(file.absolutePath).toLowerCase() === '.c').length;
}

function formatDateTime(date: Date): string {
  return date.toLocaleString();
}

function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${ms} ms`;
  }
  return `${(ms / 1000).toFixed(2)} s`;
}

function indentBlock(text: string, prefix: string): string {
  return text.split(/\r?\n/).map((line) => `${prefix}${line}`).join('\n');
}

function formatDiagnosticLocation(diagnostic: ParsedCviDiagnostic): string {
  if (!diagnostic.file) {
    return '';
  }
  if (diagnostic.line !== undefined && diagnostic.column !== undefined) {
    return `${diagnostic.file}:${diagnostic.line}:${diagnostic.column}`;
  }
  if (diagnostic.line !== undefined) {
    return `${diagnostic.file}:${diagnostic.line}`;
  }
  return diagnostic.file;
}

function parseCviDiagnostics(output: string, toolLabel: string, cwd?: string): ParsedCviDiagnostic[] {
  const diagnostics: ParsedCviDiagnostic[] = [];
  const lines = output.split(/\r?\n/);
  const compilingLine = /^\s*Compiling\s+(.+?\.(?:c|cpp|cc|cxx))\s*$/i;
  const compiledFiles = new Map<string, string>();
  let lastCompiledFile: string | undefined;
  const gccLocation = /^(.+?):(\d+):(\d+):\s*(fatal error|error|warning|note):\s*(.+)$/i;
  const gccLocationNoColumn = /^(.+?):(\d+):\s*(fatal error|error|warning|note):\s*(.+)$/i;
  const msvcLocation = /^(.+?)\((\d+)(?:,(\d+))?\):\s*(fatal error|error|warning)\s*([A-Z]+\d+)?\s*:\s*(.+)$/i;
  const cviQuotedLocation = /^"?([^"\r\n]+?\.(?:c|h|uir|prj))"?\s*,?\s*line\s+(\d+)(?:\s*,?\s*column\s+(\d+))?\s*[:\-]\s*(fatal error|error|warning|note)\s*[:\-]?\s*(.+)$/i;
  const cviLocation = /^(.+?\.(?:c|h|uir|prj))\s*\((\d+)(?:\s*,\s*(\d+))?\)\s*[:\-]\s*(fatal error|error|warning|note)\s*[:\-]?\s*(.+)$/i;
  const cviCodeFirst = /^(fatal error|error|warning|note)\s*(?:([A-Z]+\d+|\-?\d+)\s*)?[:\-]\s*(.+)$/i;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const compilingMatch = line.match(compilingLine);
    if (compilingMatch) {
      const fullCompiledPath = resolveDiagnosticFile(compilingMatch[1], cwd);
      lastCompiledFile = fullCompiledPath;
      compiledFiles.set(path.basename(fullCompiledPath).toLowerCase(), fullCompiledPath);
      continue;
    }
    let match = line.match(gccLocation);
    if (match) {
      const message = match[5].trim();
      diagnostics.push({
        severity: normalizeSeverity(match[4]),
        file: resolveDiagnosticFile(match[1], cwd, compiledFiles, lastCompiledFile),
        line: Number(match[2]),
        column: Number(match[3]),
        message,
        sourceLine: findLikelySourceLine(lines, index + 1),
        hint: hintForDiagnostic(message),
        toolLabel,
        rawLine: line
      });
      continue;
    }
    match = line.match(gccLocationNoColumn);
    if (match) {
      const message = match[4].trim();
      diagnostics.push({
        severity: normalizeSeverity(match[3]),
        file: resolveDiagnosticFile(match[1], cwd, compiledFiles, lastCompiledFile),
        line: Number(match[2]),
        message,
        sourceLine: findLikelySourceLine(lines, index + 1),
        hint: hintForDiagnostic(message),
        toolLabel,
        rawLine: line
      });
      continue;
    }
    match = line.match(msvcLocation);
    if (match) {
      const message = match[6].trim();
      diagnostics.push({
        severity: normalizeSeverity(match[4]),
        file: resolveDiagnosticFile(match[1], cwd, compiledFiles, lastCompiledFile),
        line: Number(match[2]),
        column: match[3] ? Number(match[3]) : undefined,
        code: match[5]?.trim(),
        message,
        sourceLine: findLikelySourceLine(lines, index + 1),
        hint: hintForDiagnostic(message),
        toolLabel,
        rawLine: line
      });
      continue;
    }
    match = line.match(cviQuotedLocation) ?? line.match(cviLocation);
    if (match) {
      const message = match[5].trim();
      diagnostics.push({
        severity: normalizeSeverity(match[4]),
        file: resolveDiagnosticFile(match[1], cwd, compiledFiles, lastCompiledFile),
        line: Number(match[2]),
        column: match[3] ? Number(match[3]) : undefined,
        message,
        sourceLine: findLikelySourceLine(lines, index + 1),
        hint: hintForDiagnostic(message),
        toolLabel,
        rawLine: line
      });
      continue;
    }

    const linkerDiagnostic = parseLinkerDiagnostic(line, toolLabel);
    if (linkerDiagnostic) {
      diagnostics.push(linkerDiagnostic);
      continue;
    }

    match = line.trim().match(cviCodeFirst);
    if (match && isLikelyCviDiagnosticLine(line)) {
      const message = match[3].trim();
      diagnostics.push({
        severity: normalizeSeverity(match[1]),
        code: match[2]?.trim(),
        message,
        hint: hintForDiagnostic(message),
        toolLabel,
        rawLine: line
      });
    }
  }

  return coalesceDiagnostics(diagnostics);
}

function resolveDiagnosticFile(
  rawFile: string,
  cwd?: string,
  compiledFiles?: Map<string, string>,
  lastCompiledFile?: string
): string {
  let cleaned = normalizeRuntimePath(rawFile.trim().replace(/^["']+|["']+$/g, '').trim());
  if (/^[\\/][^\\/]/.test(cleaned) && !/^[a-zA-Z]:/.test(cleaned)) {
    cleaned = cleaned.replace(/^[\\/]+/, '');
  }
  if (path.isAbsolute(cleaned)) {
    return cleaned;
  }
  const baseLower = path.basename(cleaned).toLowerCase();
  if (lastCompiledFile && path.basename(lastCompiledFile).toLowerCase() === baseLower) {
    return lastCompiledFile;
  }
  const fromCompiled = compiledFiles?.get(baseLower);
  if (fromCompiled) {
    return fromCompiled;
  }
  if (cwd && cleaned) {
    return path.resolve(cwd, cleaned);
  }
  return cleaned;
}

function normalizeSeverity(value: string): ParsedCviDiagnostic['severity'] {
  if (/warning/i.test(value)) {
    return 'warning';
  }
  if (/note/i.test(value)) {
    return 'note';
  }
  return 'error';
}

function findLikelySourceLine(lines: string[], start: number): string | undefined {
  for (let index = start; index < Math.min(lines.length, start + 3); index++) {
    const candidate = lines[index]?.trimEnd();
    if (!candidate || /^\s*\^/.test(candidate) || /^\s*~/.test(candidate)) {
      continue;
    }
    if (/^(?:In file included from|from )/i.test(candidate)) {
      continue;
    }
    if (/^.+?:\d+(:\d+)?:\s*(fatal error|error|warning|note):/i.test(candidate)) {
      continue;
    }
    return candidate;
  }
  return undefined;
}

function parseLinkerDiagnostic(line: string, toolLabel: string): ParsedCviDiagnostic | undefined {
  const trimmed = line.trim();
  if (!trimmed) {
    return undefined;
  }
  const patterns: Array<{ regex: RegExp; message?: (match: RegExpMatchArray) => string }> = [
    { regex: /undefined reference to [`'](.+?)[`']/i, message: (match) => `undefined reference to ${match[1]}` },
    { regex: /unresolved external symbol\s+(.+)/i, message: (match) => `unresolved external symbol ${match[1]}` },
    { regex: /cannot find\s+(-l\S+)/i, message: (match) => `cannot find ${match[1]}` },
    { regex: /cannot open (?:input )?file\s+[`']?(.+?)[`']?$/i, message: (match) => `cannot open input file ${match[1]}` },
    { regex: /multiple definition of [`'](.+?)[`']/i, message: (match) => `multiple definition of ${match[1]}` },
    { regex: /ld(?:\.exe)?:\s+cannot find\s+(.+)/i, message: (match) => `cannot find ${match[1]}` },
    { regex: /collect2(?:\.exe)?: error: ld returned \d+ exit status/i },
    { regex: /link(?:\.exe)?\s*:\s*fatal error/i }
  ];
  for (const pattern of patterns) {
    const match = trimmed.match(pattern.regex);
    if (match) {
      const message = pattern.message ? pattern.message(match) : trimmed;
      return {
        severity: 'error',
        message,
        hint: hintForDiagnostic(message),
        toolLabel,
        rawLine: line
      };
    }
  }
  return undefined;
}

function hintForDiagnostic(message: string): string | undefined {
  const lower = message.toLowerCase();
  if (lower.includes('undeclared identifier') || lower.includes('not declared in this scope')) {
    return 'The identifier is used without a visible declaration. Check the variable name, include the declaring header, or use the correct object/member scope.';
  }
  if (lower.includes('missing prototype') || lower.includes('implicit declaration')) {
    return 'A function is called without a visible prototype. Include the correct header or generate/update prototypes for the CVI source file.';
  }
  if (lower.includes('incompatible pointer') || lower.includes('different levels of indirection')) {
    return 'Check pointer type, address-of/dereference usage and CVI API parameter types. This often comes from passing a value where a pointer is expected, or the reverse.';
  }
  if (lower.includes('too few arguments') || lower.includes('too many arguments') || lower.includes('argument') && lower.includes('incompatible')) {
    return 'The call does not match the function prototype. Check argument count, order, pointer/reference usage and CVI control/panel handle types.';
  }
  if (lower.includes('undefined reference') || lower.includes('unresolved external symbol')) {
    return 'This is a linker error. Add the source/object/library that defines the symbol, or add the missing .lib/.obj/.c file in the CVI project build settings.';
  }
  if (lower.includes('cannot find -l') || lower.includes('cannot open input file')) {
    return 'The linker cannot locate a required library or object file. Check library paths, x86/x64 architecture, generated import libraries and project dependencies.';
  }
  if (lower.includes('no such file or directory') || lower.includes('cannot open include file') || lower.includes('could not open include file')) {
    return 'A header or file path is missing. Check include paths, generated files, external SDK installation paths and CVI project-relative paths.';
  }
  if (lower.includes('multiple definition') || lower.includes('already defined')) {
    return 'The same symbol is defined in more than one translation unit. Move definitions to one .c file, or make header-local helpers static when appropriate.';
  }
  if (lower.includes('module machine type') || lower.includes('x86') && lower.includes('x64') || lower.includes('architecture')) {
    return 'This looks like an architecture mismatch. Check the active CVI build mode and ensure every .lib/.obj/.dll import library matches x86 or x64.';
  }
  if (lower.includes('winmain') || lower.includes('main')) {
    return 'The selected target type or subsystem may not match the entry point. Check whether the CVI project is configured as EXE, DLL or static library and verify the expected entry function.';
  }
  return undefined;
}

function isLikelyCviDiagnosticLine(line: string): boolean {
  const lower = line.toLowerCase();
  return lower.includes('error') || lower.includes('warning') || lower.includes('fatal');
}

function coalesceDiagnostics(diagnostics: ParsedCviDiagnostic[]): ParsedCviDiagnostic[] {
  const seen = new Set<string>();
  const result: ParsedCviDiagnostic[] = [];
  for (const diagnostic of diagnostics) {
    const key = [diagnostic.severity, diagnostic.file ?? '', diagnostic.line ?? '', diagnostic.column ?? '', diagnostic.code ?? '', diagnostic.message].join('|');
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(diagnostic);
  }
  return result;
}

function renderArgument(value: string): string { return /\s/.test(value) ? `"${value}"` : value; }
function replaceExtension(filePath: string, extension: string): string { return path.join(path.dirname(filePath), `${path.basename(filePath, path.extname(filePath))}${extension}`); }
