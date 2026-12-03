import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CviParser, defaultFolderForType } from '../model/cviParser';
import { resolveBuildConfigFlags } from '../model/cviBuildOptionsModel';
import { CviProject, CviProjectFile, CviRecentItem, CviWorkspace, CviWorkspaceProjectRef } from '../model/types';
import { notifyUnrecognizedCviVersionOnce, resolveCviVersionProfile } from '../model/cviVersionProfile';
import { CviInstallationService } from './cviInstallationService';
import { CviTemplateService } from './cviTemplateService';
import { getConfiguredCviEncoding, readCviTextFile, writeCviTextFile } from '../utils/pathUtils';

const LAST_WORKSPACE_KEY = 'labwindowsCvi.lastWorkspace';
const RECENT_ITEMS_KEY = 'labwindowsCvi.recentItems';
const PENDING_TRUST_OPEN_KEY = 'labwindowsCvi.pendingTrustOpen';
const LEGACY_CVI_WORKSPACE_SUFFIX = ' (workspace LabWindows)';

interface PendingTrustOpenEntry {
  targetPath: string;
  folderDir: string;
  timestamp: number;
}

export interface CviLaunchConfigurationEntry {
  name: string;
  type: string;
  request: string;
  [key: string]: unknown;
}

export interface CompanionCodeWorkspaceDoc {
  folders: Array<{ name?: string; path: string }>;
  settings: Record<string, unknown>;
  launch: {
    version: string;
    configurations: CviLaunchConfigurationEntry[];
    [key: string]: unknown;
  };
  extensions: { recommendations: string[] };
  [key: string]: unknown;
}

/**
 * Formats the display label used in VS Code's Run and Debug launch configuration entry.
 */
export function buildCviLaunchConfigurationName(workspace: CviWorkspace, configLabel?: string): string {
  const activeProject = workspace.projects.find((p) => p.index === workspace.activeProjectIndex) ?? workspace.projects[0];
  if (!activeProject) {
    return 'Debug';
  }
  const cleanLabel = configLabel?.trim();
  return cleanLabel ? `Debug ${activeProject.name} (${cleanLabel})` : `Debug ${activeProject.name}`;
}

/**
 * Resolves the short display label (e.g. Debug, Debug64, Release, Custom) for the active VS Code build mode.
 */
export function getActiveShortBuildConfigLabel(): string {
  const cfg = vscode.workspace.getConfiguration('labwindowsCvi');
  const customConfig = cfg.get<string>('customBuildConfiguration', '').trim();
  if (customConfig) {
    return customConfig;
  }
  const buildMode = cfg.get<string>('buildMode', 'debug');
  switch (buildMode.toLowerCase()) {
    case 'debug64': return 'Debug64';
    case 'release': return 'Release';
    case 'release64': return 'Release64';
    default: return 'Debug';
  }
}

/**
 * Merges the managed CVI launch entry (`type: 'cvi'`) first in the launch configurations list
 * while preserving any custom non-CVI launch configurations authored by the user.
 */
export function mergeCviLaunchConfigurations(
  existingConfigurations: unknown,
  workspace: CviWorkspace,
  configLabel?: string
): CviLaunchConfigurationEntry[] {
  const cviEntry: CviLaunchConfigurationEntry = {
    name: buildCviLaunchConfigurationName(workspace, configLabel),
    type: 'cvi',
    request: 'launch'
  };
  const preserved = Array.isArray(existingConfigurations)
    ? existingConfigurations.filter(
        (entry): entry is CviLaunchConfigurationEntry =>
          Boolean(entry && typeof entry === 'object' && !Array.isArray(entry) && (entry as any).type !== 'cvi')
      )
    : [];
  return [cviEntry, ...preserved];
}

/**
 * Builds the companion `.code-workspace` JSON document for a CVI `.cws` file.
 * Preserves user-defined settings/extensions/folders/custom launch entries while synchronizing CVI project roots,
 * `labwindowsCvi.workspaceFile`, `files.encoding`, `debug.showInStatusBar`, `C_Cpp.configurationWarnings`,
 * native `launch` entry, and required extension recommendations.
 */
export function buildCompanionCodeWorkspaceDocument(
  cwsPath: string,
  workspace: CviWorkspace,
  encoding: string,
  existingRawJson?: string,
  launchConfigLabel?: string,
  includeExternalFolders = false
): CompanionCodeWorkspaceDoc {
  const workspaceDir = path.dirname(cwsPath);
  const label = workspace.name;

  let existing: Record<string, any> = {};
  if (existingRawJson) {
    try {
      const parsed = JSON.parse(existingRawJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    } catch {
      existing = {};
    }
  }

  const folderEntries: Array<{ name?: string; path: string }> = [{ name: label, path: '.' }];
  const trackedDirs = new Set<string>([path.normalize(workspaceDir).toLowerCase()]);

  const isUnderTrackedDir = (dirPath: string): boolean => {
    const normalized = path.normalize(dirPath).toLowerCase();
    for (const root of trackedDirs) {
      if (normalized === root || normalized.startsWith(root + path.win32.sep) || normalized.startsWith(root + '/')) {
        return true;
      }
    }
    return false;
  };

  if (includeExternalFolders) {
    for (const projectRef of workspace.projects) {
      const projectDir = path.dirname(projectRef.absolutePath);
      if (isUnderTrackedDir(projectDir)) {
        continue;
      }
      trackedDirs.add(path.normalize(projectDir).toLowerCase());
      const rel = path.relative(workspaceDir, projectDir);
      const storedPath = rel && !path.isAbsolute(rel) && !/^[a-zA-Z]:/.test(rel)
        ? rel.replace(/\\/g, '/')
        : projectDir.replace(/\\/g, '/');
      folderEntries.push({ name: path.basename(projectDir) || projectRef.name, path: storedPath });
    }
  }

  if (Array.isArray(existing.folders)) {
    for (const entry of existing.folders) {
      if (!entry || typeof entry.path !== 'string') {
        continue;
      }
      const abs = path.resolve(workspaceDir, entry.path);
      if (!isUnderTrackedDir(abs)) {
        trackedDirs.add(path.normalize(abs).toLowerCase());
        folderEntries.push(entry);
      }
    }
  }

  const existingSettings = existing.settings && typeof existing.settings === 'object' && !Array.isArray(existing.settings)
    ? existing.settings
    : {};
  const existingRecs: string[] = Array.isArray(existing.extensions?.recommendations)
    ? existing.extensions.recommendations.filter((x: unknown): x is string => typeof x === 'string')
    : [];
  const mergedRecs = Array.from(new Set([
    ...existingRecs,
    'drsurfer.labwindows-cvi-tools',
    'ms-vscode.cpptools'
  ]));

  const existingLaunch = existing.launch && typeof existing.launch === 'object' && !Array.isArray(existing.launch)
    ? existing.launch
    : {};

  return {
    ...existing,
    folders: folderEntries,
    settings: {
      ...existingSettings,
      'files.encoding': encoding,
      'debug.showInStatusBar': 'never',
      'C_Cpp.configurationWarnings': 'disabled',
      'labwindowsCvi.workspaceFile': path.basename(cwsPath)
    },
    launch: {
      ...existingLaunch,
      version: typeof existingLaunch.version === 'string' ? existingLaunch.version : '0.2.0',
      configurations: mergeCviLaunchConfigurations(existingLaunch.configurations, workspace, launchConfigLabel)
    },
    extensions: {
      ...(existing.extensions && typeof existing.extensions === 'object' ? existing.extensions : {}),
      recommendations: mergedRecs
    }
  };
}

export class CviWorkspaceService implements vscode.Disposable {
  private workspace: CviWorkspace | undefined;
  private switchingWorkspace = false;
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changeEmitter.event;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly parser: CviParser,
    private readonly installations: CviInstallationService,
    private readonly templates: CviTemplateService,
    private readonly output: vscode.OutputChannel
  ) {
    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((document) => {
        const extension = path.extname(document.uri.fsPath).toLowerCase();
        if (extension === '.prj' || extension === '.cws') {
          this.refresh();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        if (vscode.workspace.isTrusted && !this.switchingWorkspace) {
          void this.autoLoad();
        }
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('labwindowsCvi.fileEncoding') && this.workspace && vscode.workspace.isTrusted) {
          void this.syncEditorEncoding();
        }
      })
    );
  }

  get isSwitchingWorkspace(): boolean {
    return this.switchingWorkspace;
  }

  private markSwitchingWorkspace(): void {
    this.switchingWorkspace = true;
    const resetTimer = setTimeout(() => {
      this.switchingWorkspace = false;
    }, 5000);
    resetTimer.unref?.();
  }

  /**
   * Ensures the current VS Code workspace is trusted before reading/modifying `.cws`,
   * `.code-workspace`, or `.vscode/*` files. When `interactive` is true and the window is
   * in Restricted Mode, prompts for Workspace Trust and aborts if not granted.
   */
  async ensureWorkspaceTrusted(interactive: boolean, message?: string, pendingTargetPath?: string): Promise<boolean> {
    if (vscode.workspace.isTrusted) {
      return true;
    }
    if (!interactive) {
      return false;
    }
    const action = await vscode.window.showWarningMessage(
      message ?? 'Trust this workspace folder before opening a LabWindows/CVI workspace or creating a .code-workspace file.',
      { modal: true },
      'Trust Workspace'
    );
    if (action === 'Trust Workspace') {
      if (pendingTargetPath && this.context.globalState) {
        const targetDir = path.dirname(pendingTargetPath);
        await this.context.globalState.update(PENDING_TRUST_OPEN_KEY, {
          targetPath: pendingTargetPath,
          folderDir: path.normalize(targetDir).toLowerCase(),
          timestamp: Date.now()
        } satisfies PendingTrustOpenEntry);
      }
      await vscode.commands.executeCommand('workbench.trust.manage');
    }
    return vscode.workspace.isTrusted;
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.changeEmitter.dispose();
  }

  get currentWorkspace(): CviWorkspace | undefined {
    return this.workspace;
  }

  get activeProjectRef(): CviWorkspaceProjectRef | undefined {
    return this.workspace?.projects.find((project) => project.index === this.workspace?.activeProjectIndex);
  }

  get activeProject(): CviProject | undefined {
    const project = this.activeProjectRef;
    if (!project?.exists) {
      return undefined;
    }
    return this.parser.parseProject(project.absolutePath);
  }

  getProject(projectRef: CviWorkspaceProjectRef): CviProject | undefined {
    if (!projectRef.exists) {
      return undefined;
    }
    try {
      return this.parser.parseProject(projectRef.absolutePath);
    } catch (error) {
      this.output.appendLine(`[CVI] Cannot parse project ${projectRef.absolutePath}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /**
   * Resolves a workspace-relative or absolute path using the active CVI workspace directory or VS Code folders.
   */
  resolveInputPath(inputPath: string): string {
    const trimmed = inputPath.trim();
    if (!trimmed) {
      return '';
    }
    if (path.isAbsolute(trimmed)) {
      return path.normalize(trimmed);
    }
    const candidates: string[] = [];
    if (this.workspace?.path) {
      candidates.push(path.dirname(this.workspace.path));
    }
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      candidates.push(folder.uri.fsPath);
    }
    if (this.activeProjectRef?.exists) {
      candidates.push(path.dirname(this.activeProjectRef.absolutePath));
    }
    for (const baseDir of candidates) {
      const resolved = path.resolve(baseDir, trimmed);
      if (fs.existsSync(resolved)) {
        return resolved;
      }
    }
    return candidates[0] ? path.resolve(candidates[0], trimmed) : path.resolve(trimmed);
  }

  /**
   * Finds the `.prj` project reference inside the active workspace matching a path, relative path, or project name.
   */
  resolveProjectRef(identifier?: string): CviWorkspaceProjectRef | undefined {
    const raw = identifier?.trim();
    if (!raw) {
      return this.activeProjectRef;
    }
    const projects = this.workspace?.projects ?? [];
    const resolvedPath = this.resolveInputPath(raw).toLowerCase();
    const byPath = projects.find((p) => path.normalize(p.absolutePath).toLowerCase() === resolvedPath);
    if (byPath) {
      return byPath;
    }
    const lowerRaw = raw.toLowerCase().replace(/\.prj$/i, '');
    const byName = projects.find(
      (p) => p.name.toLowerCase() === lowerRaw || path.basename(p.absolutePath).toLowerCase() === raw.toLowerCase()
    );
    if (byName) {
      return byName;
    }
    if (fs.existsSync(resolvedPath) && path.extname(resolvedPath).toLowerCase() === '.prj') {
      return {
        index: 0,
        name: path.basename(resolvedPath, path.extname(resolvedPath)),
        relativePath: path.basename(resolvedPath),
        absolutePath: this.resolveInputPath(raw),
        exists: true
      };
    }
    return undefined;
  }

  /**
   * Finds the project in the active workspace that contains `filePath` (preferring non-excluded entries and active project on tie).
   */
  findProjectOwningFile(filePath: string): CviWorkspaceProjectRef | undefined {
    const projects = this.workspace?.projects ?? [];
    if (projects.length === 0) {
      return undefined;
    }
    const normTarget = path.normalize(this.resolveInputPath(filePath)).toLowerCase();
    const ordered = [...projects].sort((a, b) => {
      const aActive = this.activeProjectRef?.absolutePath.toLowerCase() === a.absolutePath.toLowerCase() ? 0 : 1;
      const bActive = this.activeProjectRef?.absolutePath.toLowerCase() === b.absolutePath.toLowerCase() ? 0 : 1;
      return aActive - bActive;
    });
    for (const ref of ordered) {
      if (!ref.exists) continue;
      const prj = this.getProject(ref);
      if (!prj) continue;
      if (prj.files.some((f) => !f.excluded && path.normalize(f.absolutePath).toLowerCase() === normTarget)) {
        return ref;
      }
    }
    for (const ref of ordered) {
      if (!ref.exists) continue;
      const prj = this.getProject(ref);
      if (!prj) continue;
      if (prj.files.some((f) => path.normalize(f.absolutePath).toLowerCase() === normTarget)) {
        return ref;
      }
    }
    // Fallback: match by containing project directory (longest prefix)
    const dirMatches = ordered
      .filter((ref) => ref.exists)
      .filter((ref) => {
        const dir = path.normalize(path.dirname(ref.absolutePath)).toLowerCase() + path.sep;
        return normTarget.startsWith(dir);
      })
      .sort((a, b) => b.absolutePath.length - a.absolutePath.length);
    return dirMatches[0] ?? this.activeProjectRef;
  }

  async restoreOrAutoLoad(): Promise<void> {
    if (!vscode.workspace.isTrusted || this.switchingWorkspace) {
      return;
    }

    const pending = this.context.globalState?.get<PendingTrustOpenEntry>(PENDING_TRUST_OPEN_KEY);
    if (pending && typeof pending.targetPath === 'string' && typeof pending.folderDir === 'string') {
      const openFolders = vscode.workspace.workspaceFolders ?? [];
      const isExpired = typeof pending.timestamp === 'number' && Date.now() - pending.timestamp > 120_000;
      const matchesOpenFolder = openFolders.some((f) => {
        const normFolder = path.normalize(f.uri.fsPath).toLowerCase();
        const normPending = path.normalize(pending.folderDir).toLowerCase();
        return normPending === normFolder || normPending.startsWith(normFolder + path.sep);
      });
      if (isExpired) {
        await this.context.globalState.update(PENDING_TRUST_OPEN_KEY, undefined);
      } else if (matchesOpenFolder) {
        await this.context.globalState.update(PENDING_TRUST_OPEN_KEY, undefined);
        if (fs.existsSync(pending.targetPath)) {
          try {
            await this.openProjectOrWorkspace(pending.targetPath);
            return;
          } catch (error) {
            this.output.appendLine(`[CVI] Cannot load pending workspace (${pending.targetPath}): ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    }

    const configuredWorkspaceFile = this.resolveConfiguredWorkspaceFile();
    if (configuredWorkspaceFile && fs.existsSync(configuredWorkspaceFile)) {
      try {
        await this.load(configuredWorkspaceFile);
        return;
      } catch (error) {
        this.output.appendLine(`[CVI] Cannot load configured labwindowsCvi.workspaceFile (${configuredWorkspaceFile}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const fromCodeWorkspace = this.resolveSiblingCwsFromCodeWorkspaceFile();
    if (fromCodeWorkspace && fs.existsSync(fromCodeWorkspace)) {
      try {
        await this.load(fromCodeWorkspace);
        return;
      } catch (error) {
        this.output.appendLine(`[CVI] Cannot load companion .cws (${fromCodeWorkspace}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const lastWorkspace = this.context.workspaceState.get<string>(LAST_WORKSPACE_KEY);
    if (lastWorkspace && fs.existsSync(lastWorkspace)) {
      const openFolders = vscode.workspace.workspaceFolders ?? [];
      const matchesOpenFolder = openFolders.length === 0 || openFolders.some((f) => {
        const normFolder = path.normalize(f.uri.fsPath).toLowerCase();
        const normLast = path.normalize(lastWorkspace).toLowerCase();
        return normLast === normFolder || normLast.startsWith(normFolder + path.sep);
      });
      if (matchesOpenFolder) {
        try {
          await this.load(lastWorkspace);
          return;
        } catch (error) {
          this.output.appendLine(`[CVI] Cannot reload previous workspace: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    await this.autoLoad();
  }

  private resolveConfiguredWorkspaceFile(): string | undefined {
    const configured = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('workspaceFile', '').trim();
    if (!configured) {
      return undefined;
    }
    if (path.isAbsolute(configured)) {
      return configured;
    }
    const baseDir = vscode.workspace.workspaceFile?.scheme === 'file'
      ? path.dirname(vscode.workspace.workspaceFile.fsPath)
      : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    return baseDir ? path.resolve(baseDir, configured) : undefined;
  }

  private resolveSiblingCwsFromCodeWorkspaceFile(): string | undefined {
    const wsFile = vscode.workspace.workspaceFile;
    if (!wsFile || wsFile.scheme !== 'file' || !wsFile.fsPath.toLowerCase().endsWith('.code-workspace')) {
      return undefined;
    }
    const base = path.basename(wsFile.fsPath, '.code-workspace');
    const cwsName = base.endsWith(LEGACY_CVI_WORKSPACE_SUFFIX)
      ? base.slice(0, -LEGACY_CVI_WORKSPACE_SUFFIX.length)
      : base;
    const candidate = path.join(path.dirname(wsFile.fsPath), `${cwsName}.cws`);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    return undefined;
  }

  async autoLoad(): Promise<void> {
    if (!vscode.workspace.isTrusted || this.switchingWorkspace) {
      return;
    }
    const enabled = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('autoLoadWorkspace', true);
    if (!enabled || this.workspace) {
      return;
    }

    const configuredWorkspaceFile = this.resolveConfiguredWorkspaceFile();
    if (configuredWorkspaceFile && fs.existsSync(configuredWorkspaceFile)) {
      await this.load(configuredWorkspaceFile);
      return;
    }

    const fromCodeWorkspace = this.resolveSiblingCwsFromCodeWorkspaceFile();
    if (fromCodeWorkspace && fs.existsSync(fromCodeWorkspace)) {
      await this.load(fromCodeWorkspace);
      return;
    }

    const folders = vscode.workspace.workspaceFolders ?? [];
    const candidates: string[] = [];
    for (const folder of folders) {
      candidates.push(...this.findFilesAtLimitedDepth(folder.uri.fsPath, '.cws', 3));
    }
    if (candidates.length === 1) {
      await this.load(candidates[0]);
    }
  }

  async openWorkspace(): Promise<void> {
    if (!(await this.ensureWorkspaceTrusted(true))) {
      return;
    }
    const files = await vscode.window.showOpenDialog({
      title: 'Open a LabWindows/CVI workspace or project',
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { 'LabWindows/CVI workspace or project': ['cws', 'prj'] }
    });
    if (files?.[0]) {
      await this.openProjectOrWorkspace(files[0].fsPath);
    }
  }

  async load(filePath: string): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      this.output.appendLine(`[CVI] Workspace is untrusted; aborted opening ${filePath}.`);
      return;
    }
    const extension = path.extname(filePath).toLowerCase();
    if (extension !== '.cws' && extension !== '.prj') {
      throw new Error('Select a .cws workspace or a .prj project.');
    }
    this.workspace = extension === '.cws' ? this.parser.parseWorkspace(filePath) : this.parser.parseStandaloneProject(filePath);
    if (extension === '.cws') {
      const switchedWindow = await this.registerNativeWorkspace(filePath, this.workspace);
      if (switchedWindow) {
        return;
      }
    } else {
      await this.syncNativeLaunchConfiguration();
    }
    await this.context.workspaceState.update(LAST_WORKSPACE_KEY, filePath);
    await this.addRecentItem(filePath);
    await this.syncEditorEncoding();
    this.synchronizeLibrariesForWorkspace();
    this.notifyUnrecognizedVersions(this.workspace);
    this.output.appendLine(`[CVI] Loaded ${extension === '.cws' ? 'workspace' : 'project'}: ${filePath}`);
    this.changeEmitter.fire();
    if (extension === '.cws') {
      const issues = this.parser.inspectWorkspaceCompatibility(filePath);
      if (issues.length > 0) {
        this.output.appendLine('[CVI] Native workspace compatibility issues detected:');
        issues.forEach((issue) => this.output.appendLine(`  - ${issue}`));
        void vscode.window.showWarningMessage(
          `${path.basename(filePath)} contains ${issues.length} CVI workspace compatibility issue(s). Repair the native workspace before saving new run settings.`,
          'Repair workspace',
          'Ignore'
        ).then((answer) => answer === 'Repair workspace' ? this.repairNativeWorkspaceCompatibility() : undefined);
      }
    }
  }

  private notifyUnrecognizedVersions(workspace: CviWorkspace): void {
    const warn = (msg: string) => vscode.window.showWarningMessage(msg);
    if (path.extname(workspace.path).toLowerCase() === '.cws' && workspace.formatVersion !== undefined) {
      const wsRes = resolveCviVersionProfile({ formatVersion: workspace.formatVersion, cviDir: workspace.cviDir });
      notifyUnrecognizedCviVersionOnce(workspace.path, wsRes, this.output, warn);
    }
    for (const projectRef of workspace.projects) {
      if (!projectRef.exists) {
        continue;
      }
      const project = this.getProject(projectRef);
      if (project && project.formatVersion !== undefined) {
        const prjRes = resolveCviVersionProfile({ formatVersion: project.formatVersion, cviDir: project.cviDir });
        notifyUnrecognizedCviVersionOnce(project.path, prjRes, this.output, warn);
      }
    }
  }

  private async syncEditorEncoding(): Promise<void> {
    if (!vscode.workspace.workspaceFolders?.length) {
      return;
    }
    const targetEncoding = getConfiguredCviEncoding();
    const filesConfig = vscode.workspace.getConfiguration('files');
    if (filesConfig.get<string>('encoding') !== targetEncoding) {
      await filesConfig.update('encoding', targetEncoding, vscode.ConfigurationTarget.Workspace);
      this.output.appendLine(`[CVI] Synchronized VS Code workspace files.encoding to ${targetEncoding}.`);
    }
  }

  synchronizeLibrariesForWorkspace(): void {
    if (!this.workspace) {
      return;
    }
    const autoDebugLibraries = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('autoDebugLibraries', true);
    if (!autoDebugLibraries) {
      return;
    }
    const mode = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('buildMode', 'debug');
    const customConfig = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '').trim();

    let anyChanged = false;
    for (const projectRef of this.workspace.projects) {
      if (!projectRef.exists) {
        continue;
      }
      const { isDebug, is64 } = resolveBuildConfigFlags(projectRef.absolutePath, mode, customConfig);
      const res = this.parser.synchronizeProjectLibraries(projectRef.absolutePath, isDebug, is64);
      if (res.changed) {
        anyChanged = true;
      }
    }
    if (anyChanged) {
      this.refresh();
    }
  }

  async repairNativeWorkspaceCompatibility(): Promise<void> {
    const workspace = this.workspace;
    if (!workspace || path.extname(workspace.path).toLowerCase() !== '.cws') {
      vscode.window.showErrorMessage('Open a .cws LabWindows/CVI workspace before running the compatibility repair.');
      return;
    }
    const result = this.parser.repairWorkspaceCompatibility(workspace.path);
    if (!result.changed) {
      vscode.window.showInformationMessage(`${path.basename(workspace.path)} does not require a native CVI compatibility repair.`);
      return;
    }
    this.output.appendLine(`[CVI] Native workspace compatibility repair applied to ${workspace.path}:`);
    result.changes.forEach((change) => this.output.appendLine(`  - ${change}`));
    this.refresh();
    vscode.window.showInformationMessage(`Repaired ${path.basename(workspace.path)}. A backup was stored in .vscode/cvi-native-backups.`);
  }

  refresh(): void {
    if (!this.workspace) {
      this.changeEmitter.fire();
      return;
    }
    try {
      const currentPath = this.workspace.path;
      this.workspace = path.extname(currentPath).toLowerCase() === '.cws'
        ? this.parser.parseWorkspace(currentPath)
        : this.parser.parseStandaloneProject(currentPath);
    } catch (error) {
      this.output.appendLine(`[CVI] Refresh failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.changeEmitter.fire();
  }

  async createWorkspaceProject(): Promise<void> {
    if (!(await this.ensureWorkspaceTrusted(true, 'Trust this workspace before creating a LabWindows/CVI workspace and project.'))) {
      return;
    }
    const folder = await vscode.window.showOpenDialog({
      title: 'Select the directory for the new CVI workspace',
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false
    });
    if (!folder?.[0]) {
      return;
    }

    const workspaceName = await vscode.window.showInputBox({
      title: 'Create a CVI workspace',
      prompt: 'Workspace file name without the .cws extension',
      value: 'CVI_Workspace',
      validateInput: validateBaseName
    });
    if (!workspaceName) {
      return;
    }

    const projectName = await vscode.window.showInputBox({
      title: 'Create a CVI project',
      prompt: 'Project file name without the .prj extension',
      value: 'CVI_Project',
      validateInput: validateBaseName
    });
    if (!projectName) {
      return;
    }

    const target = await vscode.window.showQuickPick([
      { label: 'Executable', value: 'Executable', description: 'Generate an .exe target' },
      { label: 'Dynamic Link Library', value: 'Dynamic Link Library', description: 'Generate a .dll target' },
      { label: 'Static Library', value: 'Static Library', description: 'Generate a .lib target' }
    ], { title: 'Select the CVI target type' });
    if (!target) {
      return;
    }

    let installation = this.installations.getActiveInstallation();
    if (!installation) {
      installation = await this.installations.selectInstallation();
    }
    const formatVersion = vscode.workspace.getConfiguration('labwindowsCvi').get<number>(
      'projectFormatVersion',
      resolveCviVersionProfile({ installation }).profile.numericVersion
    );
    const result = this.parser.createWorkspaceAndProject(folder[0].fsPath, workspaceName, projectName, target.value, installation?.root, formatVersion);
    await this.load(result.workspacePath);
    vscode.window.showInformationMessage(`Created ${path.basename(result.workspacePath)} and ${path.basename(result.projectPath)}.`);
  }

  getRecentItems(): CviRecentItem[] {
    const raw = this.context.globalState.get<CviRecentItem[]>(RECENT_ITEMS_KEY, []);
    return raw.filter((item) => typeof item?.path === 'string' && fs.existsSync(item.path));
  }

  async addRecentItem(filePath: string): Promise<void> {
    const ext = path.extname(filePath).toLowerCase();
    if (ext !== '.cws' && ext !== '.prj') {
      return;
    }
    const normalized = path.normalize(filePath).toLowerCase();
    const current = this.getRecentItems().filter((item) => path.normalize(item.path).toLowerCase() !== normalized);
    const item: CviRecentItem = {
      path: filePath,
      name: path.basename(filePath, ext),
      type: ext === '.cws' ? 'workspace' : 'project',
      lastOpened: Date.now()
    };
    current.unshift(item);
    const trimmed = current.slice(0, 20);
    await this.context.globalState.update(RECENT_ITEMS_KEY, trimmed);
    this.changeEmitter.fire();
  }

  async removeRecentItem(filePath: string): Promise<void> {
    const normalized = path.normalize(filePath).toLowerCase();
    const filtered = this.getRecentItems().filter((item) => path.normalize(item.path).toLowerCase() !== normalized);
    await this.context.globalState.update(RECENT_ITEMS_KEY, filtered);
    this.changeEmitter.fire();
  }

  async clearRecentItems(): Promise<void> {
    await this.context.globalState.update(RECENT_ITEMS_KEY, []);
    this.changeEmitter.fire();
  }

  findAssociatedWorkspaces(projectPath: string): string[] {
    const candidates = new Set<string>();
    const projectDir = path.dirname(projectPath);
    const parentDir = path.dirname(projectDir);
    const projectFileName = path.basename(projectPath);
    const projectBaseName = path.basename(projectPath, path.extname(projectPath));

    const checkDir = (dir: string) => {
      if (!fs.existsSync(dir)) {
        return;
      }
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isFile() && entry.name.toLowerCase().endsWith('.cws')) {
            const cwsPath = path.join(dir, entry.name);
            const cwsBase = path.basename(entry.name, path.extname(entry.name));
            if (cwsBase.toLowerCase() === projectBaseName.toLowerCase()) {
              candidates.add(cwsPath);
              continue;
            }
            try {
              const text = readCviTextFile(cwsPath);
              if (text.toLowerCase().includes(projectFileName.toLowerCase())) {
                candidates.add(cwsPath);
              }
            } catch {
              // ignore unreadable
            }
          }
        }
      } catch {
        // ignore
      }
    };

    checkDir(projectDir);
    if (parentDir && parentDir !== projectDir) {
      checkDir(parentDir);
    }

    return Array.from(candidates);
  }

  async openProjectOrWorkspace(filePath: string): Promise<void> {
    if (!(await this.ensureWorkspaceTrusted(true, undefined, filePath))) {
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    if (ext !== '.cws' && ext !== '.prj') {
      throw new Error('Select a .cws workspace or a .prj project.');
    }

    const targetDir = path.dirname(filePath);
    const targetUri = vscode.Uri.file(targetDir);
    const isTargetInOpenFolder = typeof vscode.workspace.getWorkspaceFolder === 'function'
      ? Boolean(vscode.workspace.getWorkspaceFolder(targetUri))
      : true;
    const autoOpen = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('autoOpenCodeWorkspace', true);
    if (!isTargetInOpenFolder && autoOpen && this.context.globalState) {
      const expectedCodeWs = ext === '.cws'
        ? path.join(targetDir, `${path.basename(filePath, '.cws')}.code-workspace`)
        : undefined;
      if (!expectedCodeWs || !fs.existsSync(expectedCodeWs)) {
        // Open the target folder first so VS Code requests Workspace Trust before parsing .cws
        // or writing .code-workspace / .vscode configuration files.
        await this.context.globalState.update(PENDING_TRUST_OPEN_KEY, {
          targetPath: filePath,
          folderDir: path.normalize(targetDir).toLowerCase(),
          timestamp: Date.now()
        } satisfies PendingTrustOpenEntry);
        this.markSwitchingWorkspace();
        void Promise.resolve(vscode.commands.executeCommand('vscode.openFolder', targetUri, false))
          .catch(() => { this.switchingWorkspace = false; });
        return;
      }
      const currentWsFs = vscode.workspace.workspaceFile?.scheme === 'file'
        ? path.normalize(vscode.workspace.workspaceFile.fsPath).toLowerCase()
        : '';
      if (currentWsFs !== path.normalize(expectedCodeWs).toLowerCase()) {
        this.markSwitchingWorkspace();
        void Promise.resolve(vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(expectedCodeWs), false))
          .catch(() => { this.switchingWorkspace = false; });
        return;
      }
    }

    if (ext === '.cws') {
      await this.load(filePath);
      return;
    }
    if (ext === '.prj') {
      const candidates = this.findAssociatedWorkspaces(filePath);
      const behavior = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('openProjectWorkspaceBehavior', 'prompt');

      if (candidates.length > 0 && behavior === 'openWorkspace') {
        const prjBase = path.basename(filePath, ext).toLowerCase();
        const best = candidates.find((c) => path.basename(c, '.cws').toLowerCase() === prjBase) ?? candidates[0];
        await this.load(best);
        return;
      }

      if (candidates.length > 0 && behavior === 'prompt') {
        interface WorkspacePickItem extends vscode.QuickPickItem {
          action: 'workspace' | 'standalone';
          targetPath: string;
        }
        const items: WorkspacePickItem[] = candidates.map((candidate) => ({
          label: `$(folder) Open associated workspace '${path.basename(candidate)}'`,
          description: candidate,
          action: 'workspace',
          targetPath: candidate
        }));
        items.push({
          label: `$(file-code) Open project standalone '${path.basename(filePath)}'`,
          description: 'Open in standalone temporary workspace context',
          action: 'standalone',
          targetPath: filePath
        });

        const picked = await vscode.window.showQuickPick(items, {
          title: `Associated Workspace Detected for ${path.basename(filePath)}`,
          placeHolder: 'Select how you want to open this LabWindows/CVI project'
        });

        if (!picked) {
          return;
        }

        await this.load(picked.targetPath);
        return;
      }

      await this.load(filePath);
      return;
    }
  }

  async promptOpenRecent(): Promise<void> {
    await vscode.commands.executeCommand('workbench.action.openRecent');
  }

  private async registerNativeWorkspace(filePath: string, workspace: CviWorkspace): Promise<boolean> {
    if (!vscode.workspace.isTrusted) {
      return false;
    }
    const workspaceDir = path.dirname(filePath);
    const config = vscode.workspace.getConfiguration('labwindowsCvi');
    const autoOpen = config.get<boolean>('autoOpenCodeWorkspace', true);
    const includeExternalFolders = config.get<boolean>('includeExternalProjectFoldersInWorkspace', false);
    const currentWsFile = vscode.workspace.workspaceFile;

    // 1. Sync companion .code-workspace file cleanly (without mutating open single-folder windows into Untitled Workspaces,
    //    and without overwriting an already-open .code-workspace on disk while workspace config updates run concurrently).
    const codeWorkspacePath = path.join(workspaceDir, `${workspace.name}.code-workspace`);
    const isAlreadyOpenCodeWorkspace = currentWsFile?.scheme === 'file'
      && path.normalize(currentWsFile.fsPath).toLowerCase() === path.normalize(codeWorkspacePath).toLowerCase();

    if (!isAlreadyOpenCodeWorkspace) {
      try {
        const existingRaw = fs.existsSync(codeWorkspacePath) ? fs.readFileSync(codeWorkspacePath, 'utf8') : undefined;
        const doc = buildCompanionCodeWorkspaceDocument(
          filePath,
          workspace,
          getConfiguredCviEncoding(),
          existingRaw,
          getActiveShortBuildConfigLabel(),
          includeExternalFolders
        );
        const serialized = JSON.stringify(doc, null, 2) + '\n';
        if (existingRaw !== serialized) {
          fs.writeFileSync(codeWorkspacePath, serialized, 'utf8');
          this.output.appendLine(`[CVI] Synchronized native workspace file: ${codeWorkspacePath}`);
        }
      } catch (err: any) {
        this.output.appendLine(`[CVI] Warning: unable to write .code-workspace file: ${err?.message || err}`);
      }
    }

    // 2. If VS Code opened a plain folder (not a .code-workspace and not an untitled workspace), switch seamlessly
    //    to the saved .code-workspace so closing the folder never prompts "Do you want to save your workspace configuration as a file?".
    const isPlainFolderOrEmpty = !currentWsFile || currentWsFile.scheme !== 'file';
    if (autoOpen && isPlainFolderOrEmpty && currentWsFile?.scheme !== 'untitled' && fs.existsSync(codeWorkspacePath)) {
      const normalizedTarget = path.normalize(codeWorkspacePath).toLowerCase();
      const normalizedCurrent = currentWsFile?.fsPath ? path.normalize(currentWsFile.fsPath).toLowerCase() : '';
      if (normalizedCurrent !== normalizedTarget) {
        this.markSwitchingWorkspace();
        this.output.appendLine(`[CVI] Switching transparently to VS Code workspace: ${codeWorkspacePath}`);
        void Promise.resolve(vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(codeWorkspacePath), false))
          .catch(() => { this.switchingWorkspace = false; });
        return true;
      }
    }
    await this.syncNativeLaunchConfiguration();
    return false;
  }

  /**
   * Synchronizes the workspace's `launch.configurations` with a managed `type: 'cvi'` entry
   * reflecting the active project and build configuration, keeping VS Code's Run & Debug
   * sidebar in default mode (single top Play button, no welcome/launch.json prompt).
   */
  async syncNativeLaunchConfiguration(): Promise<void> {
    if (!this.workspace || !vscode.workspace.workspaceFolders?.length) {
      return;
    }
    try {
      const launchConfig = vscode.workspace.getConfiguration('launch');
      if (typeof launchConfig.update !== 'function') {
        return;
      }
      const current = launchConfig.get<unknown>('configurations');
      const merged = mergeCviLaunchConfigurations(current, this.workspace, getActiveShortBuildConfigLabel());
      if (JSON.stringify(current) === JSON.stringify(merged)) {
        return;
      }
      await launchConfig.update('configurations', merged, vscode.ConfigurationTarget.Workspace);
    } catch {
      // Ignore if host doesn't support updating workspace launch configuration
    }
  }

  async moveFileBefore(projectRef: CviWorkspaceProjectRef, sectionName: string, targetSectionName?: string, targetFolder?: string): Promise<void> {
    if (!projectRef.exists) {
      return;
    }
    const moved = this.parser.moveFileBefore(projectRef.absolutePath, sectionName, targetSectionName, targetFolder);
    if (moved) {
      this.refresh();
    }
  }

  async moveFileUp(projectRef: CviWorkspaceProjectRef, sectionName: string): Promise<void> {
    if (!projectRef.exists) {
      return;
    }
    const moved = this.parser.moveFileUp(projectRef.absolutePath, sectionName);
    if (moved) {
      this.refresh();
    }
  }

  async moveFileDown(projectRef: CviWorkspaceProjectRef, sectionName: string): Promise<void> {
    if (!projectRef.exists) {
      return;
    }
    const moved = this.parser.moveFileDown(projectRef.absolutePath, sectionName);
    if (moved) {
      this.refresh();
    }
  }

  async moveFolderBefore(projectRef: CviWorkspaceProjectRef, folder: string, targetFolder?: string): Promise<void> {
    if (!projectRef.exists) {
      return;
    }
    const moved = this.parser.moveFolderBefore(projectRef.absolutePath, folder, targetFolder);
    if (moved) {
      this.refresh();
    }
  }

  async moveFolderUp(projectRef: CviWorkspaceProjectRef, folder: string): Promise<void> {
    if (!projectRef.exists) {
      return;
    }
    const moved = this.parser.moveFolderUp(projectRef.absolutePath, folder);
    if (moved) {
      this.refresh();
    }
  }

  async moveFolderDown(projectRef: CviWorkspaceProjectRef, folder: string): Promise<void> {
    if (!projectRef.exists) {
      return;
    }
    const moved = this.parser.moveFolderDown(projectRef.absolutePath, folder);
    if (moved) {
      this.refresh();
    }
  }

  async setActiveProject(projectRef?: CviWorkspaceProjectRef): Promise<void> {
    const workspace = this.workspace;
    if (!workspace) {
      return;
    }

    let selected = projectRef;
    if (!selected) {
      const item = await vscode.window.showQuickPick(workspace.projects.map((project) => ({
        label: project.name,
        description: project.relativePath,
        project
      })), { title: 'Select the active CVI project' });
      selected = item?.project;
    }
    if (!selected) {
      return;
    }

    if (path.extname(workspace.path).toLowerCase() === '.cws') {
      this.parser.setWorkspaceActiveProject(workspace.path, selected.index);
    }
    workspace.activeProjectIndex = selected.index;
    this.refresh();
    void this.syncNativeLaunchConfiguration();
  }

  async addExistingProject(): Promise<void> {
    if (!this.workspace) {
      await this.openWorkspace();
      return;
    }
    const files = await vscode.window.showOpenDialog({
      title: 'Select a LabWindows/CVI project to add',
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { 'LabWindows/CVI project': ['prj'] }
    });
    if (!files?.[0]) {
      return;
    }
    this.parser.addProjectToWorkspace(this.workspace.path, files[0].fsPath);
    this.refresh();
    if (path.extname(this.workspace.path).toLowerCase() === '.cws' && this.workspace) {
      await this.registerNativeWorkspace(this.workspace.path, this.workspace);
    }
  }

  async createProjectInWorkspace(): Promise<void> {
    const workspace = this.workspace;
    if (!workspace || path.extname(workspace.path).toLowerCase() !== '.cws') {
      vscode.window.showErrorMessage('Open a .cws LabWindows/CVI workspace before creating an additional project.');
      return;
    }

    const workspaceDirectory = path.dirname(workspace.path);
    const folders = await vscode.window.showOpenDialog({
      title: 'Select the directory for the new CVI project',
      defaultUri: vscode.Uri.file(workspaceDirectory),
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false
    });
    if (!folders?.[0]) {
      return;
    }

    const projectName = await vscode.window.showInputBox({
      title: 'Create a CVI project in the current workspace',
      prompt: 'Project file name without the .prj extension',
      value: 'CVI_Project',
      validateInput: validateBaseName
    });
    if (!projectName) {
      return;
    }

    const target = await vscode.window.showQuickPick([
      { label: 'Executable', value: 'Executable', description: 'Generate an .exe target' },
      { label: 'Dynamic Link Library', value: 'Dynamic Link Library', description: 'Generate a .dll target' },
      { label: 'Static Library', value: 'Static Library', description: 'Generate a .lib target' }
    ], { title: 'Select the CVI target type' });
    if (!target) {
      return;
    }

    let installation = this.installations.getActiveInstallation();
    if (!installation && !workspace.cviDir) {
      installation = await this.installations.selectInstallation();
    }
    const formatVersion = vscode.workspace.getConfiguration('labwindowsCvi').get<number>(
      'projectFormatVersion',
      resolveCviVersionProfile({ installation }).profile.numericVersion
    );
    const projectPath = this.parser.createProject(folders[0].fsPath, projectName, target.value, installation?.root ?? workspace.cviDir, formatVersion);
    const projectIndex = this.parser.addProjectToWorkspace(workspace.path, projectPath);
    this.parser.setWorkspaceActiveProject(workspace.path, projectIndex);
    this.refresh();
    if (this.workspace) {
      await this.registerNativeWorkspace(workspace.path, this.workspace);
    }
    vscode.window.showInformationMessage(`Created ${path.basename(projectPath)} and added it to ${path.basename(workspace.path)} as the active project.`);
  }

  async removeProject(projectRef: CviWorkspaceProjectRef): Promise<void> {
    if (!this.workspace) {
      return;
    }
    const answer = await vscode.window.showWarningMessage(
      `Remove ${projectRef.name} from the current CVI workspace? The .prj file will not be deleted.`,
      { modal: true },
      'Remove'
    );
    if (answer !== 'Remove') {
      return;
    }
    this.parser.removeProjectFromWorkspace(this.workspace.path, projectRef.index);
    this.refresh();
    if (path.extname(this.workspace.path).toLowerCase() === '.cws' && this.workspace) {
      await this.registerNativeWorkspace(this.workspace.path, this.workspace);
    }
  }

  async moveProjectBefore(sourceIndex: number, targetIndex?: number): Promise<void> {
    const workspace = this.workspace;
    if (!workspace || path.extname(workspace.path).toLowerCase() !== '.cws') {
      return;
    }
    if (!this.parser.moveProjectBefore(workspace.path, sourceIndex, targetIndex)) {
      return;
    }
    this.refresh();
    await this.syncNativeLaunchConfiguration();
  }

  async moveProjectUp(projectIndex: number): Promise<void> {
    if (projectIndex <= 1) {
      return;
    }
    await this.moveProjectBefore(projectIndex, projectIndex - 1);
  }

  async moveProjectDown(projectIndex: number): Promise<void> {
    const workspace = this.workspace;
    if (!workspace || projectIndex < 1 || projectIndex >= workspace.projects.length) {
      return;
    }
    const targetIndex = projectIndex + 2 <= workspace.projects.length ? projectIndex + 2 : undefined;
    await this.moveProjectBefore(projectIndex, targetIndex);
  }

  async addFiles(projectRef?: CviWorkspaceProjectRef, folderOverride?: string): Promise<void> {
    const ref = projectRef ?? this.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing CVI project is selected.');
      return;
    }

    const files = await vscode.window.showOpenDialog({
      title: `Add files to ${ref.name}`,
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: true,
      filters: {
        'CVI project resources': ['c', 'h', 'uir', 'fp', 'lib', 'obj'],
        'All files': ['*']
      }
    });
    if (!files?.length) {
      return;
    }

    let folder = folderOverride;
    if (folder === undefined) {
      const inferredTypes = new Set(files.map((file) => inferType(file.fsPath)));
      const suggested = inferredTypes.size === 1 ? defaultFolderForType([...inferredTypes][0]) : '';
      folder = await vscode.window.showInputBox({
        title: 'CVI logical folder',
        prompt: 'Folder displayed in the CVI project tree. Nested folders can use /. Leave empty to use the default folder for each file type.',
        value: suggested
      });
      if (folder === undefined) {
        return;
      }
    }

    const count = this.parser.addFilesToProject(ref.absolutePath, files.map((file) => file.fsPath), folder !== undefined ? folder.trim() : undefined);
    this.refresh();
    vscode.window.showInformationMessage(`${count} file(s) added to ${ref.name}.`);
  }

  async createNewFile(projectRef?: CviWorkspaceProjectRef, folderOverride?: string): Promise<void> {
    const ref = projectRef ?? this.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing CVI project is selected.');
      return;
    }

    const generated = await this.templates.generateNewFiles(path.dirname(ref.absolutePath));
    if (!generated) {
      return;
    }

    const added = this.parser.addFilesToProject(ref.absolutePath, generated.files, folderOverride);
    this.refresh();

    if (generated.primaryPath && fs.existsSync(generated.primaryPath) && path.extname(generated.primaryPath).toLowerCase() !== '.uir') {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(generated.primaryPath));
      await vscode.window.showTextDocument(document, { preview: false });
    }

    const summary = `${added} project reference(s) added. ${generated.createdFiles.length} file(s) written.`;
    if (generated.uirPath) {
      const action = await vscode.window.showInformationMessage(`${summary} The blank UIR resource is ready for graphical editing.`, 'Open panel in CVI');
      if (action === 'Open panel in CVI') {
        await vscode.commands.executeCommand('labwindowsCvi.openPanelPathInCvi', generated.uirPath);
      }
    } else {
      vscode.window.showInformationMessage(summary);
    }
  }

  async addFolder(projectRef?: CviWorkspaceProjectRef, parentFolder = ''): Promise<void> {
    const ref = projectRef ?? this.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing CVI project is selected.');
      return;
    }
    const prefix = normalizeLogicalFolder(parentFolder);
    const name = await vscode.window.showInputBox({
      title: `Add a CVI logical folder to ${ref.name}`,
      prompt: prefix ? `New child folder under ${prefix}` : 'New logical folder. Nested folders can use /.',
      validateInput: validateLogicalFolder
    });
    if (!name) {
      return;
    }
    const fullName = normalizeLogicalFolder([prefix, name].filter(Boolean).join('/'));
    this.parser.addFolderToProject(ref.absolutePath, fullName);
    this.refresh();
  }

  async renameFolder(projectRef: CviWorkspaceProjectRef, folderPath: string): Promise<void> {
    const current = normalizeLogicalFolder(folderPath);
    const parent = current.includes('/') ? current.slice(0, current.lastIndexOf('/')) : '';
    const leaf = current.split('/').pop() ?? current;
    const name = await vscode.window.showInputBox({
      title: 'Rename CVI logical folder',
      prompt: parent ? `Rename ${leaf} under ${parent}` : `Rename ${leaf}`,
      value: leaf,
      validateInput: validateLogicalFolderLeaf
    });
    if (!name) {
      return;
    }
    this.parser.renameFolderInProject(projectRef.absolutePath, current, [parent, name].filter(Boolean).join('/'));
    this.refresh();
  }

  async removeFolder(projectRef: CviWorkspaceProjectRef, folderPath: string): Promise<void> {
    const answer = await vscode.window.showWarningMessage(
      `Remove the logical folder ${folderPath} from ${projectRef.name}? Files on disk will never be deleted.`,
      { modal: true },
      'Move contents to parent',
      'Remove file references'
    );
    if (!answer) {
      return;
    }
    this.parser.removeFolderFromProject(projectRef.absolutePath, folderPath, answer === 'Remove file references');
    this.refresh();
  }

  async removeFile(projectRef: CviWorkspaceProjectRef, sectionName: string, filePath: string): Promise<void> {
    const answer = await vscode.window.showWarningMessage(
      `Remove ${path.basename(filePath)} from ${projectRef.name}? The file will not be deleted from disk.`,
      { modal: true },
      'Remove'
    );
    if (answer !== 'Remove') {
      return;
    }
    this.parser.removeFileFromProject(projectRef.absolutePath, sectionName);
    this.refresh();
  }

  setFileExcluded(projectRef: CviWorkspaceProjectRef, file: CviProjectFile, excluded: boolean): void {
    this.parser.setFileExcluded(projectRef.absolutePath, file.sectionName, excluded);
    this.refresh();
  }

  toggleCompileIntoObjectFile(projectRef: CviWorkspaceProjectRef, file: CviProjectFile): void {
    this.parser.setCompileIntoObjectFile(projectRef.absolutePath, file.sectionName, !file.compileIntoObjectFile);
    this.refresh();
  }

  async replaceFile(projectRef: CviWorkspaceProjectRef, file: CviProjectFile): Promise<void> {
    const selected = await vscode.window.showOpenDialog({
      title: `Replace ${path.basename(file.absolutePath)} in ${projectRef.name}`,
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      defaultUri: vscode.Uri.file(path.dirname(file.absolutePath)),
      filters: { 'CVI project resources': ['c', 'h', 'uir', 'fp', 'lib', 'obj'], 'All files': ['*'] }
    });
    if (!selected?.[0]) {
      return;
    }
    this.parser.replaceFileInProject(projectRef.absolutePath, file.sectionName, selected[0].fsPath);
    this.refresh();
  }

  async moveFileToFolder(projectRef: CviWorkspaceProjectRef, file: CviProjectFile): Promise<void> {
    const project = this.getProject(projectRef);
    if (!project) {
      vscode.window.showErrorMessage('The selected CVI project cannot be read.');
      return;
    }

    const currentFolder = normalizeLogicalFolder(file.folder);
    const folders = collectLogicalFolders(project);
    const items: Array<vscode.QuickPickItem & { targetFolder?: string; createNew?: boolean }> = [
      { label: '$(root-folder) Project root', description: 'No logical folder', targetFolder: '' },
      ...folders.map((folder) => ({ label: folder, description: folder.toLowerCase() === currentFolder.toLowerCase() ? 'current folder' : 'CVI logical folder', targetFolder: folder })),
      { label: '$(new-folder) Create new folder...', description: 'Create a CVI logical folder and move the file into it', createNew: true }
    ];

    const picked = await vscode.window.showQuickPick(items, {
      title: 'Move File To Folder',
      placeHolder: `Move ${path.basename(file.absolutePath)} to another CVI logical folder`
    });
    if (!picked) {
      return;
    }

    let targetFolder = picked.targetFolder ?? '';
    if (picked.createNew) {
      const name = await vscode.window.showInputBox({
        title: 'Create Target Folder',
        prompt: 'New CVI logical folder. Nested folders can use /.',
        validateInput: validateLogicalFolder
      });
      if (!name) {
        return;
      }
      targetFolder = normalizeLogicalFolder(name);
    }

    await this.moveFilesToFolder(projectRef, [file.sectionName], targetFolder);
  }

  async moveFilesToFolder(projectRef: CviWorkspaceProjectRef, sectionNames: string[], targetFolder: string, options: { silent?: boolean } = {}): Promise<void> {
    if (!projectRef.exists) {
      vscode.window.showErrorMessage('The selected CVI project file does not exist.');
      return;
    }

    const normalizedTarget = normalizeLogicalFolder(targetFolder);
    const moved = this.parser.moveFilesToFolderInProject(projectRef.absolutePath, sectionNames, normalizedTarget);
    if (moved === 0) {
      if (!options.silent) {
        vscode.window.showInformationMessage('The selected file is already in this CVI logical folder.');
      }
      return;
    }

    this.refresh();
    if (!options.silent) {
      const destination = normalizedTarget || 'project root';
      vscode.window.showInformationMessage(`${moved} file reference(s) moved to ${destination}.`);
    }
  }

  async saveFile(filePath: string): Promise<void> {
    const document = vscode.workspace.textDocuments.find((candidate) => path.normalize(candidate.uri.fsPath) === path.normalize(filePath));
    if (document?.isDirty) {
      await document.save();
    }
  }

  async openPath(filePath: string): Promise<void> {
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(filePath));
  }

  async revealInExplorer(fileOrDirectoryPath: string): Promise<void> {
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(fileOrDirectoryPath));
  }

  async copyFilePath(filePath: string): Promise<void> {
    await vscode.env.clipboard.writeText(path.normalize(filePath));
  }

  async copyRelativeFilePath(projectRef: CviWorkspaceProjectRef, filePath: string): Promise<void> {
    const absolutePath = path.resolve(filePath);
    const uri = vscode.Uri.file(absolutePath);
    const vscodeFolder = vscode.workspace.getWorkspaceFolder(uri);
    if (vscodeFolder) {
      await vscode.env.clipboard.writeText(relativeOrBasename(vscodeFolder.uri.fsPath, absolutePath));
      return;
    }

    const workspaceRoot = this.workspace ? path.dirname(this.workspace.path) : undefined;
    if (workspaceRoot && isPathInside(workspaceRoot, absolutePath)) {
      await vscode.env.clipboard.writeText(relativeOrBasename(workspaceRoot, absolutePath));
      return;
    }

    await vscode.env.clipboard.writeText(relativeOrBasename(path.dirname(projectRef.absolutePath), absolutePath));
  }

  async findInDirectory(directoryPath: string): Promise<void> {
    const uri = vscode.Uri.file(directoryPath);
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    const relative = folder ? vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/') : undefined;
    const normalized = directoryPath.replace(/\\/g, '/');
    const filesToInclude = relative && relative !== '.' ? `${relative}/**` : folder ? '**' : `${normalized}/**`;
    await vscode.commands.executeCommand('workbench.action.findInFiles', { filesToInclude });
  }

  directoryForLogicalFolder(projectRef: CviWorkspaceProjectRef, folderPath: string): string {
    const project = this.getProject(projectRef);
    if (!project) {
      return path.dirname(projectRef.absolutePath);
    }
    const normalized = normalizeLogicalFolder(folderPath).toLowerCase();
    const files = project.files
      .filter((file) => {
        const candidate = normalizeLogicalFolder(file.folder).toLowerCase();
        return candidate === normalized || candidate.startsWith(`${normalized}/`);
      })
      .map((file) => path.dirname(file.absolutePath));
    return commonAncestor(files) ?? path.dirname(projectRef.absolutePath);
  }


  async selectTargetType(projectRef?: CviWorkspaceProjectRef): Promise<void> {
    const ref = projectRef ?? this.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing CVI project is selected.');
      return;
    }
    const project = this.getProject(ref);
    const selected = await vscode.window.showQuickPick([
      { label: 'Executable', value: 'Executable', description: 'Generate an .exe target' },
      { label: 'Dynamic Link Library', value: 'Dynamic Link Library', description: 'Generate a .dll target and import library' },
      { label: 'Static Library', value: 'Static Library', description: 'Generate a .lib target' }
    ], { title: `Select the CVI target type for ${ref.name}`, placeHolder: project?.targetType });
    if (!selected) {
      return;
    }
    this.parser.setTargetType(ref.absolutePath, selected.value);
    this.refresh();
    vscode.window.showInformationMessage(`${ref.name} target type: ${selected.label}.`);
  }

  async generatePrototypes(projectRef: CviWorkspaceProjectRef, file: CviProjectFile): Promise<void> {
    if (path.extname(file.absolutePath).toLowerCase() !== '.c') {
      vscode.window.showErrorMessage('Generate Prototypes is available only for C source files.');
      return;
    }
    if (!fs.existsSync(file.absolutePath)) {
      vscode.window.showErrorMessage(`Source file not found: ${file.absolutePath}`);
      return;
    }
    const headerPath = path.join(path.dirname(file.absolutePath), `${path.basename(file.absolutePath, '.c')}.h`);
    if (fs.existsSync(headerPath)) {
      const answer = await vscode.window.showWarningMessage(`${path.basename(headerPath)} already exists. Replace it with generated prototypes?`, { modal: true }, 'Replace');
      if (answer !== 'Replace') {
        return;
      }
    }
    const source = readCviTextFile(file.absolutePath);
    const header = generatePrototypeHeader(source, path.basename(headerPath));
    writeCviTextFile(headerPath, header);
    this.parser.addFilesToProject(projectRef.absolutePath, [headerPath]);
    this.refresh();
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(headerPath));
    await vscode.window.showTextDocument(document, { preview: false });
    vscode.window.showInformationMessage(`Generated ${path.basename(headerPath)}. Review the prototypes before using the header as a public API.`);
  }

  private findFilesAtLimitedDepth(directory: string, extension: string, depth: number): string[] {
    if (depth < 0 || !fs.existsSync(directory)) {
      return [];
    }
    const result: string[] = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') {
        continue;
      }
      const candidate = path.join(directory, entry.name);
      if (entry.isFile() && path.extname(entry.name).toLowerCase() === extension) {
        result.push(candidate);
      } else if (entry.isDirectory()) {
        result.push(...this.findFilesAtLimitedDepth(candidate, extension, depth - 1));
      }
    }
    return result;
  }
}

function validateBaseName(value: string): string | undefined {
  if (!value.trim()) {
    return 'A name is required.';
  }
  if (/[<>:"/\\|?*]/.test(value)) {
    return 'The name contains a character that is not permitted in a Windows file name.';
  }
  return undefined;
}

function collectLogicalFolders(project: CviProject): string[] {
  const seen = new Set<string>();
  const addFolder = (value: string): void => {
    const normalized = normalizeLogicalFolder(value);
    if (normalized) {
      seen.add(normalized);
      let current = normalized;
      while (current.includes('/')) {
        current = current.slice(0, current.lastIndexOf('/'));
        if (current) {
          seen.add(current);
        }
      }
    }
  };

  for (const folder of project.folders) {
    addFolder(folder);
  }
  for (const file of project.files) {
    addFolder(file.folder);
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

function validateLogicalFolder(value: string): string | undefined {
  if (!value.trim()) {
    return 'A folder name is required.';
  }
  if (/[<>:"\\|?*]/.test(value)) {
    return 'The logical folder contains an unsupported character.';
  }
  return undefined;
}

function validateLogicalFolderLeaf(value: string): string | undefined {
  const error = validateLogicalFolder(value);
  if (error) {
    return error;
  }
  if (value.includes('/')) {
    return 'Enter only the folder name, without a slash.';
  }
  return undefined;
}

function normalizeLogicalFolder(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/').trim();
}

function inferType(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case '.c': return 'CSource';
    case '.h': return 'Include';
    case '.uir': return 'User Interface Resource';
    case '.fp': return 'Function Panel';
    case '.lib': return 'Library';
    default: return 'Other';
  }
}

function commonAncestor(paths: string[]): string | undefined {
  if (paths.length === 0) {
    return undefined;
  }
  const split = paths.map((candidate) => path.resolve(candidate).split(path.sep));
  const first = split[0];
  let length = first.length;
  for (const candidate of split.slice(1)) {
    length = Math.min(length, candidate.length);
    for (let index = 0; index < length; index += 1) {
      if (candidate[index].toLowerCase() !== first[index].toLowerCase()) {
        length = index;
        break;
      }
    }
  }
  return length > 0 ? first.slice(0, length).join(path.sep) || path.parse(paths[0]).root : undefined;
}


function isPathInside(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function relativeOrBasename(rootPath: string, filePath: string): string {
  return path.relative(path.resolve(rootPath), path.resolve(filePath)) || path.basename(filePath);
}

export function generatePrototypeHeader(source: string, headerName: string): string {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  const pattern = /(^|\n)\s*((?:(?!\bstatic\b)[A-Za-z_][A-Za-z0-9_\s\*]*?))\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^;{}]*)\)\s*\{/g;
  const blocked = new Set(['if', 'for', 'while', 'switch', 'catch']);
  const prototypes: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(stripped)) !== null) {
    const returnType = match[2].replace(/\s+/g, ' ').trim();
    const name = match[3];
    const parameters = match[4].replace(/\s+/g, ' ').trim();
    if (!returnType || blocked.has(name) || /\bstatic\b/.test(returnType)) {
      continue;
    }
    const prototype = `${returnType} ${name} (${parameters || 'void'});`;
    if (!prototypes.includes(prototype)) {
      prototypes.push(prototype);
    }
  }
  const guard = headerName.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
  const body = prototypes.length ? prototypes.join('\n') : '/* No non-static function definitions were detected automatically. */';
  return `#ifndef ${guard}\n#define ${guard}\n\n#ifdef __cplusplus\nextern "C" {\n#endif\n\n${body}\n\n#ifdef __cplusplus\n}\n#endif\n\n#endif /* ${guard} */\n`;
}