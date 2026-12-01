import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CviBuildMode, CviInstallation, CviWorkspaceProjectRef, modeDescription } from '../model/types';
import { CviParser } from '../model/cviParser';
import { resolveBuildConfigFlags } from '../model/cviBuildOptionsModel';
import { CviNativeTargetSettings } from '../model/cviTargetSettings';
import { CviWorkspaceService } from './cviWorkspaceService';
import { CviInstallationService } from './cviInstallationService';
import { CviProjectSettingsService } from './cviProjectSettingsService';
import { CviGdbDebugService } from './cviGdbDebugService';
import { CviPrerequisitesService } from './cviPrerequisitesService';
import { CviNinjaGenerator } from './cviNinjaGenerator';
import { CviBuildStepService } from './cviBuildStepService';
import { getDefaultMacroContext } from './cviMacroService';
import { normalizeRuntimePath } from '../utils/pathUtils';
import { normalizeOutputText } from '../utils/textUtils';
import { executeExtendedClean } from '../utils/cleanUtils';
import { guardBuildWhileDebugging } from './cviBuildService';

interface ParsedNinjaDiagnostic {
  severity: 'error' | 'warning' | 'note';
  file?: string;
  line?: number;
  column?: number;
  message: string;
  rawLine: string;
}

/**
 * Returns true when Ninja output indicates all targets were already up-to-date.
 */
export function isNinjaNoWorkOutput(stdout: string, stderr = ''): boolean {
  return `${stdout}\n${stderr}`.toLowerCase().includes('no work to do');
}

/**
 * Formats CVI IDE-style short configuration label (e.g. "Debug64", "Release", or custom config name).
 */
export function formatCviShortConfigLabel(mode: CviBuildMode, customConfig?: string): string {
  const custom = customConfig?.trim();
  if (custom) {
    return custom;
  }
  switch (mode) {
    case 'debug64':
      return 'Debug64';
    case 'release':
      return 'Release';
    case 'release64':
      return 'Release64';
    default:
      return 'Debug';
  }
}

/**
 * Stateful line formatter converting raw Ninja stdout/stderr lines into concise CVI tree lines
 * for the primary "LabWindows/CVI" channel while keeping every warning and error visible.
 */
export function createNinjaConciseLineFormatter(): (line: string) => string | undefined {
  let inRcStep = false;
  let skipNextCommandEcho = false;

  return (rawLine: string): string | undefined => {
    const clean = rawLine.replace(/\r$/, '').trimEnd();
    const trimmed = clean.trim();
    if (!trimmed) {
      return undefined;
    }

    const ccMatch = trimmed.match(/^\[\d+\/\d+\]\s+CC\s+(.+)$/i);
    if (ccMatch) {
      inRcStep = false;
      skipNextCommandEcho = false;
      return ` ${path.win32.basename(ccMatch[1].trim())}`;
    }

    if (/^\[\d+\/\d+\]\s+RC\s+/i.test(trimmed)) {
      inRcStep = true;
      skipNextCommandEcho = false;
      return undefined;
    }

    if (
      inRcStep &&
      (/^\s*Microsoft \(R\) Windows \(R\) Resource Compiler/i.test(clean) ||
        /^\s*Copyright \(C\) Microsoft Corporation/i.test(clean))
    ) {
      return undefined;
    }

    const linkMatch = trimmed.match(/^\[\d+\/\d+\]\s+LINK\s+(.+)$/i);
    if (linkMatch) {
      inRcStep = false;
      skipNextCommandEcho = false;
      return ` Link ${path.win32.basename(linkMatch[1].trim())}`;
    }

    if (/^\[\d+\/\d+\]\s+COPY\s+/i.test(trimmed)) {
      inRcStep = false;
      skipNextCommandEcho = false;
      return undefined;
    }

    if (/^ninja:\s*no work to do\.?$/i.test(trimmed)) {
      inRcStep = false;
      skipNextCommandEcho = false;
      return undefined;
    }

    if (/^FAILED:\s+/.test(trimmed)) {
      inRcStep = false;
      skipNextCommandEcho = true;
      return undefined;
    }

    if (skipNextCommandEcho) {
      skipNextCommandEcho = false;
      if (/(clang\.exe|cvilink\.exe|rc\.exe|cmd\.exe\s+\/d\s+\/c)/i.test(clean)) {
        return undefined;
      }
    }

    inRcStep = false;
    return `  ${clean}`;
  };
}

export class CviDiscreteBuildService {
  private readonly generator: CviNinjaGenerator;
  private readonly buildStepService = new CviBuildStepService();
  private _isBuilding = false;
  private _buildingProject: string | undefined = undefined;
  private _abortRequested = false;
  private activeProcess?: cp.ChildProcess;
  private readonly _onDidChangeBuilding = new vscode.EventEmitter<{ isBuilding: boolean; projectPath?: string; label?: string }>();
  public readonly onDidChangeBuilding = this._onDidChangeBuilding.event;

  constructor(
    private readonly parser: CviParser,
    private readonly workspaces: CviWorkspaceService,
    private readonly installations: CviInstallationService,
    private readonly projectSettings: CviProjectSettingsService,
    private readonly gdbService: CviGdbDebugService,
    private readonly prerequisites: CviPrerequisitesService,
    private readonly output: vscode.OutputChannel,
    private readonly traceOutput: vscode.OutputChannel,
    private readonly diagnostics: vscode.DiagnosticCollection
  ) {
    this.generator = new CviNinjaGenerator(this.parser);
  }

  public get isBuilding(): boolean {
    return this._isBuilding;
  }

  public get buildingProjectPath(): string | undefined {
    return this._buildingProject;
  }

  get buildMode(): CviBuildMode {
    return vscode.workspace.getConfiguration('labwindowsCvi').get<CviBuildMode>('buildMode', 'debug');
  }

  cancelBuild(): void {
    if (!this._isBuilding) {
      return;
    }
    this._abortRequested = true;
    this.buildStepService.cancel();
    if (this.activeProcess?.pid) {
      try {
        if (process.platform === 'win32') {
          cp.spawn('taskkill', ['/pid', String(this.activeProcess.pid), '/T', '/F']);
        } else {
          this.activeProcess.kill('SIGTERM');
        }
      } catch { /* ignored */ }
    }
  }

  async build(rebuild = false, projectRef?: CviWorkspaceProjectRef, singleProjectOnly = false): Promise<boolean> {
    if (guardBuildWhileDebugging(rebuild ? 'rebuild (Ninja)' : 'build (Ninja)', this.output)) {
      return false;
    }
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No active LabWindows/CVI project is available for discrete build.');
      return false;
    }

    if (this._isBuilding) {
      vscode.window.showWarningMessage('A LabWindows/CVI build is already in progress.');
      return false;
    }

    // 1. Ensure ninja.exe is available
    const ninjaExe = await this.prerequisites.ensureNinja();
    if (!ninjaExe) {
      return false;
    }

    // 2. Ensure CVI installation
    const installation = this.installations.getActiveInstallation() ?? this.installations.getKnownInstallations()[0];
    if (!installation?.root) {
      vscode.window.showErrorMessage('No valid LabWindows/CVI installation found.');
      return false;
    }

    const title = `${rebuild ? 'Rebuilding (Ninja)' : 'Building (Ninja)'} ${ref.name}${singleProjectOnly ? ' (Project only)' : ''}`;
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
          return await this.executeBuild(rebuild, ref, installation, ninjaExe, progress, singleProjectOnly);
        }
      );
    } finally {
      this._isBuilding = false;
      this._buildingProject = undefined;
      this._abortRequested = false;
      void vscode.commands.executeCommand('setContext', 'labwindowsCvi.isBuilding', false);
      this._onDidChangeBuilding.fire({ isBuilding: false });
    }
  }

  private async executeBuild(
    rebuild: boolean,
    ref: CviWorkspaceProjectRef,
    installation: CviInstallation,
    ninjaExe: string,
    progress?: vscode.Progress<{ message?: string; increment?: number }>,
    singleProjectOnly = false
  ): Promise<boolean> {
    const order = singleProjectOnly ? [ref] : this.projectSettings.getBuildOrder(ref);
    const customConfig = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '').trim();
    const isCustom = customConfig.length > 0;
    const mode = this.buildMode;
    const is64 = mode === 'debug64' || mode === 'release64';
    const isRelease = mode === 'release' || mode === 'release64';
    const displayLabel = isCustom ? customConfig : modeDescription(mode);

    const hostCores = Math.max(1, os.cpus()?.length || 4);
    const workspacePath = this.workspaces.currentWorkspace?.path;
    const buildOptions = this.parser.getNativeBuildOptions(ref.absolutePath, workspacePath, isCustom ? customConfig : mode);
    let concurrency = buildOptions.concurrentCompiles;
    if (!concurrency || concurrency < 1 || concurrency > hostCores) {
      concurrency = hostCores;
    }

    this.output.show(true);
    const bar = '='.repeat(80);
    this.traceOutput.appendLine(bar);
    this.traceOutput.appendLine(` CVI DISCRETE BUILD (NINJA) | ${rebuild ? 'REBUILD' : 'BUILD'} | ${displayLabel}${singleProjectOnly ? ' | PROJECT ONLY' : ''}`);
    this.traceOutput.appendLine(` Workspace project order : ${order.map((o) => o.name).join(' -> ')}`);
    this.traceOutput.appendLine(` Ninja Executable        : ${ninjaExe}`);
    this.traceOutput.appendLine(` Parallelism (Ninja -j)  : ${concurrency} thread(s) (Host logical cores: ${hostCores})`);
    this.traceOutput.appendLine(bar);
    this.traceOutput.appendLine('');

    const autoDebugLibraries = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('autoDebugLibraries', true);
    if (autoDebugLibraries) {
      let anyChanged = false;
      for (const item of order) {
        const { isDebug: isItemDebug, is64: isItem64 } = resolveBuildConfigFlags(item.absolutePath, mode, customConfig);
        const result = this.parser.synchronizeProjectLibraries(item.absolutePath, isItemDebug, isItem64);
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
          this.traceOutput.appendLine(`[CVI] Auto libraries sync (${item.name} - ${displayLabel}): ${msgParts.join(' | ')}`);
        }
      }
      if (anyChanged) {
        this.workspaces.refresh();
      }
    }

    const allDiagnostics: ParsedNinjaDiagnostic[] = [];
    const shortConfigLabel = formatCviShortConfigLabel(mode, isCustom ? customConfig : undefined);
    let builtProjects = 0;
    let upToDateProjects = 0;
    const emitSummaryFooter = (failedCount: number): void => {
      this.output.appendLine(`Build complete. ${builtProjects} succeeded, ${upToDateProjects} up-to-date, ${failedCount} failed`);
    };

    for (let i = 0; i < order.length; i++) {
      if (this._abortRequested) {
        this.output.appendLine('\nBuild cancelled.');
        vscode.window.showInformationMessage('Build cancelled.');
        return false;
      }
      const item = order[i];
      progress?.report({ message: `Compiling ${item.name} (${i + 1}/${order.length})...` });
      this.output.appendLine(`Build Status (${path.basename(item.absolutePath)} - ${shortConfigLabel})`);

      const project = this.workspaces.getProject(item);
      if (!project) {
        this.output.appendLine(`  [X] Unable to load project model for: ${item.name}`);
        emitSummaryFooter(1);
        return false;
      }

      const projectDir = path.dirname(item.absolutePath);
      const safeConfigName = (isCustom ? customConfig : mode).replace(/[^a-zA-Z0-9_\-]/g, '_');
      const outputDir = path.join(projectDir, '.build', safeConfigName);
      const targetPath = this.parser.getTargetPath(item.absolutePath, isCustom ? customConfig : mode) ||
        path.join(projectDir, `${item.name}.exe`);
      const normTarget = normalizeRuntimePath(targetPath);

      const effectiveModeForActions = (isCustom ? `custom:${customConfig}` : mode) as CviBuildMode;
      const settings = this.projectSettings.getSettings(item, effectiveModeForActions);
      const customRcPath = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customRcPath', '').trim() || undefined;
      const targetSettings = this.parser.getNativeTargetSettings(item.absolutePath, isCustom ? customConfig : mode);
      const embedProjectUirs = Boolean(targetSettings.embedProjectUirs);
      const iconFile = targetSettings.iconFile && fs.existsSync(targetSettings.iconFile) ? targetSettings.iconFile : undefined;
      const manifestEmbed = targetSettings.manifestEmbed !== false;
      const manifestPath = targetSettings.manifestPath && fs.existsSync(targetSettings.manifestPath) ? targetSettings.manifestPath : undefined;

      const macroContext = getDefaultMacroContext({
        cviDir: installation.root,
        projectPath: item.absolutePath,
        targetPath: normTarget,
        buildConfig: shortConfigLabel,
        buildEngine: 'NINJA',
        targetFileVer: targetSettings.versionInfo.fileVersion || targetSettings.versionInfo.numericFileVersion?.replace(/,/g, '.'),
        targetProdVer: targetSettings.versionInfo.productVersion || targetSettings.versionInfo.numericProductVersion?.replace(/,/g, '.')
      });

      this.traceOutput.appendLine(`--- [${i + 1}/${order.length}] Project: ${item.name} ---`);
      this.traceOutput.appendLine(`  Target Path  : ${normTarget}`);
      this.traceOutput.appendLine(`  Output Dir   : ${outputDir}`);
      this.traceOutput.appendLine(`  Target Type  : ${project.targetType}`);
      this.traceOutput.appendLine(`  Embed UIRs   : ${embedProjectUirs ? 'Yes' : 'No'}`);
      this.traceOutput.appendLine(`  Embed Manifest: ${manifestEmbed ? (manifestPath ? `Yes (${path.basename(manifestPath)})` : 'Yes (Default)') : 'No'}`);
      this.traceOutput.appendLine(`  Icon File    : ${iconFile ? path.basename(iconFile) : (project.targetType === 'Executable' ? 'Default' : 'None')}`);
      this.traceOutput.appendLine(`  Build Steps  : Custom (${settings.customBuildActions.length}) · Pre (${settings.preBuildActions.length}) · Post (${settings.postBuildActions.length})`);
      this.traceOutput.appendLine('');

      // 1. Clean phase: in Rebuild mode, clean MUST occur strictly BEFORE any build steps
      if (rebuild) {
        this.traceOutput.appendLine(`  [Rebuild] Cleaning previous build artifacts for ${item.name}...`);
        if (fs.existsSync(outputDir)) {
          try {
            fs.rmSync(outputDir, { recursive: true, force: true });
            this.traceOutput.appendLine(`  [OK] Cleaned ${outputDir}`);
          } catch (err: any) {
            this.output.appendLine(`  [!] Warning removing ${outputDir}: ${err?.message || err}`);
          }
        }
        if (fs.existsSync(normTarget)) {
          try {
            fs.rmSync(normTarget, { force: true });
            this.traceOutput.appendLine(`  [OK] Cleaned target: ${normTarget}`);
          } catch { /* ignored */ }
        }
        if (project.targetType === 'Static Library') {
          const msvcSubdir = is64 ? 'msvc64' : 'msvc';
          const msvcDir = path.join(projectDir, msvcSubdir);
          const rootFileName = path.basename(normTarget);
          const canonicalName = is64 ? rootFileName.replace(/64(_debug\.lib|\.lib)$/i, '$1') : rootFileName;
          const msvcTarget = path.join(msvcDir, canonicalName);
          const auxTarget = path.join(msvcDir, rootFileName);
          try { if (fs.existsSync(msvcTarget)) { fs.rmSync(msvcTarget, { force: true }); this.traceOutput.appendLine(`  [OK] Cleaned ${msvcSubdir} target: ${msvcTarget}`); } } catch { /* ignored */ }
          try { if (fs.existsSync(auxTarget)) { fs.rmSync(auxTarget, { force: true }); } } catch { /* ignored */ }
        }
      }

      // 2. Custom build actions: executed immediately before dependency checking begins
      if (settings.customBuildActions.length > 0) {
        const customOk = await this.buildStepService.executeStep({
          stepType: 'custom',
          actions: settings.customBuildActions,
          context: macroContext,
          outputChannel: this.output,
          traceChannel: this.traceOutput,
          conciseMode: true,
          outputDir
        });
        if (!customOk) {
          if (this._abortRequested) {
            this.output.appendLine('\nBuild cancelled.');
            vscode.window.showInformationMessage('Build cancelled.');
            return false;
          }
          emitSummaryFooter(1);
          vscode.window.showErrorMessage(`LabWindows/CVI (Ninja): Custom build actions failed for ${item.name}.`);
          return false;
        }
      }

      // 3. Generate Ninja files
      try {
        const itemBuildOptions = this.parser.getNativeBuildOptions(item.absolutePath, workspacePath, isCustom ? customConfig : mode);
        let itemTargetSettings: CviNativeTargetSettings | undefined;
        try {
          itemTargetSettings = this.parser.getNativeTargetSettings(item.absolutePath, isCustom ? customConfig : mode);
        } catch {
          // Fallback to undefined if target settings cannot be parsed
        }
        this.generator.generate({
          projectRef: item,
          project,
          installation,
          buildMode: mode,
          effectiveConfig: {
            mode,
            customName: isCustom ? customConfig : undefined,
            displayLabel,
            is64Bit: is64,
            isRelease
          },
          outputDir,
          finalTargetPath: normTarget,
          customRcPath,
          preBuildActions: settings.preBuildActions,
          customBuildActions: settings.customBuildActions,
          postBuildActions: settings.postBuildActions,
          embedProjectUirs,
          iconFile,
          manifestEmbed,
          manifestPath,
          compilerDefines: itemBuildOptions.compilerDefines,
          buildOptions: itemBuildOptions,
          targetSettings: itemTargetSettings
        });
      } catch (err: any) {
        if (this._abortRequested) {
          this.output.appendLine('\nBuild cancelled.');
          vscode.window.showInformationMessage('Build cancelled.');
          return false;
        }
        this.output.appendLine(`  [X] Ninja generation failed for ${item.name}: ${err?.message || err}`);
        emitSummaryFooter(1);
        return false;
      }

      // 4. Pre-build actions: executed after dependency checking and before compilation starts,
      // strictly only if the target needs rebuilding.
      let needsRebuild = rebuild;
      if (!needsRebuild) {
        const dryRun = await this.runNinjaDryRun(ninjaExe, outputDir);
        needsRebuild = dryRun.hasWork;
        if (needsRebuild && dryRun.explainLines.length > 0) {
          for (const line of dryRun.explainLines.slice(0, 10)) {
            this.traceOutput.appendLine(`  [Dependency Check] ${line}`);
          }
        }
      }

      if (needsRebuild && settings.preBuildActions.length > 0) {
        const preOk = await this.buildStepService.executeStep({
          stepType: 'pre',
          actions: settings.preBuildActions,
          context: macroContext,
          outputChannel: this.output,
          traceChannel: this.traceOutput,
          conciseMode: true,
          outputDir
        });
        if (!preOk) {
          if (this._abortRequested) {
            this.output.appendLine('\nBuild cancelled.');
            vscode.window.showInformationMessage('Build cancelled.');
            return false;
          }
          emitSummaryFooter(1);
          vscode.window.showErrorMessage(`LabWindows/CVI (Ninja): Pre-build actions failed for ${item.name}.`);
          return false;
        }
      }

      // 5. Run ninja
      const runResult = await this.runNinja(ninjaExe, ['-j', String(concurrency)], outputDir, `Build ${item.name}`);
      allDiagnostics.push(...runResult.diagnostics);

      if (!runResult.success) {
        if (this._abortRequested) {
          this.output.appendLine('\nBuild cancelled.');
          vscode.window.showInformationMessage('Build cancelled.');
          return false;
        }
        this.publishDiagnostics(allDiagnostics);
        emitSummaryFooter(1);
        vscode.window.showErrorMessage(`LabWindows/CVI (Ninja): Build failed for ${item.name}.`);
        return false;
      }

      const didBuildTarget = rebuild || !isNinjaNoWorkOutput(runResult.stdout, runResult.stderr);
      if (didBuildTarget) {
        builtProjects++;
      } else {
        upToDateProjects++;
      }

      // 6. If debug target, inject DWARF symbols for GDB (only when target was rebuilt)
      if (didBuildTarget && !isRelease && project.targetType !== 'Static Library') {
        const intermediateTarget = path.join(outputDir, path.basename(normTarget));
        if (fs.existsSync(intermediateTarget)) {
          await this.gdbService.enableDwarfSymbols(intermediateTarget);
        }
        if (fs.existsSync(normTarget)) {
          this.traceOutput.appendLine(`  Injecting DWARF debug symbols into ${path.basename(normTarget)} for GDB...`);
          await this.gdbService.enableDwarfSymbols(normTarget);
        }
      }

      if (didBuildTarget && project.targetType !== 'Static Library' && fs.existsSync(normTarget)) {
        this.output.appendLine(` "${normTarget}" successfully created.`);
      }

      // 6b. If static library, flush, validate integrity and deterministically synchronize to root & msvc/msvc64
      if (project.targetType === 'Static Library') {
        const intermediateTarget = path.join(outputDir, path.basename(normTarget));
        const msvcSubdir = is64 ? 'msvc64' : 'msvc';
        const msvcDir = path.join(projectDir, msvcSubdir);
        const rootFileName = path.basename(normTarget);
        const canonicalName = is64 ? rootFileName.replace(/64(_debug\.lib|\.lib)$/i, '$1') : rootFileName;
        const msvcTargetPath = path.join(msvcDir, canonicalName);

        let syncNeeded = didBuildTarget || !fs.existsSync(normTarget) || !fs.existsSync(msvcTargetPath);
        if (!syncNeeded) {
          try {
            const normStat = fs.statSync(normTarget);
            const msvcStat = fs.statSync(msvcTargetPath);
            if (normStat.size !== msvcStat.size || normStat.mtimeMs > msvcStat.mtimeMs) {
              syncNeeded = true;
            }
          } catch {
            syncNeeded = true;
          }
        }

        if (syncNeeded) {
          const intermedOk = await this.ensureLibraryFlushedAndValid(intermediateTarget);
          if (!intermedOk) {
            this.output.appendLine(`  [X] Static library validation failed for intermediate target: ${intermediateTarget}`);
            emitSummaryFooter(1);
            vscode.window.showErrorMessage(`LabWindows/CVI (Ninja): Generated static library is corrupted or missing: ${path.basename(intermediateTarget)}`);
            return false;
          }

          const rootOk = await this.ensureLibraryFlushedAndValid(normTarget);
          if (!rootOk) {
            try {
              fs.copyFileSync(intermediateTarget, normTarget);
              await this.ensureLibraryFlushedAndValid(normTarget);
            } catch (err: any) {
              this.output.appendLine(`  [X] Failed to synchronize library to project root: ${err?.message || err}`);
              emitSummaryFooter(1);
              return false;
            }
          }

          if (didBuildTarget && fs.existsSync(normTarget)) {
            this.output.appendLine(` "${normTarget}" successfully created.`);
          }

          fs.mkdirSync(msvcDir, { recursive: true });
          try {
            fs.copyFileSync(normTarget, msvcTargetPath);
            await this.ensureLibraryFlushedAndValid(msvcTargetPath);
            if (is64 && rootFileName !== canonicalName) {
              const auxFile = path.join(msvcDir, rootFileName);
              if (fs.existsSync(auxFile)) {
                try { fs.rmSync(auxFile, { force: true }); } catch { /* ignored */ }
              }
            }
            this.output.appendLine(` "${msvcTargetPath}" successfully created.`);
            this.traceOutput.appendLine(`  [OK] Static library synchronized to ${path.join(msvcSubdir, canonicalName)}`);
          } catch (err: any) {
            this.output.appendLine(`  [!] Warning copying library to ${msvcSubdir}: ${err?.message || err}`);
          }
        }
      }

      // 7. Post-build actions: executed at the end of build, strictly only if the target was actually built and succeeded
      if (didBuildTarget && settings.postBuildActions.length > 0) {
        const postOk = await this.buildStepService.executeStep({
          stepType: 'post',
          actions: settings.postBuildActions,
          context: macroContext,
          outputChannel: this.output,
          traceChannel: this.traceOutput,
          conciseMode: true,
          outputDir
        });
        if (!postOk) {
          if (this._abortRequested) {
            this.output.appendLine('\nBuild cancelled.');
            vscode.window.showInformationMessage('Build cancelled.');
            return false;
          }
          emitSummaryFooter(1);
          vscode.window.showErrorMessage(`LabWindows/CVI (Ninja): Post-build actions failed for ${item.name}.`);
          return false;
        }
      }

      this.traceOutput.appendLine(
        didBuildTarget
          ? `  [OK] ${item.name} built successfully.`
          : `  [OK] ${item.name} is up-to-date.`
      );
      this.traceOutput.appendLine('');
    }

    this.publishDiagnostics(allDiagnostics);
    emitSummaryFooter(0);
    this.traceOutput.appendLine(bar);
    this.traceOutput.appendLine(` DISCRETE BUILD (NINJA) COMPLETED SUCCESSFULLY (${builtProjects} built, ${upToDateProjects} up-to-date)`);
    this.traceOutput.appendLine(bar);
    vscode.window.showInformationMessage(`LabWindows/CVI (Ninja): ${rebuild ? 'Rebuild' : 'Build'} completed (${builtProjects} built, ${upToDateProjects} up-to-date).`);
    return true;
  }

  async clean(projectRef?: CviWorkspaceProjectRef, singleProjectOnly = false): Promise<void> {
    if (guardBuildWhileDebugging('clean (Ninja)', this.output)) {
      return;
    }
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No active LabWindows/CVI project is available to clean.');
      return;
    }

    const order = singleProjectOnly ? [ref] : this.projectSettings.getBuildOrder(ref);
    this.output.show(true);
    let totalRemoved = 0;
    const workspaceRoot = this.workspaces.currentWorkspace?.path ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';

    for (const item of order) {
      const projectDir = path.dirname(item.absolutePath);
      this.traceOutput.appendLine(`Cleaning build artifacts for ${item.name}`);
      totalRemoved += executeExtendedClean(workspaceRoot, projectDir, this.output);

      // Also remove target output if exists
      const mode = this.buildMode;
      const customConfig = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '').trim();
      const targetPath = this.parser.getTargetPath(item.absolutePath, customConfig || mode);
      if (targetPath && fs.existsSync(targetPath)) {
        try {
          fs.rmSync(targetPath, { force: true });
          this.traceOutput.appendLine(`[OK] Removed target executable: ${targetPath}`);
          totalRemoved++;
        } catch { /* ignored */ }
      }

      const project = this.workspaces.getProject(item);
      if (project?.targetType === 'Static Library' && targetPath) {
        const is64 = mode === 'debug64' || mode === 'release64';
        const msvcSubdir = is64 ? 'msvc64' : 'msvc';
        const msvcDir = path.join(projectDir, msvcSubdir);
        const rootFileName = path.basename(targetPath);
        const canonicalName = is64 ? rootFileName.replace(/64(_debug\.lib|\.lib)$/i, '$1') : rootFileName;
        const msvcTarget = path.join(msvcDir, canonicalName);
        const auxTarget = path.join(msvcDir, rootFileName);
        try { if (fs.existsSync(msvcTarget)) { fs.rmSync(msvcTarget, { force: true }); totalRemoved++; } } catch { /* ignored */ }
        try { if (fs.existsSync(auxTarget)) { fs.rmSync(auxTarget, { force: true }); } } catch { /* ignored */ }
      }
    }

    vscode.window.showInformationMessage(`Clean (Ninja) completed: ${totalRemoved} item(s) cleaned.`);
  }

  private async runNinja(
    ninjaExe: string,
    args: string[],
    cwd: string,
    label: string
  ): Promise<{ success: boolean; stdout: string; stderr: string; diagnostics: ParsedNinjaDiagnostic[] }> {
    this.traceOutput.appendLine(`[NINJA RUN] ${label}`);
    this.traceOutput.appendLine(`  Executable : ${ninjaExe}`);
    this.traceOutput.appendLine(`  CWD        : ${cwd}`);
    this.traceOutput.appendLine(`  Args       : ${args.join(' ')}`);

    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let outLineBuf = '';
      let errLineBuf = '';
      const formatConciseLine = createNinjaConciseLineFormatter();
      const emitConciseChunk = (text: string, isErr: boolean, flushRemainder = false): void => {
        if (isErr) {
          errLineBuf += text;
        } else {
          outLineBuf += text;
        }
        const buf = isErr ? errLineBuf : outLineBuf;
        const lines = buf.split('\n');
        const rem = flushRemainder ? '' : (lines.pop() ?? '');
        if (isErr) {
          errLineBuf = rem;
        } else {
          outLineBuf = rem;
        }
        for (const line of lines) {
          const formatted = formatConciseLine(line);
          if (formatted !== undefined) {
            this.output.appendLine(formatted);
          }
        }
      };

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CVIBUILDENGINE: 'NINJA'
      };
      const proc = cp.spawn(ninjaExe, args, { cwd, env, windowsHide: true });
      this.activeProcess = proc;

      proc.stdout.on('data', (d) => {
        if (this._abortRequested) {
          return;
        }
        const text = normalizeOutputText(d.toString());
        stdout += text;
        this.traceOutput.append(text);
        emitConciseChunk(text, false, false);
      });

      proc.stderr.on('data', (d) => {
        if (this._abortRequested) {
          return;
        }
        const text = normalizeOutputText(d.toString());
        stderr += text;
        this.traceOutput.append(text);
        emitConciseChunk(text, true, false);
      });

      proc.on('close', (code) => {
        this.activeProcess = undefined;
        emitConciseChunk('', false, true);
        emitConciseChunk('', true, true);
        if (this._abortRequested) {
          resolve({
            success: false,
            stdout,
            stderr,
            diagnostics: []
          });
          return;
        }
        const fullOutput = `${stdout}\n${stderr}`;
        const diagnostics = this.parseDiagnostics(fullOutput, cwd);
        resolve({
          success: code === 0,
          stdout,
          stderr,
          diagnostics
        });
      });

      proc.on('error', (err) => {
        this.activeProcess = undefined;
        if (!this._abortRequested) {
          this.output.appendLine(`[NINJA ERROR] ${err.message}`);
        }
        resolve({
          success: false,
          stdout,
          stderr: err.message,
          diagnostics: []
        });
      });
    });
  }

  private async runNinjaDryRun(ninjaExe: string, cwd: string): Promise<{ hasWork: boolean; explainLines: string[] }> {
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      const proc = cp.spawn(ninjaExe, ['-n', '-d', 'explain'], { cwd, windowsHide: true });
      proc.stdout.on('data', (d) => { stdout += d.toString(); });
      proc.stderr.on('data', (d) => { stderr += d.toString(); });
      proc.on('close', () => {
        const hasWork = !isNinjaNoWorkOutput(stdout, stderr);
        const explainLines = stderr
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.startsWith('ninja explain:'));
        resolve({ hasWork, explainLines });
      });
      proc.on('error', () => {
        resolve({ hasWork: true, explainLines: [] });
      });
    });
  }

  private parseDiagnostics(output: string, cwd: string): ParsedNinjaDiagnostic[] {
    const result: ParsedNinjaDiagnostic[] = [];
    const lines = output.split(/\r?\n/);
    const gccRegex = /^(.+?):(\d+):(\d+):\s*(fatal error|error|warning|note):\s*(.+)$/i;
    const msvcRegex = /^(.+?)\((\d+)(?:,(\d+))?\):\s*(fatal error|error|warning)\s*([A-Z]+\d+)?\s*:\s*(.+)$/i;

    for (const line of lines) {
      let match = line.match(gccRegex);
      if (match) {
        const filePath = path.isAbsolute(match[1]) ? match[1] : path.resolve(cwd, match[1]);
        result.push({
          file: filePath,
          line: Number(match[2]),
          column: Number(match[3]),
          severity: match[4].toLowerCase().includes('error') ? 'error' : 'warning',
          message: match[5].trim(),
          rawLine: line
        });
        continue;
      }
      match = line.match(msvcRegex);
      if (match) {
        const filePath = path.isAbsolute(match[1]) ? match[1] : path.resolve(cwd, match[1]);
        result.push({
          file: filePath,
          line: Number(match[2]),
          column: match[3] ? Number(match[3]) : undefined,
          severity: match[4].toLowerCase().includes('error') ? 'error' : 'warning',
          message: match[6].trim(),
          rawLine: line
        });
      }
    }

    return result;
  }

  private publishDiagnostics(diagnostics: ParsedNinjaDiagnostic[]): void {
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const d of diagnostics) {
      if (!d.file) continue;
      const zeroLine = Math.max(0, (d.line ?? 1) - 1);
      const zeroCol = Math.max(0, (d.column ?? 1) - 1);
      const range = new vscode.Range(zeroLine, zeroCol, zeroLine, zeroCol + 10);
      const sev = d.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
      const diag = new vscode.Diagnostic(range, d.message, sev);
      diag.source = 'CVI Ninja';

      const existing = byFile.get(d.file) ?? [];
      existing.push(diag);
      byFile.set(d.file, existing);
    }

    this.diagnostics.clear();
    for (const [f, diags] of byFile) {
      this.diagnostics.set(vscode.Uri.file(f), diags);
    }
  }

  public async ensureLibraryFlushedAndValid(filePath: string, timeoutMs = 3000): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (fs.existsSync(filePath)) {
        try {
          const stat = fs.statSync(filePath);
          if (stat.size >= 8) {
            let fd: number | undefined;
            try {
              fd = fs.openSync(filePath, 'r+');
            } catch {
              try {
                fd = fs.openSync(filePath, 'r');
              } catch {
                // File temporarily locked by writing process or antivirus scanner
              }
            }
            if (fd !== undefined) {
              try {
                try {
                  fs.fsyncSync(fd);
                } catch {
                  // ignore if fsync not supported on fs
                }
                const magic = Buffer.alloc(8);
                fs.readSync(fd, magic, 0, 8, 0);
                if (magic.toString('ascii') === '!<arch>\n') {
                  return true;
                }
              } finally {
                fs.closeSync(fd);
              }
            }
          }
        } catch {
          // Retry on next interval
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }
}
