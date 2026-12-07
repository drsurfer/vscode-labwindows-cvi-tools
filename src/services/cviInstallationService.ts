import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CviInstallation } from '../model/types';
import { probeCviCompanyName } from '../utils/cviCompanyProbe';
import {
  describeCviInstallation,
  hasFullDevelopmentSystemLicense,
  scanCviInstallations,
  uniqueWin32Paths
} from '../utils/cviInstallationDiscovery';

export { hasFullDevelopmentSystemLicense };

const CONFIG_SECTION = 'labwindowsCvi';
const INSTALLATION_CACHE_TTL_MS = 10_000;
const COMPANY_BY_INSTALLATION_KEY = 'labwindowsCvi.companyByInstallation';

function normalizeInstallationKey(root: string): string {
  return path.win32.normalize(root).toLowerCase();
}

export class CviInstallationService {
  private readonly describeCache = new Map<string, { expiresAt: number; value: CviInstallation }>();
  private readonly inFlightCompanyProbes = new Map<string, Promise<string | undefined>>();
  private scanCache: { expiresAt: number; value: CviInstallation[] } | undefined;

  constructor(
    private readonly output: vscode.OutputChannel,
    private readonly context?: vscode.ExtensionContext
  ) {}

  invalidateCache(): void {
    this.describeCache.clear();
    this.scanCache = undefined;
  }

  get configuration(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration(CONFIG_SECTION);
  }

  private getStoredCompanyMap(): Record<string, string> {
    return this.context?.globalState.get<Record<string, string>>(COMPANY_BY_INSTALLATION_KEY, {}) ?? {};
  }

  /**
   * Returns the persisted `%company` string for `installation` (or `undefined` if not yet probed).
   */
  getCompanyName(installation?: CviInstallation): string | undefined {
    if (!installation) {
      return undefined;
    }
    if (installation.companyName !== undefined) {
      return installation.companyName;
    }
    const stored = this.getStoredCompanyMap()[normalizeInstallationKey(installation.root)];
    return typeof stored === 'string' ? stored : undefined;
  }

  private attachPersistedMetadata(installation: CviInstallation): CviInstallation {
    const companyName = this.getStoredCompanyMap()[normalizeInstallationKey(installation.root)];
    return typeof companyName === 'string'
      ? { ...installation, companyName }
      : installation;
  }

  describe(root: string, source: CviInstallation['source']): CviInstallation {
    const key = `${source}|${normalizeInstallationKey(root)}`;
    const now = Date.now();
    const cached = this.describeCache.get(key);
    if (cached && now < cached.expiresAt) {
      return this.attachPersistedMetadata(cached.value);
    }
    const described = this.attachPersistedMetadata(describeCviInstallation(root, source));
    this.describeCache.set(key, { expiresAt: now + INSTALLATION_CACHE_TTL_MS, value: described });
    return described;
  }

  getConfiguredInstallations(): CviInstallation[] {
    const roots = this.configuration.get<string[]>('installations', []);
    return uniqueWin32Paths(roots).filter((root) => fs.existsSync(root)).map((root) => this.describe(root, 'configured'));
  }

  scanInstallations(): CviInstallation[] {
    const now = Date.now();
    if (this.scanCache && now < this.scanCache.expiresAt) {
      return this.scanCache.value.map((inst) => this.attachPersistedMetadata(inst));
    }
    const scanned = scanCviInstallations().map((inst) => this.attachPersistedMetadata(inst));
    this.scanCache = { expiresAt: now + INSTALLATION_CACHE_TTL_MS, value: scanned };
    return scanned;
  }

  getKnownInstallations(workspaceCviDir?: string): CviInstallation[] {
    const configured = this.getConfiguredInstallations();
    const scanned = this.scanInstallations();
    const workspace = workspaceCviDir && fs.existsSync(workspaceCviDir) ? [this.describe(workspaceCviDir, 'workspace')] : [];
    const merged = [...workspace, ...configured, ...scanned];
    const byRoot = new Map<string, CviInstallation>();
    for (const installation of merged) {
      const key = normalizeInstallationKey(installation.root);
      if (!byRoot.has(key)) {
        byRoot.set(key, this.attachPersistedMetadata(installation));
      }
    }
    return [...byRoot.values()];
  }

  getActiveInstallation(workspaceCviDir?: string): CviInstallation | undefined {
    const selectedRoot = this.configuration.get<string>('activeInstallation', '').trim();
    if (selectedRoot) {
      const selected = this.describe(selectedRoot, 'configured');
      if (fs.existsSync(selected.root)) {
        return selected;
      }
    }

    if (workspaceCviDir && fs.existsSync(workspaceCviDir)) {
      return this.describe(workspaceCviDir, 'workspace');
    }

    return this.getKnownInstallations()[0];
  }

  /**
   * Probes `%company` by compiling a disposable temporary CVI project via `compile.exe`
   * and persists the result per installation in `context.globalState`.
   */
  async probeAndPersistCompanyName(
    installation: CviInstallation,
    options?: { showProgress?: boolean }
  ): Promise<string | undefined> {
    const key = normalizeInstallationKey(installation.root);
    const existing = this.inFlightCompanyProbes.get(key);
    if (existing) {
      return existing;
    }

    const executeProbe = async (): Promise<string | undefined> => {
      const run = () => probeCviCompanyName(installation);
      const result = options?.showProgress
        ? await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: 'LabWindows/CVI: Detecting installation metadata (%company)...',
              cancellable: false
            },
            run
          )
        : await run();

      if (result.ok) {
        const value = result.companyName ?? '';
        const updatedMap = {
          ...this.getStoredCompanyMap(),
          [key]: value
        };
        await this.context?.globalState.update(COMPANY_BY_INSTALLATION_KEY, updatedMap);
        this.invalidateCache();
        return value;
      }
      if (result.error) {
        this.output.appendLine(`[CVI] Company probe skipped/failed for ${installation.root}: ${result.error}`);
      }
      return undefined;
    };

    const promise = executeProbe().finally(() => {
      this.inFlightCompanyProbes.delete(key);
    });
    this.inFlightCompanyProbes.set(key, promise);
    return promise;
  }

  /**
   * Warms active installation PE file version metadata at extension startup and probes `%company`
   * once if no value has been persisted for that installation yet.
   */
  async initializeStartupMetadata(workspaceCviDir?: string, onUpdated?: () => void): Promise<void> {
    const active = this.getActiveInstallation(workspaceCviDir);
    if (!active) {
      return;
    }
    const storedMap = this.getStoredCompanyMap();
    const key = normalizeInstallationKey(active.root);
    if (storedMap[key] !== undefined || !active.compileExe) {
      return;
    }
    const probed = await this.probeAndPersistCompanyName(active, { showProgress: false });
    if (probed !== undefined) {
      onUpdated?.();
    }
  }

  async selectInstallation(workspaceCviDir?: string): Promise<CviInstallation | undefined> {
    const installations = this.getKnownInstallations(workspaceCviDir);
    const choices: Array<vscode.QuickPickItem & { installation?: CviInstallation; manual?: boolean }> = installations.map((installation) => ({
      label: installation.label,
      description: installation.root,
      detail: `${installation.compileExe ? 'compile.exe detected' : 'compile.exe missing'} · ${installation.ideExe ? 'CVI IDE detected' : 'CVI IDE missing'} · ${installation.clangCcExe ? 'IntelliSense compiler detected' : 'IntelliSense compiler missing'} · ${installation.source}`,
      installation
    }));
    choices.push({
      label: '$(folder-opened) Select another installation folder...',
      description: 'Choose the directory that contains the LabWindows/CVI installation',
      manual: true
    });

    const selected = await vscode.window.showQuickPick(choices, {
      title: 'Select the LabWindows/CVI installation',
      placeHolder: 'The selected root directory is stored in VS Code settings.'
    });
    if (!selected) {
      return undefined;
    }

    let installation = selected.installation;
    if (selected.manual) {
      const folder = await vscode.window.showOpenDialog({
        title: 'Select the LabWindows/CVI installation root directory',
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false
      });
      if (!folder?.[0]) {
        return undefined;
      }
      installation = this.describe(folder[0].fsPath, 'manual');
    }

    if (!installation) {
      return undefined;
    }

    await this.configuration.update('activeInstallation', installation.root, vscode.ConfigurationTarget.Global);
    const configured = this.configuration.get<string[]>('installations', []);
    if (!configured.some((root) => path.normalize(root).toLowerCase() === installation!.root.toLowerCase())) {
      await this.configuration.update('installations', [...configured, installation.root], vscode.ConfigurationTarget.Global);
    }
    this.invalidateCache();

    this.output.appendLine(`[CVI] Selected installation: ${installation.root}`);
    if (!installation.compileExe) {
      vscode.window.showWarningMessage('The selected directory does not expose compile.exe in a known location. Build commands will remain unavailable until the correct installation root is selected.');
    } else {
      await this.probeAndPersistCompanyName(installation, { showProgress: true });
      installation = this.describe(installation.root, installation.source);
    }
    if (!installation.clangCcExe) {
      this.output.appendLine('[CVI] No internal CVI Clang executable detected. Explicit include paths and the dynamic provider will still be used. You can set labwindowsCvi.intelliSenseCompilerPath manually if required.');
    }
    return installation;
  }

  /**
   * Checks whether LabWindows/CVI Full Development System license is active on this system.
   * Inspects NI License Manager license store in %ProgramData%\National Instruments\License Manager\Licenses\.
   */
  hasFullDevelopmentSystemLicense(): boolean {
    return hasFullDevelopmentSystemLicense();
  }
}
