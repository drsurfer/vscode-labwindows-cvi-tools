import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { formatConfigurationLabel } from '../services/cviBuildDiagnostics';
import { CviBuildService } from '../services/cviBuildService';
import { CviInstallationService } from '../services/cviInstallationService';
import { CviWorkspaceService } from '../services/cviWorkspaceService';
import { escapeHtml } from '../utils/textUtils';
import { renderWebviewTemplate, webviewLocalResourceRoots } from '../utils/webviewUtils';

export class HomePanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly workspaces: CviWorkspaceService,
    private readonly builds: CviBuildService,
    private readonly installations: CviInstallationService
  ) {
    this.disposables.push(this.workspaces.onDidChange(() => this.update()));
    this.disposables.push(vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration('labwindowsCvi.showHomeOnStartup') ||
        e.affectsConfiguration('labwindowsCvi.buildEngine') ||
        e.affectsConfiguration('labwindowsCvi.buildMode') ||
        e.affectsConfiguration('labwindowsCvi.customBuildConfiguration')
      ) {
        this.update();
      }
    }));
  }

  dispose(): void {
    this.panel?.dispose();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  isOpen(): boolean {
    if (this.panel) {
      return true;
    }
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (tab.input instanceof vscode.TabInputWebview && tab.input.viewType === 'labwindowsCvi.home') {
          return true;
        }
        if (tab.input && typeof tab.input === 'object' && 'viewType' in tab.input && (tab.input as any).viewType === 'labwindowsCvi.home') {
          return true;
        }
      }
    }
    return false;
  }

  attach(panel: vscode.WebviewPanel): void {
    if (this.panel && this.panel !== panel) {
      panel.dispose();
      return;
    }
    this.panel = panel;
    this.panel.webview.options = {
      enableScripts: true,
      localResourceRoots: webviewLocalResourceRoots(this.context.extensionUri)
    };
    this.configurePanel();
    this.update();
  }

  show(options?: { preserveFocus?: boolean }): void {
    if (this.panel) {
      this.panel.reveal(this.panel.viewColumn ?? vscode.ViewColumn.One, options?.preserveFocus);
      this.update();
      return;
    }

    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const isHome = (tab.input instanceof vscode.TabInputWebview && tab.input.viewType === 'labwindowsCvi.home') ||
          (tab.input && typeof tab.input === 'object' && 'viewType' in tab.input && (tab.input as any).viewType === 'labwindowsCvi.home');
        if (isHome) {
          if (options?.preserveFocus) {
            return;
          }
          void vscode.window.tabGroups.close(tab);
        }
      }
    }

    this.panel = vscode.window.createWebviewPanel(
      'labwindowsCvi.home',
      'LW/CVI Tools Home',
      { viewColumn: vscode.ViewColumn.One, preserveFocus: options?.preserveFocus ?? false },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: webviewLocalResourceRoots(this.context.extensionUri)
      }
    );
    this.configurePanel();
    this.update();
  }

  showOnStartup(): void {
    if (this.isOpen()) {
      return;
    }
    this.show({ preserveFocus: true });
  }

  private configurePanel(): void {
    if (!this.panel) {
      return;
    }
    this.updateTabIcon();
    this.panel.onDidDispose(() => { this.panel = undefined; });
    this.panel.webview.onDidReceiveMessage(async (message: { command?: string; value?: any }) => {
      if (!message.command) {
        return;
      }
      if (message.command === 'toggleShowAtStartup') {
        const newValue = Boolean(message.value);
        await vscode.workspace.getConfiguration('labwindowsCvi').update('showHomeOnStartup', newValue, vscode.ConfigurationTarget.Global);
        this.update();
        return;
      }
      if (message.command === 'setBuildEngine') {
        const engine = message.value === 'compileDriver' ? 'compileDriver' : 'ninja';
        await vscode.workspace.getConfiguration('labwindowsCvi').update('buildEngine', engine, vscode.ConfigurationTarget.Global);
        const label = engine === 'ninja' ? 'Ninja (Discrete Clang/RC/Cvilink)' : 'Compile.exe (Legacy NI driver)';
        vscode.window.showInformationMessage(`LabWindows/CVI: Active build engine changed to ${label}.`);
        this.update();
        return;
      }
      if (message.command === 'openUrl' && typeof message.value === 'string') {
        await vscode.env.openExternal(vscode.Uri.parse(message.value));
        return;
      }
      await vscode.commands.executeCommand(message.command);
      this.update();
    });
  }

  private updateTabIcon(): void {
    if (!this.panel) {
      return;
    }
    const mediaDir = path.join(this.context.extensionPath, 'media');
    const heroLight = path.join(mediaDir, 'cvi-tools-hero-light.svg');
    const heroDark = path.join(mediaDir, 'cvi-tools-hero-dark.svg');
    const heroDefault = path.join(mediaDir, 'cvi-tools-hero.svg');
    const fallback = path.join(mediaDir, 'cvi-tools.svg');
    const legacy = path.join(mediaDir, 'cvi.svg');

    let defaultFile = 'cvi-tools-hero.svg';
    if (!fs.existsSync(heroDefault)) {
      if (fs.existsSync(fallback)) {
        defaultFile = 'cvi-tools.svg';
      } else if (fs.existsSync(legacy)) {
        defaultFile = 'cvi.svg';
      }
    }

    const defaultUri = vscode.Uri.joinPath(this.context.extensionUri, 'media', defaultFile);
    const lightUri = fs.existsSync(heroLight)
      ? vscode.Uri.joinPath(this.context.extensionUri, 'media', 'cvi-tools-hero-light.svg')
      : defaultUri;
    const darkUri = fs.existsSync(heroDark)
      ? vscode.Uri.joinPath(this.context.extensionUri, 'media', 'cvi-tools-hero-dark.svg')
      : defaultUri;

    this.panel.iconPath = { light: lightUri, dark: darkUri };
  }

  private loadLogoSvg(): string {
    const mediaDir = path.join(this.context.extensionPath, 'media');
    const heroLight = path.join(mediaDir, 'cvi-tools-hero-light.svg');
    const heroDark = path.join(mediaDir, 'cvi-tools-hero-dark.svg');
    const heroDefault = path.join(mediaDir, 'cvi-tools-hero.svg');
    const fallback = path.join(mediaDir, 'cvi-tools.svg');
    const legacy = path.join(mediaDir, 'cvi.svg');

    const cleanSvg = (raw: string): string => {
      return raw
        .replace(/<\?xml[\s\S]*?\?>/i, '')
        .replace(/<!DOCTYPE[\s\S]*?>/i, '')
        .trim();
    };

    try {
      const hasLight = fs.existsSync(heroLight);
      const hasDark = fs.existsSync(heroDark);

      if (hasLight && hasDark) {
        const lightSvg = cleanSvg(fs.readFileSync(heroLight, 'utf8'));
        const darkSvg = cleanSvg(fs.readFileSync(heroDark, 'utf8'));
        return `<span class="theme-logo theme-logo-light">${lightSvg}</span><span class="theme-logo theme-logo-dark">${darkSvg}</span>`;
      }
      if (fs.existsSync(heroDefault)) {
        const defaultSvg = cleanSvg(fs.readFileSync(heroDefault, 'utf8'));
        return `<span class="theme-logo">${defaultSvg}</span>`;
      }
      if (fs.existsSync(fallback)) {
        const fallbackSvg = cleanSvg(fs.readFileSync(fallback, 'utf8'));
        return `<span class="theme-logo">${fallbackSvg}</span>`;
      }
      if (fs.existsSync(legacy)) {
        const legacySvg = cleanSvg(fs.readFileSync(legacy, 'utf8'));
        return `<span class="theme-logo">${legacySvg}</span>`;
      }
    } catch {
      // Fallback below
    }

    return '<svg viewBox="0 0 24 24" fill="currentColor"><path fill-rule="evenodd" d="M4 3h16a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm1 4h5v2H7v6h3v2H5V7Zm6 0h2l1.5 6L16 7h2l-2.5 10h-2L11 7Zm8 0h2v10h-2V7Z"/></svg>';
  }

  update(): void {
    if (!this.panel) {
      return;
    }
    this.updateTabIcon();
    const workspace = this.workspaces.currentWorkspace;
    const activeProject = this.workspaces.activeProjectRef;
    const installation = this.installations.getActiveInstallation(workspace?.cviDir);
    const installationLabel = installation
      ? (installation.version ? `LabWindows/CVI ${installation.version}` : (installation.label || 'LabWindows/CVI'))
      : 'No LabWindows/CVI installation selected';
    const cfg = vscode.workspace.getConfiguration('labwindowsCvi');
    const customConfig = cfg.get<string>('customBuildConfiguration', '').trim();
    const mode = formatConfigurationLabel(this.builds.buildMode, customConfig);
    const activeProjectDetails = activeProject ? this.workspaces.getProject(activeProject) : undefined;
    const extensionVersion = String(this.context.extension?.packageJSON?.version ?? '0.0.0');
    const showAtStartup = cfg.get<boolean>('showHomeOnStartup', true);
    const buildEngine = cfg.get<string>('buildEngine', 'ninja');

    this.panel.webview.html = renderHtml(this.panel.webview, this.context.extensionUri, {
      workspace: workspace?.path,
      workspaceName: workspace?.name,
      projectCount: workspace?.projects.length ?? 0,
      projectName: activeProject?.name,
      projectPath: activeProject?.absolutePath,
      targetType: activeProjectDetails?.targetType,
      installation: installation?.root,
      installationLabel,
      compiler: installation?.compileExe,
      ide: installation?.ideExe,
      mode,
      extensionVersion,
      showAtStartup,
      hasProject: Boolean(activeProject?.absolutePath),
      logoSvg: this.loadLogoSvg(),
      buildEngine
    });
  }
}

interface HomeState {
  workspace?: string;
  workspaceName?: string;
  projectCount: number;
  projectName?: string;
  projectPath?: string;
  targetType?: string;
  installation?: string;
  installationLabel?: string;
  compiler?: string;
  ide?: string;
  mode: string;
  extensionVersion: string;
  showAtStartup: boolean;
  hasProject: boolean;
  logoSvg: string;
  buildEngine: string;
}

function renderHtml(webview: vscode.Webview, extensionUri: vscode.Uri, state: HomeState): string {
  const isNinja = state.buildEngine === 'ninja';
  const hasWorkspace = Boolean(state.workspace);
  const hasProject = state.hasProject;
  const workspaceName = escapeHtml(state.workspaceName ?? 'No workspace loaded');
  const workspacePath = escapeHtml(state.workspace ?? 'Open an existing .cws/.prj file or create a new workspace.');
  const projectName = escapeHtml(state.projectName ?? 'No project loaded');
  const projectPath = escapeHtml(state.projectPath ?? 'Load or create a CVI project to enable build, run and file-generation actions.');
  const installation = escapeHtml(state.installation ?? 'No LabWindows/CVI installation selected');
  const installationLabel = escapeHtml(state.installationLabel ?? 'LabWindows/CVI');
  const compiler = escapeHtml(state.compiler ? path.basename(state.compiler) : 'compile.exe not detected');
  const ide = escapeHtml(state.ide ? path.basename(state.ide) : 'cvi.exe not detected');
  const mode = escapeHtml(state.mode);
  const targetType = escapeHtml(state.targetType ?? 'No target');
  const projectCountLabel = `${state.projectCount} project${state.projectCount === 1 ? '' : 's'}`;

  const emptyState = !hasProject ? `
      <div class="empty-state">
        <div class="empty-icon">CVI</div>
        <div>
          <h3>No project loaded</h3>
          <p>Open an existing LabWindows/CVI workspace or create a new project. The selected folder will also be added to the standard VS Code Explorer for IntelliSense.</p>
          <div class="actions primary-row">
            <button data-command="labwindowsCvi.openWorkspace">Open workspace</button>
            <button data-command="labwindowsCvi.createWorkspaceProject">Create workspace and project</button>
            <button data-command="labwindowsCvi.configureInstallation">Select CVI installation</button>
          </div>
        </div>
      </div>` : '';

  const workspaceActions = hasWorkspace ? `
        <div class="actions">
          <button data-command="labwindowsCvi.openWorkspace">Open workspace</button>
          <button class="secondary" data-command="labwindowsCvi.createWorkspaceProject">New...</button>
        </div>` : '';

  const isExeTarget = state.targetType === 'Executable';
  const projectActions = hasProject ? `
        <div class="actions project-actions">
          <button data-command="labwindowsCvi.chooseBuildAction">Build / Rebuild / Clean</button>
          <button class="secondary ${isExeTarget ? '' : 'disabled'}" ${isExeTarget ? 'data-command="labwindowsCvi.run"' : 'disabled title="Run is available only for Executable targets"'}>Run</button>
          <button class="secondary" data-command="labwindowsCvi.chooseRunAction">Run options</button>
          <button class="secondary" data-command="labwindowsCvi.selectBuildMode">Build mode</button>
          <button class="secondary" data-command="labwindowsCvi.editTargetSettings">Target settings</button>
          <button class="secondary" data-command="labwindowsCvi.editBuildOptions">Build options</button>
        </div>` : '';

  return renderWebviewTemplate(webview, extensionUri, 'home', {
    LOGO_SVG: state.logoSvg,
    NAV_SETTINGS_CLASS: hasProject ? '' : 'disabled',
    NAV_SETTINGS_ATTRS: hasProject ? 'data-command="labwindowsCvi.editTargetSettings"' : '',
    NAV_SETTINGS_TITLE: hasProject ? 'CVI Target Settings' : 'CVI Target Settings (Disabled: no active project)',
    SHOW_AT_STARTUP_CHECKED: state.showAtStartup ? 'checked' : '',
    EXTENSION_VERSION: escapeHtml(state.extensionVersion),
    EMPTY_STATE: emptyState,
    PROJECT_NAME: projectName,
    PROJECT_PATH: projectPath,
    MODE: mode,
    TARGET_TYPE: targetType,
    PROJECT_ACTIONS: projectActions,
    WORKSPACE_NAME: workspaceName,
    PROJECT_COUNT_LABEL: escapeHtml(projectCountLabel),
    WORKSPACE_PATH: workspacePath,
    WORKSPACE_ACTIONS: workspaceActions,
    INSTALLATION_LABEL: installationLabel,
    INSTALLATION: installation,
    COMPILER: compiler,
    IDE: ide,
    LEGACY_CHECKED: !isNinja ? 'checked' : '',
    NINJA_CHECKED: isNinja ? 'checked' : ''
  });
}



