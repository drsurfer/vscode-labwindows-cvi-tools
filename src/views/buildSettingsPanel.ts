import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CviNativeTargetSettings, CviParser } from '../model/cviParser';
import { configSuffix } from '../model/cviIniUtils';
import { formatNumericVersionDots } from '../model/cviTargetSettings';
import { resolveCviVersionProfile } from '../model/cviVersionProfile';
import { CviBuildMode, CviWorkspaceProjectRef } from '../model/types';
import { CviInstallationService } from '../services/cviInstallationService';
import { CviProjectBuildSettings, CviProjectSettingsService } from '../services/cviProjectSettingsService';
import { CviWorkspaceService } from '../services/cviWorkspaceService';
import { normalizeRuntimePath } from '../utils/pathUtils';
import { getWindowsRegionalFormatConfig } from '../utils/win32Utils';

type BuildSettingsScope = CviBuildMode | 'all' | string;

const ALL_BUILD_MODES: CviBuildMode[] = ['debug', 'release', 'debug64', 'release64'];

const RUNTIME_SUPPORT_OPTIONS: SelectOption[] = [
  ['Full Runtime Support', 'Full run-time engine'],
  ['Instrument Driver Support Only', 'Instrument driver only']
];

const EXE_RUNTIME_BINDING_OPTIONS: SelectOption[] = [
  ['Shared', 'Shared'],
  ['Side-by-side For Application', 'Side-by-side for entire application'],
  ['Side-by-side', 'Side-by-side for executable only']
];

const DLL_RUNTIME_BINDING_OPTIONS: SelectOption[] = [
  ['Shared', 'Shared'],
  ['Side-by-side', 'Side-by-side']
];

const SOURCE_DOCUMENTATION_OPTIONS: SelectOption[] = [
  ['None', 'None'],
  ['XML', 'XML'],
  ['HTML', 'HTML'],
  ['XML & HTML', 'XML & HTML']
];

/**
 * Metadata describing a single thematic page in the CVI Target Settings sidebar.
 */
interface SettingsPageMeta {
  id: string;
  label: string;
  description: string;
  group: 'config' | 'global';
}

/**
 * Snapshot of the most recently loaded or persisted settings payload for diff-based fast saves.
 */
interface SavedSettingsSnapshot {
  key: string;
  targetType: string;
  outputPath: string;
  nativeJson: string;
  actionsJson: string;
  dependenciesJson: string;
  runJson: string;
  buildLogDetail: string;
}

/**
 * Rich webview editor for native LabWindows/CVI `.prj` target settings, `.cws` run/dependency
 * configurations, and workspace build diagnostics preferences.
 */
export class BuildSettingsPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private projectRef?: CviWorkspaceProjectRef;
  private selectedScope: BuildSettingsScope = 'debug';
  private activePageId = 'application';
  private isSaving = false;
  private lastSavedSnapshot?: SavedSettingsSnapshot;
  private lastLoadedTarget?: CviNativeTargetSettings;
  private lastLoadedSettings?: CviProjectBuildSettings;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly workspaces: CviWorkspaceService,
    private readonly parser: CviParser,
    private readonly settings: CviProjectSettingsService,
    private readonly installations?: CviInstallationService
  ) {
    if (typeof this.workspaces.onDidChange === 'function') {
      this.disposables.push(this.workspaces.onDidChange(() => this.handleWorkspaceOrConfigChanged()));
    }
    if (typeof vscode.workspace?.onDidChangeConfiguration === 'function') {
      this.disposables.push(
        vscode.workspace.onDidChangeConfiguration((event) => {
          if (
            event.affectsConfiguration('labwindowsCvi.buildMode') ||
            event.affectsConfiguration('labwindowsCvi.customBuildConfiguration') ||
            event.affectsConfiguration('labwindowsCvi.buildLogDetail')
          ) {
            this.handleWorkspaceOrConfigChanged();
          }
        })
      );
    }
  }

  /**
   * Opens or reveals the Target Settings webview for the specified (or active) project.
   */
  show(projectRef?: CviWorkspaceProjectRef, initialPage?: string): void {
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing CVI project is selected.');
      return;
    }
    const isProjectChanged = !this.projectRef || this.projectRef.absolutePath !== ref.absolutePath;
    this.projectRef = ref;
    if (initialPage) {
      this.activePageId = initialPage;
    }
    if (!this.panel) {
      const customConfig = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('customBuildConfiguration', '').trim();
      this.selectedScope = customConfig ? `custom:${customConfig}` : this.buildMode;
      const viewCol = vscode.ViewColumn?.Active ?? 1;
      this.panel = vscode.window.createWebviewPanel('labwindowsCvi.targetSettings', 'CVI Project Target Settings', viewCol, { enableScripts: true, retainContextWhenHidden: true });
      this.panel.onDidDispose(() => {
        this.panel = undefined;
        this.projectRef = undefined;
        this.lastSavedSnapshot = undefined;
        this.lastLoadedTarget = undefined;
        this.lastLoadedSettings = undefined;
      });
      this.panel.webview.onDidReceiveMessage((message) => void this.handleMessage(message));
      this.panel.title = `CVI Target Settings — ${ref.name}`;
      this.panel.webview.html = this.render(ref, this.activePageId);
    } else {
      this.panel.title = `CVI Target Settings — ${ref.name}`;
      if (isProjectChanged) {
        this.panel.webview.html = this.render(ref, this.activePageId);
      } else if (initialPage) {
        void this.panel.webview.postMessage({ type: 'activatePage', page: initialPage });
      }
    }
    this.panel.reveal(vscode.ViewColumn?.Active ?? 1);
  }

  /**
   * Re-renders the currently open webview HTML if a project is loaded.
   */
  update(): void {
    if (this.panel && this.projectRef?.exists) {
      this.panel.webview.html = this.render(this.projectRef, this.activePageId);
    }
  }

  /**
   * Synchronizes the configuration dropdown when configurations are added, renamed, or deleted
   * externally while Target Settings is already open.
   */
  private handleWorkspaceOrConfigChanged(): void {
    if (this.isSaving || !this.panel || !this.projectRef) {
      return;
    }
    const updatedRef = this.workspaces.currentWorkspace?.projects.find(
      (p) => p.absolutePath.toLowerCase() === this.projectRef!.absolutePath.toLowerCase()
    ) ?? this.projectRef;
    if (!updatedRef.exists) {
      return;
    }
    this.projectRef = updatedRef;

    let customConfigs: import('../model/cviParser').CviCustomBuildConfig[] = [];
    try {
      customConfigs = this.parser.getCustomConfigurations(updatedRef.absolutePath);
    } catch {
      customConfigs = [];
    }

    if (typeof this.selectedScope === 'string' && this.selectedScope.startsWith('custom:')) {
      const selectedCustomName = this.selectedScope.slice(7).toLowerCase();
      const stillExists = customConfigs.some((c) => c.name.toLowerCase() === selectedCustomName);
      if (!stillExists) {
        this.selectedScope = this.buildMode;
        this.update();
        return;
      }
    }

    const detail = normalizeBuildLogDetail(vscode.workspace.getConfiguration('labwindowsCvi').get<string>('buildLogDetail', 'normal'));
    const effectiveScope = this.selectedScope === 'all' ? this.representativeMode('all') : this.selectedScope;
    let numericFileVersion: string | undefined;
    let numericProductVersion: string | undefined;
    try {
      const latestTarget = this.parser.getNativeTargetSettings(updatedRef.absolutePath, effectiveScope);
      const nextFileVer = formatNumericVersionDots(latestTarget.versionInfo.numericFileVersion);
      const nextProdVer = formatNumericVersionDots(latestTarget.versionInfo.numericProductVersion);
      const prevFileVer = this.lastLoadedTarget ? formatNumericVersionDots(this.lastLoadedTarget.versionInfo.numericFileVersion) : undefined;
      const prevProdVer = this.lastLoadedTarget ? formatNumericVersionDots(this.lastLoadedTarget.versionInfo.numericProductVersion) : undefined;
      if (prevFileVer !== nextFileVer || prevProdVer !== nextProdVer) {
        numericFileVersion = nextFileVer;
        numericProductVersion = nextProdVer;
        this.lastLoadedTarget = latestTarget;
        if (this.lastSavedSnapshot) {
          this.lastSavedSnapshot = {
            ...this.lastSavedSnapshot,
            nativeJson: JSON.stringify(latestTarget)
          };
        }
      }
    } catch {
      // ignore read errors while syncing external changes
    }
    void this.panel.webview.postMessage({
      type: 'updateConfigurations',
      options: scopeChoices(customConfigs),
      selectedScope: this.selectedScope,
      scopeLabel: scopeLabel(this.selectedScope),
      buildLogDetail: detail,
      numericFileVersion,
      numericProductVersion
    });
  }

  /**
   * Resolves active LabWindows/CVI version (`%cvi_ver`, `%cvi_year`) and `%company` metadata.
   */
  private getMacroEnvironment(ref?: CviWorkspaceProjectRef): { cviVer: string; cviYear: string; companyName: string } {
    const project = ref && typeof this.workspaces.getProject === 'function' ? this.workspaces.getProject(ref) : undefined;
    const projectCviDir = project?.cviDir;
    const workspaceCviDir = this.workspaces.currentWorkspace?.cviDir;
    const formatVersion = project?.formatVersion;
    const installation = this.installations?.getActiveInstallation(projectCviDir ?? workspaceCviDir);
    const verProfile = resolveCviVersionProfile({
      installation,
      formatVersion,
      cviDir: projectCviDir ?? workspaceCviDir
    }).profile;
    const cviNum = verProfile.numericVersion || 2000;
    const cviYear = String(2000 + Math.floor(cviNum / 100));
    const fallbackCviVer = cviNum === 2000
      ? '20.0.0.0'
      : `${Math.floor(cviNum / 100)}.${Math.floor((cviNum % 100) / 10)}.${cviNum % 10}.0`;
    const cviVer = installation?.cviFileVersion || fallbackCviVer;
    const companyName = this.installations?.getCompanyName(installation) ?? installation?.companyName ?? '';
    return { cviVer, cviYear, companyName };
  }

  /**
   * Disposes the webview panel and all workspace/configuration listeners.
   */
  dispose(): void {
    this.panel?.dispose();
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }

  /**
   * Processes messages sent from the Target Settings webview (scope changes, browse dialogs,
   * commands, and incremental/immediate saves).
   */
  private async handleMessage(message: any): Promise<void> {
    if (!this.projectRef) {
      return;
    }
    if (message?.type === 'changeScope') {
      this.selectedScope = parseScope(message.scope, this.buildMode);
      if (typeof message.page === 'string') {
        this.activePageId = message.page;
      }
      this.update();
      return;
    }
    if (message?.type === 'pageChanged' && typeof message.page === 'string') {
      this.activePageId = message.page;
      return;
    }
    if (message?.type === 'browse') {
      await this.browseForField(String(message.field ?? ''));
      return;
    }
    if (message?.type === 'browseForcedModules') {
      await this.browseForForcedModules();
      return;
    }
    if (message?.type === 'promptForcedModuleName') {
      await this.promptForForcedModuleName();
      return;
    }
    if (message?.type === 'previewIcon') {
      const iconPath = String(message.value ?? '');
      const dataUri = resolveIconDataUri(iconPath, path.dirname(this.projectRef.absolutePath));
      void this.panel?.webview.postMessage({ type: 'iconPreview', dataUri });
      return;
    }
    if (message?.type === 'command') {
      const command = String(message.command ?? '');
      if (command) {
        await vscode.commands.executeCommand(command);
      }
      return;
    }
    if (message?.type === 'save') {
      this.isSaving = true;
      try {
        const scope = message.scope ? String(message.scope) : this.selectedScope;
        this.selectedScope = scope;
        const settings = message.settings as CviProjectBuildSettings;
        const targetSettings = message.nativeTarget as CviNativeTargetSettings;
        if (typeof message.targetType === 'string') {
          targetSettings.targetType = message.targetType;
        }

        const key = `${this.projectRef.absolutePath.toLowerCase()}::${scope}`;
        const prev = this.lastSavedSnapshot?.key === key ? this.lastSavedSnapshot : undefined;
        const nativeJson = JSON.stringify(targetSettings);
        const actionsJson = JSON.stringify({
          preBuildActions: settings.preBuildActions,
          customBuildActions: settings.customBuildActions,
          postBuildActions: settings.postBuildActions
        });
        const dependenciesJson = JSON.stringify(settings.dependencies);
        const runJson = JSON.stringify(settings.run);
        const detail = normalizeBuildLogDetail(typeof message.buildLogDetail === 'string' ? message.buildLogDetail : undefined);

        const isAllScope = scope === 'all';
        const nativeDirty = !prev || isAllScope || nativeJson !== prev.nativeJson;
        const actionsDirty = !prev || isAllScope || actionsJson !== prev.actionsJson;
        const dependenciesDirty = !prev || dependenciesJson !== prev.dependenciesJson;
        const runDirty = !prev || isAllScope || runJson !== prev.runJson;
        const targetTypeChanged = !prev || targetSettings.targetType !== prev.targetType;
        const outputPathChanged = !prev || targetSettings.outputPath !== prev.outputPath;

        if (nativeDirty) {
          this.applyNativeTargetSettings(
            this.projectRef,
            scope,
            targetSettings,
            prev?.targetType,
            prev ? this.lastLoadedTarget : undefined
          );
        }
        if (actionsDirty || dependenciesDirty || runDirty) {
          this.applyProjectSettings(
            this.projectRef,
            scope,
            settings,
            {
              updateActions: actionsDirty,
              updateDependencies: dependenciesDirty,
              updateRun: runDirty
            },
            prev ? this.lastLoadedSettings : undefined
          );
        }
        if (typeof message.buildLogDetail === 'string') {
          const currentDetail = normalizeBuildLogDetail(vscode.workspace.getConfiguration('labwindowsCvi').get<string>('buildLogDetail', 'normal'));
          if (detail !== currentDetail) {
            await vscode.workspace.getConfiguration('labwindowsCvi').update('buildLogDetail', detail, vscode.ConfigurationTarget.Workspace);
          }
        }

        this.lastSavedSnapshot = {
          key,
          targetType: targetSettings.targetType ?? '',
          outputPath: targetSettings.outputPath ?? '',
          nativeJson,
          actionsJson,
          dependenciesJson,
          runJson,
          buildLogDetail: detail
        };
        this.lastLoadedTarget = JSON.parse(nativeJson) as CviNativeTargetSettings;
        this.lastLoadedSettings = JSON.parse(JSON.stringify(settings)) as CviProjectBuildSettings;

        if (targetTypeChanged || outputPathChanged || dependenciesDirty) {
          this.workspaces.refresh();
        }
        const divergentFields = isAllScope ? this.collectDivergentFields(this.projectRef) : undefined;
        void this.panel?.webview.postMessage({ type: 'saved', divergentFields });
      } catch (error) {
        void this.panel?.webview.postMessage({ type: 'saveError', message: error instanceof Error ? error.message : String(error) });
        vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
      } finally {
        this.isSaving = false;
      }
    }
  }

  /**
   * Persists `.prj` native target settings for the selected configuration. When `scope === 'all'`,
   * computes a field-level diff against `baselineTarget` so only modified properties propagate across
   * configurations, preserving per-config values such as distinct `Comments` or output paths.
   */
  private applyNativeTargetSettings(
    ref: CviWorkspaceProjectRef,
    scope: BuildSettingsScope,
    target: Partial<CviNativeTargetSettings>,
    knownTargetType?: string,
    baselineTarget?: CviNativeTargetSettings
  ): void {
    const representative = this.representativeMode(scope);
    const currentTargetType = knownTargetType ?? this.parser.getNativeTargetSettings(ref.absolutePath, representative).targetType;
    if (target.targetType && currentTargetType !== target.targetType) {
      this.parser.setTargetType(ref.absolutePath, target.targetType);
    }

    if (scope === 'all') {
      const diffTarget: Partial<CviNativeTargetSettings> = {};
      if (baselineTarget) {
        const recordTarget = target as Record<string, unknown>;
        const recordBase = baselineTarget as unknown as Record<string, unknown>;
        for (const [k, v] of Object.entries(recordTarget)) {
          if (k === 'targetType' || k === 'versionInfo' || k === 'signing') {
            continue;
          }
          if (JSON.stringify(v) !== JSON.stringify(recordBase[k])) {
            (diffTarget as Record<string, unknown>)[k] = v;
          }
        }
        if (target.versionInfo) {
          const vDiff: Record<string, string> = {};
          const normalizeVersionField = (k: string, val: string): string =>
            k === 'numericFileVersion' || k === 'numericProductVersion' ? formatNumericVersionDots(val) : val;
          for (const [k, v] of Object.entries(target.versionInfo)) {
            const baseVal = (baselineTarget.versionInfo as unknown as Record<string, string>)[k];
            if (normalizeVersionField(k, v) !== normalizeVersionField(k, baseVal)) {
              vDiff[k] = v;
            }
          }
          if (Object.keys(vDiff).length > 0) {
            diffTarget.versionInfo = vDiff as any;
          }
        }
        if (target.signing) {
          const sDiff: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(target.signing)) {
            if (v !== (baselineTarget.signing as unknown as Record<string, unknown>)[k]) {
              sDiff[k] = v;
            }
          }
          if (Object.keys(sDiff).length > 0) {
            diffTarget.signing = sDiff as any;
          }
        }
      } else {
        Object.assign(diffTarget, target);
      }

      if (Object.keys(diffTarget).length === 0) {
        return;
      }

      const mergeAllDiff = (base: CviNativeTargetSettings): CviNativeTargetSettings => ({
        ...base,
        ...diffTarget,
        outputPath: diffTarget.outputPath ?? base.outputPath,
        versionInfo: { ...base.versionInfo, ...(diffTarget.versionInfo ?? {}) },
        signing: { ...base.signing, ...(diffTarget.signing ?? {}) }
      });

      const macroOverrides = this.getMacroEnvironment(ref);
      for (const mode of ALL_BUILD_MODES) {
        try {
          const existingTarget = this.parser.getNativeTargetSettings(ref.absolutePath, mode);
          this.parser.setNativeTargetSettings(ref.absolutePath, mode, mergeAllDiff(existingTarget), macroOverrides);
        } catch {
          // Skip standard mode if not present in this .prj file
        }
      }
      try {
        const customs = this.parser.getCustomConfigurations(ref.absolutePath);
        for (const c of customs) {
          const existingTarget = this.parser.getNativeTargetSettings(ref.absolutePath, c.name);
          this.parser.setNativeTargetSettings(ref.absolutePath, c.name, mergeAllDiff(existingTarget), macroOverrides);
        }
      } catch { /* ignore */ }
    } else {
      const macroOverrides = this.getMacroEnvironment(ref);
      const mode = scope.startsWith('custom:') ? scope.slice(7) : scope;
      const baseTarget = this.parser.getNativeTargetSettings(ref.absolutePath, mode);
      const merged: CviNativeTargetSettings = {
        ...baseTarget,
        ...target,
        outputPath: target.outputPath ?? baseTarget.outputPath,
        versionInfo: { ...baseTarget.versionInfo, ...(target.versionInfo ?? {}) },
        signing: { ...baseTarget.signing, ...(target.signing ?? {}) }
      };
      this.parser.setNativeTargetSettings(ref.absolutePath, mode, merged, macroOverrides);
    }
  }

  /**
   * Persists build actions, dependencies, and run/debug options for the exact selected standard or
   * custom configuration scope. When `scope === 'all'`, propagates only changed fields across all
   * standard and custom configurations.
   */
  private applyProjectSettings(
    ref: CviWorkspaceProjectRef,
    scope: BuildSettingsScope,
    settings: CviProjectBuildSettings,
    dirtyFlags?: { updateActions: boolean; updateDependencies: boolean; updateRun: boolean },
    baselineSettings?: CviProjectBuildSettings
  ): void {
    const updateActions = dirtyFlags?.updateActions !== false;
    const updateDependencies = dirtyFlags?.updateDependencies !== false;
    const updateRun = dirtyFlags?.updateRun !== false;
    if (scope === 'all') {
      const targetScopes: string[] = [...ALL_BUILD_MODES];
      try {
        for (const c of this.parser.getCustomConfigurations(ref.absolutePath)) {
          targetScopes.push(`custom:${c.name}`);
        }
      } catch { /* ignore */ }

      const preChanged = !baselineSettings || JSON.stringify(settings.preBuildActions) !== JSON.stringify(baselineSettings.preBuildActions);
      const customChanged = !baselineSettings || JSON.stringify(settings.customBuildActions) !== JSON.stringify(baselineSettings.customBuildActions);
      const postChanged = !baselineSettings || JSON.stringify(settings.postBuildActions) !== JSON.stringify(baselineSettings.postBuildActions);
      const runDiff: Partial<CviProjectBuildSettings['run']> = {};
      if (baselineSettings) {
        for (const k of ['arguments', 'workingDirectory', 'environmentOptions', 'externalProcessPath'] as const) {
          if (settings.run[k] !== baselineSettings.run[k]) {
            runDiff[k] = settings.run[k];
          }
        }
      } else {
        Object.assign(runDiff, settings.run);
      }
      const hasRunDiff = Object.keys(runDiff).length > 0;

      for (let i = 0; i < targetScopes.length; i++) {
        const modeScope = targetScopes[i];
        const depsThisIteration = updateDependencies && i === 0;
        const needActionsHere = updateActions && (preChanged || customChanged || postChanged);
        const needRunHere = updateRun && hasRunDiff;
        if (!depsThisIteration && !needActionsHere && !needRunHere) {
          continue;
        }
        const existing = this.settings.getSettings(ref, modeScope);
        const mergedSettings: CviProjectBuildSettings = {
          ...existing,
          dependencies: settings.dependencies,
          preBuildActions: preChanged ? settings.preBuildActions : existing.preBuildActions,
          customBuildActions: customChanged ? settings.customBuildActions : existing.customBuildActions,
          postBuildActions: postChanged ? settings.postBuildActions : existing.postBuildActions,
          run: hasRunDiff ? { ...existing.run, ...runDiff } : existing.run
        };
        this.settings.setSettings(ref, mergedSettings, modeScope, {
          updateActions: needActionsHere,
          updateDependencies: depsThisIteration,
          updateRun: needRunHere
        });
      }
    } else {
      this.settings.setSettings(ref, settings, scope, {
        updateActions,
        updateDependencies,
        updateRun
      });
    }
  }

  private async browseForField(field: string): Promise<void> {
    const ref = this.projectRef;
    if (!ref) {
      return;
    }
    const effectiveScope = this.selectedScope === 'all' ? this.representativeMode(this.selectedScope) : this.selectedScope;
    const target = this.parser.getNativeTargetSettings(ref.absolutePath, effectiveScope);
    const projectSettings = this.settings.getSettings(ref, effectiveScope);
    const projectDirectory = path.dirname(ref.absolutePath);
    const currentValues: Record<string, string> = {
      outputPath: target.outputPath,
      iconFile: target.iconFile,
      manifestPath: target.manifestPath,
      workingDirectory: projectSettings.run.workingDirectory,
      externalProcessPath: projectSettings.run.externalProcessPath
    };
    if (!(field in currentValues)) {
      return;
    }
    const currentValue = currentValues[field];
    const defaultUri = defaultDialogUri(currentValue, projectDirectory);
    let selected: vscode.Uri | undefined;

    if (field === 'workingDirectory') {
      selected = (await vscode.window.showOpenDialog({
        title: browseTitle(field),
        defaultUri,
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: 'Select folder'
      }))?.[0];
    } else if (field === 'outputPath') {
      selected = await vscode.window.showSaveDialog({
        title: browseTitle(field),
        defaultUri,
        saveLabel: 'Select output file',
        filters: outputFilters(target.targetType)
      });
    } else {
      selected = (await vscode.window.showOpenDialog({
        title: browseTitle(field),
        defaultUri,
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        openLabel: 'Select file',
        filters: openFilters(field)
      }))?.[0];
    }

    if (selected) {
      await this.panel?.webview.postMessage({ type: 'setField', field, value: selected.fsPath });
    }
  }

  private async browseForForcedModules(): Promise<void> {
    const ref = this.projectRef;
    if (!ref) {
      return;
    }
    const projectDirectory = path.dirname(ref.absolutePath);
    const selected = await vscode.window.showOpenDialog({
      title: 'Add files to executable or DLL',
      defaultUri: vscode.Uri.file(projectDirectory),
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: true,
      openLabel: 'Add selected modules',
      filters: { 'Libraries and object files': ['lib', 'obj'], 'All files': ['*'] }
    });
    if (!selected?.length) {
      return;
    }
    const values = selected.map((uri) => portableModulePath(uri.fsPath, projectDirectory));
    await this.panel?.webview.postMessage({ type: 'appendForcedModules', values });
  }

  private async promptForForcedModuleName(): Promise<void> {
    const value = await vscode.window.showInputBox({
      title: 'Add LoadExternalModule entry',
      prompt: 'Enter a CVI library or object module name, for example toolbox.obj or advanlys.lib.',
      placeHolder: 'module.lib or module.obj',
      ignoreFocusOut: true,
      validateInput: (input) => input.trim() ? undefined : 'Enter a module name.'
    });
    if (!value?.trim()) {
      return;
    }
    await this.panel?.webview.postMessage({ type: 'appendForcedModules', values: [value.trim()] });
  }

  private get buildMode(): CviBuildMode {
    return vscode.workspace.getConfiguration('labwindowsCvi').get<CviBuildMode>('buildMode', 'debug');
  }

  private representativeMode(scope: BuildSettingsScope): CviBuildMode {
    if (scope === 'all') {
      return this.buildMode;
    }
    if (scope === 'debug' || scope === 'release' || scope === 'debug64' || scope === 'release64') {
      return scope;
    }
    if (typeof scope === 'string' && scope.startsWith('custom:')) {
      const name = scope.slice(7);
      try {
        if (this.projectRef) {
          const customs = this.parser.getCustomConfigurations(this.projectRef.absolutePath);
          const found = customs.find((c) => c.name.toLowerCase() === name.toLowerCase());
          if (found) {
            return found.is64Bit ? (found.isRelease ? 'release64' : 'debug64') : (found.isRelease ? 'release' : 'debug');
          }
        }
      } catch { /* ignore */ }
    }
    return this.buildMode;
  }

  /**
   * Collects all per-configuration fields whose values differ across the project's standard and
   * custom configurations when editing in `All Configurations` mode.
   */
  private collectDivergentFields(ref: CviWorkspaceProjectRef): Record<string, string> {
    const entries: Array<{ label: string; target: CviNativeTargetSettings; settings: CviProjectBuildSettings }> = [];
    for (const stdMode of ALL_BUILD_MODES) {
      try {
        entries.push({
          label: configSuffix(stdMode),
          target: this.parser.getNativeTargetSettings(ref.absolutePath, stdMode),
          settings: this.settings.getSettings(ref, stdMode)
        });
      } catch {
        // Ignore standard mode if absent in .prj
      }
    }
    try {
      for (const c of this.parser.getCustomConfigurations(ref.absolutePath)) {
        entries.push({
          label: c.name,
          target: this.parser.getNativeTargetSettings(ref.absolutePath, c.name),
          settings: this.settings.getSettings(ref, `custom:${c.name}`)
        });
      }
    } catch {
      // Ignore custom configuration read errors
    }
    return computeTargetSettingsDivergence(entries);
  }

  /**
   * Builds the full HTML document for the modern sidebar-driven Target Settings webview and records
   * the baseline settings snapshot so subsequent auto-saves skip untouched `.prj`/`.cws` sections.
   */
  private render(ref: CviWorkspaceProjectRef, initialPage?: string): string {
    const representativeMode = this.representativeMode(this.selectedScope);
    const customConfigs = this.parser.getCustomConfigurations(ref.absolutePath);
    const mode = this.selectedScope;
    const effectiveScope = mode === 'all' ? representativeMode : mode;
    const settings = this.settings.getSettings(ref, effectiveScope);
    const target = this.parser.getNativeTargetSettings(ref.absolutePath, effectiveScope);
    const divergentFields = mode === 'all' ? this.collectDivergentFields(ref) : {};
    const previewConfigName = mode === 'all'
      ? configSuffix(representativeMode)
      : (typeof mode === 'string' && mode.startsWith('custom:') ? mode.slice(7) : configSuffix(String(mode)));
    const winRegional = getWindowsRegionalFormatConfig();
    const isExecutable = target.targetType === 'Executable';
    const projectDirectory = path.dirname(ref.absolutePath);
    const iconPreviewDataUri = resolveIconDataUri(target.iconFile, projectDirectory);
    const displayNumFileVer = formatNumericVersionDots(target.versionInfo.numericFileVersion);
    const displayNumProdVer = formatNumericVersionDots(target.versionInfo.numericProductVersion);
    const macroEnv = this.getMacroEnvironment(ref);
    const workspace = this.workspaces.currentWorkspace;
    const dependencies = workspace?.projects.filter((candidate: CviWorkspaceProjectRef) => candidate.index !== ref.index).map((candidate: CviWorkspaceProjectRef) => {
      const key = this.settings.dependencyKey(candidate);
      return `<label class="dependency"><input type="checkbox" data-dependency="${escapeHtml(key)}" ${settings.dependencies.includes(key) ? 'checked' : ''}> <span>${escapeHtml(candidate.name)}</span><small>${escapeHtml(candidate.relativePath)}</small></label>`;
    }).join('') || '<div class="muted">No other project is available in the current CVI workspace.</div>';
    const runtimeBindingOptions = target.targetType === 'Dynamic Link Library' ? DLL_RUNTIME_BINDING_OPTIONS : EXE_RUNTIME_BINDING_OPTIONS;
    const buildLogDetail = normalizeBuildLogDetail(vscode.workspace.getConfiguration('labwindowsCvi').get<string>('buildLogDetail', 'normal'));
    this.lastLoadedTarget = JSON.parse(JSON.stringify(target)) as CviNativeTargetSettings;
    this.lastLoadedSettings = JSON.parse(JSON.stringify(settings)) as CviProjectBuildSettings;
    this.lastSavedSnapshot = {
      key: `${ref.absolutePath.toLowerCase()}::${mode}`,
      targetType: target.targetType ?? '',
      outputPath: target.outputPath ?? '',
      nativeJson: JSON.stringify(target),
      actionsJson: JSON.stringify({
        preBuildActions: settings.preBuildActions,
        customBuildActions: settings.customBuildActions,
        postBuildActions: settings.postBuildActions
      }),
      dependenciesJson: JSON.stringify(settings.dependencies),
      runJson: JSON.stringify(settings.run),
      buildLogDetail
    };

    const logDetailOptions: SelectOption[] = [
      ['compact', 'Compact: phases, summary, warnings and errors'],
      ['normal', 'Normal: phases, durations and structured diagnostics'],
      ['verbose', 'Verbose: normal report plus commands and successful tool output']
    ];
    const settingsPages = pagesForTargetType(target.targetType);
    const fallbackFirstPage = settingsPages[0]?.id ?? 'application';
    const defaultPageId = initialPage && settingsPages.some((p) => p.id === initialPage) ? initialPage : fallbackFirstPage;
    const defaultPageMeta = settingsPages.find((p) => p.id === defaultPageId) ?? settingsPages[0];
    const renderNavButton = (page: SettingsPageMeta): string => {
      return `<button type="button" class="page-tab ${page.id === defaultPageId ? 'active' : ''}" data-settings-page-target="${escapeHtml(page.id)}" title="${escapeHtml(page.description)}"><span>${escapeHtml(page.label)}</span></button>`;
    };
    const configNavHtml = settingsPages.filter((p) => p.group === 'config').map(renderNavButton).join('');
    const globalNavHtml = settingsPages.filter((p) => p.group === 'global').map(renderNavButton).join('');
    const pageNavigation = `<div class="nav-group">${configNavHtml}</div><div class="nav-group nav-group-global">${globalNavHtml}</div>`;
    const settingsPageMetadata = safeScriptJson(settingsPages);
    const appPageId = isExecutable ? 'application' : 'project';
        return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Target Settings</title>
<style>
:root{color-scheme:light dark;--cvi-sticky-offset:110px}
*{box-sizing:border-box}
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);padding:18px 22px;max-width:1440px;margin:auto}
h1{margin:0;font-size:19px;font-weight:600;letter-spacing:-0.01em}h2{font-size:15px;font-weight:600;margin:0 0 12px;display:flex;align-items:center;gap:7px}h3{font-size:13px;font-weight:600;margin:0 0 9px}.muted,.subtitle{color:var(--vscode-descriptionForeground);line-height:1.45;font-size:12px}.path{font-family:var(--vscode-editor-font-family);font-size:11.5px;overflow-wrap:anywhere;margin-top:8px;color:var(--vscode-descriptionForeground)}code{font-family:var(--vscode-editor-font-family)}
.settings-header{display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap;padding-bottom:14px;margin-bottom:18px;border-bottom:1px solid var(--vscode-panel-border)}
.header-title{display:flex;flex-direction:column;min-width:0;flex:1 1 340px}
.scope-card{display:flex;flex-direction:column;gap:4px;min-width:0;width:100%;max-width:380px;flex:0 1 320px;padding:8px 11px;border:1px solid var(--vscode-panel-border);border-radius:6px;background:var(--vscode-sideBar-background);transition:opacity .15s ease}
.scope-card label.field{font-size:11.5px;font-weight:600;gap:4px}.scope-card.scope-disabled{opacity:.58}.scope-hint{font-size:11px;color:var(--vscode-descriptionForeground)}
.settings-shell{display:grid;grid-template-columns:224px minmax(0,1fr);gap:20px;align-items:start}
.settings-sidebar{position:sticky;top:14px;display:flex;flex-direction:column;gap:12px;min-width:0;padding:10px;border:1px solid var(--vscode-panel-border);border-radius:8px;background:var(--vscode-sideBar-background)}
.nav-group{display:flex;flex-direction:column;gap:3px}.nav-group-global{margin-top:4px;padding-top:10px;border-top:1px solid var(--vscode-panel-border)}
.page-nav{display:flex;flex-direction:column;gap:4px}
.page-tab{width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;border:0;border-left:3px solid transparent;background:transparent;color:var(--vscode-foreground);opacity:.82;padding:8px 10px;border-radius:4px;font-size:12.5px;font-weight:500;text-align:left;cursor:pointer;transition:background .12s ease,opacity .12s ease}
.page-tab:hover{background:var(--vscode-toolbar-hoverBackground,rgba(128,128,128,.12));opacity:1}
.page-tab.active{opacity:1;font-weight:600;border-left-color:var(--vscode-textLink-foreground,#3794ff);background:var(--vscode-list-activeSelectionBackground);color:var(--vscode-list-activeSelectionForeground)}
.settings-main{display:flex;flex-direction:column;gap:14px;min-width:0;overflow-x:hidden}
.page-banner{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 14px;border:1px solid var(--vscode-panel-border);border-radius:7px;background:var(--vscode-sideBar-background)}
.page-context{display:flex;flex-direction:column;gap:2px;min-width:0}.page-context strong{font-size:15px;font-weight:600}.page-context span{font-size:12px;color:var(--vscode-descriptionForeground)}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.card{grid-column:1/-1;border:1px solid var(--vscode-panel-border);border-radius:7px;background:var(--vscode-sideBar-background);padding:16px;min-width:0;scroll-margin-top:var(--cvi-sticky-offset)}.card.page-hidden{display:none!important}.wide{grid-column:1/-1}.fields,.two{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.stack{display:flex;flex-direction:column;gap:12px}.field,label.field{display:flex;flex-direction:column;gap:5px;margin-top:0;font-weight:600;font-size:12.5px}.field.wide{grid-column:1/-1}.section-body{padding-top:0}.settings-subsection{border-top:1px solid var(--vscode-panel-border);margin-top:14px;padding-top:12px}.settings-subsection:first-child{border-top:0;margin-top:0;padding-top:0}
.control-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}.control-group{border:1px solid var(--vscode-panel-border);border-radius:5px;padding:11px;background:var(--vscode-editorWidget-background)}.control-group h3{font-size:13px;margin:0 0 9px}.control-group .actions{gap:6px}.control-group button{font-size:12px;padding:6px 9px}
textarea,input,select{width:100%;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,transparent);padding:7px 8px;font:inherit;border-radius:3px}textarea{min-height:92px;resize:vertical;font-family:var(--vscode-editor-font-family);font-size:12px}input:focus,select:focus,textarea:focus,button:focus{outline:1px solid var(--vscode-focusBorder);outline-offset:1px}
.dependency{display:grid;grid-template-columns:auto 1fr;gap:2px 8px;padding:7px 0;border-bottom:1px solid var(--vscode-panel-border)}.dependency input,.check input{width:auto;grid-row:1/3;margin:0 6px 0 0}.dependency small{color:var(--vscode-descriptionForeground);overflow-wrap:anywhere}.check{display:block;margin:7px 0;font-weight:400}.check-inline{display:inline-flex;align-items:center;gap:6px;margin:0;font-weight:600;font-size:12.5px;cursor:pointer}.check-inline input{width:auto;margin:0}
.unsupported-tag{font-size:11.5px;font-weight:500;color:var(--vscode-descriptionForeground);margin-left:4px}
.icon-row{display:flex;align-items:center;gap:10px;min-width:0}.icon-row .path-control{flex:1 1 auto;min-width:0}.icon-preview-box{width:34px;height:34px;display:flex;align-items:center;justify-content:center;border:1px solid var(--vscode-panel-border);border-radius:4px;background:var(--vscode-editor-background);flex-shrink:0}.icon-preview-box img{width:32px;height:32px;display:block;object-fit:contain;image-rendering:auto}
.macro-preview-active{background:var(--vscode-editorInfo-background,rgba(55,148,255,.16))!important;border-color:var(--vscode-focusBorder,#007acc)!important;cursor:default}
.field-heading{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.field.field-divergent > label[for="iconFile"]{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.field-divergent{border-radius:5px;padding:6px 8px;margin:-6px -8px;border:1px solid var(--vscode-editorWarning-foreground,#cca700);background:var(--vscode-editorWarning-background,rgba(204,167,0,.10))}
.field-divergent input,.field-divergent select,.field-divergent textarea{border-color:var(--vscode-editorWarning-foreground,#cca700)!important}
.divergent-badge{display:inline-flex;align-items:center;padding:1px 6px;border-radius:10px;font-size:10.5px;font-weight:600;color:var(--vscode-editorWarning-foreground,#cca700);border:1px solid var(--vscode-editorWarning-foreground,#cca700);background:rgba(204,167,0,.12);line-height:1.3;white-space:nowrap}
label.check.field-divergent{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:7px -8px}
label.check.field-divergent .divergent-badge{margin-left:auto}
.actions{display:flex;gap:8px;flex-wrap:wrap}.actions.bottom{position:sticky;bottom:10px;z-index:8;display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-top:6px;padding:11px 14px;border:1px solid var(--vscode-panel-border);border-radius:8px;background:var(--vscode-editorWidget-background,var(--vscode-sideBar-background));box-shadow:0 4px 14px rgba(0,0,0,.22)}
.save-status-bottom{font-size:12px;color:var(--vscode-descriptionForeground)}
.save-button{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-width:162px;padding:9px 20px;border-radius:5px;font-size:13px;font-weight:600;border:1px solid var(--vscode-button-border,transparent);background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);cursor:pointer;transition:background .15s ease,transform .08s ease}
.save-button:hover{background:var(--vscode-button-secondaryHoverBackground,var(--vscode-button-hoverBackground))}
.save-button:active{transform:translateY(1px)}
.save-button.is-dirty,.save-button.is-saving{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}
.save-button.is-dirty:hover,.save-button.is-saving:hover{background:var(--vscode-button-hoverBackground)}
.save-button-dot{width:8px;height:8px;border-radius:50%;background:var(--vscode-testing-iconPassed,#4caf50);flex-shrink:0}
.save-button.is-dirty .save-button-dot,.save-button.is-saving .save-button-dot{background:var(--vscode-editorWarning-foreground,#cca700)}
.save-button.is-error .save-button-dot{background:var(--vscode-errorForeground,#f44336)}
button{border:1px solid var(--vscode-button-border,transparent);background:var(--vscode-button-background);color:var(--vscode-button-foreground);padding:7px 11px;border-radius:3px;cursor:pointer;font:inherit}button.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}button:not(.page-tab):not(.save-button):hover{background:var(--vscode-button-hoverBackground)}select:disabled,input:disabled,textarea:disabled,button:disabled{opacity:.35!important;background-color:rgba(0,0,0,.45)!important;color:rgba(255,255,255,.28)!important;border-color:rgba(255,255,255,.08)!important;cursor:not-allowed!important}.field:has(:disabled),label:has(:disabled),.disabled-zone,.disabled-sub-block,.disabled-control-zone{opacity:.40!important;color:rgba(255,255,255,.30)!important}.path-control{display:grid;grid-template-columns:minmax(0,1fr) 34px;gap:5px;align-items:center}.path-control input{min-width:0;min-height:32px;height:32px}.browse{display:flex;align-items:center;justify-content:center;min-height:32px;height:32px;padding:6px;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);border-color:var(--vscode-button-border,transparent)}.browse svg{width:16px;height:16px;fill:currentColor}
body:not(.settings-js-ready) [data-settings-section]:not([data-settings-page="${escapeHtml(defaultPageId)}"]){display:none!important}
.target-dll,.target-exe,.target-static,.target-nonlib{display:none}body[data-target="Dynamic Link Library"] .target-dll{display:block}body[data-target="Executable"] .target-exe{display:block}body[data-target="Static Library"] .target-static{display:block}body:not([data-target="Static Library"]) .target-nonlib{display:block}
.module-toolbar{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}.module-list{margin-top:10px;border:1px solid var(--vscode-panel-border);border-radius:4px;min-height:48px;max-height:220px;overflow:auto;background:var(--vscode-input-background)}.module-row{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:8px;padding:7px 8px;border-bottom:1px solid var(--vscode-panel-border);font-family:var(--vscode-editor-font-family);font-size:12px}.module-row:last-child{border-bottom:0}.module-remove{padding:3px 8px;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}.empty-modules{padding:9px;color:var(--vscode-descriptionForeground);font-family:var(--vscode-font-family)}.warning{color:var(--vscode-editorWarning-foreground)}.conditional-note{display:none}.disabled-zone .conditional-note{display:block}.disabled-zone .section-body{opacity:.62}.disabled-zone summary{opacity:.78}.sub-block{margin-top:11px;padding:12px;border:1px solid var(--vscode-panel-border);border-radius:5px;background:var(--vscode-editor-background)}.sub-block:first-child{margin-top:0}.nested-controls{padding-left:22px}.compact-field{display:grid!important;grid-template-columns:auto 84px;align-items:center;gap:8px;margin:0!important}.compact-field select{margin:0}.disabled-sub-block .nested-controls{opacity:.58}.disabled-control-zone{opacity:.58}.export-headers.disabled-sub-block{opacity:.58}.export-headers.disabled-sub-block .conditional-note{display:block}.dialog-backdrop{position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.42)}.dialog-card{width:min(430px,calc(100vw - 32px));border:1px solid var(--vscode-panel-border);border-radius:7px;background:var(--vscode-editorWidget-background,var(--vscode-editor-background));box-shadow:0 8px 28px rgba(0,0,0,.38);padding:16px}.dialog-card h3{margin:0 0 13px}.dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:15px}.hidden{display:none!important}
@media(max-width:900px){body{padding:14px}.settings-shell{display:flex;flex-direction:column;gap:12px}.settings-sidebar{position:static;width:100%;min-width:0;padding:6px 8px;border-radius:6px}.page-nav{flex-direction:row;flex-wrap:wrap;align-items:center;gap:4px}.nav-group{display:contents}.nav-group-global{margin-top:0;padding-top:0;border-top:0}.page-tab{width:auto;flex:0 0 auto;white-space:nowrap;padding:6px 11px;border-left:0;border-bottom:2px solid transparent}.page-tab.active{border-left-color:transparent;border-bottom-color:var(--vscode-textLink-foreground,#3794ff)}.grid,.fields,.two{grid-template-columns:1fr}.wide{grid-column:auto}.compact-field{grid-template-columns:1fr}.actions.bottom{position:static}}
</style></head>
<body data-target="${escapeHtml(target.targetType)}">
<header class="settings-header">
  <div class="header-title">
    <h1>Target Settings</h1>
    <div class="path">${escapeHtml(ref.absolutePath)}</div>
  </div>
  <div id="scopeCard" class="scope-card">
    <label class="field">Edited build configuration<select id="configurationScope">${scopeOptions(mode, customConfigs)}</select></label>
    <div id="scopeHint" class="scope-hint">${mode === 'all' ? (Object.keys(divergentFields).length > 0 ? 'Highlighted fields differ across configurations and stay preserved unless edited.' : 'Entered values apply to all standard and custom configurations.') : `Editing ${escapeHtml(scopeLabel(mode))} configuration only.`}</div>
  </div>
</header>
<div class="settings-shell">
  <aside class="settings-sidebar" aria-label="Target settings categories">
    <nav id="pageNav" class="page-nav" aria-label="Settings pages">${pageNavigation}</nav>
  </aside>
  <main class="settings-main">
    <div id="pageBanner" class="page-banner">
      <div class="page-context"><strong id="pageTitle">${escapeHtml(defaultPageMeta.label)}</strong><span id="pageDescription">${escapeHtml(defaultPageMeta.description)}</span></div>
    </div>
    <div class="grid">
<section id="section-application" data-settings-section data-settings-page="${escapeHtml(appPageId)}" data-settings-title="${isExecutable ? 'Application' : 'Target and output'}" class="card wide"><h2>${isExecutable ? 'Application settings' : 'Target and output'}</h2><div class="stack">${pathField(isExecutable ? 'Application file' : 'Output file', 'outputPath', target.outputPath)}${isExecutable ? textField('Application title', 'applicationTitle', target.applicationTitle) : ''}${isExecutable ? `<div class="field"><label for="iconFile">Application icon file</label><div class="icon-row">${pathControlHtml('Application icon file', 'iconFile', target.iconFile)}<div id="iconPreviewBox" class="icon-preview-box ${iconPreviewDataUri ? '' : 'hidden'}" title="32x32 icon preview"><img id="iconPreview" width="32" height="32" alt="Application icon preview" src="${escapeHtml(iconPreviewDataUri)}"></div></div></div>` : ''}</div></section>
<section id="section-target-creation" data-settings-section data-settings-page="runtime" data-settings-title="Target creation options" class="card wide target-nonlib"><h2>Runtime options</h2><div class="section-body stack"><div class="two">${selectField('Run-time support', 'runtimeSupport', target.runtimeSupport, RUNTIME_SUPPORT_OPTIONS)}${selectField('Run-time engine binding', 'runtimeBinding', target.runtimeBinding, runtimeBindingOptions)}</div><label class="field"><span class="field-heading"><span>Generate help from source <span class="unsupported-tag">(TbD: unsupported)</span></span></span><select id="generateSourceDocumentation">${selectOptions(SOURCE_DOCUMENTATION_OPTIONS, target.generateSourceDocumentation)}</select></label><label class="check"><input id="manifestEmbed" type="checkbox" ${checked(target.manifestEmbed)}> Embed manifest</label><div id="manifestPathRow">${pathField('Manifest file', 'manifestPath', target.manifestPath)}</div><div class="stack" style="gap:4px"><label class="check"><input id="embedProjectUirs" type="checkbox" ${checked(target.embedProjectUirs)}> Embed project .UIRs</label><label class="check"><input id="generateMapFile" type="checkbox" ${checked(target.generateMapFile)}> Generate map file <span class="unsupported-tag">(unsupported)</span></label><label class="check target-exe"><input id="createConsoleApplication" type="checkbox" ${checked(target.createConsoleApplication)}> Create console application</label><label class="check"><input id="embedTimestamp" type="checkbox" ${checked(target.embedTimestamp)}> Embed timestamp</label></div></div></section>
<section id="loadExternalModuleSection" data-settings-section data-settings-page="runtime" data-settings-title="LoadExternalModule options" class="card wide target-nonlib"><h2>LoadExternalModule options <span class="unsupported-tag">(TbD: unsupported)</span></h2><div class="section-body"><p class="muted warning">Compatibility option retained by CVI. Enable the option, then add <code>.lib</code> or <code>.obj</code> modules. The preview is saved in the native <code>[Modules Forced Into Executable]</code> section.</p><p class="muted warning conditional-note">Unavailable when run-time support is set to Instrument driver only.</p><label class="check"><input id="usingLoadExternalModule" type="checkbox" ${checked(target.usingLoadExternalModule)}> Enable LoadExternalModule</label><input id="forcedModules" type="hidden" value="${escapeHtml(target.forcedModules.join('\n'))}"><div class="module-toolbar"><button id="addForcedModules" class="secondary" type="button">Add files to ${target.targetType === 'Dynamic Link Library' ? 'DLL' : 'executable'}…</button><button id="addForcedModuleName" class="secondary" type="button">Add module name…</button></div><div id="forcedModulesPreview" class="module-list"></div></div></section>
<section id="section-version" data-settings-section data-settings-page="version" data-settings-title="Version information" class="card wide"><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:12px;flex-wrap:wrap;"><h2 style="margin:0;">Version information</h2><div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;"><label class="check-inline" title="Expand all %... substitution macros in place (read-only preview)"><input id="previewSubstitutions" type="checkbox"> Preview substitutions</label><button id="macroReferenceBtn" class="secondary" type="button" title="View available version substitution macros">Macro Reference…</button></div></div><div class="section-body two">${textField('Numeric file version', 'numericFileVersion', displayNumFileVer, '1.0.0.0', '4-part version (n.n.n.n). Append + to auto-increment on successful Release builds (e.g. 1.0+.0.0+).')}${textField('Numeric product version', 'numericProductVersion', displayNumProdVer, '1.0.0.0', '4-part version (n.n.n.n). Append + to auto-increment on successful Release builds (e.g. 1.0+.0.0+).')}${textField('Comments', 'versionComments', target.versionInfo.comments)}${textField('Company name', 'companyName', target.versionInfo.companyName)}${textField('File description', 'fileDescription', target.versionInfo.fileDescription)}${textField('File version', 'fileVersion', target.versionInfo.fileVersion)}${textField('Internal name', 'internalName', target.versionInfo.internalName)}${textField('Legal copyright', 'legalCopyright', target.versionInfo.legalCopyright)}${textField('Legal trademarks', 'legalTrademarks', target.versionInfo.legalTrademarks)}${textField('Original filename', 'originalFilename', target.versionInfo.originalFilename)}${textField('Private build', 'privateBuild', target.versionInfo.privateBuild)}${textField('Product name', 'productName', target.versionInfo.productName)}${textField('Product version', 'productVersion', target.versionInfo.productVersion)}${textField('Special build', 'specialBuild', target.versionInfo.specialBuild)}</div></section>
<div id="macroReferenceDialog" class="dialog-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="macroReferenceTitle"><div class="dialog-card" style="max-width:720px;max-height:85vh;overflow-y:auto;"><h3 id="macroReferenceTitle">LabWindows/CVI Version Substitution Macros</h3><p class="muted" style="margin-bottom:12px;">Use these macro variables and date/time format specifiers in version strings. Check <strong>Preview substitutions</strong> to evaluate them in place using current values, or uncheck it to return to templates. Add <code>+</code> to numeric version fields (e.g. <code>1.0.0+.0+</code>) to auto-increment on successful Release builds; prefix numeric date/time specifiers with <code>#</code> (e.g. <code>%#S</code>, <code>%#m</code>) to omit leading zeros.</p><table style="width:100%;border-collapse:collapse;font-size:12px;line-height:1.45;"><thead><tr style="text-align:left;border-bottom:1px solid var(--vscode-widget-border);"><th style="padding:6px;">Macro</th><th style="padding:6px;">Description</th></tr></thead><tbody><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%company</td><td style="padding:4px 6px;">Organization/company name licensed for LabWindows/CVI${macroEnv.companyName ? ` (currently "${escapeHtml(macroEnv.companyName)}")` : ' (currently empty)'}.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%application</td><td style="padding:4px 6px;">The Application title specified in Application settings, or target basename if empty.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%basename</td><td style="padding:4px 6px;">The target filename, without dot and file extension.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%filename</td><td style="padding:4px 6px;">The target filename.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%user</td><td style="padding:4px 6px;">The Windows username of the current user.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%configname</td><td style="padding:4px 6px;">The name of the configuration (e.g. Debug, Release, Test).</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%rel_dbg</td><td style="padding:4px 6px;">The configuration mode (Release or Debug) of the application.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%arch</td><td style="padding:4px 6px;">The bitness (x86 or x64) of the application.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%f1 - %f4</td><td style="padding:4px 6px;">1st through 4th pre-increment fields of numeric file version (e.g. 1, 2, 3, 4 from 1.2.3.4).</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%p1 - %p4</td><td style="padding:4px 6px;">1st through 4th pre-increment fields of numeric product version (e.g. 1, 0, 0, 0).</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%cvi_year</td><td style="padding:4px 6px;">The year-based version of LabWindows/CVI used to build the project.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%cvi_ver</td><td style="padding:4px 6px;">The numerical version of LabWindows/CVI used to build the project (${escapeHtml(macroEnv.cviVer)}).</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%H, %I, %M, %S, %nf, %p</td><td style="padding:4px 6px;">Time fields: 24h hour (00–23), 12h hour (01–12), minute (00–59), second (00–59), fractional seconds (1–20 digits, default 3), AM/PM.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%Y, %y, %m, %b, %B, %d, %j</td><td style="padding:4px 6px;">Date fields: 4-digit year, 2-digit year (00–99), month (01–12 / short / full name), day of month (01–31), day of year (001–366).</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%a, %A, %w, %U, %W</td><td style="padding:4px 6px;">Weekday (short / full / 0–6 with Sunday=0) and week of year (00–53, Sunday-first <code>%U</code> or Monday-first <code>%W</code>).</td></tr><tr><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%x, %X, %c, %z, %Z, %%</td><td style="padding:4px 6px;">OS locale date, time, date+time, timezone abbreviation/name, literal <code>%</code>, and <code>%#...</code> to strip leading zeros.</td></tr></tbody></table><div class="dialog-actions" style="margin-top:16px;"><button id="closeMacroRefDialog" type="button">Close</button></div></div></div>
<section id="section-signing" data-settings-section data-settings-page="version" data-settings-title="Signing information" class="card wide target-nonlib"><h2>Signing information <span class="unsupported-tag">(TbD: unsupported)</span></h2><div class="section-body"><label class="check"><input id="signEnabled" type="checkbox" ${checked(target.signing.enabled)}> Sign target</label><div id="signingDetailsBlock" class="nested-controls"><label class="check"><input id="signDebugBuild" type="checkbox" ${checked(target.signing.signDebugBuild)}> Sign debug build</label><div class="two">${textField('Certificate store', 'signStore', target.signing.store)}${textField('Certificate', 'signCertificate', target.signing.certificate)}${textField('Timestamp URL', 'signTimestampUrl', target.signing.timestampUrl)}${textField('Description URL', 'signDescriptionUrl', target.signing.descriptionUrl)}</div></div></div></section>
<section id="section-build-actions" data-settings-section data-settings-page="build" data-settings-title="Build actions" class="card wide"><h2>Build actions</h2><div class="section-body two"><label class="field"><span class="field-heading">Pre-build actions</span><textarea id="preBuildActions">${escapeHtml(settings.preBuildActions.join('\n'))}</textarea></label><label class="field"><span class="field-heading">Custom build actions</span><textarea id="customBuildActions">${escapeHtml(settings.customBuildActions.join('\n'))}</textarea></label><label class="field wide"><span class="field-heading">Post-build actions</span><textarea id="postBuildActions">${escapeHtml(settings.postBuildActions.join('\n'))}</textarea></label></div></section>
<section id="runOptionsSection" data-settings-section data-settings-page="run" data-settings-title="Run and debug command line" class="card wide target-nonlib"><h2>Run and debug command line</h2><div class="fields">${textField('Command line arguments','arguments',settings.run.arguments,'--option value')}${pathField('Working directory','workingDirectory',settings.run.workingDirectory)}${textField('Environment options','environmentOptions',settings.run.environmentOptions,'NAME=value;OTHER=value')}<div id="externalProcessPathRow" class="target-dll">${pathField('External executable for DLL debugging','externalProcessPath',settings.run.externalProcessPath)}</div></div><p class="muted target-dll">DLL targets are not launched directly. These fields are used when an external host executable loads the DLL.</p></section>
<section id="section-dependencies" data-settings-section data-settings-page="dependencies" data-settings-title="Project dependencies" class="card wide"><h2>Project dependencies</h2><p class="muted">Checked workspace projects are prerequisites for ${escapeHtml(ref.name)}.</p>${dependencies}</section>
<section id="section-misc-tools" data-settings-section data-settings-page="misc" data-settings-title="Tools and diagnostics" class="card wide"><h2>Tools &amp; Diagnostics</h2><div class="control-grid"><div class="control-group"><h3>CVI native tools</h3><div class="actions"><button data-command="labwindowsCvi.configureInstallation">CVI path</button></div></div><div class="control-group"><h3>IntelliSense</h3><div class="actions"><button data-command="labwindowsCvi.syncCppTools">Sync</button><button data-command="labwindowsCvi.diagnoseCppTools">Diagnose</button></div></div><div class="control-group"><h3>Diagnostics</h3><div class="actions"><button data-command="labwindowsCvi.showBuildProblems">Problems</button><button data-command="labwindowsCvi.showFullBuildTrace">Build Trace</button></div></div></div></section>
<section id="section-log" data-settings-section data-settings-page="misc" data-settings-title="Build logs" class="card wide"><h2>Build logs</h2><div class="fields">${selectField('Build log detail', 'buildLogDetail', buildLogDetail, logDetailOptions)}</div><p class="muted">The main <code>LabWindows/CVI</code> channel is the structured human-readable build report. Full raw commands, stdout, stderr, exit codes and timings remain available in <code>LabWindows/CVI Build Trace</code>. Build diagnostics are also sent to <code>View → Problems</code> when CVI/compiler output can be parsed.</p></section>
    </div>
    <div class="actions bottom">
      <span id="saveHint" class="save-status-bottom">Auto-save enabled · click Save Now to flush changes immediately</span>
      <button type="button" id="saveNowButton" class="save-button" title="Save all changes immediately">
        <span class="save-button-dot" aria-hidden="true"></span>
        <span id="saveButtonLabel">Saved</span>
      </button>
    </div>
  </main>
</div>
<script>
const vscode=(window.__cviVsCodeApi||(window.__cviVsCodeApi=acquireVsCodeApi()));document.body.classList.add('settings-js-ready');const settingsPages=${settingsPageMetadata};const el=(id)=>document.getElementById(id);const val=(id)=>el(id)?.value||'';const flag=(id)=>!!el(id)?.checked;const lines=(id)=>val(id).replaceAll(String.fromCharCode(13),'').split(String.fromCharCode(10)).map(v=>v.trim()).filter(Boolean);let forcedModules=${JSON.stringify(target.forcedModules)};
const bindingOptions={"Executable":${JSON.stringify(EXE_RUNTIME_BINDING_OPTIONS)},"Dynamic Link Library":${JSON.stringify(DLL_RUNTIME_BINDING_OPTIONS)},"Static Library":[]};
const renderedScope = ${safeScriptJson(mode)};
const previewBaseMode = ${safeScriptJson(representativeMode)};
const previewConfigNameValue = ${safeScriptJson(previewConfigName)};
const winRegional = ${safeScriptJson(winRegional ?? {})};
let divergentFields = ${safeScriptJson(divergentFields)};
const divergentInitialValues = {};
const currentTargetType = ${safeScriptJson(target.targetType)};
const pageButtons=[...document.querySelectorAll('[data-settings-page-target]')];const sections=[...document.querySelectorAll('[data-settings-section]')];const pageTitle=el('pageTitle');const pageDescription=el('pageDescription');const scopeCard=el('scopeCard');const scopeSelect=el('configurationScope');const scopeHint=el('scopeHint');let currentScopeLabel=${safeScriptJson(scopeLabel(mode))};let webviewState=(vscode&&typeof vscode.getState==='function'?vscode.getState():{})||{};let initialTargetPage=${initialPage ? JSON.stringify(initialPage) : 'null'};let activePage=(initialTargetPage&&settingsPages.some(page=>page.id===initialTargetPage))?initialTargetPage:(settingsPages.some(page=>page.id===webviewState.activePage)?webviewState.activePage:${JSON.stringify(fallbackFirstPage)});
let saveTimer = null;
const saveNowButton = el('saveNowButton');
const saveButtonLabel = el('saveButtonLabel');
const saveHint = el('saveHint');
const setSaveState = (state, errorMsg) => {
  if (saveNowButton) {
    saveNowButton.classList.remove('is-dirty', 'is-saving', 'is-error');
    if (state === 'dirty') {
      saveNowButton.classList.add('is-dirty');
      if (saveButtonLabel) saveButtonLabel.textContent = 'Save Now';
    } else if (state === 'saving') {
      saveNowButton.classList.add('is-saving');
      if (saveButtonLabel) saveButtonLabel.textContent = 'Saving…';
    } else if (state === 'error') {
      saveNowButton.classList.add('is-error');
      if (saveButtonLabel) saveButtonLabel.textContent = 'Retry Save';
    } else {
      if (saveButtonLabel) saveButtonLabel.textContent = 'Saved';
    }
  }
  if (saveHint) {
    if (state === 'dirty') saveHint.textContent = 'Pending edits — auto-saving shortly or click Save Now';
    else if (state === 'saving') saveHint.textContent = 'Saving settings to project/workspace…';
    else if (state === 'error') saveHint.textContent = errorMsg ? ('Save failed: ' + errorMsg) : 'Save failed — click Retry Save';
    else saveHint.textContent = 'Auto-save enabled · click button to save immediately';
  }
};
const triggerAutoSave = (immediate = false) => {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (immediate) {
    setSaveState('saving');
    vscode.postMessage(collectBuildParameters());
  } else {
    setSaveState('dirty');
    saveTimer = setTimeout(() => {
      saveTimer = null;
      setSaveState('saving');
      vscode.postMessage(collectBuildParameters());
    }, 350);
  }
};
saveNowButton?.addEventListener('click', () => triggerAutoSave(true));
const updateScopePresentation = (meta) => {
  const isGlobal = meta && meta.group === 'global';
  if (scopeSelect) scopeSelect.disabled = !!isGlobal;
  if (scopeCard) scopeCard.classList.toggle('scope-disabled', !!isGlobal);
  if (scopeHint) {
    if (isGlobal) {
      scopeHint.textContent = '';
    } else {
      scopeHint.textContent = renderedScope === 'all'
        ? (Object.keys(divergentFields).length > 0
            ? 'Highlighted fields differ across configurations and stay preserved unless edited.'
            : 'Entered values apply to all standard and custom configurations.')
        : ('Editing ' + currentScopeLabel + ' configuration only.');
    }
  }
};
const applyPageVisibility = () => {
  sections.forEach(section => {
    const belongs = section.dataset.settingsPage === activePage;
    section.classList.toggle('page-hidden', !belongs);
  });
};
const activatePage = (pageId, scrollToTop = false) => {
  const meta = settingsPages.find(page => page.id === pageId) || settingsPages[0];
  activePage = meta.id;
  pageButtons.forEach(button => {
    const selected = button.dataset.settingsPageTarget === activePage;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-current', selected ? 'page' : 'false');
  });
  if (pageTitle) pageTitle.textContent = meta.label;
  if (pageDescription) pageDescription.textContent = meta.description;
  updateScopePresentation(meta);
  webviewState = { ...webviewState, activePage };
  if (vscode && typeof vscode.setState === 'function') vscode.setState(webviewState);
  vscode.postMessage({ type: 'pageChanged', page: activePage });
  applyPageVisibility();
  if (scrollToTop) window.scrollTo({ top: 0, behavior: 'auto' });
};
const replaceOptions=(id,options)=>{const select=el(id);if(!select)return;const previous=select.value;select.innerHTML='';const values=[...options];if(previous&&!values.some(v=>v[0]===previous))values.push([previous,previous+' (existing value)']);for(const option of values){const node=document.createElement('option');node.value=option[0];node.textContent=option[1];if(option[0]===previous)node.selected=true;select.appendChild(node);}};
const isInstrumentDriverOnly=()=>val('runtimeSupport')==='Instrument Driver Support Only';const updateForcedModuleControls=()=>{const unavailable=isInstrumentDriverOnly();const enabled=!unavailable&&flag('usingLoadExternalModule');const zone=el('loadExternalModuleSection');if(zone){zone.classList.toggle('disabled-zone',unavailable);zone.setAttribute('aria-disabled',String(unavailable));}if(el('usingLoadExternalModule'))el('usingLoadExternalModule').disabled=unavailable;for(const id of ['addForcedModules','addForcedModuleName'])if(el(id))el(id).disabled=!enabled;for(const button of document.querySelectorAll('.module-remove'))button.disabled=!enabled;const targetLabel=currentTargetType==='Dynamic Link Library'?'DLL':'executable';if(el('addForcedModules'))el('addForcedModules').textContent='Add files to '+targetLabel+'…';};
const disableField=(id,disabled)=>{const node=el(id);if(node)node.disabled=disabled;};const disableBrowse=(field,disabled)=>{const button=document.querySelector('[data-browse-field="'+field+'"]');if(button)button.disabled=disabled;};const toggleDisabledZone=(id,disabled)=>{const zone=el(id);if(zone){zone.classList.toggle('disabled-control-zone',disabled);zone.setAttribute('aria-disabled',String(disabled));}};const updateTargetCreationControls=()=>{const manifestEnabled=flag('manifestEmbed');disableField('manifestPath',!manifestEnabled);disableBrowse('manifestPath',!manifestEnabled);toggleDisabledZone('manifestPathRow',!manifestEnabled);};const updateSigningControls=()=>{const enabled=flag('signEnabled');toggleDisabledZone('signingDetailsBlock',!enabled);for(const id of ['signDebugBuild','signStore','signCertificate','signTimestampUrl','signDescriptionUrl'])disableField(id,!enabled);};const updateExecutableCommandLineControls=()=>{const dll=currentTargetType==='Dynamic Link Library';disableField('externalProcessPath',!dll);disableBrowse('externalProcessPath',!dll);toggleDisabledZone('externalProcessPathRow',!dll);};
const renderForcedModules=()=>{forcedModules=[...new Set(forcedModules.map(v=>String(v).trim()).filter(Boolean))];if(el('forcedModules'))el('forcedModules').value=forcedModules.join(String.fromCharCode(10));const host=el('forcedModulesPreview');if(!host)return;host.innerHTML='';if(!forcedModules.length){const empty=document.createElement('div');empty.className='empty-modules';empty.textContent='No module is currently included.';host.appendChild(empty);updateForcedModuleControls();return;}forcedModules.forEach((value,index)=>{const row=document.createElement('div');row.className='module-row';const label=document.createElement('span');label.textContent=value;label.title=value;const remove=document.createElement('button');remove.type='button';remove.className='module-remove';remove.textContent='Remove';remove.addEventListener('click',()=>{forcedModules.splice(index,1);renderForcedModules();triggerAutoSave(true);});row.append(label,remove);host.appendChild(row);});updateForcedModuleControls();};
const updateTargetControls=()=>{document.body.dataset.target=currentTargetType;replaceOptions('runtimeBinding',bindingOptions[currentTargetType]||[]);updateForcedModuleControls();updateTargetCreationControls();updateSigningControls();updateExecutableCommandLineControls();applyPageVisibility();};
const updateIconPreview=(dataUri)=>{const box=el('iconPreviewBox');const img=el('iconPreview');if(!box||!img)return;if(dataUri){img.src=dataUri;box.classList.remove('hidden');}else{img.removeAttribute('src');box.classList.add('hidden');}};
document.querySelectorAll('[data-browse-field]').forEach(button=>button.addEventListener('click',()=>vscode.postMessage({type:'browse',field:button.dataset.browseField})));const pageNavHost=el('pageNav')||document;pageNavHost.addEventListener('click',(event)=>{const target=event.target&&event.target.closest?event.target.closest('[data-settings-page-target]'):null;if(!target)return;const page=target.dataset.settingsPageTarget;if(!page)return;event.preventDefault();event.stopPropagation();activatePage(page,true);});document.querySelectorAll('[data-command]').forEach(button=>button.addEventListener('click',()=>vscode.postMessage({type:'command',command:button.dataset.command})));
const readControlValue = (node) => node ? (node.type === 'checkbox' ? Boolean(node.checked) : String(node.value ?? '').replaceAll(String.fromCharCode(13), '')) : '';
const getDivergentHost = (node) => node ? (node.closest('label.field, label.check, .field') || node.parentElement) : null;
const applyDivergentVisual = (id, isDivergent, summary) => {
  const node = el(id);
  const host = getDivergentHost(node);
  if (!node || !host) return;
  host.classList.toggle('field-divergent', isDivergent);
  const heading = host.querySelector('.field-heading') || host.querySelector('label[for]');
  const existingBadge = host.querySelector('.divergent-badge');
  if (isDivergent) {
    if (!('divergentTitle' in host.dataset)) {
      host.dataset.divergentTitle = host.title || '';
    }
    if (summary) host.title = summary;
    if (!existingBadge) {
      const badge = document.createElement('span');
      badge.className = 'divergent-badge';
      badge.textContent = 'Differs by config';
      if (heading) {
        heading.appendChild(badge);
      } else {
        host.appendChild(badge);
      }
    }
  } else {
    if ('divergentTitle' in host.dataset) {
      host.title = host.dataset.divergentTitle || '';
      delete host.dataset.divergentTitle;
    }
    if (existingBadge) existingBadge.remove();
  }
};
const syncDivergentFieldState = (id) => {
  if (renderedScope !== 'all' || !id || !(id in divergentFields)) return;
  const node = el(id);
  if (!node) return;
  const changed = readControlValue(node) !== divergentInitialValues[id];
  applyDivergentVisual(id, !changed, divergentFields[id]);
};
const initializeDivergentFields = (nextDivergentMap) => {
  const prevKeys = new Set(Object.keys(divergentFields || {}));
  divergentFields = nextDivergentMap || {};
  for (const oldId of prevKeys) {
    if (!(oldId in divergentFields)) {
      delete divergentInitialValues[oldId];
      applyDivergentVisual(oldId, false);
    }
  }
  if (renderedScope !== 'all') return;
  for (const id of Object.keys(divergentFields)) {
    const node = el(id);
    if (node) {
      divergentInitialValues[id] = readControlValue(node);
      applyDivergentVisual(id, true, divergentFields[id]);
    }
  }
  const meta = settingsPages.find(page => page.id === activePage) || settingsPages[0];
  updateScopePresentation(meta);
};
document.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]), textarea').forEach(node=>{node.addEventListener('input',()=>{if(node.id==='iconFile'){vscode.postMessage({type:'previewIcon',value:val('iconFile')});}syncDivergentFieldState(node.id);triggerAutoSave(false);});node.addEventListener('blur',()=>{if(saveTimer)triggerAutoSave(true);});});
document.querySelectorAll('input[type="checkbox"]:not(#previewSubstitutions), input[type="radio"], select:not(#configurationScope)').forEach(node=>node.addEventListener('change',()=>{syncDivergentFieldState(node.id);triggerAutoSave(true);}));
el('configurationScope')?.addEventListener('change',()=>{if(saveTimer){triggerAutoSave(true);}vscode.postMessage({type:'changeScope',scope:val('configurationScope'),page:activePage});});el('runtimeSupport')?.addEventListener('change',()=>{updateForcedModuleControls();syncDivergentFieldState('runtimeSupport');triggerAutoSave(true);});el('manifestEmbed')?.addEventListener('change',()=>{updateTargetCreationControls();syncDivergentFieldState('manifestEmbed');triggerAutoSave(true);});el('usingLoadExternalModule')?.addEventListener('change',()=>{updateForcedModuleControls();syncDivergentFieldState('usingLoadExternalModule');triggerAutoSave(true);});el('signEnabled')?.addEventListener('change',()=>{updateSigningControls();syncDivergentFieldState('signEnabled');triggerAutoSave(true);});el('addForcedModules')?.addEventListener('click',()=>vscode.postMessage({type:'browseForcedModules'}));el('addForcedModuleName')?.addEventListener('click',()=>vscode.postMessage({type:'promptForcedModuleName'}));el('macroReferenceBtn')?.addEventListener('click',()=>el('macroReferenceDialog')?.classList.remove('hidden'));el('closeMacroRefDialog')?.addEventListener('click',()=>el('macroReferenceDialog')?.classList.add('hidden'));el('macroReferenceDialog')?.addEventListener('click',(event)=>{if(event.target===el('macroReferenceDialog'))el('macroReferenceDialog')?.classList.add('hidden');});
let macroOriginals=null;let isPreviewingMacros=false;
const macroFields=['versionComments','companyName','fileDescription','fileVersion','internalName','legalCopyright','legalTrademarks','originalFilename','privateBuild','productName','productVersion','specialBuild'];
const previewCheckbox=el('previewSubstitutions');
const startMacroPreview=()=>{
  if(isPreviewingMacros)return;
  const currentMode=previewBaseMode||'debug';
  const is64=currentMode.endsWith('64');
  const isRelease=currentMode.toLowerCase().includes('release');
  const arch=is64?'x64':'x86';
  const relDbg=isRelease?'Release':'Debug';
  const outputPath=val('outputPath');
  const filename=outputPath?outputPath.replace(/\\\\/g,'/').split('/').pop():(${safeScriptJson(ref.name)}+'.exe');
  const basename=filename.indexOf('.')>0?filename.substring(0,filename.lastIndexOf('.')):filename;
  const appTitle=val('applicationTitle').trim()||basename;
  const fileVer=val('numericFileVersion')||'1.0.0.0';
  const prodVer=val('numericProductVersion')||'1.0.0.0';
  const fParts=fileVer.split(/[,.]/).map(s=>s.split('+').join('').trim());
  const pParts=prodVer.split(/[,.]/).map(s=>s.split('+').join('').trim());
  const now=new Date();
  const user=${safeScriptJson(process.env.USERNAME||process.env.USER||'')};
  const companyNameValue=${safeScriptJson(macroEnv.companyName)};
  const cviYearValue=${safeScriptJson(macroEnv.cviYear)};
  const cviVerValue=${safeScriptJson(macroEnv.cviVer)};
  const configname=previewConfigNameValue||'Debug';
  const namedMap={company:companyNameValue,application:appTitle,basename:basename,filename:filename,user:user,configname:configname,rel_dbg:relDbg,arch:arch,cvi_year:cviYearValue,cvi_ver:cviVerValue,f1:fParts[0]||'0',f2:fParts[1]||'0',f3:fParts[2]||'0',f4:fParts[3]||'0',p1:pParts[0]||'0',p2:pParts[1]||'0',p3:pParts[2]||'0',p4:pParts[3]||'0'};
  const stripLZ=(val,hash)=>hash?val.replace(/^0+(?=[0-9])/,'') : val;
  const doy1=Math.floor((Date.UTC(now.getFullYear(),now.getMonth(),now.getDate())-Date.UTC(now.getFullYear(),0,1))/86400000)+1;
  const wday=now.getDay();const monWday=(wday+6)%7;
  const formatFrac=(precRaw,hash)=>{const digits=precRaw?Math.min(20,Math.max(1,parseInt(precRaw,10))):3;const ms=now.getMilliseconds();let raw=digits>=3?String(ms).padStart(3,'0').padEnd(digits,'0'):String(Math.min(Math.pow(10,digits)-1,Math.round((ms/1000)*Math.pow(10,digits)))).padStart(digits,'0');return stripLZ(raw,hash);};
  const formatDT=(spec,hash)=>{
    if(spec==='H')return stripLZ(String(now.getHours()).padStart(2,'0'),hash);
    if(spec==='I')return stripLZ(String(((now.getHours()+11)%12)+1).padStart(2,'0'),hash);
    if(spec==='M')return stripLZ(String(now.getMinutes()).padStart(2,'0'),hash);
    if(spec==='S')return stripLZ(String(now.getSeconds()).padStart(2,'0'),hash);
    if(spec==='p')return (new Intl.DateTimeFormat(undefined,{hour:'numeric',hour12:true}).formatToParts(now).find(p=>p.type==='dayPeriod')?.value)||(now.getHours()>=12?'PM':'AM');
    if(spec==='b')return new Intl.DateTimeFormat(undefined,{month:'short'}).format(now);
    if(spec==='B')return new Intl.DateTimeFormat(undefined,{month:'long'}).format(now);
    if(spec==='m')return stripLZ(String(now.getMonth()+1).padStart(2,'0'),hash);
    if(spec==='d')return stripLZ(String(now.getDate()).padStart(2,'0'),hash);
    if(spec==='j')return stripLZ(String(doy1).padStart(3,'0'),hash);
    if(spec==='a')return new Intl.DateTimeFormat(undefined,{weekday:'short'}).format(now);
    if(spec==='A')return new Intl.DateTimeFormat(undefined,{weekday:'long'}).format(now);
    if(spec==='w')return String(wday);
    if(spec==='U')return stripLZ(String(Math.floor((doy1-1+7-wday)/7)).padStart(2,'0'),hash);
    if(spec==='W')return stripLZ(String(Math.floor((doy1-1+7-monWday)/7)).padStart(2,'0'),hash);
    if(spec==='Y')return String(now.getFullYear());
    if(spec==='y')return stripLZ(String(now.getFullYear()%100).padStart(2,'0'),hash);
    if(spec==='x'){if(winRegional&&winRegional.localeName){return new Intl.DateTimeFormat(winRegional.localeName,{year:'numeric',month:'2-digit',day:'2-digit'}).format(now);}return now.toLocaleDateString();}
    if(spec==='X'){if(winRegional&&winRegional.localeName){return new Intl.DateTimeFormat(winRegional.localeName,{hour:'2-digit',minute:'2-digit',second:'2-digit'}).format(now);}return now.toLocaleTimeString();}
    if(spec==='c'){if(winRegional&&winRegional.localeName){return new Intl.DateTimeFormat(winRegional.localeName,{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'}).format(now);}return now.toLocaleString();}
    if(spec==='z')return new Intl.DateTimeFormat(undefined,{timeZoneName:'short'}).formatToParts(now).find(p=>p.type==='timeZoneName')?.value||'';
    if(spec==='Z')return new Intl.DateTimeFormat(undefined,{timeZoneName:'long'}).formatToParts(now).find(p=>p.type==='timeZoneName')?.value||'';
    return '%'+(hash?'#':'')+spec;
  };
  const tokenRx=new RegExp('%%|%(company|application|basename|filename|user|configname|rel_dbg|arch|cvi_year|cvi_ver|[fp][1-4])|%(#?)([1-9]|1[0-9]|20)?f|%(#?)([HIMSpBbmdjaAwUWYyXxczZ])','g');
  const expand=(str)=>{if(!str||!str.includes('%'))return str;return str.replace(tokenRx,(m0,named,fHash,fPrec,dtHash,dtSpec)=>{if(m0==='%%')return '%';if(named)return namedMap[named]??m0;if(dtSpec)return formatDT(dtSpec,dtHash==='#');return formatFrac(fPrec,fHash==='#');});};
  macroOriginals={};
  for(const f of macroFields){
    const node=el(f);
    if(node){
      macroOriginals[f]=node.value;
      if(node.value&&node.value.includes('%')){node.value=expand(node.value);}
      node.readOnly=true;
      node.classList.add('macro-preview-active');
    }
  }
  const numFile=el('numericFileVersion');const numProd=el('numericProductVersion');
  if(numFile){numFile.readOnly=true;numFile.classList.add('macro-preview-active');}
  if(numProd){numProd.readOnly=true;numProd.classList.add('macro-preview-active');}
  isPreviewingMacros=true;
  if(previewCheckbox)previewCheckbox.checked=true;
};
const endMacroPreview=()=>{
  if(!isPreviewingMacros||!macroOriginals)return;
  for(const f of macroFields){
    const node=el(f);
    if(node){node.value=macroOriginals[f];node.readOnly=false;node.classList.remove('macro-preview-active');}
  }
  const numFile=el('numericFileVersion');const numProd=el('numericProductVersion');
  if(numFile){numFile.readOnly=false;numFile.classList.remove('macro-preview-active');}
  if(numProd){numProd.readOnly=false;numProd.classList.remove('macro-preview-active');}
  macroOriginals=null;isPreviewingMacros=false;
  if(previewCheckbox)previewCheckbox.checked=false;
};
previewCheckbox?.addEventListener('change',()=>{if(previewCheckbox.checked){startMacroPreview();}else{endMacroPreview();}});
window.addEventListener('message',(event)=>{
  const message=event.data;
  if(message?.type==='activatePage'&&typeof message.page==='string'){activatePage(message.page,true);}
  if(message?.type==='saved'){setSaveState('saved');if(message.divergentFields&&typeof message.divergentFields==='object'){initializeDivergentFields(message.divergentFields);}}
  if(message?.type==='saveError'){setSaveState('error',message.message);}
  if(message?.type==='iconPreview'){updateIconPreview(message.dataUri||'');}
  if(message?.type==='setField'&&el(message.field)){el(message.field).value=message.value||'';if(message.field==='iconFile'){vscode.postMessage({type:'previewIcon',value:message.value||''});}syncDivergentFieldState(message.field);triggerAutoSave(true);}
  if(message?.type==='appendForcedModules'&&Array.isArray(message.values)){forcedModules.push(...message.values);renderForcedModules();triggerAutoSave(true);}
  if(message?.type==='updateConfigurations'&&Array.isArray(message.options)&&scopeSelect){
    const prev=message.selectedScope||scopeSelect.value;
    scopeSelect.innerHTML='';
    for(const opt of message.options){
      const node=document.createElement('option');
      node.value=opt.id;
      node.textContent=opt.label;
      if(opt.id===prev)node.selected=true;
      scopeSelect.appendChild(node);
    }
    if(typeof message.scopeLabel==='string'){
      currentScopeLabel=message.scopeLabel;
      const meta=settingsPages.find(page=>page.id===activePage)||settingsPages[0];
      updateScopePresentation(meta);
    }
    if(typeof message.buildLogDetail==='string'&&el('buildLogDetail')){el('buildLogDetail').value=message.buildLogDetail;}
    const updateVersionInput=(id,nextVal)=>{const node=el(id);if(typeof nextVal==='string'&&node&&document.activeElement!==node){node.value=nextVal;}};
    updateVersionInput('numericFileVersion',message.numericFileVersion);
    updateVersionInput('numericProductVersion',message.numericProductVersion);
    if(isPreviewingMacros&&(typeof message.numericFileVersion==='string'||typeof message.numericProductVersion==='string')){endMacroPreview();startMacroPreview();}
  }
});
const collectBuildParameters=()=>{if(isPreviewingMacros){endMacroPreview();}return {type:'save',scope:renderedScope,page:activePage,targetType:currentTargetType,buildLogDetail:val('buildLogDetail'),settings:{preBuildActions:lines('preBuildActions'),customBuildActions:lines('customBuildActions'),postBuildActions:lines('postBuildActions'),dependencies:[...document.querySelectorAll('[data-dependency]:checked')].map(e=>e.dataset.dependency),run:{arguments:val('arguments'),workingDirectory:val('workingDirectory'),environmentOptions:val('environmentOptions'),externalProcessPath:val('externalProcessPath')}},nativeTarget:{targetType:currentTargetType,outputPath:val('outputPath'),applicationTitle:val('applicationTitle'),iconFile:val('iconFile'),runtimeSupport:val('runtimeSupport'),runtimeBinding:val('runtimeBinding'),generateSourceDocumentation:val('generateSourceDocumentation'),manifestEmbed:flag('manifestEmbed'),manifestPath:val('manifestPath'),embedProjectUirs:flag('embedProjectUirs'),generateMapFile:flag('generateMapFile'),createConsoleApplication:flag('createConsoleApplication'),embedTimestamp:flag('embedTimestamp'),usingLoadExternalModule:flag('usingLoadExternalModule'),forcedModules:lines('forcedModules'),versionInfo:{numericFileVersion:val('numericFileVersion'),numericProductVersion:val('numericProductVersion'),comments:val('versionComments'),companyName:val('companyName'),fileDescription:val('fileDescription'),fileVersion:val('fileVersion'),internalName:val('internalName'),legalCopyright:val('legalCopyright'),legalTrademarks:val('legalTrademarks'),originalFilename:val('originalFilename'),privateBuild:val('privateBuild'),productName:val('productName'),productVersion:val('productVersion'),specialBuild:val('specialBuild')},signing:{enabled:flag('signEnabled'),store:val('signStore'),certificate:val('signCertificate'),timestampUrl:val('signTimestampUrl'),descriptionUrl:val('signDescriptionUrl'),signDebugBuild:flag('signDebugBuild')}}};};
renderForcedModules();updateTargetControls();initializeDivergentFields(divergentFields);activatePage(activePage,false);setSaveState('saved');
</script></body></html>`;
  }
}

function pagesForTargetType(targetType: string): SettingsPageMeta[] {
  const isExecutable = targetType === 'Executable';
  return [
    isExecutable
      ? { id: 'application', label: 'Application', description: 'Executable output path, application title, and icon.', group: 'config' }
      : { id: 'project', label: 'Project', description: 'Output target path.', group: 'config' },
    { id: 'runtime', label: 'Runtime', description: 'Run-time support, binding, manifest, and executable options.', group: 'config' },
    { id: 'version', label: 'Version & Signing', description: 'Windows version resource and signing metadata.', group: 'config' },
    { id: 'build', label: 'Build steps', description: 'Pre-build, custom-build and post-build actions.', group: 'config' },
    { id: 'run', label: 'Run & Debug', description: 'Command line arguments, working directory, and environment.', group: 'config' },
    { id: 'dependencies', label: 'Dependencies', description: 'Select workspace projects that this project depends on.', group: 'global' },
    { id: 'misc', label: 'Misc', description: 'Tools, diagnostics, and settings that do not yet have a dedicated category.', group: 'global' }
  ];
}

function resolveIconDataUri(iconValue: string | undefined, projectDirectory: string): string {
  const raw = (iconValue ?? '').trim();
  if (!raw) {
    return '';
  }
  const normalized = normalizeRuntimePath(raw);
  const candidate = path.isAbsolute(normalized) || path.win32.isAbsolute(normalized)
    ? normalized
    : path.resolve(projectDirectory, normalized);
  if (!fs.existsSync(candidate)) {
    return '';
  }
  try {
    const ext = path.extname(candidate).toLowerCase();
    const mime = ext === '.png'
      ? 'image/png'
      : ext === '.bmp'
        ? 'image/bmp'
        : 'image/x-icon';
    return `data:${mime};base64,${fs.readFileSync(candidate).toString('base64')}`;
  } catch {
    return '';
  }
}

type SelectOption = readonly [value: string, label: string];

function checked(value: boolean): string { return value ? 'checked' : ''; }
function textField(label: string, id: string, value: string, placeholder = '', title = ''): string { return `<label class="field"${title ? ` title="${escapeHtml(title)}"` : ''}><span class="field-heading">${escapeHtml(label)}</span><input id="${escapeHtml(id)}" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}"></label>`; }
function pathControlHtml(label: string, id: string, value: string): string { return `<span class="path-control"><input id="${escapeHtml(id)}" value="${escapeHtml(value)}"><button class="browse" type="button" data-browse-field="${escapeHtml(id)}" title="Browse…" aria-label="Browse ${escapeHtml(label)}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 3.25A1.25 1.25 0 0 1 2.75 2h3.1c.4 0 .77.19 1 .5l.6.8h5.8a1.25 1.25 0 0 1 1.25 1.25v6.7a1.25 1.25 0 0 1-1.25 1.25H2.75a1.25 1.25 0 0 1-1.25-1.25v-8Zm1.25-.1a.1.1 0 0 0-.1.1v1h10.7v-.7a.1.1 0 0 0-.1-.1H6.88l-.95-1.27a.1.1 0 0 0-.08-.03h-3.1Zm-.1 2.25v5.85c0 .06.04.1.1.1h10.5a.1.1 0 0 0 .1-.1V5.4H2.65Z"/></svg></button></span>`; }
function pathField(label: string, id: string, value: string): string { return `<label class="field"><span class="field-heading">${escapeHtml(label)}</span>${pathControlHtml(label, id, value)}</label>`; }
function selectField(label: string, id: string, selected: string, options: SelectOption[]): string { return `<label class="field"><span class="field-heading">${escapeHtml(label)}</span><select id="${escapeHtml(id)}">${selectOptions(options, selected)}</select></label>`; }
function selectOptions(options: SelectOption[], selected: string): string { const values = [...options]; if (selected && !values.some(([value]) => value === selected)) { values.push([selected, `${selected} (existing value)`]); } return values.map(([value, label]) => `<option value="${escapeHtml(value)}" ${value === selected ? 'selected' : ''}>${escapeHtml(label)}</option>`).join(''); }
function escapeHtml(value: string): string { return String(value ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#039;'); }
function stripCodicon(value: string): string { return value.replace(/^\$\([^)]*\)\s*/, ''); }
function normalizeBuildLogDetail(value: string | undefined): 'compact' | 'normal' | 'verbose' { return value === 'compact' || value === 'verbose' ? value : 'normal'; }
function safeScriptJson(value: unknown): string { return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026'); }
function scopeModes(scope: BuildSettingsScope): CviBuildMode[] { return scope === 'all' ? [...ALL_BUILD_MODES] : [scope as CviBuildMode]; }
function scopeLabel(scope: BuildSettingsScope): string {
  if (scope === 'debug') return 'Debug';
  if (scope === 'release') return 'Release';
  if (scope === 'debug64') return 'Debug64';
  if (scope === 'release64') return 'Release64';
  if (scope === 'all') return 'All Configurations';
  if (typeof scope === 'string' && scope.startsWith('custom:')) return `Custom: ${scope.slice(7)}`;
  return String(scope);
}
function scopeChoices(customConfigs: import('../model/cviParser').CviCustomBuildConfig[] = []): Array<{ id: string; label: string; description?: string }> {
  return [
    { id: 'debug', label: 'Debug', description: '32-bit debug configuration' },
    { id: 'release', label: 'Release', description: '32-bit release configuration' },
    { id: 'debug64', label: 'Debug64', description: '64-bit debug configuration' },
    { id: 'release64', label: 'Release64', description: '64-bit release configuration' },
    ...customConfigs.map((c) => ({ id: `custom:${c.name}`, label: `Custom: ${c.name}`, description: `${c.is64Bit ? '64-bit' : '32-bit'} ${c.isRelease ? 'Release' : 'Debug'} custom configuration` })),
    { id: 'all', label: 'All Configurations', description: 'Apply entered values to every build configuration' }
  ];
}
function scopeOptions(selected: BuildSettingsScope, customConfigs: import('../model/cviParser').CviCustomBuildConfig[] = []): string {
  return scopeChoices(customConfigs).map((entry) => `<option value="${entry.id}" ${entry.id === selected ? 'selected' : ''}>${escapeHtml(entry.label)}</option>`).join('');
}
function parseScope(value: unknown, fallback: BuildSettingsScope): BuildSettingsScope {
  if (typeof value === 'string' && (value === 'debug' || value === 'release' || value === 'debug64' || value === 'release64' || value === 'all' || value.startsWith('custom:'))) {
    return value;
  }
  return fallback;
}
async function pickStoredValue(title: string, options: SelectOption[], selected: string): Promise<string | undefined> { const list = [...options]; if (selected && !list.some(([value]) => value === selected)) { list.push([selected, `${selected} (existing value)`]); } const picked = await vscode.window.showQuickPick(list.map(([value, label]) => ({ value, label, description: value === label ? undefined : value })), { title }); return picked?.value; }
function defaultDialogUri(currentValue: string, projectDirectory: string): vscode.Uri { if (!currentValue) { return vscode.Uri.file(projectDirectory); } const normalizedValue = normalizeRuntimePath(currentValue); const resolved = path.isAbsolute(normalizedValue) || path.win32.isAbsolute(normalizedValue) ? normalizedValue : path.resolve(projectDirectory, normalizedValue); if (fs.existsSync(resolved)) { return vscode.Uri.file(resolved); } const directory = path.dirname(resolved); return vscode.Uri.file(fs.existsSync(directory) ? directory : projectDirectory); }
function browseTitle(field: string): string { return ({ outputPath: 'Select output file', iconFile: 'Select application icon file', manifestPath: 'Select manifest file', workingDirectory: 'Select working directory', externalProcessPath: 'Select external executable for DLL debugging' } as Record<string, string>)[field] ?? 'Select file'; }
function outputFilters(targetType: string): Record<string, string[]> { if (targetType === 'Dynamic Link Library') { return { 'Dynamic-link libraries': ['dll'], 'All files': ['*'] }; } if (targetType === 'Static Library') { return { 'Static libraries': ['lib'], 'All files': ['*'] }; } return { Executables: ['exe'], 'All files': ['*'] }; }
function openFilters(field: string): Record<string, string[]> { switch (field) { case 'iconFile': return { Icons: ['ico'], 'All files': ['*'] }; case 'manifestPath': return { Manifest: ['manifest', 'xml'], 'All files': ['*'] }; case 'externalProcessPath': return { Executables: ['exe'], 'All files': ['*'] }; default: return { 'All files': ['*'] }; } }

function portableModulePath(filePath: string, projectDirectory: string): string { const relative = path.relative(projectDirectory, filePath); if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) { return relative.replace(/\//g, '\\'); } return filePath; }

/**
 * Computes the map of per-configuration Target Settings control IDs whose values diverge across
 * the supplied configurations, returning a human-readable per-configuration breakdown for tooltips.
 */
export function computeTargetSettingsDivergence(
  entries: Array<{ label: string; target: CviNativeTargetSettings; settings: CviProjectBuildSettings }>
): Record<string, string> {
  if (entries.length <= 1) {
    return {};
  }
  const fields: Array<[string, (e: { target: CviNativeTargetSettings; settings: CviProjectBuildSettings }) => string | boolean]> = [
    ['outputPath', (e) => e.target.outputPath ?? ''],
    ['applicationTitle', (e) => e.target.applicationTitle ?? ''],
    ['iconFile', (e) => e.target.iconFile ?? ''],
    ['runtimeSupport', (e) => e.target.runtimeSupport ?? ''],
    ['runtimeBinding', (e) => e.target.runtimeBinding ?? ''],
    ['generateSourceDocumentation', (e) => e.target.generateSourceDocumentation ?? ''],
    ['manifestEmbed', (e) => Boolean(e.target.manifestEmbed)],
    ['manifestPath', (e) => e.target.manifestPath ?? ''],
    ['embedProjectUirs', (e) => Boolean(e.target.embedProjectUirs)],
    ['generateMapFile', (e) => Boolean(e.target.generateMapFile)],
    ['createConsoleApplication', (e) => Boolean(e.target.createConsoleApplication)],
    ['embedTimestamp', (e) => Boolean(e.target.embedTimestamp)],
    ['usingLoadExternalModule', (e) => Boolean(e.target.usingLoadExternalModule)],
    ['numericFileVersion', (e) => formatNumericVersionDots(e.target.versionInfo.numericFileVersion)],
    ['numericProductVersion', (e) => formatNumericVersionDots(e.target.versionInfo.numericProductVersion)],
    ['versionComments', (e) => e.target.versionInfo.comments ?? ''],
    ['companyName', (e) => e.target.versionInfo.companyName ?? ''],
    ['fileDescription', (e) => e.target.versionInfo.fileDescription ?? ''],
    ['fileVersion', (e) => e.target.versionInfo.fileVersion ?? ''],
    ['internalName', (e) => e.target.versionInfo.internalName ?? ''],
    ['legalCopyright', (e) => e.target.versionInfo.legalCopyright ?? ''],
    ['legalTrademarks', (e) => e.target.versionInfo.legalTrademarks ?? ''],
    ['originalFilename', (e) => e.target.versionInfo.originalFilename ?? ''],
    ['privateBuild', (e) => e.target.versionInfo.privateBuild ?? ''],
    ['productName', (e) => e.target.versionInfo.productName ?? ''],
    ['productVersion', (e) => e.target.versionInfo.productVersion ?? ''],
    ['specialBuild', (e) => e.target.versionInfo.specialBuild ?? ''],
    ['signEnabled', (e) => Boolean(e.target.signing.enabled)],
    ['signDebugBuild', (e) => Boolean(e.target.signing.signDebugBuild)],
    ['signStore', (e) => e.target.signing.store ?? ''],
    ['signCertificate', (e) => e.target.signing.certificate ?? ''],
    ['signTimestampUrl', (e) => e.target.signing.timestampUrl ?? ''],
    ['signDescriptionUrl', (e) => e.target.signing.descriptionUrl ?? ''],
    ['preBuildActions', (e) => (e.settings.preBuildActions ?? []).join('\n')],
    ['customBuildActions', (e) => (e.settings.customBuildActions ?? []).join('\n')],
    ['postBuildActions', (e) => (e.settings.postBuildActions ?? []).join('\n')],
    ['arguments', (e) => e.settings.run.arguments ?? ''],
    ['workingDirectory', (e) => e.settings.run.workingDirectory ?? ''],
    ['environmentOptions', (e) => e.settings.run.environmentOptions ?? ''],
    ['externalProcessPath', (e) => e.settings.run.externalProcessPath ?? '']
  ];

  const fmt = (v: string | boolean): string =>
    typeof v === 'boolean' ? (v ? 'Enabled' : 'Disabled') : (v === '' ? '(empty)' : v);

  const divergent: Record<string, string> = {};
  for (const [id, getter] of fields) {
    const values = entries.map((entry) => ({ label: entry.label, val: getter(entry) }));
    const distinct = new Set(values.map((v) => JSON.stringify(v.val)));
    if (distinct.size > 1) {
      divergent[id] = `Differs across configurations:\n${values.map((v) => `• ${v.label}: ${fmt(v.val)}`).join('\n')}\nEdit this field to apply a single value to all configurations.`;
    }
  }
  return divergent;
}
