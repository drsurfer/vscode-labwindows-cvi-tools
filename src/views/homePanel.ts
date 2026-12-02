import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CviBuildService } from '../services/cviBuildService';
import { CviInstallationService } from '../services/cviInstallationService';
import { CviWorkspaceService } from '../services/cviWorkspaceService';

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
      if (e.affectsConfiguration('labwindowsCvi.showHomeOnStartup') || e.affectsConfiguration('labwindowsCvi.buildEngine')) {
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
        localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')]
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
    const mode = this.builds.buildMode;
    const activeProjectDetails = activeProject ? this.workspaces.getProject(activeProject) : undefined;
    const extensionVersion = String(this.context.extension?.packageJSON?.version ?? '0.0.0');
    const showAtStartup = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('showHomeOnStartup', true);
    const buildEngine = vscode.workspace.getConfiguration('labwindowsCvi').get<string>('buildEngine', 'ninja');

    this.panel.webview.html = renderHtml({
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
      cspSource: this.panel.webview.cspSource,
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
  cspSource: string;
  buildEngine: string;
}

function renderHtml(state: HomeState): string {
  const nonce = makeNonce();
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

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${state.cspSource} data: https:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>LabWindows/CVI Tools</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body.vscode-light .theme-logo-dark,
    body.vscode-high-contrast-light .theme-logo-dark {
      display: none !important;
    }
    body.vscode-dark .theme-logo-light,
    body.vscode-high-contrast .theme-logo-light {
      display: none !important;
    }
    .theme-logo {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      height: 100%;
    }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      overflow: hidden;
      font-family: var(--vscode-font-family);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
    }

    /* --- TOP HEADER ROW --- */
    .top-header {
      height: 46px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 16px;
      background: var(--vscode-titleBar-activeBackground, #1e1e1e);
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.2));
      user-select: none;
    }
    .header-left {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .header-logo-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      background: transparent;
      color: var(--vscode-foreground);
    }
    .header-logo-badge svg {
      width: 24px;
      height: 24px;
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
    }
    .header-right {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .github-link {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 12px;
      border-radius: 4px;
      font-size: 12px;
      font-weight: 500;
      text-decoration: none;
      color: var(--vscode-foreground);
      background: var(--vscode-button-secondaryBackground, #2d2d2d);
      border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
      cursor: pointer;
      transition: background 0.15s, border-color 0.15s;
    }
    .github-link:hover {
      background: var(--vscode-button-secondaryHoverBackground, #3a3a3a);
      border-color: var(--vscode-focusBorder, #007acc);
    }
    .github-link svg {
      width: 15px;
      height: 15px;
      fill: currentColor;
    }

    /* --- MAIN APP LAYOUT (Sidebar + Content) --- */
    .app-body {
      display: flex;
      height: calc(100% - 46px);
      overflow: hidden;
    }

    /* --- LEFT NAVIGATION RAIL --- */
    .nav-rail {
      width: 72px;
      min-width: 72px;
      background: var(--vscode-sideBar-background, #1e1e1e);
      border-right: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.2));
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 14px 0;
      gap: 10px;
      user-select: none;
    }
    .nav-button {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      width: 60px;
      min-height: 54px;
      height: auto;
      border-radius: 6px;
      border: none;
      background: transparent;
      color: var(--vscode-foreground);
      cursor: pointer;
      transition: background 0.15s, color 0.15s;
      padding: 6px 2px;
    }
    .nav-button:hover:not(.disabled) {
      background: var(--vscode-list-hoverBackground, rgba(255, 255, 255, 0.08));
    }
    .nav-button.active {
      color: #3794ff;
      background: rgba(55, 148, 255, 0.12);
    }
    .nav-button.disabled, button:disabled, select:disabled, input:disabled {
      opacity: 0.35 !important;
      background-color: rgba(0, 0, 0, 0.45) !important;
      color: rgba(255, 255, 255, 0.28) !important;
      cursor: not-allowed !important;
    }
    .nav-button svg {
      width: 22px;
      height: 22px;
    }
    .nav-button span {
      font-size: 11px;
      margin-top: 4px;
      font-weight: 500;
      line-height: 1.15;
    }
    .nav-button span + span {
      margin-top: 1px;
    }

    /* --- SCROLLABLE MAIN CONTENT AREA --- */
    .content-area {
      flex: 1;
      overflow-y: auto;
      padding: 24px 36px 48px;
    }
    .content-container {
      max-width: 1200px;
      margin: 0 auto;
    }

    /* --- WELCOME TITLE ROW --- */
    .welcome-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 22px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.2));
    }
    .welcome-row h1 {
      font-size: 26px;
      font-weight: 600;
      margin: 0;
      letter-spacing: .2px;
    }
    .welcome-row h1 .highlight {
      color: #3794ff;
    }
    .startup-toggle {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      color: var(--vscode-descriptionForeground);
      cursor: pointer;
      user-select: none;
    }
    .startup-toggle input[type="checkbox"] {
      width: 16px;
      height: 16px;
      cursor: pointer;
      accent-color: #3794ff;
    }

    /* --- LOGO & VERSION HERO SECTION (PlatformIO Style) --- */
    .hero-panel {
      display: flex;
      align-items: center;
      gap: 28px;
      padding: 20px 24px;
      background: var(--vscode-sideBar-background, rgba(128, 128, 128, 0.05));
      border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.2));
      border-radius: 8px;
      margin-bottom: 24px;
    }
    .hero-logo-wrapper {
      display: flex;
      flex-direction: column;
      align-items: center;
      flex-shrink: 0;
    }
    .hero-logo-circle, .hero-logo-container {
      width: 74px;
      height: 74px;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .hero-logo-circle svg, .hero-logo-container svg {
      width: 74px;
      height: 74px;
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
    }
    .hero-version-tag {
      margin-top: 9px;
      font-size: 13px;
      color: var(--vscode-descriptionForeground);
      display: flex;
      align-items: center;
    }
    .version-pill {
      display: inline-block;
      padding: 1px 7px;
      border-radius: 4px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
      font-weight: 600;
      color: var(--vscode-foreground);
      background: var(--vscode-textCodeBlock-background, rgba(128, 128, 128, 0.15));
      border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.3));
      margin-left: 5px;
    }
    .hero-description {
      flex: 1;
    }
    .hero-description h2 {
      font-size: 16px;
      margin: 0 0 6px;
      font-weight: 600;
    }
    .hero-description p {
      margin: 0;
      color: var(--vscode-descriptionForeground);
      font-size: 13px;
      line-height: 1.55;
    }

    /* --- CARDS, GRIDS & ACTIONS (Preserved functionality) --- */
    h2 { font-size: 18px; margin: 0; }
    h3 { font-size: 16px; margin: 0 0 7px; }
    p { margin: 0; line-height: 1.55; }
    .muted { color: var(--vscode-descriptionForeground); }
    .section { margin-top: 24px; }
    .section-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
    .section-heading span { color: var(--vscode-descriptionForeground); font-size: 12px; }
    .overview-grid, .tools-grid { display: grid; gap: 12px; }
    .overview-grid { grid-template-columns: repeat(auto-fit, minmax(390px, 1fr)); }
    .tools-grid { grid-template-columns: repeat(auto-fit, minmax(330px, 1fr)); }
    .card { border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.2)); background: var(--vscode-sideBar-background); padding: 17px; border-radius: 8px; min-width: 0; }
    .card-header { display: flex; align-items: center; gap: 11px; margin-bottom: 12px; }
    .card-header > span { margin-left: auto; color: var(--vscode-descriptionForeground); font-size: 12px; }
    .tile-icon { display: grid; place-items: center; flex: 0 0 auto; width: 38px; height: 38px; border-radius: 9px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); font-size: 11px; font-weight: 800; letter-spacing: .3px; }
    .title-stack { min-width: 0; }
    .title-stack strong { display: block; font-size: 15px; overflow-wrap: anywhere; }
    .title-stack small { color: var(--vscode-descriptionForeground); }
    .path { font-family: var(--vscode-editor-font-family); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; color: var(--vscode-descriptionForeground); background: var(--vscode-textCodeBlock-background); border-radius: 4px; padding: 8px 9px; margin: 9px 0 13px; }
    .tag { display: inline-block; border: 1px solid var(--vscode-panel-border); padding: 3px 8px; border-radius: 999px; font-size: 12px; margin-right: 5px; color: var(--vscode-descriptionForeground); }
    .actions { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 13px; }
    button { border: 1px solid var(--vscode-button-border, transparent); background: var(--vscode-button-background); color: var(--vscode-button-foreground); padding: 7px 11px; cursor: pointer; border-radius: 3px; font: inherit; }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
    button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .empty-state { display: grid; grid-template-columns: auto 1fr; gap: 16px; align-items: start; border: 1px dashed var(--vscode-panel-border); background: var(--vscode-sideBar-background); padding: 19px; border-radius: 8px; margin-bottom: 12px; }
    .empty-state p { color: var(--vscode-descriptionForeground); max-width: 840px; }
    .empty-icon { display: grid; place-items: center; width: 56px; height: 56px; border-radius: 12px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); font-size: 15px; font-weight: 800; letter-spacing: .5px; }
    .primary-row button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    .installation-card {
      display: flex;
      flex-direction: column;
      gap: 14px;
      padding: 18px;
    }
    .installation-top-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }
    .installation-meta {
      flex: 1;
      min-width: 250px;
    }
    .installation-binaries {
      display: flex;
      gap: 6px;
      margin-top: 4px;
      flex-wrap: wrap;
    }
    .installation-actions {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      align-items: center;
      margin-top: 0;
    }
    .build-engine-selector {
      display: flex;
      align-items: center;
      gap: 24px;
      margin: 14px 0 16px;
      padding: 12px 16px;
      background: var(--vscode-editor-inactiveSelectionBackground, rgba(128, 128, 128, 0.08));
      border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.2));
      border-radius: 6px;
      flex-wrap: wrap;
    }
    .build-engine-selector-title {
      font-size: 13px;
      font-weight: 600;
      color: var(--vscode-foreground);
      margin-right: 4px;
    }
    .radio-option {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      cursor: pointer;
      user-select: none;
      font-weight: 500;
    }
    .radio-option input[type="radio"] {
      width: 16px;
      height: 16px;
      cursor: pointer;
      accent-color: var(--vscode-button-background, #007acc);
      margin: 0;
    }
    .radio-option:hover {
      color: var(--vscode-focusBorder, #007acc);
    }
    .advanced-tools-accordion {
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
      border-top: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.15));
      padding-top: 10px;
    }
    .advanced-tools-accordion summary {
      cursor: pointer;
      user-select: none;
      outline: none;
      color: var(--vscode-descriptionForeground);
      transition: color 0.15s;
    }
    .advanced-tools-accordion summary:hover {
      color: var(--vscode-foreground);
    }
    .advanced-tools-content {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 8px;
    }
    .mini-btn { font-size: 11px; padding: 2px 8px; }

    @media (max-width: 860px) {
      .hero-panel { flex-direction: column; text-align: center; }
      .welcome-row { flex-direction: column; align-items: flex-start; gap: 12px; }
      .overview-grid, .tools-grid { grid-template-columns: 1fr; }
      .empty-state { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <!-- TOP HEADER ROW -->
  <header class="top-header">
    <div class="header-left">
      <div class="header-logo-badge" title="LabWindows/CVI Tools">
        ${state.logoSvg}
      </div>
      <a class="github-link" data-url="https://github.com/drsurfer/vscode-labwindows-cvi-tools" title="View repository on GitHub">
        <svg viewBox="0 0 16 16">
          <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/>
        </svg>
        GitHub
      </a>
    </div>
  </header>

  <!-- APP BODY (NAV RAIL + MAIN CONTENT) -->
  <div class="app-body">
    <!-- LEFT NAVIGATION RAIL -->
    <nav class="nav-rail" aria-label="Main Navigation">
      <button class="nav-button active" title="Home">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>
          <polyline points="9 22 9 12 15 12 15 22"></polyline>
        </svg>
        <span>Home</span>
      </button>

      <button class="nav-button ${hasProject ? '' : 'disabled'}" ${hasProject ? 'data-command="labwindowsCvi.editTargetSettings"' : ''} title="${hasProject ? 'CVI Target Settings' : 'CVI Target Settings (Disabled: no active project)'}">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="3"></circle>
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
        </svg>
        <span>Target</span>
        <span>Settings</span>
      </button>
    </nav>

    <!-- MAIN SCROLLABLE CONTENT -->
    <main class="content-area">
      <div class="content-container">
        <!-- WELCOME & STARTUP TOGGLE ROW -->
        <div class="welcome-row">
          <h1>Welcome to <span class="highlight">LabWindows/CVI Tools</span></h1>
          <label class="startup-toggle" title="Open this home page automatically whenever VS Code opens">
            <input type="checkbox" id="showAtStartup" ${state.showAtStartup ? 'checked' : ''} />
            <span>Show at startup</span>
          </label>
        </div>

        <!-- HERO PANEL WITH LOGO & VERSION -->
        <div class="hero-panel">
          <div class="hero-logo-wrapper">
            <div class="hero-logo-circle" title="LabWindows/CVI Tools">
              ${state.logoSvg}
            </div>
            <div class="hero-version-tag">
              Tools <span class="version-pill">${state.extensionVersion}</span>
            </div>
          </div>
          <div class="hero-description">
            <h2>Modern CVI Development in Visual Studio Code</h2>
            <p>Manage LabWindows/CVI workspaces and projects, native builds, integrated debug and more...</p>
          </div>
        </div>

        <!-- WORKSPACE AND PROJECT OVERVIEW -->
        <section class="section">
          <div class="section-heading">
            <h2>Active Project</h2>
            
          </div>
          ${emptyState}
          <div class="overview-grid">
            <article class="card">
              <div class="card-header">
                <div class="tile-icon">PRJ</div>
                <div class="title-stack">
                  <small>Active project</small>
                  <strong>${projectName}</strong>
                </div>
              </div>
              <div class="path">${projectPath}</div>
              <span class="tag">${mode}</span><span class="tag">${targetType}</span>
              ${projectActions}
            </article>
            
            <article class="card">
              <div class="card-header">
                <div class="tile-icon">CWS</div>
                <div class="title-stack">
                  <small>Workspace</small>
                  <strong>${workspaceName}</strong>
                </div>
                <span>${escapeHtml(projectCountLabel)}</span>
              </div>
              <div class="path">${workspacePath}</div>
              ${workspaceActions}
            </article>
          </div>
        </section>

        <!-- LIBRARIES AND REUSABLE TOOLS -->
        <section class="section">
          <div class="section-heading">
            <h2>Libraries and reusable development tools</h2>
            <span>CVI API explorer, templates and snippets</span>
          </div>
          <div class="tools-grid">
            <article class="card">
              <div class="card-header">
                <div class="tile-icon">LIB</div>
                <div class="title-stack">
                  <small>CVI libraries</small>
                  <strong>Embedded CVI function explorer</strong>
                </div>
              </div>
              <p class="muted">Browse CVI APIs, search symbols and open parameterized prototype pages from the CVI Libraries view.</p>
              <div class="actions">
                <button data-command="labwindowsCvi.library.findFunction">Find symbol</button>
                <button class="secondary" data-command="labwindowsCvi.library.reloadPacks">Reload pack</button>
              </div>
            </article>

            <article class="card">
              <div class="card-header">
                <div class="tile-icon">TPL</div>
                <div class="title-stack">
                  <small>Templates and snippets</small>
                  <strong>CVI starter files and reusable fragments</strong>
                </div>
              </div>
              <p class="muted">Create .c, .h, .uir, DLL and error-management baselines, or insert snippets at the active cursor position.</p>
              <div class="actions">
                <button data-command="labwindowsCvi.createNewFile">Create file</button>
                <button class="secondary" data-command="labwindowsCvi.insertSnippet">Insert snippet</button>
                <button class="secondary" data-command="labwindowsCvi.manageFileTemplates">Manage templates</button>
                <button class="secondary" data-command="labwindowsCvi.manageSnippets">Manage snippets</button>
              </div>
            </article>
          </div>
        </section>

        <!-- INSTALLATION SETTINGS -->
        <section class="section">
          <div class="section-heading">
            <h2>LabWindows/CVI installation &amp; build engine</h2>
            <span>Compiler, native IDE, discrete Ninja build and environment configuration</span>
          </div>
          <article class="card installation-card">
            <div class="installation-top-row">
              <div class="installation-meta">
                <div class="card-header">
                  <div class="tile-icon">CFG</div>
                  <div class="title-stack">
                    <small>Selected installation</small>
                    <strong>${installationLabel}</strong>
                  </div>
                </div>
                <div class="path">${installation}</div>
                <div class="installation-binaries">
                  <span class="tag">${compiler}</span>
                  <span class="tag">${ide}</span>
                </div>
              </div>
              <div class="installation-actions">
                <button data-command="labwindowsCvi.configureInstallation">Select installation</button>
                <button class="secondary" data-command="labwindowsCvi.checkPrerequisites" title="Run Environment Doctor to verify CVI, Ninja, GDB and C/C++ extension">Check prerequisites</button>
              </div>
            </div>

            <div class="build-engine-selector">
              <span class="build-engine-selector-title">Build engine:</span>
              <label class="radio-option" title="Use official NI monolithic batch build driver (Compile.exe)">
                <input type="radio" name="buildEngineRadio" value="compileDriver" ${!isNinja ? 'checked' : ''} />
                <span>Compile.Exe (legacy method)</span>
              </label>
              <label class="radio-option" title="Use fast discrete build engine via Ninja, Clang 3.3, Resource Compiler, and Cvilink">
                <input type="radio" name="buildEngineRadio" value="ninja" ${isNinja ? 'checked' : ''} />
                <span>Ninja build</span>
              </label>
            </div>

            <details class="advanced-tools-accordion">
              <summary>IntelliSense maintenance tools ▾</summary>
              <div class="advanced-tools-content">
                <span class="muted" style="margin-right: 6px;">C/C++ IntelliSense helpers:</span>
                <button class="secondary mini-btn" data-command="labwindowsCvi.syncCppTools" title="Synchronize include paths and defines with Microsoft C/C++ extension">Sync IntelliSense</button>
                <button class="secondary mini-btn" data-command="labwindowsCvi.diagnoseCppTools" title="Inspect C/C++ extension configuration and include paths">Diagnose</button>
                <button class="secondary mini-btn" data-command="labwindowsCvi.repairCppToolsProvider" title="Re-register the custom CVI IntelliSense configuration provider">Repair provider</button>
              </div>
            </details>
          </article>
        </section>
      </div>
    </main>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();

    // Command buttons
    document.querySelectorAll('[data-command]').forEach((button) => {
      button.addEventListener('click', () => {
        const cmd = button.getAttribute('data-command');
        if (cmd) {
          vscode.postMessage({ command: cmd });
        }
      });
    });

    // External URL links
    document.querySelectorAll('[data-url]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        const url = el.getAttribute('data-url');
        if (url) {
          vscode.postMessage({ command: 'openUrl', value: url });
        }
      });
    });

    // Build engine radio change handler
    document.querySelectorAll('input[name="buildEngineRadio"]').forEach((radio) => {
      radio.addEventListener('change', (e) => {
        if (e.target.checked) {
          vscode.postMessage({
            command: 'setBuildEngine',
            value: e.target.value
          });
        }
      });
    });

    // Show at startup checkbox
    const showAtStartupCheckbox = document.getElementById('showAtStartup');
    if (showAtStartupCheckbox) {
      showAtStartupCheckbox.addEventListener('change', (e) => {
        vscode.postMessage({ command: 'toggleShowAtStartup', value: e.target.checked });
      });
    }
  </script>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function makeNonce(): string {
  const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let index = 0; index < 32; index += 1) {
    result += characters.charAt(Math.floor(Math.random() * characters.length));
  }
  return result;
}



