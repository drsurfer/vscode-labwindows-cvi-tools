import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CviBuildMode, CviInstallation, CviWorkspaceProjectRef, modeDescription } from '../model/types';
import { CviParser } from '../model/cviParser';
import { EffectiveDependencyBuildConfig, resolveBuildConfigFlags, resolveDependencyBuildConfiguration } from '../model/cviBuildOptionsModel';
import {
  CviNativeTargetSettings,
  DllImportLibSyncResult,
  hasTargetVersionAutoIncrement,
  incrementReleaseTargetVersionFields,
  resolveDllImportLibFilename,
  resolveDllImportLibPaths,
  syncDllImportLibrary
} from '../model/cviTargetSettings';
export { DllImportLibSyncResult, resolveDllImportLibPaths, syncDllImportLibrary };
import { CviWorkspaceService } from './cviWorkspaceService';
import { CviInstallationService } from './cviInstallationService';
import { CviProjectSettingsService } from './cviProjectSettingsService';
import { CviGdbDebugService } from './cviGdbDebugService';
import { CviPrerequisitesService } from './cviPrerequisitesService';
import { CviNinjaGenerator } from './cviNinjaGenerator';
import { CviBuildStepService } from './cviBuildStepService';
import { createProjectMacroContext, CviMacroContext } from './cviMacroService';
import { getProjectBuildDirectory, normalizeRuntimePath, resolveStaticLibraryMsvcPaths } from '../utils/pathUtils';
import { normalizeOutputText } from '../utils/textUtils';
import { executeExtendedClean } from '../utils/cleanUtils';
import { guardBuildWhileDebugging } from './cviBuildService';

export interface CviDiagnosticInfo {
  severity: 'error' | 'warning' | 'note';
  file?: string;
  line?: number;
  column?: number;
  message: string;
}

export interface CviBuildExecutionResult {
  success: boolean;
  exitCode: number;
  engine: 'ninja' | 'legacy';
  action: 'compileFile' | 'build' | 'rebuild';
  projectPath: string;
  filePath?: string;
  configuration: string;
  output: string;
  diagnostics: CviDiagnosticInfo[];
}

interface ParsedNinjaDiagnostic extends CviDiagnosticInfo {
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

    const hdefMatch = trimmed.match(/^\[\d+\/\d+\]\s+HDEF\s+(.+)$/i);
    if (hdefMatch) {
      inRcStep = false;
      skipNextCommandEcho = false;
      return ` ${path.win32.basename(hdefMatch[1].trim())} (exports)`;
    }

    if (/^\[\d+\/\d+\]\s+PRELINK\s+/i.test(trimmed)) {
      inRcStep = false;
      skipNextCommandEcho = false;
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
      if (/(clang\.exe|cvilink\.exe|cviprelink\.exe|rc\.exe|cmd\.exe\s+\/d\s+\/c)/i.test(clean)) {
        return undefined;
      }
    }

    inRcStep = false;
    return `  ${clean}`;
  };
}

/**
 * Resolves destination directories for the LabWindows/CVI `"Where to Copy DLL"` target setting,
 * applying standard 64-bit Windows WOW64 mapping (`SysWOW64` for 32-bit DLLs, `System32` for 64-bit DLLs).
 */
export function resolveDllCopyDestinations(options: {
  whereToCopyDll: string;
  customDirectoryToCopyDll?: string;
  projectDir: string;
  is64Bit: boolean;
  macroContext: Pick<CviMacroContext, 'winDir' | 'sysDir' | 'iviDir' | 'vxiPnpDir'>;
}): string[] {
  const policy = (options.whereToCopyDll || '').trim();
  if (!policy || policy === 'Do not copy') {
    return [];
  }
  const winDir = options.macroContext.winDir || process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const is64BitHost = process.arch === 'x64' || process.arch === 'arm64' || Boolean(process.env.PROCESSOR_ARCHITEW6432);
  const resolveSystemDir = (): string => {
    if (options.is64Bit) {
      return options.macroContext.sysDir || path.win32.join(winDir, 'System32');
    }
    const wow64 = path.win32.join(winDir, 'SysWOW64');
    return (is64BitHost || fs.existsSync(wow64))
      ? wow64
      : (options.macroContext.sysDir || path.win32.join(winDir, 'System32'));
  };
  const iviBin = options.macroContext.iviDir ? path.win32.join(options.macroContext.iviDir, 'bin') : '';
  const vxiBin = options.macroContext.vxiPnpDir ? path.win32.join(options.macroContext.vxiPnpDir, 'bin') : '';

  switch (policy) {
    case 'Windows system directory':
      return [resolveSystemDir()];
    case 'IVI standard root directory':
      return iviBin ? [iviBin] : [];
    case 'VXIplug&play directory':
      return vxiBin ? [vxiBin] : [];
    case 'IVI standard root directory + VXIplug&play directory':
      return [iviBin, vxiBin].filter(Boolean);
    case 'Custom directory': {
      const raw = (options.customDirectoryToCopyDll || '').trim();
      if (!raw) {
        return [];
      }
      const normalized = normalizeRuntimePath(raw);
      const resolved = path.win32.isAbsolute(normalized) || path.isAbsolute(normalized)
        ? normalized
        : path.resolve(options.projectDir, normalized);
      return [resolved];
    }
    default:
      return [];
  }
}

/**
 * Removes architecture-specific `msvc` / `msvc64` copies of a static library target and returns the removed count.
 */
export function cleanStaticLibraryMsvcOutputs(
  projectDir: string,
  targetPath: string,
  is64Bit: boolean,
  traceOutput?: vscode.OutputChannel,
  logRemoved = false
): number {
  const { msvcSubdir, msvcTargetPath, auxTargetPath } = resolveStaticLibraryMsvcPaths(projectDir, targetPath, is64Bit);
  let removed = 0;
  try {
    if (fs.existsSync(msvcTargetPath)) {
      fs.rmSync(msvcTargetPath, { force: true });
      removed++;
      if (logRemoved) {
        traceOutput?.appendLine(`  [OK] Cleaned ${msvcSubdir} target: ${msvcTargetPath}`);
      }
    }
  } catch { /* ignored */ }
  try {
    if (fs.existsSync(auxTargetPath)) {
      fs.rmSync(auxTargetPath, { force: true });
    }
  } catch { /* ignored */ }
  return removed;
}

/**
 * Terminates a running build child process (and its descendant tree on Windows).
 */
export function killChildProcessTree(proc: cp.ChildProcess | undefined, traceOutput?: vscode.OutputChannel): void {
  if (!proc?.pid) {
    return;
  }
  try {
    if (process.platform === 'win32') {
      cp.spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F']);
    } else {
      proc.kill('SIGTERM');
    }
  } catch (err: any) {
    traceOutput?.appendLine(`[CVI] Error stopping compiler process: ${err?.message || err}`);
  }
}

/**
 * Synchronizes Debug/Release library exclusions and bitness paths across a build order.
 */
export function synchronizeLibrariesForBuildOrder(
  parser: CviParser,
  workspaces: CviWorkspaceService,
  order: CviWorkspaceProjectRef[],
  resolveFlags: (item: CviWorkspaceProjectRef) => { isDebug: boolean; is64: boolean; label: string },
  traceOutput: vscode.OutputChannel
): void {
  let anyChanged = false;
  for (const item of order) {
    const { isDebug, is64, label } = resolveFlags(item);
    const result = parser.synchronizeProjectLibraries(item.absolutePath, isDebug, is64);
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
      traceOutput.appendLine(`[CVI] Auto libraries sync (${item.name} - ${label}): ${msgParts.join(' | ')}`);
    }
  }
  if (anyChanged) {
    workspaces.refresh();
  }
}

/**
 * Increments `+`-marked Release version segments after a successful build and refreshes the workspace.
 */
export function autoIncrementReleaseVersion(
  projectPath: string,
  projectName: string,
  configScope: string,
  workspaces: CviWorkspaceService,
  traceOutput: vscode.OutputChannel
): void {
  try {
    const bump = incrementReleaseTargetVersionFields(projectPath, configScope);
    if (bump.updated) {
      for (const change of bump.changes) {
        traceOutput.appendLine(`  [Version] Auto-incremented ${change}`);
      }
      workspaces.refresh();
    }
  } catch (err: any) {
    traceOutput.appendLine(`  [!] Warning auto-incrementing version in ${projectName}: ${err?.message || err}`);
  }
}

/**
 * Discrete build coordinator driving Ninja + Clang/CVI resource compilation, DWARF debug symbol
 * enrichment, static-library synchronization, and CVI pre/custom/post build step orchestration.
 */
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
    killChildProcessTree(this.activeProcess, this.traceOutput);
  }

  /**
   * Resolves the primary project's build configuration from VS Code settings and any explicit override,
   * deriving exact bitness and Debug/Release flags from the `.prj` custom configuration when active.
   */
  private resolveConfiguration(
    projectPath: string,
    configOverride?: string
  ): {
    mode: CviBuildMode;
    customConfig: string;
    isCustom: boolean;
    is64: boolean;
    isRelease: boolean;
    displayLabel: string;
    shortLabel: string;
  } {
    const configuredMode = this.buildMode;
    const configuredCustom = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '').trim();
    const override = configOverride?.trim();

    let mode: CviBuildMode = configuredMode;
    let customConfig = configuredCustom;
    if (override) {
      const lower = override.toLowerCase();
      if (lower === 'debug' || lower === 'release' || lower === 'debug64' || lower === 'release64') {
        mode = lower as CviBuildMode;
        customConfig = '';
      } else {
        customConfig = override;
      }
    }

    const flags = resolveBuildConfigFlags(projectPath, mode, customConfig || undefined);
    const effectiveMode: CviBuildMode = flags.is64
      ? (flags.isDebug ? 'debug64' : 'release64')
      : (flags.isDebug ? 'debug' : 'release');
    const isCustom = customConfig.length > 0;
    const displayLabel = isCustom ? customConfig : modeDescription(effectiveMode);
    const shortLabel = formatCviShortConfigLabel(effectiveMode, isCustom ? customConfig : undefined);

    return {
      mode: effectiveMode,
      customConfig,
      isCustom,
      is64: flags.is64,
      isRelease: !flags.isDebug,
      displayLabel,
      shortLabel
    };
  }

  /**
   * Resolves the effective configuration for a project in a dependency build order:
   * uses the custom configuration if the dependency defines one with matching name, bitness, and
   * Debug/Release mode; otherwise falls back to the standard configuration with matching characteristics.
   */
  private resolveProjectStepConfiguration(
    item: CviWorkspaceProjectRef,
    primaryRef: CviWorkspaceProjectRef,
    topCfg: {
      mode: CviBuildMode;
      customConfig: string;
      isCustom: boolean;
      is64: boolean;
      isRelease: boolean;
      displayLabel: string;
      shortLabel: string;
    }
  ): EffectiveDependencyBuildConfig & { displayLabel: string; shortLabel: string } {
    const isPrimary = item.absolutePath.toLowerCase() === primaryRef.absolutePath.toLowerCase();
    let customConfigsOverride;
    if (!isPrimary && topCfg.isCustom) {
      try {
        customConfigsOverride = this.parser.getCustomConfigurations(item.absolutePath);
      } catch {
        customConfigsOverride = [];
      }
    }
    const resolved = resolveDependencyBuildConfiguration({
      projectPath: item.absolutePath,
      isPrimaryProject: isPrimary,
      baseMode: topCfg.mode,
      customConfig: topCfg.isCustom ? topCfg.customConfig : undefined,
      is64Bit: topCfg.is64,
      isRelease: topCfg.isRelease,
      customConfigsOverride
    });
    const standardLabel = modeDescription(resolved.mode);
    const shortLabel = formatCviShortConfigLabel(resolved.mode, resolved.isCustom ? resolved.customName : undefined);
    const displayLabel = resolved.isCustom && resolved.customName
      ? `${resolved.customName} (${standardLabel})`
      : (resolved.isFallbackStandard ? `${standardLabel} (Standard fallback)` : standardLabel);
    return {
      ...resolved,
      displayLabel,
      shortLabel
    };
  }

  /**
   * Builds or rebuilds a LabWindows/CVI project and its workspace dependencies in topological order
   * using generated Ninja build scripts, Clang/CVI resource tools, and pre/custom/post build actions.
   */
  async build(
    rebuild = false,
    projectRef?: CviWorkspaceProjectRef,
    singleProjectOnly = false,
    options?: { silent?: boolean; configOverride?: string }
  ): Promise<boolean> {
    const result = await this.buildStructured(rebuild, projectRef, singleProjectOnly, options);
    return result.success;
  }

  async buildStructured(
    rebuild = false,
    projectRef?: CviWorkspaceProjectRef,
    singleProjectOnly = false,
    options?: { silent?: boolean; configOverride?: string }
  ): Promise<CviBuildExecutionResult> {
    const action: 'build' | 'rebuild' = rebuild ? 'rebuild' : 'build';
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    const silent = Boolean(options?.silent);
    const emptyResult = (message: string, projectPath = ''): CviBuildExecutionResult => ({
      success: false,
      exitCode: 1,
      engine: 'ninja',
      action,
      projectPath,
      configuration: options?.configOverride || this.buildMode,
      output: message,
      diagnostics: [{ severity: 'error', message }]
    });

    if (guardBuildWhileDebugging(rebuild ? 'rebuild (Ninja)' : 'build (Ninja)', this.output)) {
      return emptyResult('Build blocked because a debug session is active. Stop debugging first.', ref?.absolutePath ?? '');
    }
    if (!ref?.exists) {
      const msg = 'No active LabWindows/CVI project is available for discrete build.';
      if (!silent) {
        vscode.window.showErrorMessage(msg);
      }
      return emptyResult(msg);
    }

    if (this._isBuilding) {
      const msg = 'A LabWindows/CVI build is already in progress.';
      if (!silent) {
        vscode.window.showWarningMessage(msg);
      }
      return emptyResult(msg, ref.absolutePath);
    }

    // 1. Ensure ninja.exe is available
    const ninjaExe = await this.prerequisites.ensureNinja();
    if (!ninjaExe) {
      return emptyResult('Ninja executable (ninja.exe) is unavailable.', ref.absolutePath);
    }

    // 2. Ensure CVI installation
    const installation = this.installations.getActiveInstallation() ?? this.installations.getKnownInstallations()[0];
    if (!installation?.root) {
      const msg = 'No valid LabWindows/CVI installation found.';
      if (!silent) {
        vscode.window.showErrorMessage(msg);
      }
      return emptyResult(msg, ref.absolutePath);
    }

    const title = `${rebuild ? 'Rebuilding (Ninja)' : 'Building (Ninja)'} ${ref.name}${singleProjectOnly ? ' (Project only)' : ''}`;
    this._isBuilding = true;
    this._abortRequested = false;
    this._buildingProject = ref.absolutePath;
    this._onDidChangeBuilding.fire({ isBuilding: true, projectPath: ref.absolutePath, label: title });
    void vscode.commands.executeCommand('setContext', 'labwindowsCvi.isBuilding', true);

    const capturedLines: string[] = [];
    const capturedDiagnostics: ParsedNinjaDiagnostic[] = [];
    const resolvedCfg = this.resolveConfiguration(ref.absolutePath, options?.configOverride);

    try {
      const success = await vscode.window.withProgress(
        {
          location: ProgressLocationForBuild(silent),
          title: `LabWindows/CVI: ${title}...`,
          cancellable: true
        },
        async (progress, token) => {
          token.onCancellationRequested(() => {
            this.cancelBuild();
          });
          return await this.executeBuild(rebuild, ref, installation, ninjaExe, progress, singleProjectOnly, {
            silent,
            configOverride: options?.configOverride,
            capturedLines,
            capturedDiagnostics
          });
        }
      );
      return {
        success,
        exitCode: success ? 0 : 1,
        engine: 'ninja',
        action,
        projectPath: ref.absolutePath,
        configuration: resolvedCfg.shortLabel,
        output: capturedLines.join('\n'),
        diagnostics: capturedDiagnostics.map(({ severity, file, line, column, message }) => ({
          severity,
          file,
          line,
          column,
          message
        }))
      };
    } finally {
      this._isBuilding = false;
      this._buildingProject = undefined;
      this._abortRequested = false;
      void vscode.commands.executeCommand('setContext', 'labwindowsCvi.isBuilding', false);
      this._onDidChangeBuilding.fire({ isBuilding: false });
    }
  }

  /**
   * Compiles a single `.c` source file in Ninja mode using all active project `/D` defines,
   * configuration macros (`x86`/`x64`, `Debug`/`Release`), and include paths.
   */
  async compileFile(
    filePath: string,
    projectRef?: CviWorkspaceProjectRef,
    options?: { silent?: boolean; configOverride?: string }
  ): Promise<CviBuildExecutionResult> {
    const silent = Boolean(options?.silent);
    const ref = projectRef ?? this.workspaces.findProjectOwningFile(filePath) ?? this.workspaces.activeProjectRef;
    const makeErrorResult = (message: string): CviBuildExecutionResult => ({
      success: false,
      exitCode: 1,
      engine: 'ninja',
      action: 'compileFile',
      projectPath: ref?.absolutePath ?? '',
      filePath,
      configuration: options?.configOverride || this.buildMode,
      output: message,
      diagnostics: [{ severity: 'error', file: filePath, message }]
    });

    if (guardBuildWhileDebugging('compile file (Ninja)', this.output)) {
      return makeErrorResult('Compile File blocked because a debug session is active. Stop debugging first.');
    }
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
    if (path.extname(filePath).toLowerCase() !== '.c') {
      const msg = 'Compile File is available only for C source files (.c).';
      if (!silent) {
        vscode.window.showErrorMessage(msg);
      }
      return makeErrorResult(msg);
    }
    if (!fs.existsSync(filePath)) {
      const msg = `Source file not found: ${filePath}`;
      if (!silent) {
        vscode.window.showErrorMessage(msg);
      }
      return makeErrorResult(msg);
    }

    const ninjaExe = await this.prerequisites.ensureNinja();
    if (!ninjaExe) {
      return makeErrorResult('Ninja executable (ninja.exe) is unavailable.');
    }

    const project = this.workspaces.getProject(ref);
    if (!project) {
      return makeErrorResult(`Unable to load project model for: ${ref.name}`);
    }

    const installation =
      this.installations.getActiveInstallation(project.cviDir) ??
      this.installations.getKnownInstallations(project.cviDir)[0];
    if (!installation?.root) {
      const msg = 'No valid LabWindows/CVI installation found.';
      if (!silent) {
        vscode.window.showErrorMessage(msg);
      }
      return makeErrorResult(msg);
    }

    const baseName = path.basename(filePath);
    const resolvedCfg = this.resolveConfiguration(ref.absolutePath, options?.configOverride);
    const projectDir = path.dirname(ref.absolutePath);
    const safeConfigName = (resolvedCfg.isCustom ? resolvedCfg.customConfig : resolvedCfg.mode).replace(/[^a-zA-Z0-9_\-]/g, '_');
    const outputDir = getProjectBuildDirectory(ref.absolutePath, safeConfigName);
    const normTarget = normalizeRuntimePath(
      this.parser.getTargetPath(ref.absolutePath, resolvedCfg.isCustom ? resolvedCfg.customConfig : resolvedCfg.mode) ||
      path.join(projectDir, `${ref.name}.exe`)
    );

    this._isBuilding = true;
    this._abortRequested = false;
    this._buildingProject = ref.absolutePath;
    this._onDidChangeBuilding.fire({ isBuilding: true, projectPath: ref.absolutePath, label: `Compiling ${baseName}` });
    void vscode.commands.executeCommand('setContext', 'labwindowsCvi.isBuilding', true);

    const capturedLines: string[] = [];
    const emitMain = (line: string): void => {
      capturedLines.push(line);
      this.output.appendLine(line);
    };

    try {
      return await vscode.window.withProgress(
        {
          location: ProgressLocationForBuild(silent),
          title: `LabWindows/CVI: Compiling ${baseName}...`,
          cancellable: true
        },
        async (_progress, token) => {
          token.onCancellationRequested(() => this.cancelBuild());
          if (!silent) {
            this.output.show(true);
          }

          emitMain(`Compiling ${baseName}`);
          this.traceOutput.appendLine(`--- Compile File (Ninja): ${filePath} ---`);
          this.traceOutput.appendLine(`  Project : ${ref.absolutePath}`);
          this.traceOutput.appendLine(`  Config  : ${resolvedCfg.displayLabel}`);
          this.traceOutput.appendLine(`  OutDir  : ${outputDir}`);

          const workspacePath = this.workspaces.currentWorkspace?.path;
          const configScope = resolvedCfg.isCustom ? resolvedCfg.customConfig : resolvedCfg.mode;
          const itemBuildOptions = this.parser.getNativeBuildOptions(ref.absolutePath, workspacePath, configScope);
          let itemTargetSettings: CviNativeTargetSettings | undefined;
          try {
            itemTargetSettings = this.parser.getNativeTargetSettings(ref.absolutePath, configScope);
          } catch { /* ignored */ }

          const genOpts = {
            projectRef: ref,
            project,
            installation,
            buildMode: resolvedCfg.mode,
            effectiveConfig: {
              mode: resolvedCfg.mode,
              customName: resolvedCfg.isCustom ? resolvedCfg.customConfig : undefined,
              displayLabel: resolvedCfg.displayLabel,
              is64Bit: resolvedCfg.is64,
              isRelease: resolvedCfg.isRelease
            },
            outputDir,
            finalTargetPath: normTarget,
            compilerDefines: itemBuildOptions.compilerDefines,
            buildOptions: itemBuildOptions,
            targetSettings: itemTargetSettings
          };

          this.generator.generate(genOpts);

          const normInput = path.normalize(filePath).toLowerCase();
          const fpInfo = this.generator.resolveFunctionPanels(genOpts);
          const isListedInNinja =
            project.files.some((f) => !f.excluded && f.type === 'CSource' && path.normalize(f.absolutePath).toLowerCase() === normInput) ||
            fpInfo.sourceFiles.some((s) => path.normalize(s).toLowerCase() === normInput);

          const objName = `${path.basename(filePath, path.extname(filePath))}.obj`;
          const objTargetPath = path.join(outputDir, objName);
          let runResult: { success: boolean; stdout: string; stderr: string; diagnostics: ParsedNinjaDiagnostic[] };

          if (isListedInNinja) {
            await this.runSimpleTool(ninjaExe, ['-t', 'clean', objTargetPath], outputDir);
            runResult = await this.runNinja(ninjaExe, ['-j', '1', objTargetPath], outputDir, `Compile ${baseName}`, (line) => {
              if (line.trim() !== baseName) {
                emitMain(line);
              }
            });
          } else {
            const directCmd = this.generator.buildSingleFileClangCommand(filePath, objTargetPath, genOpts);
            this.traceOutput.appendLine(`  [Direct Clang Fallback] "${directCmd.clangExe}" ${directCmd.args.join(' ')}`);
            const directOut = await this.runSimpleTool(directCmd.clangExe, directCmd.args, outputDir, {
              ...process.env,
              CVIBUILDENGINE: 'NINJA'
            });
            const combined = `${directOut.stdout}\n${directOut.stderr}`;
            this.traceOutput.append(combined);
            const fmt = createNinjaConciseLineFormatter();
            for (const rawLine of combined.split(/\r?\n/)) {
              const formatted = fmt(rawLine);
              if (formatted !== undefined) {
                emitMain(formatted);
              }
            }
            runResult = {
              success: directOut.exitCode === 0,
              stdout: directOut.stdout,
              stderr: directOut.stderr,
              diagnostics: this.parseDiagnostics(combined, outputDir)
            };
          }

          this.publishDiagnosticsForFile(filePath, runResult.diagnostics);
          emitMain(runResult.success ? 'Compilation ended successfully' : 'Compilation failed');

          if (!silent) {
            if (runResult.success) {
              vscode.window.showInformationMessage(`${baseName} compiled successfully.`);
            } else {
              vscode.window.showErrorMessage(`LabWindows/CVI (Ninja): Compilation failed for ${baseName}.`);
            }
          }

          return {
            success: runResult.success,
            exitCode: runResult.success ? 0 : 1,
            engine: 'ninja',
            action: 'compileFile',
            projectPath: ref.absolutePath,
            filePath,
            configuration: resolvedCfg.shortLabel,
            output: capturedLines.join('\n'),
            diagnostics: runResult.diagnostics.map(({ severity, file, line, column, message }) => ({
              severity,
              file,
              line,
              column,
              message
            }))
          };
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

  /**
   * Executes the discrete Ninja build pipeline across all dependency-ordered projects,
   * resolving per-dependency custom or fallback standard configurations before generating Ninja files.
   */
  private async executeBuild(
    rebuild: boolean,
    ref: CviWorkspaceProjectRef,
    installation: CviInstallation,
    ninjaExe: string,
    progress?: vscode.Progress<{ message?: string; increment?: number }>,
    singleProjectOnly = false,
    options?: {
      silent?: boolean;
      configOverride?: string;
      capturedLines?: string[];
      capturedDiagnostics?: ParsedNinjaDiagnostic[];
    }
  ): Promise<boolean> {
    const silent = Boolean(options?.silent);
    const emitMain = (line: string): void => {
      options?.capturedLines?.push(line);
      this.output.appendLine(line);
    };
    const showErr = (msg: string): void => {
      if (!silent) {
        vscode.window.showErrorMessage(msg);
      }
    };
    const showInfo = (msg: string): void => {
      if (!silent) {
        vscode.window.showInformationMessage(msg);
      }
    };

    const order = singleProjectOnly ? [ref] : this.projectSettings.getBuildOrder(ref);
    const topCfg = this.resolveConfiguration(ref.absolutePath, options?.configOverride);
    const resolvedConfigs = new Map<string, ReturnType<CviDiscreteBuildService['resolveProjectStepConfiguration']>>();
    for (const item of order) {
      resolvedConfigs.set(item.absolutePath.toLowerCase(), this.resolveProjectStepConfiguration(item, ref, topCfg));
    }

    const hostCores = Math.max(1, os.cpus()?.length || 4);
    const workspacePath = this.workspaces.currentWorkspace?.path;
    const buildOptions = this.parser.getNativeBuildOptions(
      ref.absolutePath,
      workspacePath,
      topCfg.isCustom ? topCfg.customConfig : topCfg.mode
    );
    let concurrency = buildOptions.concurrentCompiles;
    if (!concurrency || concurrency < 1 || concurrency > hostCores) {
      concurrency = hostCores;
    }

    if (!silent) {
      this.output.show(true);
    }
    const bar = '='.repeat(80);
    this.traceOutput.appendLine(bar);
    this.traceOutput.appendLine(` CVI DISCRETE BUILD (NINJA) | ${rebuild ? 'REBUILD' : 'BUILD'} | ${topCfg.displayLabel}${singleProjectOnly ? ' | PROJECT ONLY' : ''}`);
    this.traceOutput.appendLine(` Workspace project order : ${order.map((o) => o.name).join(' -> ')}`);
    this.traceOutput.appendLine(` Ninja Executable        : ${ninjaExe}`);
    this.traceOutput.appendLine(` Parallelism (Ninja -j)  : ${concurrency} thread(s) (Host logical cores: ${hostCores})`);
    this.traceOutput.appendLine(bar);
    this.traceOutput.appendLine('');

    const autoDebugLibraries = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('autoDebugLibraries', true);
    if (autoDebugLibraries) {
      synchronizeLibrariesForBuildOrder(
        this.parser,
        this.workspaces,
        order,
        (item) => {
          const itemCfg = resolvedConfigs.get(item.absolutePath.toLowerCase())!;
          return { isDebug: !itemCfg.isRelease, is64: itemCfg.is64Bit, label: itemCfg.displayLabel };
        },
        this.traceOutput
      );
    }

    const allDiagnostics: ParsedNinjaDiagnostic[] = [];
    const flushCapturedDiagnostics = (): void => {
      if (options?.capturedDiagnostics) {
        options.capturedDiagnostics.push(...allDiagnostics);
      }
    };
    let builtProjects = 0;
    let upToDateProjects = 0;
    const emitSummaryFooter = (failedCount: number): void => {
      emitMain(`Build complete. ${builtProjects} succeeded, ${upToDateProjects} up-to-date, ${failedCount} failed`);
    };

    for (let i = 0; i < order.length; i++) {
      if (this._abortRequested) {
        emitMain('\nBuild cancelled.');
        showInfo('Build cancelled.');
        flushCapturedDiagnostics();
        return false;
      }
      const item = order[i];
      const itemCfg = resolvedConfigs.get(item.absolutePath.toLowerCase())!;
      const mode = itemCfg.mode;
      const customConfig = itemCfg.customName ?? '';
      const isCustom = itemCfg.isCustom;
      const is64 = itemCfg.is64Bit;
      const isRelease = itemCfg.isRelease;
      const displayLabel = itemCfg.displayLabel;
      const shortConfigLabel = itemCfg.shortLabel;

      progress?.report({ message: `Compiling ${item.name} (${i + 1}/${order.length})...` });
      emitMain(`Building ${path.basename(item.absolutePath)}  [${shortConfigLabel}]`);

      const project = this.workspaces.getProject(item);
      if (!project) {
        emitMain(`  [X] Unable to load project model for: ${item.name}`);
        emitSummaryFooter(1);
        flushCapturedDiagnostics();
        return false;
      }

      const projectDir = path.dirname(item.absolutePath);
      const safeConfigName = (isCustom ? customConfig : mode).replace(/[^a-zA-Z0-9_\-]/g, '_');
      const outputDir = getProjectBuildDirectory(item.absolutePath, safeConfigName);
      const targetPath = this.parser.getTargetPath(item.absolutePath, isCustom ? customConfig : mode) ||
        path.join(projectDir, `${item.name}.exe`);
      const normTarget = normalizeRuntimePath(targetPath);

      const effectiveModeForActions = (isCustom ? `custom:${customConfig}` : mode) as CviBuildMode;
      const settings = this.projectSettings.getSettings(item, effectiveModeForActions);
      const customRcPath = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customRcPath', '').trim() || undefined;
      const targetSettings = this.parser.getNativeTargetSettings(item.absolutePath, isCustom ? customConfig : mode);
      const autoIncrementActive = isRelease && hasTargetVersionAutoIncrement(targetSettings.versionInfo);
      const effectiveRebuild = rebuild || autoIncrementActive;
      const embedProjectUirs = Boolean(targetSettings.embedProjectUirs);
      const iconFile = targetSettings.iconFile && fs.existsSync(targetSettings.iconFile) ? targetSettings.iconFile : undefined;
      const manifestEmbed = Boolean(targetSettings.manifestEmbed);
      const manifestPath = targetSettings.manifestPath && fs.existsSync(targetSettings.manifestPath) ? targetSettings.manifestPath : undefined;

      const macroContext = createProjectMacroContext({
        cviDir: installation.root,
        projectPath: item.absolutePath,
        targetPath: normTarget,
        buildConfig: shortConfigLabel,
        buildEngine: 'NINJA',
        is64Bit: is64,
        targetSettings
      });

      this.traceOutput.appendLine(`--- [${i + 1}/${order.length}] Project: ${item.name} ---`);
      this.traceOutput.appendLine(`  Config       : ${displayLabel}`);
      this.traceOutput.appendLine(`  Target Path  : ${normTarget}`);
      this.traceOutput.appendLine(`  Output Dir   : ${outputDir}`);
      this.traceOutput.appendLine(`  Target Type  : ${project.targetType}`);
      this.traceOutput.appendLine(`  Embed UIRs   : ${embedProjectUirs ? 'Yes' : 'No'}`);
      this.traceOutput.appendLine(`  Embed Manifest: ${manifestEmbed ? (manifestPath ? `Yes (${path.basename(manifestPath)})` : 'Yes (Default)') : 'No'}`);
      this.traceOutput.appendLine(`  Icon File    : ${iconFile ? path.basename(iconFile) : (project.targetType === 'Executable' ? 'Default' : 'None')}`);
      this.traceOutput.appendLine(`  Build Steps  : Custom (${settings.customBuildActions.length}) · Pre (${settings.preBuildActions.length}) · Post (${settings.postBuildActions.length})`);
      this.traceOutput.appendLine('');

      // 1. Clean phase: in Rebuild mode (or Release auto-increment), clean before building so version info updates
      if (effectiveRebuild) {
        this.traceOutput.appendLine(`  [${rebuild ? 'Rebuild' : 'Auto-Increment'}] Cleaning previous build artifacts for ${item.name}...`);
        if (fs.existsSync(outputDir)) {
          try {
            fs.rmSync(outputDir, { recursive: true, force: true });
            this.traceOutput.appendLine(`  [OK] Cleaned ${outputDir}`);
          } catch (err: any) {
            emitMain(`  [!] Warning removing ${outputDir}: ${err?.message || err}`);
          }
        }
        if (fs.existsSync(normTarget)) {
          try {
            fs.rmSync(normTarget, { force: true });
            this.traceOutput.appendLine(`  [OK] Cleaned target: ${normTarget}`);
          } catch { /* ignored */ }
        }
        if (project.targetType === 'Dynamic Link Library') {
          for (const implibPath of resolveDllImportLibPaths(projectDir, outputDir, normTarget, is64, targetSettings).destinationPaths) {
            if (fs.existsSync(implibPath)) {
              try {
                fs.rmSync(implibPath, { force: true });
                this.traceOutput.appendLine(`  [OK] Cleaned DLL import library: ${implibPath}`);
              } catch { /* ignored */ }
            }
          }
        }
        if (project.targetType === 'Static Library') {
          cleanStaticLibraryMsvcOutputs(projectDir, normTarget, is64, this.traceOutput, true);
        }
      }

      // 2. Custom build actions: executed immediately before dependency checking begins
      if (settings.customBuildActions.length > 0) {
        const customOk = await this.buildStepService.executeStep({
          stepType: 'custom',
          actions: settings.customBuildActions,
          context: macroContext,
          outputChannel: this.createCaptureChannel(emitMain),
          traceChannel: this.traceOutput,
          conciseMode: true,
          outputDir
        });
        if (!customOk) {
          if (this._abortRequested) {
            emitMain('\nBuild cancelled.');
            showInfo('Build cancelled.');
            flushCapturedDiagnostics();
            return false;
          }
          emitSummaryFooter(1);
          showErr(`LabWindows/CVI (Ninja): Custom build actions failed for ${item.name}.`);
          flushCapturedDiagnostics();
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
          emitMain('\nBuild cancelled.');
          showInfo('Build cancelled.');
          flushCapturedDiagnostics();
          return false;
        }
        emitMain(`  [X] Ninja generation failed for ${item.name}: ${err?.message || err}`);
        emitSummaryFooter(1);
        flushCapturedDiagnostics();
        return false;
      }

      // 4. Pre-build actions: executed after dependency checking and before compilation starts,
      // strictly only if the target needs rebuilding.
      let needsRebuild = effectiveRebuild;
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
          outputChannel: this.createCaptureChannel(emitMain),
          traceChannel: this.traceOutput,
          conciseMode: true,
          outputDir
        });
        if (!preOk) {
          if (this._abortRequested) {
            emitMain('\nBuild cancelled.');
            showInfo('Build cancelled.');
            flushCapturedDiagnostics();
            return false;
          }
          emitSummaryFooter(1);
          showErr(`LabWindows/CVI (Ninja): Pre-build actions failed for ${item.name}.`);
          flushCapturedDiagnostics();
          return false;
        }
      }

      // 5. Run ninja
      const runResult = await this.runNinja(ninjaExe, ['-j', String(concurrency)], outputDir, `Build ${item.name}`, emitMain);
      allDiagnostics.push(...runResult.diagnostics);

      if (!runResult.success) {
        if (this._abortRequested) {
          emitMain('\nBuild cancelled.');
          showInfo('Build cancelled.');
          flushCapturedDiagnostics();
          return false;
        }
        this.publishDiagnostics(allDiagnostics);
        const combinedOut = `${runResult.stdout}\n${runResult.stderr}`;
        if (
          (targetSettings?.runtimeSupport ?? '').toLowerCase().includes('instrument driver') &&
          /Undefined symbol/i.test(combinedOut)
        ) {
          const hint = `Hint: "${shortConfigLabel}" is configured with Runtime Support = "Instrument Driver Support Only" (linking instrsup.lib instead of cvi.lib). Switch Run-time support to "Full run-time engine" in Target Settings -> Runtime if the project uses CVI UI/runtime APIs.`;
          emitMain(`  [!] ${hint}`);
          this.traceOutput.appendLine(`[CVI] ${hint}`);
        }
        emitSummaryFooter(1);
        showErr(`LabWindows/CVI (Ninja): Build failed for ${item.name}.`);
        flushCapturedDiagnostics();
        return false;
      }

      const didBuildTarget = effectiveRebuild || !isNinjaNoWorkOutput(runResult.stdout, runResult.stderr);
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
        emitMain(` "${normTarget}" successfully created.`);
      }

      // 6b. If static library, flush, validate integrity and deterministically synchronize to root & msvc/msvc64
      if (project.targetType === 'Static Library') {
        const intermediateTarget = path.join(outputDir, path.basename(normTarget));
        const { msvcSubdir, msvcDir, rootFileName, canonicalName, msvcTargetPath, auxTargetPath } =
          resolveStaticLibraryMsvcPaths(projectDir, normTarget, is64);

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
            emitMain(`  [X] Static library validation failed for intermediate target: ${intermediateTarget}`);
            emitSummaryFooter(1);
            showErr(`LabWindows/CVI (Ninja): Generated static library is corrupted or missing: ${path.basename(intermediateTarget)}`);
            flushCapturedDiagnostics();
            return false;
          }

          const rootOk = await this.ensureLibraryFlushedAndValid(normTarget);
          if (!rootOk) {
            try {
              fs.copyFileSync(intermediateTarget, normTarget);
              await this.ensureLibraryFlushedAndValid(normTarget);
            } catch (err: any) {
              emitMain(`  [X] Failed to synchronize library to project root: ${err?.message || err}`);
              emitSummaryFooter(1);
              flushCapturedDiagnostics();
              return false;
            }
          }

          if (didBuildTarget && fs.existsSync(normTarget)) {
            emitMain(` "${normTarget}" successfully created.`);
          }

          fs.mkdirSync(msvcDir, { recursive: true });
          try {
            fs.copyFileSync(normTarget, msvcTargetPath);
            await this.ensureLibraryFlushedAndValid(msvcTargetPath);
            if (is64 && rootFileName !== canonicalName) {
              if (fs.existsSync(auxTargetPath)) {
                try { fs.rmSync(auxTargetPath, { force: true }); } catch { /* ignored */ }
              }
            }
            emitMain(` "${msvcTargetPath}" successfully created.`);
            this.traceOutput.appendLine(`  [OK] Static library synchronized to ${path.join(msvcSubdir, canonicalName)}`);
          } catch (err: any) {
            emitMain(`  [!] Warning copying library to ${msvcSubdir}: ${err?.message || err}`);
          }
        }
      }

      // 6c. If DLL, synchronize import library (when exports exist; clean stale .lib on zero-export DLLs) and copy DLL to configured destination(s)
      if (project.targetType === 'Dynamic Link Library' && fs.existsSync(normTarget)) {
        try {
          const libSync = syncDllImportLibrary({
            projectDir,
            outputDir,
            finalTargetPath: normTarget,
            is64Bit: is64,
            didBuildTarget,
            targetSettings
          });
          if (libSync.hasImportLib) {
            for (const copiedPath of libSync.copiedPaths) {
              emitMain(` "${copiedPath}" successfully created.`);
              this.traceOutput.appendLine(`  [OK] DLL import library synchronized to ${copiedPath}`);
            }
          } else if (didBuildTarget) {
            this.traceOutput.appendLine('  [i] DLL has no exported symbols; import library generation skipped.');
            for (const removedPath of libSync.removedPaths) {
              this.traceOutput.appendLine(`  [OK] Removed stale DLL import library: ${removedPath}`);
            }
          }
        } catch (err: any) {
          emitMain(`  [!] Warning synchronizing DLL import library: ${err?.message || err}`);
          this.traceOutput.appendLine(`  [!] Warning synchronizing DLL import library: ${err?.message || err}`);
        }
      }

      if (project.targetType === 'Dynamic Link Library' && fs.existsSync(normTarget) && targetSettings?.whereToCopyDll) {
        const copyDirs = resolveDllCopyDestinations({
          whereToCopyDll: targetSettings.whereToCopyDll,
          customDirectoryToCopyDll: targetSettings.customDirectoryToCopyDll,
          projectDir,
          is64Bit: is64,
          macroContext
        });
        for (const destDir of copyDirs) {
          const destFile = path.win32.join(destDir, path.win32.basename(normTarget));
          if (didBuildTarget || !fs.existsSync(destFile)) {
            try {
              fs.mkdirSync(destDir, { recursive: true });
              fs.copyFileSync(normTarget, destFile);
              emitMain(` "${destFile}" successfully copied.`);
              this.traceOutput.appendLine(`  [OK] Copied DLL to ${destFile}`);
            } catch (err: any) {
              emitMain(`  [!] Warning copying DLL to ${destFile}: ${err?.message || err}`);
              this.traceOutput.appendLine(`  [!] Warning copying DLL to ${destFile}: ${err?.message || err}`);
            }
          }
        }
      }

      // 7. Post-build actions: executed at the end of build, strictly only if the target was actually built and succeeded
      if (didBuildTarget && settings.postBuildActions.length > 0) {
        const postOk = await this.buildStepService.executeStep({
          stepType: 'post',
          actions: settings.postBuildActions,
          context: macroContext,
          outputChannel: this.createCaptureChannel(emitMain),
          traceChannel: this.traceOutput,
          conciseMode: true,
          outputDir
        });
        if (!postOk) {
          if (this._abortRequested) {
            emitMain('\nBuild cancelled.');
            showInfo('Build cancelled.');
            flushCapturedDiagnostics();
            return false;
          }
          emitSummaryFooter(1);
          showErr(`LabWindows/CVI (Ninja): Post-build actions failed for ${item.name}.`);
          flushCapturedDiagnostics();
          return false;
        }
      }

      if (autoIncrementActive) {
        autoIncrementReleaseVersion(item.absolutePath, item.name, isCustom ? customConfig : mode, this.workspaces, this.traceOutput);
      }

      this.traceOutput.appendLine(
        didBuildTarget
          ? `  [OK] ${item.name} built successfully.`
          : `  [OK] ${item.name} is up-to-date.`
      );
      this.traceOutput.appendLine('');
    }

    this.publishDiagnostics(allDiagnostics);
    flushCapturedDiagnostics();
    emitSummaryFooter(0);
    this.traceOutput.appendLine(bar);
    this.traceOutput.appendLine(` DISCRETE BUILD (NINJA) COMPLETED SUCCESSFULLY (${builtProjects} built, ${upToDateProjects} up-to-date)`);
    this.traceOutput.appendLine(bar);
    showInfo(`LabWindows/CVI (Ninja): ${rebuild ? 'Rebuild' : 'Build'} completed (${builtProjects} built, ${upToDateProjects} up-to-date).`);
    return true;
  }

  /**
   * Cleans Ninja build directories and target outputs across the primary project and its
   * resolved dependencies (respecting per-dependency custom configuration or standard fallback).
   */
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
    const topCfg = this.resolveConfiguration(ref.absolutePath);
    this.output.show(true);
    let totalRemoved = 0;
    const workspaceRoot = this.workspaces.currentWorkspace?.path
      ? path.dirname(this.workspaces.currentWorkspace.path)
      : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';

    for (const item of order) {
      const itemCfg = this.resolveProjectStepConfiguration(item, ref, topCfg);
      const projectDir = path.dirname(item.absolutePath);
      this.traceOutput.appendLine(`Cleaning build artifacts for ${item.name} (${itemCfg.displayLabel})`);
      totalRemoved += executeExtendedClean(workspaceRoot, projectDir, this.output, item.absolutePath);

      // Also remove target output if exists
      const targetPath = this.parser.getTargetPath(item.absolutePath, itemCfg.isCustom ? itemCfg.customName! : itemCfg.mode);
      if (targetPath && fs.existsSync(targetPath)) {
        try {
          fs.rmSync(targetPath, { force: true });
          this.traceOutput.appendLine(`[OK] Removed target executable: ${targetPath}`);
          totalRemoved++;
        } catch { /* ignored */ }
      }

      const project = this.workspaces.getProject(item);
      if (project?.targetType === 'Dynamic Link Library' && targetPath) {
        let itemTargetSettings: CviNativeTargetSettings | undefined;
        try {
          itemTargetSettings = this.parser.getNativeTargetSettings(item.absolutePath, itemCfg.isCustom ? itemCfg.customName! : itemCfg.mode);
        } catch { /* ignored */ }
        const safeConfigName = (itemCfg.isCustom ? itemCfg.customName! : itemCfg.mode).replace(/[^a-zA-Z0-9_\-]/g, '_');
        const outputDir = getProjectBuildDirectory(item.absolutePath, safeConfigName);
        for (const implibPath of resolveDllImportLibPaths(projectDir, outputDir, targetPath, itemCfg.is64Bit, itemTargetSettings).destinationPaths) {
          if (fs.existsSync(implibPath)) {
            try {
              fs.rmSync(implibPath, { force: true });
              this.traceOutput.appendLine(`[OK] Removed DLL import library: ${implibPath}`);
              totalRemoved++;
            } catch { /* ignored */ }
          }
        }
      }
      if (project?.targetType === 'Static Library' && targetPath) {
        totalRemoved += cleanStaticLibraryMsvcOutputs(projectDir, targetPath, itemCfg.is64Bit, this.traceOutput);
      }
    }

    vscode.window.showInformationMessage(`Clean (Ninja) completed: ${totalRemoved} item(s) cleaned.`);
  }

  private createCaptureChannel(emitLine: (line: string) => void): vscode.OutputChannel {
    return {
      name: this.output.name,
      append: (value: string) => emitLine(value.replace(/\r?\n$/, '')),
      appendLine: (value: string) => emitLine(value),
      replace: (value: string) => this.output.replace(value),
      clear: () => this.output.clear(),
      show: (preserveFocus?: any) => this.output.show(preserveFocus),
      hide: () => this.output.hide(),
      dispose: () => {}
    };
  }

  private async runSimpleTool(
    exe: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv = process.env
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      const proc = cp.spawn(exe, args, { cwd, env, windowsHide: true });
      this.activeProcess = proc;
      proc.stdout.on('data', (d) => {
        if (!this._abortRequested) stdout += normalizeOutputText(d.toString());
      });
      proc.stderr.on('data', (d) => {
        if (!this._abortRequested) stderr += normalizeOutputText(d.toString());
      });
      proc.on('close', (code) => {
        this.activeProcess = undefined;
        resolve({ exitCode: code ?? 1, stdout, stderr });
      });
      proc.on('error', (err) => {
        this.activeProcess = undefined;
        resolve({ exitCode: 1, stdout, stderr: err.message });
      });
    });
  }

  private async runNinja(
    ninjaExe: string,
    args: string[],
    cwd: string,
    label: string,
    onLine?: (line: string) => void
  ): Promise<{ success: boolean; stdout: string; stderr: string; diagnostics: ParsedNinjaDiagnostic[] }> {
    const emit = onLine ?? ((l: string) => this.output.appendLine(l));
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
            emit(formatted);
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
          emit(`[NINJA ERROR] ${err.message}`);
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

  private publishDiagnostics(diagnostics: ParsedNinjaDiagnostic[], clearAll = true): void {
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

    if (clearAll) {
      this.diagnostics.clear();
    }
    for (const [f, diags] of byFile) {
      this.diagnostics.set(vscode.Uri.file(f), diags);
    }
  }

  private publishDiagnosticsForFile(filePath: string, diagnostics: ParsedNinjaDiagnostic[]): void {
    this.diagnostics.delete(vscode.Uri.file(filePath));
    this.publishDiagnostics(diagnostics, false);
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

function ProgressLocationForBuild(silent: boolean): vscode.ProgressLocation {
  return silent ? vscode.ProgressLocation.Window : vscode.ProgressLocation.Notification;
}
