import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CviBuildOptions, CviParser } from '../model/cviParser';
import { CviBuildMode, CviWorkspaceProjectRef } from '../model/types';
import { CVI_WARNING_CATALOG, CviWarningItem, CviWarningLevel, getDefaultWarningsForLevel } from '../model/cviWarningCatalog';
import { CviWorkspaceService } from '../services/cviWorkspaceService';
import { CviCppToolsService } from '../services/cviCppToolsService';
import { normalizeRuntimePath } from '../utils/pathUtils';
import { escapeHtml } from '../utils/textUtils';
import { renderWebviewTemplate, safeScriptJson, webviewLocalResourceRoots } from '../utils/webviewUtils';

type BuildOptionsScope = CviBuildMode | 'all' | string;

const ALL_BUILD_MODES: CviBuildMode[] = ['debug', 'release', 'debug64', 'release64'];

const OPTIMIZATION_OPTIONS: [string, string][] = [
  ['No optimizations', 'No optimizations (level 0)'],
  ['Optimize for speed (level 1)', 'Optimize for speed (level 1)'],
  ['Optimize for speed (level 2)', 'Optimize for speed (level 2)'],
  ['Optimize for size', 'Optimize for size']
];

const DEBUGGING_LEVEL_OPTIONS: [string, string][] = [
  ['None', 'No run-time checking'],
  ['Standard', 'Standard'],
  ['Extended', 'Extended']
];

const PROFILING_OPTIONS: [string, string][] = [
  ['Disabled', 'Disabled'],
  ['Function Profiling', 'Function Profiling']
];

const WARNING_LEVEL_OPTIONS: [CviWarningLevel, string][] = [
  ['None', 'None (no warnings)'],
  ['Common', 'Common'],
  ['Extended', 'Extended'],
  ['All', 'All']
];

export class BuildOptionsPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private projectRef?: CviWorkspaceProjectRef;
  private selectedScope: BuildOptionsScope = 'debug';

  constructor(
    private readonly workspaces: CviWorkspaceService,
    private readonly parser: CviParser,
    private readonly cppTools?: CviCppToolsService,
    private readonly onDidSave?: () => void,
    private readonly extensionUri?: vscode.Uri
  ) {}

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
  }

  show(projectRef?: CviWorkspaceProjectRef): void {
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing CVI project is selected.');
      return;
    }
    this.projectRef = ref;
    if (!this.panel) {
      this.selectedScope = this.workspaces.currentWorkspace ? this.buildMode : 'debug';
      this.panel = vscode.window.createWebviewPanel(
        'labwindowsCvi.buildOptions',
        'CVI Project Build Options',
        vscode.ViewColumn.Active,
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: webviewLocalResourceRoots(this.extensionUri)
        }
      );
      this.panel.onDidDispose(() => {
        this.panel = undefined;
        this.projectRef = undefined;
      });
      this.panel.webview.onDidReceiveMessage((message) => void this.handleMessage(message));
    }
    this.panel.title = `CVI Build Options — ${ref.name}`;
    this.panel.webview.html = this.render(ref);
    this.panel.reveal(vscode.ViewColumn.Active);
  }

  update(): void {
    if (this.panel && this.projectRef?.exists) {
      this.panel.webview.html = this.render(this.projectRef);
    }
  }


  private mutate(ref: CviWorkspaceProjectRef, scope: BuildOptionsScope, fn: (opt: CviBuildOptions) => void): void {
    const modes = scope === 'all' ? ALL_BUILD_MODES : [scope];
    const workspacePath = this.workspaces.currentWorkspace?.path;
    for (const m of modes) {
      const opt = this.parser.getNativeBuildOptions(ref.absolutePath, workspacePath, m);
      fn(opt);
      this.parser.setNativeBuildOptions(ref.absolutePath, workspacePath, m, opt);
    }
    this.cppTools?.requestSync(this.workspaces.currentWorkspace);
    this.update();
  }

  private get buildMode(): CviBuildMode {
    return vscode.workspace.getConfiguration('labwindowsCvi').get<CviBuildMode>('buildMode', 'debug');
  }

  private representativeMode(scope: BuildOptionsScope): CviBuildMode | string {
    return scope === 'all' ? this.buildMode : scope;
  }

  private async handleMessage(message: any): Promise<void> {
    if (!this.projectRef?.exists) return;
    const ref = this.projectRef;
    const workspacePath = this.workspaces.currentWorkspace?.path;

    if (message.command === 'changeScope') {
      this.selectedScope = message.scope;
      this.update();
      return;
    }

    if (message.command === 'browsePrecompiledFile') {
      const selected = await vscode.window.showOpenDialog({
        title: 'Select precompiled include file',
        defaultUri: vscode.Uri.file(path.dirname(ref.absolutePath)),
        filters: { 'Header Files': ['h', 'hh', 'hpp'] },
        canSelectMany: false
      });
      if (selected?.[0] && this.panel) {
        this.panel.webview.postMessage({ command: 'setPrecompiledFile', path: selected[0].fsPath });
      }
      return;
    }

    if (message.command === 'save') {
      try {
        const payload: CviBuildOptions & { buildEngine?: string } = message.options;
        if (payload.buildEngine === 'ninja' || payload.buildEngine === 'compileDriver') {
          const currentEngine = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('buildEngine');
          if (currentEngine !== payload.buildEngine) {
            await vscode.workspace.getConfiguration('labwindowsCvi').update('buildEngine', payload.buildEngine, vscode.ConfigurationTarget.Global);
          }
        }
        const customConfigs = this.parser.getCustomConfigurations(ref.absolutePath, workspacePath);
        const modes: Array<CviBuildMode | string> =
          this.selectedScope === 'all'
            ? [...ALL_BUILD_MODES, ...customConfigs.map((c) => `custom:${c.name}`)]
            : [this.selectedScope];
        for (const mode of modes) {
          const currentOpt = this.parser.getNativeBuildOptions(ref.absolutePath, workspacePath, mode);
          const isModeRelease = mode === 'release' || mode === 'release64' || (typeof mode === 'string' && mode.startsWith('custom:') && (customConfigs.find(c => `custom:${c.name}` === mode)?.isRelease ?? false));

          const targetPayload: CviBuildOptions = {
            ...currentOpt,
            ...payload,
            requirePrototypes: payload.requirePrototypes ?? currentOpt.requirePrototypes,
            requireReturnValues: payload.requireReturnValues ?? currentOpt.requireReturnValues,
            uninitializedLocalsCompile: payload.uninitializedLocalsCompile ?? currentOpt.uninitializedLocalsCompile,
            // Enforce configuration-dependent invariants
            optimizationLevel: isModeRelease ? payload.optimizationLevel : 'No optimizations',
            profiling: isModeRelease ? 'Disabled' : payload.profiling,
            debuggingLevel: isModeRelease ? 'None' : payload.debuggingLevel,
            detectUninitializedLocalsRuntime: isModeRelease ? false : payload.detectUninitializedLocalsRuntime
          };

          this.parser.setNativeBuildOptions(ref.absolutePath, workspacePath, mode, targetPayload);
        }
        this.cppTools?.requestSync(this.workspaces.currentWorkspace);
        this.onDidSave?.();
        this.panel?.webview.postMessage({ command: 'saved' });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.panel?.webview.postMessage({ command: 'saveError', error: msg });
      }
    }
  }

  private render(ref: CviWorkspaceProjectRef): string {
    const scope = this.selectedScope;
    const mode = this.representativeMode(scope);
    const workspacePath = this.workspaces.currentWorkspace?.path;
    const options = this.parser.getNativeBuildOptions(ref.absolutePath, workspacePath, mode);
    const customConfigs = this.parser.getCustomConfigurations(ref.absolutePath, workspacePath);
    const is64 = mode.endsWith('64') || (typeof mode === 'string' && mode.startsWith('custom:') && (customConfigs.find(c => `custom:${c.name}` === mode)?.is64Bit ?? false));
    const isRelease = mode === 'release' || mode === 'release64' || (typeof mode === 'string' && mode.startsWith('custom:') && (customConfigs.find(c => `custom:${c.name}` === mode)?.isRelease ?? false));
    const effectiveOpt = isRelease ? options.optimizationLevel : 'No optimizations';
    const effectiveProfile = isRelease ? 'Disabled' : options.profiling;
    const effectiveDebugLevel = isRelease ? 'None' : options.debuggingLevel;
    const effectiveUninitRuntime = isRelease ? false : options.detectUninitializedLocalsRuntime;
    const hostCores = Math.max(1, os.cpus()?.length || 4);
    const buildEngine = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('buildEngine', 'ninja');
    const isNinja = buildEngine === 'ninja';
    let currentConcurrent = options.concurrentCompiles || hostCores;
    if (currentConcurrent < 1 || currentConcurrent > hostCores) {
      currentConcurrent = hostCores;
    }

    const scopeOptionsHtml = [
      `<option value="debug" ${scope === 'debug' ? 'selected' : ''}>Debug (x86)</option>`,
      `<option value="release" ${scope === 'release' ? 'selected' : ''}>Release (x86)</option>`,
      `<option value="debug64" ${scope === 'debug64' ? 'selected' : ''}>Debug (x64)</option>`,
      `<option value="release64" ${scope === 'release64' ? 'selected' : ''}>Release (x64)</option>`,
      ...customConfigs.map((c) => `<option value="custom:${escapeHtml(c.name)}" ${scope === `custom:${c.name}` ? 'selected' : ''}>${escapeHtml(c.name)} (${c.is64Bit ? 'x64' : 'x86'} ${c.isRelease ? 'Release' : 'Debug'})</option>`),
      `<option value="all" ${scope === 'all' ? 'selected' : ''}>All configurations</option>`
    ].join('');

    const callingConvOptionsHtml = [
      `<option value="cdecl" ${options.callingConvention === 'cdecl' ? 'selected' : ''}>_cdecl</option>`,
      `<option value="stdcall" ${options.callingConvention === 'stdcall' ? 'selected' : ''}>__stdcall</option>`
    ].join('');

    const optimizationOptionsHtml = OPTIMIZATION_OPTIONS
      .map(([val, label]) => `<option value="${escapeHtml(val)}" ${(effectiveOpt === val || (!isRelease && val === 'No optimizations')) ? 'selected' : ''}>${escapeHtml(label)}</option>`)
      .join('');

    const profilingOptionsHtml = PROFILING_OPTIONS
      .map(([val, label]) => `<option value="${escapeHtml(val)}" ${(effectiveProfile === val || (isRelease && val === 'Disabled')) ? 'selected' : ''}>${escapeHtml(label)}</option>`)
      .join('');

    const debugLevelOptionsHtml = DEBUGGING_LEVEL_OPTIONS
      .map(([val, label]) => `<option value="${escapeHtml(val)}" ${(effectiveDebugLevel === val || (isRelease && val === 'None')) ? 'selected' : ''}>${escapeHtml(label)}</option>`)
      .join('');

    const warningLevelOptionsHtml = WARNING_LEVEL_OPTIONS
      .map(([val, label]) => `<option value="${escapeHtml(val)}" ${options.selectedWarningLevel === val ? 'selected' : ''}>${escapeHtml(label)}</option>`)
      .join('');

    const initialState = {
      catalog: CVI_WARNING_CATALOG,
      selectedWarningLevel: options.selectedWarningLevel,
      disabledWarningIds: options.disabledWarningIds,
      errorWarningIds: options.errorWarningIds,
      hostCores,
      isRelease
    };

    const webview = this.panel?.webview ?? ({
      cspSource: 'vscode-webview:',
      asWebviewUri: (uri: vscode.Uri) => uri
    } as unknown as vscode.Webview);

    return renderWebviewTemplate(webview, this.extensionUri, 'build-options', {
      PROJECT_NAME: escapeHtml(ref.name),
      SCOPE_OPTIONS: scopeOptionsHtml,
      CALLING_CONV_DISABLED: is64 ? 'disabled' : '',
      CALLING_CONV_OPTIONS: callingConvOptionsHtml,
      STACK_RESERVE: String(options.stackReserve),
      STACK_COMMIT: String(options.stackCommit),
      IMAGE_BASE_ADDRESS: escapeHtml(options.imageBaseAddress),
      OPTIMIZATION_DISABLED: !isRelease ? 'disabled' : '',
      OPTIMIZATION_OPTIONS: optimizationOptionsHtml,
      PROFILING_DISABLED: isRelease ? 'disabled' : '',
      PROFILING_OPTIONS: profilingOptionsHtml,
      DEBUG_LEVEL_DISABLED: isRelease ? 'disabled' : '',
      DEBUG_LEVEL_OPTIONS: debugLevelOptionsHtml,
      DETECT_UNINIT_CHECKED: (effectiveUninitRuntime && effectiveDebugLevel !== 'None' && !isRelease) ? 'checked' : '',
      DETECT_UNINIT_DISABLED: (isRelease || effectiveDebugLevel === 'None') ? 'disabled' : '',
      C99_CHECKED: options.enableC99 ? 'checked' : '',
      OPENMP_CHECKED: options.enableOpenMP ? 'checked' : '',
      PRECOMPILED_CHECKED: options.compileWithPrecompiledInclude ? 'checked' : '',
      PRECOMPILED_FILE: escapeHtml(options.precompiledIncludeFile),
      NINJA_CHECKED: isNinja ? 'checked' : '',
      LEGACY_CHECKED: !isNinja ? 'checked' : '',
      HOST_CORES: String(hostCores),
      CURRENT_CONCURRENT: String(currentConcurrent),
      COMPILER_DEFINES: escapeHtml(options.compilerDefines),
      WARNING_LEVEL_OPTIONS: warningLevelOptionsHtml,
      UNREF_CHECKED: options.enableUnreferencedIdentifiersWarning ? 'checked' : '',
      PTR_MISMATCH_CHECKED: options.enablePointerMismatchWarning ? 'checked' : '',
      UNREACHABLE_CHECKED: options.enableUnreachableCodeWarning ? 'checked' : '',
      ASSIGN_COND_CHECKED: options.enableAssignmentInConditionalWarning ? 'checked' : '',
      SHOW_FLAGS_CHECKED: options.showWarningFlagsInBuildOutput ? 'checked' : '',
      INITIAL_STATE: safeScriptJson(initialState)
    });
  }
}
