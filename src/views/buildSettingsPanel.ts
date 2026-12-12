import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CviNativeTargetSettings, CviParser } from '../model/cviParser';
import { configSuffix } from '../model/cviIniUtils';
import { formatNumericVersionDots, normalizeImportLibBaseName, resolveDllImportLibFilename } from '../model/cviTargetSettings';
import { resolveCviVersionProfile } from '../model/cviVersionProfile';
import { CviBuildMode, CviWorkspaceProjectRef } from '../model/types';
import { CviInstallationService } from '../services/cviInstallationService';
import { CviProjectBuildSettings, CviProjectSettingsService } from '../services/cviProjectSettingsService';
import { CviWorkspaceService } from '../services/cviWorkspaceService';
import { normalizeRuntimePath } from '../utils/pathUtils';
import { escapeHtml } from '../utils/textUtils';
import { renderWebviewTemplate, safeScriptJson, webviewLocalResourceRoots } from '../utils/webviewUtils';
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

const WHERE_TO_COPY_DLL_OPTIONS: SelectOption[] = [
  ['Do not copy', 'Do not copy'],
  ['Windows system directory', 'Windows system directory'],
  ['IVI standard root directory', 'IVI standard root directory'],
  ['VXIplug&play directory', 'VXIplug&play directory'],
  ['IVI standard root directory + VXIplug&play directory', 'IVI standard root directory + VXIplug&play directory'],
  ['Custom directory', 'Custom directory']
];

const UNSUPPORTED_NINJA_TOOLTIP = 'Not supported in Ninja Build';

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
    private readonly installations?: CviInstallationService,
    private readonly extensionUri?: vscode.Uri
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
            event.affectsConfiguration('labwindowsCvi.buildLogDetail') ||
            event.affectsConfiguration('labwindowsCvi.buildEngine')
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
      this.panel = vscode.window.createWebviewPanel('labwindowsCvi.targetSettings', 'CVI Project Target Settings', viewCol, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: webviewLocalResourceRoots(this.extensionUri)
      });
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
      let targetTypeChanged = false;
      if (!isProjectChanged) {
        try {
          const effectiveScope = this.selectedScope === 'all' ? this.representativeMode('all') : this.selectedScope;
          const latestTargetType = this.parser.getNativeTargetSettings(ref.absolutePath, effectiveScope).targetType;
          targetTypeChanged = Boolean(this.lastLoadedTarget && latestTargetType !== this.lastLoadedTarget.targetType);
        } catch {
          targetTypeChanged = false;
        }
      }
      if (isProjectChanged || targetTypeChanged) {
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
      if (this.lastLoadedTarget && latestTarget.targetType !== this.lastLoadedTarget.targetType) {
        this.update();
        return;
      }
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
    const buildEngine = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('buildEngine', 'ninja') === 'compileDriver' ? 'legacy' : 'ninja';
    void this.panel.webview.postMessage({
      type: 'updateConfigurations',
      options: scopeChoices(customConfigs),
      selectedScope: this.selectedScope,
      scopeLabel: scopeLabel(this.selectedScope),
      buildLogDetail: detail,
      buildEngine,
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
        const targetSettings = message.nativeTarget as Partial<CviNativeTargetSettings>;
        if (typeof message.targetType === 'string') {
          targetSettings.targetType = message.targetType;
        }
        if (typeof targetSettings.importLibBaseName === 'string') {
          targetSettings.importLibBaseName = normalizeImportLibBaseName(targetSettings.importLibBaseName);
        }

        const mergedNativeForSnapshot: CviNativeTargetSettings = {
          ...(this.lastLoadedTarget ?? {} as CviNativeTargetSettings),
          ...targetSettings,
          versionInfo: {
            ...(this.lastLoadedTarget?.versionInfo ?? {} as CviNativeTargetSettings['versionInfo']),
            ...(targetSettings.versionInfo ?? {})
          },
          signing: {
            ...(this.lastLoadedTarget?.signing ?? {} as CviNativeTargetSettings['signing']),
            ...(targetSettings.signing ?? {})
          }
        };
        const mergedSettingsForSnapshot: CviProjectBuildSettings = {
          ...(this.lastLoadedSettings ?? settings),
          ...settings,
          run: settings.run ?? this.lastLoadedSettings?.run ?? {
            arguments: '',
            workingDirectory: '',
            environmentOptions: '',
            externalProcessPath: ''
          }
        };

        const key = `${this.projectRef.absolutePath.toLowerCase()}::${scope}`;
        const prev = this.lastSavedSnapshot?.key === key ? this.lastSavedSnapshot : undefined;
        const nativeJson = JSON.stringify(mergedNativeForSnapshot);
        const actionsJson = JSON.stringify({
          preBuildActions: mergedSettingsForSnapshot.preBuildActions,
          customBuildActions: mergedSettingsForSnapshot.customBuildActions,
          postBuildActions: mergedSettingsForSnapshot.postBuildActions
        });
        const dependenciesJson = JSON.stringify(mergedSettingsForSnapshot.dependencies);
        const runJson = JSON.stringify(mergedSettingsForSnapshot.run);
        const detail = normalizeBuildLogDetail(typeof message.buildLogDetail === 'string' ? message.buildLogDetail : undefined);

        const isAllScope = scope === 'all';
        const nativeDirty = !prev || isAllScope || nativeJson !== prev.nativeJson;
        const actionsDirty = !prev || isAllScope || actionsJson !== prev.actionsJson;
        const dependenciesDirty = !prev || dependenciesJson !== prev.dependenciesJson;
        const runDirty = Boolean(settings.run) && (!prev || isAllScope || runJson !== prev.runJson);
        const targetTypeChanged = !prev || (targetSettings.targetType ?? '') !== prev.targetType;
        const outputPathChanged = !prev || (targetSettings.outputPath ?? '') !== prev.outputPath;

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
            mergedSettingsForSnapshot,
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
          targetType: mergedNativeForSnapshot.targetType ?? '',
          outputPath: mergedNativeForSnapshot.outputPath ?? '',
          nativeJson,
          actionsJson,
          dependenciesJson,
          runJson,
          buildLogDetail: detail
        };
        this.lastLoadedTarget = JSON.parse(nativeJson) as CviNativeTargetSettings;
        this.lastLoadedSettings = JSON.parse(JSON.stringify(mergedSettingsForSnapshot)) as CviProjectBuildSettings;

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
      customDirectoryToCopyDll: target.customDirectoryToCopyDll,
      workingDirectory: projectSettings.run.workingDirectory,
      externalProcessPath: projectSettings.run.externalProcessPath
    };
    if (!(field in currentValues)) {
      return;
    }
    const currentValue = currentValues[field];
    const defaultUri = defaultDialogUri(currentValue, projectDirectory);
    let selected: vscode.Uri | undefined;

    if (field === 'workingDirectory' || field === 'customDirectoryToCopyDll') {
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
    const isStaticLib = target.targetType === 'Static Library';
    const isDll = target.targetType === 'Dynamic Link Library';
    const isLegacyEngine = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('buildEngine', 'ninja') === 'compileDriver';
    const defaultImportLibName = resolveDllImportLibFilename(target.outputPath);
    const displayImportLibValue = target.useDefaultImportLibBaseName ? defaultImportLibName : (target.importLibBaseName || '');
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
    this.activePageId = defaultPageId;
    const defaultPageMeta = settingsPages.find((p) => p.id === defaultPageId) ?? settingsPages[0];
    const renderNavButton = (page: SettingsPageMeta): string => {
      return `<button type="button" class="page-tab ${page.id === defaultPageId ? 'active' : ''}" data-settings-page-target="${escapeHtml(page.id)}" title="${escapeHtml(page.description)}"><span>${escapeHtml(page.label)}</span></button>`;
    };
    const configNavHtml = settingsPages.filter((p) => p.group === 'config').map(renderNavButton).join('');
    const globalNavHtml = settingsPages.filter((p) => p.group === 'global').map(renderNavButton).join('');
    const pageNavigation = `<div class="nav-group">${configNavHtml}</div><div class="nav-group nav-group-global">${globalNavHtml}</div>`;
    const firstPageSectionHtml = isStaticLib
      ? `<section id="section-library" data-settings-section data-settings-page="library" data-settings-title="Library" class="card wide"><h2>Library</h2><div class="stack">${pathField('Library file', 'outputPath', target.outputPath)}</div></section>`
      : isDll
        ? `<section id="section-dynamic-library" data-settings-section data-settings-page="dynamic-library" data-settings-title="Dynamic Library" class="card wide"><h2>Dynamic Library</h2><div class="stack">${pathField('DLL file', 'outputPath', target.outputPath, 'The name of the DLL file.')}<div class="muted" style="margin-top:-6px">The name of the DLL file.</div><label class="check"><input id="useDefaultImportLibBaseName" type="checkbox" ${checked(target.useDefaultImportLibBaseName)}> Use default import library</label>${textField('Import library', 'importLibBaseName', displayImportLibValue, defaultImportLibName, 'Import library file name only (no path). When Use default import library is checked, uses the DLL name with .lib extension.')}${selectField('Where to copy DLL', 'whereToCopyDll', target.whereToCopyDll, WHERE_TO_COPY_DLL_OPTIONS)}<div id="customCopyDllRow">${pathField('Custom copy DLL', 'customDirectoryToCopyDll', target.customDirectoryToCopyDll)}</div></div></section><section id="section-import-lib-paths" data-settings-section data-settings-page="dynamic-library" data-settings-title="Import Library Additional Paths" class="card wide"><div style="margin-bottom:10px"><h2 style="margin-bottom:2px">Import Library Additional Paths</h2><div class="subtitle unsupported-tag" style="margin-left:0" title="${escapeHtml(UNSUPPORTED_NINJA_TOOLTIP)}">TbD:Unsupported</div></div><div class="section-body stack" style="gap:4px"><label class="check"><input id="useIviSubdirectoriesForImportLibraries" type="checkbox" ${checked(target.useIviSubdirectoriesForImportLibraries)}> Use IVI subdirectories</label><label class="check"><input id="useVxiPnpSubdirectoriesForImportLibraries" type="checkbox" ${checked(target.useVxiPnpSubdirectoriesForImportLibraries)}> Use VXIplug&amp;play subdirectories</label></div></section>`
        : `<section id="section-application" data-settings-section data-settings-page="application" data-settings-title="Application" class="card wide"><h2>Application settings</h2><div class="stack">${pathField('Application file', 'outputPath', target.outputPath)}${textField('Application title', 'applicationTitle', target.applicationTitle)}<div class="field"><label for="iconFile">Application icon file</label><div class="icon-row">${pathControlHtml('Application icon file', 'iconFile', target.iconFile)}<div id="iconPreviewBox" class="icon-preview-box ${iconPreviewDataUri ? '' : 'hidden'}" title="32x32 icon preview"><img id="iconPreview" width="32" height="32" alt="Application icon preview" src="${escapeHtml(iconPreviewDataUri)}"></div></div></div></div></section>`;
    const nonLibSectionsHtml = isStaticLib
      ? ''
      : `<section id="section-target-creation" data-settings-section data-settings-page="runtime" data-settings-title="Target creation options" class="card wide target-nonlib"><h2>Runtime options</h2><div class="section-body stack"><div class="two">${selectField('Run-time support', 'runtimeSupport', target.runtimeSupport, RUNTIME_SUPPORT_OPTIONS)}${selectField('Run-time engine binding', 'runtimeBinding', target.runtimeBinding, runtimeBindingOptions)}</div><label class="field"><span class="field-heading"><span>Generate help from source ${unsupportedTag()}</span></span><select id="generateSourceDocumentation">${selectOptions(SOURCE_DOCUMENTATION_OPTIONS, target.generateSourceDocumentation)}</select></label><label class="check"><input id="manifestEmbed" type="checkbox" ${checked(target.manifestEmbed)}> Embed manifest</label><div id="manifestPathRow">${pathField('Manifest file', 'manifestPath', target.manifestPath)}</div><div class="stack" style="gap:4px"><label class="check"><input id="embedProjectUirs" type="checkbox" ${checked(target.embedProjectUirs)}> Embed project .UIRs</label><label class="check"><input id="generateMapFile" type="checkbox" ${checked(target.generateMapFile)}> Generate map file ${unsupportedTag()}</label><label class="check target-exe"><input id="createConsoleApplication" type="checkbox" ${checked(target.createConsoleApplication)}> Create console application</label><label class="check"><input id="embedTimestamp" type="checkbox" ${checked(target.embedTimestamp)}> Embed timestamp</label></div></div></section>
<section id="loadExternalModuleSection" data-settings-section data-settings-page="runtime" data-settings-title="LoadExternalModule options" class="card wide target-nonlib"><h2>LoadExternalModule options ${unsupportedTag()}</h2><div class="section-body"><p class="muted warning">Compatibility option retained by CVI. Enable the option, then add <code>.lib</code> or <code>.obj</code> modules. The preview is saved in the native <code>[Modules Forced Into Executable]</code> section.</p><p class="muted warning conditional-note">Unavailable when run-time support is set to Instrument driver only.</p><label class="check"><input id="usingLoadExternalModule" type="checkbox" ${checked(target.usingLoadExternalModule)}> Enable LoadExternalModule</label><input id="forcedModules" type="hidden" value="${escapeHtml(target.forcedModules.join('\n'))}"><div class="module-toolbar"><button id="addForcedModules" class="secondary" type="button">Add files to ${target.targetType === 'Dynamic Link Library' ? 'DLL' : 'executable'}…</button><button id="addForcedModuleName" class="secondary" type="button">Add module name…</button></div><div id="forcedModulesPreview" class="module-list"></div></div></section>
<section id="section-version" data-settings-section data-settings-page="version" data-settings-title="Version information" class="card wide"><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:12px;flex-wrap:wrap;"><h2 style="margin:0;">Version information</h2><div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;"><label class="check-inline" title="Expand all %... substitution macros in place (read-only preview)"><input id="previewSubstitutions" type="checkbox"> Preview substitutions</label><button id="macroReferenceBtn" class="secondary" type="button" title="View available version substitution macros">Macro Reference…</button></div></div><div class="section-body two">${textField('Numeric file version', 'numericFileVersion', displayNumFileVer, '1.0.0.0', '4-part version (n.n.n.n). Append + to auto-increment on successful Release builds (e.g. 1.0+.0.0+).')}${textField('Numeric product version', 'numericProductVersion', displayNumProdVer, '1.0.0.0', '4-part version (n.n.n.n). Append + to auto-increment on successful Release builds (e.g. 1.0+.0.0+).')}${textField('Comments', 'versionComments', target.versionInfo.comments)}${textField('Company name', 'companyName', target.versionInfo.companyName)}${textField('File description', 'fileDescription', target.versionInfo.fileDescription)}${textField('File version', 'fileVersion', target.versionInfo.fileVersion)}${textField('Internal name', 'internalName', target.versionInfo.internalName)}${textField('Legal copyright', 'legalCopyright', target.versionInfo.legalCopyright)}${textField('Legal trademarks', 'legalTrademarks', target.versionInfo.legalTrademarks)}${textField('Original filename', 'originalFilename', target.versionInfo.originalFilename)}${textField('Private build', 'privateBuild', target.versionInfo.privateBuild)}${textField('Product name', 'productName', target.versionInfo.productName)}${textField('Product version', 'productVersion', target.versionInfo.productVersion)}${textField('Special build', 'specialBuild', target.versionInfo.specialBuild)}</div></section>
<div id="macroReferenceDialog" class="dialog-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="macroReferenceTitle"><div class="dialog-card" style="max-width:720px;max-height:85vh;overflow-y:auto;"><h3 id="macroReferenceTitle">LabWindows/CVI Version Substitution Macros</h3><p class="muted" style="margin-bottom:12px;">Use these macro variables and date/time format specifiers in version strings. Check <strong>Preview substitutions</strong> to evaluate them in place using current values, or uncheck it to return to templates. Add <code>+</code> to numeric version fields (e.g. <code>1.0.0+.0+</code>) to auto-increment on successful Release builds; prefix numeric date/time specifiers with <code>#</code> (e.g. <code>%#S</code>, <code>%#m</code>) to omit leading zeros.</p><table style="width:100%;border-collapse:collapse;font-size:12px;line-height:1.45;"><thead><tr style="text-align:left;border-bottom:1px solid var(--vscode-widget-border);"><th style="padding:6px;">Macro</th><th style="padding:6px;">Description</th></tr></thead><tbody><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%company</td><td style="padding:4px 6px;">Organization/company name licensed for LabWindows/CVI${macroEnv.companyName ? ` (currently "${escapeHtml(macroEnv.companyName)}")` : ' (currently empty)'}.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%application</td><td style="padding:4px 6px;">The Application title specified in Application settings, or target basename if empty.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%basename</td><td style="padding:4px 6px;">The target filename, without dot and file extension.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%filename</td><td style="padding:4px 6px;">The target filename.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%user</td><td style="padding:4px 6px;">The Windows username of the current user.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%configname</td><td style="padding:4px 6px;">The name of the configuration (e.g. Debug, Release, Test).</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%rel_dbg</td><td style="padding:4px 6px;">The configuration mode (Release or Debug) of the application.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%arch</td><td style="padding:4px 6px;">The bitness (x86 or x64) of the application.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%f1 - %f4</td><td style="padding:4px 6px;">1st through 4th pre-increment fields of numeric file version (e.g. 1, 2, 3, 4 from 1.2.3.4).</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%p1 - %p4</td><td style="padding:4px 6px;">1st through 4th pre-increment fields of numeric product version (e.g. 1, 0, 0, 0).</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%cvi_year</td><td style="padding:4px 6px;">The year-based version of LabWindows/CVI used to build the project.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%cvi_ver</td><td style="padding:4px 6px;">The numerical version of LabWindows/CVI used to build the project (${escapeHtml(macroEnv.cviVer)}).</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%H, %I, %M, %S, %nf, %p</td><td style="padding:4px 6px;">Time fields: 24h hour (00–23), 12h hour (01–12), minute (00–59), second (00–59), fractional seconds (1–20 digits, default 3), AM/PM.</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%Y, %y, %m, %b, %B, %d, %j</td><td style="padding:4px 6px;">Date fields: 4-digit year, 2-digit year (00–99), month (01–12 / short / full name), day of month (01–31), day of year (001–366).</td></tr><tr style="border-bottom:1px solid rgba(128,128,128,0.15);"><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%a, %A, %w, %U, %W</td><td style="padding:4px 6px;">Weekday (short / full / 0–6 with Sunday=0) and week of year (00–53, Sunday-first <code>%U</code> or Monday-first <code>%W</code>).</td></tr><tr><td style="padding:4px 6px;font-family:monospace;font-weight:bold;">%x, %X, %c, %z, %Z, %%</td><td style="padding:4px 6px;">OS locale date, time, date+time, timezone abbreviation/name, literal <code>%</code>, and <code>%#...</code> to strip leading zeros.</td></tr></tbody></table><div class="dialog-actions" style="margin-top:16px;"><button id="closeMacroRefDialog" type="button">Close</button></div></div></div>
<section id="section-signing" data-settings-section data-settings-page="version" data-settings-title="Signing information" class="card wide target-nonlib"><h2>Signing information ${unsupportedTag()}</h2><div class="section-body"><label class="check"><input id="signEnabled" type="checkbox" ${checked(target.signing.enabled)}> Sign target</label><div id="signingDetailsBlock" class="nested-controls"><label class="check"><input id="signDebugBuild" type="checkbox" ${checked(target.signing.signDebugBuild)}> Sign debug build</label><div class="two">${textField('Certificate store', 'signStore', target.signing.store)}${textField('Certificate', 'signCertificate', target.signing.certificate)}${textField('Timestamp URL', 'signTimestampUrl', target.signing.timestampUrl)}${textField('Description URL', 'signDescriptionUrl', target.signing.descriptionUrl)}</div></div></div></section>`;
    const runSectionHtml = isStaticLib
      ? ''
      : `<section id="runOptionsSection" data-settings-section data-settings-page="run" data-settings-title="Run and debug command line" class="card wide target-nonlib"><h2>Run and debug command line</h2><div class="fields">${textField('Command line arguments','arguments',settings.run.arguments,'--option value')}${pathField('Working directory','workingDirectory',settings.run.workingDirectory)}${textField('Environment options','environmentOptions',settings.run.environmentOptions,'NAME=value;OTHER=value')}<div id="externalProcessPathRow" class="target-dll">${pathField('External executable for DLL debugging','externalProcessPath',settings.run.externalProcessPath)}</div></div><p class="muted target-dll">DLL targets are not launched directly. These fields are used when an external host executable loads the DLL.</p></section>`;
    const scopeHintText = mode === 'all'
      ? (Object.keys(divergentFields).length > 0
          ? 'Highlighted fields differ across configurations and stay preserved unless edited.'
          : 'Entered values apply to all standard and custom configurations.')
      : `Editing ${escapeHtml(scopeLabel(mode))} configuration only.`;

    const initialState = {
      settingsPages,
      forcedModules: target.forcedModules,
      bindingOptions: {
        Executable: EXE_RUNTIME_BINDING_OPTIONS,
        'Dynamic Link Library': DLL_RUNTIME_BINDING_OPTIONS,
        'Static Library': []
      },
      renderedScope: mode,
      previewBaseMode: representativeMode,
      previewConfigNameValue: previewConfigName,
      winRegional: winRegional ?? {},
      divergentFields,
      currentTargetType: target.targetType,
      customImportLibBaseName: target.importLibBaseName || '',
      currentScopeLabel: scopeLabel(mode),
      initialTargetPage: initialPage ?? null,
      fallbackFirstPage,
      defaultExeName: `${ref.name}.exe`,
      user: process.env.USERNAME || process.env.USER || '',
      companyName: macroEnv.companyName,
      cviYear: macroEnv.cviYear,
      cviVer: macroEnv.cviVer
    };

    const webview = this.panel?.webview ?? ({
      cspSource: 'vscode-webview:',
      asWebviewUri: (uri: vscode.Uri) => uri
    } as unknown as vscode.Webview);

    return renderWebviewTemplate(webview, this.extensionUri, 'build-settings', {
      TARGET_TYPE: escapeHtml(target.targetType),
      ENGINE: isLegacyEngine ? 'legacy' : 'ninja',
      PROJECT_PATH: escapeHtml(ref.absolutePath),
      PROJECT_NAME: escapeHtml(ref.name),
      SCOPE_OPTIONS: scopeOptions(mode, customConfigs),
      SCOPE_HINT: scopeHintText,
      PAGE_NAVIGATION: pageNavigation,
      PAGE_TITLE: escapeHtml(defaultPageMeta.label),
      PAGE_DESCRIPTION: escapeHtml(defaultPageMeta.description),
      FIRST_PAGE_SECTION_HTML: firstPageSectionHtml,
      NON_LIB_SECTIONS_HTML: nonLibSectionsHtml,
      PRE_BUILD_ACTIONS: escapeHtml(settings.preBuildActions.join('\n')),
      CUSTOM_BUILD_ACTIONS: escapeHtml(settings.customBuildActions.join('\n')),
      POST_BUILD_ACTIONS: escapeHtml(settings.postBuildActions.join('\n')),
      RUN_SECTION_HTML: runSectionHtml,
      DEPENDENCIES_HTML: dependencies,
      BUILD_LOG_DETAIL_FIELD: selectField('Build log detail', 'buildLogDetail', buildLogDetail, logDetailOptions),
      INITIAL_STATE: safeScriptJson(initialState)
    });
  }
}

function pagesForTargetType(targetType: string): SettingsPageMeta[] {
  if (targetType === 'Static Library') {
    return [
      { id: 'library', label: 'Library', description: 'Static library output path.', group: 'config' },
      { id: 'build', label: 'Build steps', description: 'Pre-build, custom-build and post-build actions.', group: 'config' },
      { id: 'dependencies', label: 'Project Dependencies', description: 'Select workspace projects that this project depends on.', group: 'global' },
      { id: 'misc', label: 'Misc', description: 'Tools, diagnostics, and settings that do not yet have a dedicated category.', group: 'global' }
    ];
  }
  const isDll = targetType === 'Dynamic Link Library';
  return [
    isDll
      ? { id: 'dynamic-library', label: 'Dynamic Library', description: 'DLL output path, Import library, DLL copy.', group: 'config' }
      : { id: 'application', label: 'Application', description: 'Executable output path, application title, and icon.', group: 'config' },
    { id: 'runtime', label: 'Run-time', description: 'Run-time support, binding, manifest, and executable options.', group: 'config' },
    { id: 'version', label: 'Version & Signing', description: 'Windows version resource and signing metadata.', group: 'config' },
    { id: 'build', label: 'Build steps', description: 'Pre-build, custom-build and post-build actions.', group: 'config' },
    { id: 'run', label: 'Run & Debug', description: 'Command line arguments, working directory, and environment.', group: 'config' },
    { id: 'dependencies', label: 'Project Dependencies', description: 'Select workspace projects that this project depends on.', group: 'global' },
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

function unsupportedTag(): string { return `<span class="unsupported-tag" title="${escapeHtml(UNSUPPORTED_NINJA_TOOLTIP)}">TbD:Unsupported</span>`; }
function checked(value: boolean): string { return value ? 'checked' : ''; }
function textField(label: string, id: string, value: string, placeholder = '', title = ''): string { return `<label class="field"${title ? ` title="${escapeHtml(title)}"` : ''}><span class="field-heading">${escapeHtml(label)}</span><input id="${escapeHtml(id)}" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}"></label>`; }
function pathControlHtml(label: string, id: string, value: string, placeholder = ''): string { return `<span class="path-control"><input id="${escapeHtml(id)}" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}"><button class="browse" type="button" data-browse-field="${escapeHtml(id)}" title="Browse…" aria-label="Browse ${escapeHtml(label)}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 3.25A1.25 1.25 0 0 1 2.75 2h3.1c.4 0 .77.19 1 .5l.6.8h5.8a1.25 1.25 0 0 1 1.25 1.25v6.7a1.25 1.25 0 0 1-1.25 1.25H2.75a1.25 1.25 0 0 1-1.25-1.25v-8Zm1.25-.1a.1.1 0 0 0-.1.1v1h10.7v-.7a.1.1 0 0 0-.1-.1H6.88l-.95-1.27a.1.1 0 0 0-.08-.03h-3.1Zm-.1 2.25v5.85c0 .06.04.1.1.1h10.5a.1.1 0 0 0 .1-.1V5.4H2.65Z"/></svg></button></span>`; }
function pathField(label: string, id: string, value: string, placeholder = ''): string { return `<label class="field"><span class="field-heading">${escapeHtml(label)}</span>${pathControlHtml(label, id, value, placeholder)}</label>`; }
function selectField(label: string, id: string, selected: string, options: SelectOption[]): string { return `<label class="field"><span class="field-heading">${escapeHtml(label)}</span><select id="${escapeHtml(id)}">${selectOptions(options, selected)}</select></label>`; }
function selectOptions(options: SelectOption[], selected: string): string { const values = [...options]; if (selected && !values.some(([value]) => value === selected)) { values.push([selected, `${selected} (existing value)`]); } return values.map(([value, label]) => `<option value="${escapeHtml(value)}" ${value === selected ? 'selected' : ''}>${escapeHtml(label)}</option>`).join(''); }
function stripCodicon(value: string): string { return value.replace(/^\$\([^)]*\)\s*/, ''); }
function normalizeBuildLogDetail(value: string | undefined): 'compact' | 'normal' | 'verbose' { return value === 'compact' || value === 'verbose' ? value : 'normal'; }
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
function browseTitle(field: string): string { return ({ outputPath: 'Select output file', iconFile: 'Select application icon file', manifestPath: 'Select manifest file', customDirectoryToCopyDll: 'Select directory to copy DLL', workingDirectory: 'Select working directory', externalProcessPath: 'Select external executable for DLL debugging' } as Record<string, string>)[field] ?? 'Select file'; }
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
    ['useDefaultImportLibBaseName', (e) => Boolean(e.target.useDefaultImportLibBaseName)],
    ['importLibBaseName', (e) => e.target.importLibBaseName ?? ''],
    ['whereToCopyDll', (e) => e.target.whereToCopyDll ?? 'Do not copy'],
    ['customDirectoryToCopyDll', (e) => e.target.customDirectoryToCopyDll ?? ''],
    ['useIviSubdirectoriesForImportLibraries', (e) => Boolean(e.target.useIviSubdirectoriesForImportLibraries)],
    ['useVxiPnpSubdirectoriesForImportLibraries', (e) => Boolean(e.target.useVxiPnpSubdirectoriesForImportLibraries)],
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
