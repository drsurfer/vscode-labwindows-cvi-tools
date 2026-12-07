import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import * as vscode from 'vscode';
import { CviBuildMode, CviWorkspaceProjectRef, modeDescription } from '../model/types';
import { CviParser } from '../model/cviParser';
import { hasTargetVersionAutoIncrement, incrementReleaseTargetVersionFields } from '../model/cviTargetSettings';
import { resolveBuildConfigFlags, resolveDependencyBuildConfiguration, standardModeFromFlags } from '../model/cviBuildOptionsModel';
import { CviInstallation, CviWorkspace } from '../model/types';
import { CviInstallationService } from './cviInstallationService';
import { CviProjectSettingsService } from './cviProjectSettingsService';
import { CviWorkspaceService } from './cviWorkspaceService';
import { CviGdbDebugService } from './cviGdbDebugService';
import { CviDiscreteBuildService, CviBuildExecutionResult, CviDiagnosticInfo, formatCviShortConfigLabel } from './cviDiscreteBuildService';
import { buildSanitizedToolchainInfo, SanitizedToolchainInfo } from '../utils/cviToolchainInfo';
import { resolveBundledToolchainBinary } from '../utils/cviInstallationDiscovery';
import { CviBuildStepService } from './cviBuildStepService';
import { CviDebugLauncherService } from './cviDebugLauncherService';
import { createProjectMacroContext, CviMacroContext } from './cviMacroService';
import { normalizeRuntimePath } from '../utils/pathUtils';
import { normalizeOutputText } from '../utils/textUtils';
import { executeExtendedClean } from '../utils/cleanUtils';
import {
  ParsedCviDiagnostic,
  formatConfigurationLabel,
  formatCviDiagnosticConcise,
  countCompiledSources,
  formatDateTime,
  formatDuration,
  indentBlock,
  formatDiagnosticLocation,
  parseCviDiagnostics,
  resolveDiagnosticFile,
  normalizeSeverity,
  findLikelySourceLine,
  parseLinkerDiagnostic,
  hintForDiagnostic,
  isLikelyCviDiagnosticLine,
  coalesceDiagnostics
} from './cviBuildDiagnostics';

export {
  ParsedCviDiagnostic,
  formatConfigurationLabel,
  formatCviDiagnosticConcise
};

/**
 * Prevents build, clean, batch build, or single-file compilation when a debug session is active.
 * Returns true if blocked.
 */
export function guardBuildWhileDebugging(actionLabel: string, output?: vscode.OutputChannel): boolean {
  if (!vscode.debug.activeDebugSession) {
    return false;
  }
  const message = `Cannot ${actionLabel} while a debug session is active. Stop debugging first.`;
  output?.appendLine(`[CVI] Blocked ${actionLabel}: ${message}`);
  void vscode.window.showWarningMessage(message);
  return true;
}

type CviBuildLogDetail = 'compact' | 'normal' | 'verbose';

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

/**
 * Primary build orchestration service supporting both the Ninja discrete pipeline
 * and the legacy NI `compile.exe` driver, alongside clean, run, and debug dispatch.
 */
export class CviBuildService {
  private discreteBuilds?: CviDiscreteBuildService;
  private readonly debugLauncher: CviDebugLauncherService;

  constructor(
    private readonly parser: CviParser,
    private readonly workspaces: CviWorkspaceService,
    private readonly installations: CviInstallationService,
    private readonly projectSettings: CviProjectSettingsService,
    private readonly gdbService: CviGdbDebugService,
    private readonly output: vscode.OutputChannel,
    private readonly traceOutput: vscode.OutputChannel,
    private readonly diagnostics: vscode.DiagnosticCollection
  ) {
    this.debugLauncher = new CviDebugLauncherService(
      this.parser,
      this.workspaces,
      this.projectSettings,
      this.gdbService,
      this,
      this.output,
      this.traceOutput
    );
  }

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
    if (guardBuildWhileDebugging('start a build action', this.output)) {
      return;
    }
    const engineName = this.buildEngine === 'ninja' ? 'Ninja' : 'Compile.exe';
    const selected = await vscode.window.showQuickPick([
      { label: '$(tools) Build', value: 'build', description: `Build target ${engineName}` },
      { label: '$(sync) Rebuild', value: 'rebuild', description: `Full clean rebuild ${engineName}` },
      { label: '$(trash) Clean generated target and artifacts', value: 'clean', description: 'Clean generated files' },
      { label: '$(tasklist) Batch Build...', value: 'batch', description: 'Build, rebuild or clean multiple configurations sequentially' }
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
      { label: '$(run) Run without build', value: 'runOnly', description: 'Launch the existing target without building it' },
      { label: '$(debug) Build and Debug', value: 'debugVsCode', description: 'Build and start debugger' }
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
    if (guardBuildWhileDebugging(rebuild ? 'rebuild' : 'build', this.output)) {
      return false;
    }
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

  /**
   * Executes a Legacy (`compile.exe`) build across the dependency-ordered workspace projects.
   */
  private async executeBuild(
    rebuild: boolean,
    ref: CviWorkspaceProjectRef,
    installation: CviInstallation,
    progress?: vscode.Progress<{ message?: string; increment?: number }>,
    singleProjectOnly = false
  ): Promise<boolean> {
    const customConfig = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '').trim();
    const shortConfigLabel = formatCviShortConfigLabel(this.buildMode, customConfig);
    const report = this.beginOutput(`${rebuild ? 'Rebuild' : 'Build'} ${ref.name}${singleProjectOnly ? ' (Project only)' : ''}`, true, path.basename(ref.absolutePath), shortConfigLabel, 'Build Status');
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
        let anyChanged = false;
        for (const item of order) {
          const effective = this.resolveProjectEffectiveBuildConfig(item, ref);
          const { isDebug, is64 } = resolveBuildConfigFlags(item.absolutePath, effective.mode, effective.customName);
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
        const preEffective = this.resolveProjectEffectiveBuildConfig(item, ref);
        const configScope = preEffective.customName || preEffective.mode;
        const isReleaseConfig = preEffective.mode === 'release' || preEffective.mode === 'release64';
        let autoIncrementActive = false;
        if (isReleaseConfig) {
          try {
            const targetSettingsForAutoInc = this.parser.getNativeTargetSettings(item.absolutePath, configScope);
            autoIncrementActive = hasTargetVersionAutoIncrement(targetSettingsForAutoInc.versionInfo);
          } catch {
            // ignore target settings read errors
          }
        }
        const itemRebuild = rebuild || autoIncrementActive;
        const { args: compilerArgs, effective } = this.compilerArgumentsForProject(item, itemRebuild, ref);
        const effectiveModeForActions = (effective.customName ? `custom:${effective.customName}` : effective.mode) as CviBuildMode;
        const settings = this.projectSettings.getSettings(item, effectiveModeForActions);
        const project = this.workspaces.getProject(item);
        const targetPath = this.parser.getTargetPath(item.absolutePath, effective.customName || effective.mode);
        const normTarget = targetPath ? normalizeRuntimePath(targetPath) : path.join(cwd, `${item.name}.exe`);
        const nativeBuildActions = this.projectSettings.hasNativeBuildActions(item, effectiveModeForActions);
        const outputDir = path.join(cwd, '.build', (effective.customName || effective.mode).replace(/[^a-zA-Z0-9_\-]/g, '_'));

        // Legacy compile.exe runs native .prj pre/custom/post build actions internally;
        // construct macro context lazily only when falling back to legacy extension-managed steps.
        let cachedLegacyMacroContext: CviMacroContext | undefined;
        const getLegacyFallbackMacroContext = (): CviMacroContext => {
          if (!cachedLegacyMacroContext) {
            const targetSettings = this.parser.getNativeTargetSettings(item.absolutePath, effective.customName || effective.mode);
            cachedLegacyMacroContext = createProjectMacroContext({
              cviDir: installation.root,
              projectPath: item.absolutePath,
              targetPath: normTarget,
              buildConfig: formatCviShortConfigLabel(effective.mode, effective.customName),
              buildEngine: 'LEGACY',
              is64Bit: effective.mode === 'debug64' || effective.mode === 'release64',
              targetSettings
            });
          }
          return cachedLegacyMacroContext;
        };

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

        // In Rebuild mode (or Release auto-increment), clean strictly BEFORE any build steps
        if (itemRebuild) {
          this.traceOutput.appendLine(`  [${rebuild ? 'Rebuild' : 'Auto-Increment'}] Cleaning previous build artifacts for ${item.name}...`);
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
          /* this.traceOutput.appendLine(`[CVI] Native CVI build steps detected for ${item.name}; compile.exe will execute the .prj pre-build, custom and post-build actions.`); 
          this.traceOutput.appendLine(''); */
        } else {
          if (settings.customBuildActions.length > 0) {
            const customOk = await this.buildStepService.executeStep({
              stepType: 'custom',
              actions: settings.customBuildActions,
              context: getLegacyFallbackMacroContext(),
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
              context: getLegacyFallbackMacroContext(),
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
        const result = await this.runCviCompile(installation.compileExe!, args, cwd, `${itemRebuild ? 'Rebuild' : 'Build'} ${item.name} (${effective.displayLabel})`);
        if (this._abortRequested) {
          this.traceOutput.appendLine('\nBuild cancelled.');
          vscode.window.showInformationMessage('Build cancelled.');
          return false;
        }
        if (!result.success) {
          failedAt = this.currentReport?.failedAt ?? `${itemRebuild ? 'Rebuild' : 'Build'} ${item.name}`;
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
            context: getLegacyFallbackMacroContext(),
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

        if (autoIncrementActive) {
          try {
            const bump = incrementReleaseTargetVersionFields(item.absolutePath, effective.customName || effective.mode);
            if (bump.updated) {
              for (const change of bump.changes) {
                this.traceOutput.appendLine(`  [Version] Auto-incremented ${change}`);
              }
              this.workspaces.refresh();
            }
          } catch (err: any) {
            this.traceOutput.appendLine(`  [!] Warning auto-incrementing version in ${item.name}: ${err?.message || err}`);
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
    if (guardBuildWhileDebugging('clean build artifacts', this.output)) {
      return;
    }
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
          const workspaceRoot = this.workspaces.currentWorkspace?.path
            ? path.dirname(this.workspaces.currentWorkspace.path)
            : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
          try {
            for (const item of order) {
              const project = this.workspaces.getProject(item);
              const projectDir = path.dirname(item.absolutePath);
              totalRemoved += executeExtendedClean(workspaceRoot, projectDir, this.traceOutput, item.absolutePath);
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

              this.appendSection(`CLEAN ${item.name}`, this.traceOutput);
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

  /**
   * Opens the Batch Build modal letting the user select standard and custom configurations from
   * the project `.prj`, choose Build/Rebuild/Clean, and execute them sequentially.
   */
  async batchBuildModal(projectRef?: CviWorkspaceProjectRef): Promise<void> {
    if (guardBuildWhileDebugging('run batch build', this.output)) {
      return;
    }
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

    // 2. Discover custom configurations from native .prj sections ([Custom Build Config N] / legacy [Build Config N])
    try {
      const standardSet = new Set(['debug', 'release', 'debug64', 'release64']);
      const customs = this.parser.getCustomConfigurations(ref.absolutePath);
      for (const custom of customs) {
        const configName = custom.name.trim();
        if (!configName || standardSet.has(configName.toLowerCase())) {
          continue;
        }
        const baseMode = standardModeFromFlags(Boolean(custom.is64Bit), Boolean(custom.isRelease));
        modeItems.push({
          label: `Custom: ${configName}`,
          description: `Custom build configuration (${custom.is64Bit ? '64-bit' : '32-bit'} ${custom.isRelease ? 'Release' : 'Debug'})`,
          mode: baseMode,
          isCustom: true,
          customName: configName
        });
      }
    } catch {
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
      { placeHolder: 'Select the batch action' }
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

    const actionTitle = actionChoice.action === 'clean' ? 'Clean' : 'Build';
    this.output.show(true);
    this.traceOutput.appendLine('='.repeat(80));
    this.traceOutput.appendLine(`Batch ${actionTitle} (${useNinja ? 'Ninja' : 'Legacy'}) | ${ref.name}`);
    this.traceOutput.appendLine('='.repeat(80));
    this.traceOutput.appendLine('');
    
    this.output.appendLine(`Batch ${actionTitle} (${useNinja ? 'Ninja' : 'Legacy'}) | ${ref.name}`);
    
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
            const configDisplayName = formatCviShortConfigLabel(item.mode, item.isCustom ? item.customName : undefined);
            const batchVerb = actionChoice.action === 'clean'
              ? 'cleaning'
              : actionChoice.action === 'rebuild'
                ? 'rebuilding'
                : 'building';
            if (i > 0) {
              this.output.appendLine('');
              this.traceOutput.appendLine('');
            }
            progress.report({ message: `[${i + 1}/${selected.length}] ${configDisplayName}...` });
            this.traceOutput.appendLine(`--- [Batch ${actionChoice.label}] Setting build mode to: ${configDisplayName} ---`);
            
            this.output.appendLine(`Batch ${batchVerb} configuration: ${configDisplayName} =========`);
            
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
              this.output.appendLine(`\n[CVI] !!! Batch ${actionChoice.label} aborted: failed on ${configDisplayName} !!!`);
              vscode.window.showErrorMessage(`LabWindows/CVI: Batch ${actionChoice.label} failed on ${configDisplayName} configuration.`);
              return;
            }
            successCount++;
          }

          this.traceOutput.appendLine('');
          this.traceOutput.appendLine('='.repeat(80));
          this.traceOutput.appendLine(` BATCH ${actionTitle} COMPLETED SUCCESSFULLY (${successCount}/${selected.length} configurations)`);
          this.traceOutput.appendLine('='.repeat(80));
          this.output.appendLine(`Batch ${actionTitle} completed.`);
          vscode.window.showInformationMessage(`LabWindows/CVI: batch ${actionChoice.label} completed successfully (${successCount} configurations).`);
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

  async buildStructured(
    rebuild = false,
    projectRef?: CviWorkspaceProjectRef,
    singleProjectOnly = false,
    options?: { silent?: boolean; configOverride?: string }
  ): Promise<CviBuildExecutionResult> {
    if (this.buildEngine === 'ninja' && this.discreteBuilds) {
      return await this.discreteBuilds.buildStructured(rebuild, projectRef, singleProjectOnly, options);
    }
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    const customConfig = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '').trim();
    const effectiveConfig = options?.configOverride?.trim() || formatConfigurationLabel(this.buildMode, customConfig);
    const success = await this.build(rebuild, ref, singleProjectOnly);
    const report = this.currentReport;
    const diags: CviDiagnosticInfo[] = report
      ? [...report.errors, ...report.warnings, ...report.notes].map((d) => ({
          severity: d.severity,
          file: d.file,
          line: d.line,
          column: d.column,
          message: d.message
        }))
      : [];
    return {
      success,
      exitCode: success ? 0 : 1,
      engine: 'legacy',
      action: rebuild ? 'rebuild' : 'build',
      projectPath: ref?.absolutePath ?? '',
      configuration: effectiveConfig,
      output: diags.map((d) => `${d.file ?? ''}${d.line ? `:${d.line}` : ''}: ${d.severity}: ${d.message}`).join('\n') || (success ? 'Success' : 'Failure'),
      diagnostics: diags
    };
  }

  async compileFile(filePath: string, projectRef?: CviWorkspaceProjectRef): Promise<boolean> {
    const result = await this.compileFileStructured(filePath, projectRef);
    return result.success;
  }

  async compileFileStructured(
    filePath: string,
    projectRef?: CviWorkspaceProjectRef,
    options?: { silent?: boolean; configOverride?: string }
  ): Promise<CviBuildExecutionResult> {
    if (guardBuildWhileDebugging('compile file', this.output)) {
      return {
        success: false,
        exitCode: 1,
        engine: this.buildEngine === 'ninja' ? 'ninja' : 'legacy',
        action: 'compileFile',
        projectPath: projectRef?.absolutePath ?? this.workspaces.activeProjectRef?.absolutePath ?? '',
        filePath,
        configuration: options?.configOverride || this.buildMode,
        output: 'Compile File blocked because a debug session is active. Stop debugging first.',
        diagnostics: [{ severity: 'error', file: filePath, message: 'Compile File blocked because a debug session is active. Stop debugging first.' }]
      };
    }

    const resolvedPath = this.workspaces.resolveInputPath?.(filePath) || filePath;
    const ref = projectRef ?? this.workspaces.findProjectOwningFile?.(resolvedPath) ?? this.workspaces.activeProjectRef;

    if (this.buildEngine === 'ninja' && this.discreteBuilds) {
      return await this.discreteBuilds.compileFile(resolvedPath, ref, options);
    }

    const silent = Boolean(options?.silent);
    const makeErrorResult = (message: string): CviBuildExecutionResult => ({
      success: false,
      exitCode: 1,
      engine: 'legacy',
      action: 'compileFile',
      projectPath: ref?.absolutePath ?? '',
      filePath: resolvedPath,
      configuration: options?.configOverride || this.buildMode,
      output: message,
      diagnostics: [{ severity: 'error', file: resolvedPath, message }]
    });
    if (!ref?.exists) {
      const msg = 'No existing CVI project is available to provide compiler options.';
      if (!silent) {
        vscode.window.showErrorMessage(msg);
      }
      return makeErrorResult(msg);
    }
    if (this._isBuilding) {
      const msg = 'A LabWindows/CVI build is already in progress.';
      if (!silent) {
        vscode.window.showWarningMessage(msg);
      }
      return makeErrorResult(msg);
    }
    if (path.extname(resolvedPath).toLowerCase() !== '.c') {
      const msg = 'Compile File is available only for C source files (.c).';
      if (!silent) {
        vscode.window.showErrorMessage(msg);
      }
      return makeErrorResult(msg);
    }
    if (!fs.existsSync(resolvedPath)) {
      const msg = `Source file not found: ${resolvedPath}`;
      if (!silent) {
        vscode.window.showErrorMessage(msg);
      }
      return makeErrorResult(msg);
    }
    const installation = await this.requireCompiler();
    if (!installation?.compileExe) {
      return makeErrorResult('LabWindows/CVI compile.exe was not found.');
    }

    const baseName = path.basename(resolvedPath);
    this._isBuilding = true;
    this._buildingProject = ref.absolutePath;
    this._onDidChangeBuilding.fire({ isBuilding: true, projectPath: ref.absolutePath, label: `Compiling ${baseName}` });
    void vscode.commands.executeCommand('setContext', 'labwindowsCvi.isBuilding', true);

    try {
      return await vscode.window.withProgress(
        {
          location: silent ? vscode.ProgressLocation.Window : vscode.ProgressLocation.Notification,
          title: `LabWindows/CVI: Compiling ${baseName}...`,
          cancellable: false
        },
        async () => {
          const customConfig = options?.configOverride?.trim() || vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '').trim();
          const shortConfigLabel = formatCviShortConfigLabel(this.buildMode, customConfig);
          const report = this.beginOutput(`Compile ${baseName}`, !silent, baseName, shortConfigLabel, 'Build Status');
          let success = false;
          let resultDiagnostics: ParsedCviDiagnostic[] = [];
          let combinedOutput = '';
          try {
            const { args: compilerArgs, effective } = this.compilerArgumentsForProject(ref, false, ref);
            if (options?.configOverride?.trim()) {
              const ov = options.configOverride.trim().toLowerCase();
              if (ov === 'debug' || ov === 'release' || ov === 'debug64' || ov === 'release64') {
                compilerArgs[0] = `-${ov}`;
              } else {
                const idx = compilerArgs.findIndex((a) => a.startsWith('-config='));
                if (idx >= 0) {
                  compilerArgs[idx] = `-config=${options.configOverride.trim()}`;
                } else {
                  compilerArgs.push(`-config=${options.configOverride.trim()}`);
                }
              }
            }
            this.appendSection('SOURCE / TOOLCHAIN', this.traceOutput);
            this.traceOutput.appendLine(`  Source    : ${resolvedPath}`);
            this.traceOutput.appendLine(`  Project   : ${ref.absolutePath}`);
            this.traceOutput.appendLine(`  Config    : ${effective.displayLabel}`);
            this.traceOutput.appendLine(`  Compiler  : ${installation.compileExe}`);
            this.traceOutput.appendLine('');

            const args = [resolvedPath, ref.absolutePath, ...compilerArgs];
            const result = await this.runCviCompile(installation.compileExe!, args, path.dirname(ref.absolutePath), `Compile ${baseName} (${effective.displayLabel})`);
            success = result.success;
            resultDiagnostics = result.diagnostics;
            combinedOutput = [result.logText, result.stdout, result.stderr].filter(Boolean).join('\n').trim();
            if (success && !silent) {
              vscode.window.showInformationMessage(`${baseName} compiled successfully.`);
            }
            return {
              success,
              exitCode: result.code ?? (success ? 0 : 1),
              engine: 'legacy',
              action: 'compileFile',
              projectPath: ref.absolutePath,
              filePath: resolvedPath,
              configuration: shortConfigLabel,
              output: combinedOutput || (success ? `${baseName} compiled successfully.` : 'Compilation failed.'),
              diagnostics: resultDiagnostics.map((d) => ({
                severity: d.severity,
                file: d.file,
                line: d.line,
                column: d.column,
                message: d.message
              }))
            };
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

  getSanitizedToolchainInfo(
    projectRef?: CviWorkspaceProjectRef,
    configOverride?: string,
    extensionRoot?: string
  ): SanitizedToolchainInfo {
    const ws = this.workspaces.currentWorkspace;
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    const installation = this.installations.getActiveInstallation(ws?.cviDir) ?? this.installations.getKnownInstallations(ws?.cviDir)[0];
    const configuredCustom = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '').trim();
    const override = configOverride?.trim();

    let mode: CviBuildMode = this.buildMode;
    let custom = configuredCustom;
    if (override) {
      const lower = override.toLowerCase();
      if (lower === 'debug' || lower === 'release' || lower === 'debug64' || lower === 'release64') {
        mode = lower as CviBuildMode;
        custom = '';
      } else {
        custom = override;
      }
    }

    return buildSanitizedToolchainInfo({
      parser: this.parser,
      extensionRoot,
      installation,
      buildEngine: this.buildEngine === 'ninja' ? 'ninja' : 'legacy',
      buildMode: mode,
      customConfig: custom,
      workspacePath: ws?.path,
      activeProjectPath: this.workspaces.activeProjectRef?.absolutePath,
      workspaceProjects: ws?.projects,
      projectPath: ref?.absolutePath,
      ninjaExe: extensionRoot ? resolveBundledToolchainBinary(extensionRoot, 'ninja.exe') : undefined
    });
  }

  async run(projectRef?: CviWorkspaceProjectRef): Promise<void> {
    await this.buildAndRun(projectRef);
  }

  async buildAndRun(projectRef?: CviWorkspaceProjectRef): Promise<void> {
    if (guardBuildWhileDebugging('build and run', this.output)) {
      return;
    }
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

  async runWithoutBuild(projectRef?: CviWorkspaceProjectRef, options?: { requireExeOnly?: boolean }): Promise<void> {
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing CVI project is available to run.');
      return;
    }
    const project = this.workspaces.getProject(ref);
    if (options?.requireExeOnly && project?.targetType !== 'Executable') {
      vscode.window.showWarningMessage(`Run is available only for Executable targets (${ref.name} is ${project?.targetType || 'not an Executable'}).`);
      return;
    }
    const run = this.projectSettings.getSettings(ref).run;
    const effective = this.resolveProjectEffectiveBuildConfig(ref, ref);
    const targetPath = this.parser.getTargetPath(ref.absolutePath, effective.customName || effective.mode);
    const useExternalHost = !options?.requireExeOnly && project?.targetType === 'Dynamic Link Library' && run.externalProcessPath.trim().length > 0;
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
        vscode.window.showErrorMessage(`The executable does not exist: ${executablePath}. Build the target before running it.`);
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
    return this.debugLauncher.prepareDebugConfiguration(projectRef);
  }

  async debugWithVsCode(projectRef?: CviWorkspaceProjectRef): Promise<boolean> {
    return this.debugLauncher.debugWithVsCode(projectRef);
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

  /**
   * Initializes structured build report state, clears Output/Trace channels, and prints the header.
   */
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
      const effectiveConfig = configLabel || formatCviShortConfigLabel(this.buildMode);
      const headerLine = headerVerb === 'Build Status'
        ? `Building ${targetLabel}  [${effectiveConfig}]`
        : `${headerVerb} (${targetLabel}, ${effectiveConfig})`;
      this.output.appendLine(headerLine);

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

  /**
   * Resolves the effective Legacy build configuration for a project in a dependency chain,
   * using the shared dependency custom configuration / standard fallback resolver.
   */
  resolveProjectEffectiveBuildConfig(
    item: CviWorkspaceProjectRef,
    activeRef?: CviWorkspaceProjectRef
  ): { mode: CviBuildMode; customName?: string; displayLabel: string } {
    const config = vscode.workspace.getConfiguration('labwindowsCvi');
    const activeCustom = config.get<string>('customBuildConfiguration', '').trim();
    const currentActive = activeRef ?? this.workspaces.activeProjectRef;
    const isActive = currentActive
      ? item.absolutePath.toLowerCase() === currentActive.absolutePath.toLowerCase()
      : true;

    const primaryFlags = resolveBuildConfigFlags(
      currentActive?.absolutePath ?? item.absolutePath,
      this.buildMode,
      activeCustom || undefined
    );
    const primaryIs64 = primaryFlags.is64;
    const primaryIsRelease = !primaryFlags.isDebug;

    let customConfigsOverride;
    if (!isActive && activeCustom) {
      try {
        customConfigsOverride = this.parser.getCustomConfigurations(item.absolutePath);
      } catch {
        customConfigsOverride = [];
      }
    }

    const resolved = resolveDependencyBuildConfiguration({
      projectPath: item.absolutePath,
      isPrimaryProject: isActive,
      baseMode: this.buildMode,
      customConfig: activeCustom || undefined,
      is64Bit: primaryIs64,
      isRelease: primaryIsRelease,
      customConfigsOverride
    });
    const standardLabel = modeDescription(resolved.mode);
    const displayLabel = resolved.isCustom && resolved.customName
      ? `${resolved.customName} (${standardLabel})`
      : (resolved.isFallbackStandard ? `${standardLabel} (Standard fallback)` : standardLabel);

    return {
      mode: resolved.mode,
      customName: resolved.customName,
      displayLabel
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
    const hasDebugLevelArg = extraArguments.some((arg) => /^-debuglevel=/i.test(arg.trim()));
    if (!hasDebugLevelArg) {
      try {
        let isRelease = effective.mode.toLowerCase().startsWith('release');
        if (effective.customName) {
          const customConfig = this.parser.getCustomConfigurations(item.absolutePath)
            .find((c) => c.name.toLowerCase() === effective.customName!.toLowerCase());
          if (customConfig) {
            isRelease = customConfig.isRelease;
          }
        }
        if (!isRelease) {
          const workspacePath = this.workspaces.currentWorkspace?.path;
          const buildOpts = this.parser.getNativeBuildOptions(item.absolutePath, workspacePath, effective.customName || effective.mode);
          const level = buildOpts.debuggingLevel.trim().toLowerCase();
          if (level === 'extended') {
            args.push('-debuglevel=3');
          } else if (level === 'none' || level === 'no run-time checking') {
            args.push('-debuglevel=1');
          } else if (level === 'standard') {
            args.push('-debuglevel=2');
          }
        }
      } catch {
        // Keep default compile.exe behavior if project/workspace build options cannot be parsed.
      }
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

function renderArgument(value: string): string { return /\s/.test(value) ? `"${value}"` : value; }
function replaceExtension(filePath: string, extension: string): string { return path.join(path.dirname(filePath), `${path.basename(filePath, path.extname(filePath))}${extension}`); }
