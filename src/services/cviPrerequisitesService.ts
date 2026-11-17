import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CviInstallation } from '../model/types';
import { CviInstallationService } from './cviInstallationService';
import { CviGdbDebugService } from './cviGdbDebugService';

export interface CviPrerequisitesReport {
  timestamp: Date;
  cvi: {
    found: boolean;
    active?: CviInstallation;
    installations: CviInstallation[];
    discreteTools: {
      clang: { found: boolean; path?: string };
      linker: { found: boolean; path?: string };
      rc: { found: boolean; path?: string };
      sdkHeaders: { found: boolean; path?: string };
      sdkLibs32: { found: boolean; path?: string };
      sdkLibs64: { found: boolean; path?: string };
    };
  };
  cpptools: {
    installed: boolean;
    enabled: boolean;
    version?: string;
  };
  ninja: {
    found: boolean;
    path?: string;
    version?: string;
  };
  debugger: {
    gdb32?: string;
    gdb64?: string;
    objcopy?: string;
    telemetry?: string;
  };
  status: {
    coreReady: boolean;
    discreteReady: boolean;
    gdbReady: boolean;
    summary: string;
  };
}

export class CviPrerequisitesService {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly installations: CviInstallationService,
    private readonly gdbService: CviGdbDebugService,
    private readonly output: vscode.OutputChannel
  ) {}

  /**
   * Discovers ninja.exe from settings, PATH, global storage, WinGet or common locations.
   */
  async findNinja(): Promise<{ found: boolean; path?: string; version?: string }> {
    const config = vscode.workspace.getConfiguration('labwindowsCvi');
    const customNinja = config.get<string>('ninjaPath', '').trim();
    if (customNinja && fs.existsSync(customNinja)) {
      const ver = await this.getNinjaVersion(customNinja);
      return { found: true, path: customNinja, version: ver };
    }

    // 1. Check globalStorage managed bin
    const managedNinja = path.join(this.context.globalStorageUri.fsPath, 'bin', 'ninja.exe');
    if (fs.existsSync(managedNinja)) {
      const ver = await this.getNinjaVersion(managedNinja);
      return { found: true, path: managedNinja, version: ver };
    }

    // 2. Check system PATH via where.exe
    const wherePath = this.findExecutableInPath('ninja.exe');
    if (wherePath && fs.existsSync(wherePath)) {
      const ver = await this.getNinjaVersion(wherePath);
      return { found: true, path: wherePath, version: ver };
    }

    // 3. Search WinGet packages directory
    const userProfile = process.env.USERPROFILE || '';
    const winGetPackages = path.join(userProfile, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Packages');
    if (fs.existsSync(winGetPackages)) {
      try {
        for (const entry of fs.readdirSync(winGetPackages, { withFileTypes: true })) {
          if (entry.isDirectory() && /ninja/i.test(entry.name)) {
            const candidate = path.join(winGetPackages, entry.name, 'ninja.exe');
            if (fs.existsSync(candidate)) {
              const ver = await this.getNinjaVersion(candidate);
              return { found: true, path: candidate, version: ver };
            }
          }
        }
      } catch { /* ignored */ }
    }

    // 4. Common tool locations
    const commonLocations = [
      'C:\\Program Files\\Ninja\\ninja.exe',
      'C:\\ProgramData\\chocolatey\\bin\\ninja.exe',
      'C:\\tools\\ninja\\ninja.exe',
      'C:\\ninja\\ninja.exe',
      path.join(userProfile, 'scoop', 'shims', 'ninja.exe')
    ];
    for (const candidate of commonLocations) {
      if (fs.existsSync(candidate)) {
        const ver = await this.getNinjaVersion(candidate);
        return { found: true, path: candidate, version: ver };
      }
    }

    return { found: false };
  }

  private getNinjaVersion(ninjaPath: string): Promise<string | undefined> {
    return new Promise((resolve) => {
      cp.execFile(ninjaPath, ['--version'], { timeout: 3000 }, (error, stdout) => {
        if (error) {
          resolve(undefined);
        } else {
          resolve(stdout.trim());
        }
      });
    });
  }

  private findExecutableInPath(executableName: string): string | undefined {
    try {
      const stdout = cp.execSync(`where.exe ${executableName}`, {
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf-8',
        timeout: 3000
      });
      const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      return lines[0];
    } catch {
      return undefined;
    }
  }

  /**
   * Prompts user and automatically installs Ninja if missing.
   */
  async ensureNinja(): Promise<string | undefined> {
    const existing = await this.findNinja();
    if (existing.found && existing.path) {
      return existing.path;
    }

    const installAction = 'Install Ninja Automatically';
    const settingsAction = 'Configure Path Manually';
    const answer = await vscode.window.showErrorMessage(
      'Ninja build system was not found on your system. It is required for LabWindows/CVI discrete builds. Would you like to install it automatically?',
      installAction,
      settingsAction,
      'Cancel'
    );

    if (answer === settingsAction) {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'labwindowsCvi.ninjaPath');
      return undefined;
    }

    if (answer !== installAction) {
      return undefined;
    }

    return await this.installNinja();
  }

  /**
   * Autonomously downloads/installs Ninja via WinGet or direct release download.
   */
  async installNinja(): Promise<string | undefined> {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'LabWindows/CVI: Installing Ninja Build System...',
        cancellable: false
      },
      async (progress) => {
        // Attempt 1: WinGet
        const wingetExe = this.findExecutableInPath('winget.exe');
        if (wingetExe) {
          progress.report({ message: 'Attempting installation via WinGet (Ninja-build.Ninja)...' });
          this.output.appendLine('[CVI Tools] Installing Ninja via WinGet...');
          const wingetSuccess = await new Promise<boolean>((resolve) => {
            const proc = cp.spawn(
              wingetExe,
              ['install', '--id', 'Ninja-build.Ninja', '--silent', '--accept-package-agreements', '--accept-source-agreements'],
              { windowsHide: true }
            );
            proc.stdout?.on('data', (d) => this.output.append(d.toString()));
            proc.stderr?.on('data', (d) => this.output.append(d.toString()));
            proc.on('close', (code) => {
              if (code === 0) {
                this.output.appendLine('[CVI Tools] WinGet installed Ninja successfully.');
                resolve(true);
              } else {
                this.output.appendLine(`[CVI Tools] WinGet exited with code ${code}. Falling back to direct binary download...`);
                resolve(false);
              }
            });
            proc.on('error', () => resolve(false));
          });

          if (wingetSuccess) {
            const found = await this.findNinja();
            if (found.found && found.path) {
              return found.path;
            }
          }
        }

        // Attempt 2: Direct release download fallback into globalStorage
        progress.report({ message: 'Downloading standalone ninja-win.zip from GitHub releases...' });
        const binDir = path.join(this.context.globalStorageUri.fsPath, 'bin');
        fs.mkdirSync(binDir, { recursive: true });
        const zipFile = path.join(binDir, 'ninja-win.zip');
        const targetNinjaExe = path.join(binDir, 'ninja.exe');

        this.output.appendLine(`[CVI Tools] Downloading Ninja binary to ${targetNinjaExe}...`);
        const downloadUrl = 'https://github.com/ninja-build/ninja/releases/download/v1.12.1/ninja-win.zip';

        const downloadSuccess = await new Promise<boolean>((resolve) => {
          const psCommand = `[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; ` +
            `Invoke-WebRequest -Uri '${downloadUrl}' -OutFile '${zipFile}' ; ` +
            `Expand-Archive -Path '${zipFile}' -DestinationPath '${binDir}' -Force ; ` +
            `Remove-Item -Path '${zipFile}' -Force`;

          cp.exec(`powershell -NoProfile -NonInteractive -Command "${psCommand}"`, (err, _stdout, stderr) => {
            if (err) {
              this.output.appendLine(`[CVI Tools] Direct download failed: ${stderr || err.message}`);
              resolve(false);
            } else {
              resolve(fs.existsSync(targetNinjaExe));
            }
          });
        });

        if (downloadSuccess && fs.existsSync(targetNinjaExe)) {
          this.output.appendLine(`[CVI Tools] Ninja binary extracted successfully to ${targetNinjaExe}`);
          return targetNinjaExe;
        }

        return undefined;
      }
    );

    if (result) {
      const ver = await this.getNinjaVersion(result);
      vscode.window.showInformationMessage(`Ninja ${ver ?? ''} was installed successfully.`);
      return result;
    } else {
      vscode.window.showErrorMessage(
        'Automatic Ninja installation failed. Please install Ninja manually (e.g. "winget install Ninja-build.Ninja") or configure labwindowsCvi.ninjaPath in settings.'
      );
      return undefined;
    }
  }

  /**
   * Performs a comprehensive environment and prerequisites analysis.
   */
  async analyze(): Promise<CviPrerequisitesReport> {
    const installations = this.installations.getKnownInstallations();
    const active = this.installations.getActiveInstallation();

    // Discrete tools from active or first installation
    const refInst = active ?? installations[0];
    const clangFound = !!refInst?.clangExe && fs.existsSync(refInst.clangExe);
    const linkerFound = !!refInst?.cvilinkExe && fs.existsSync(refInst.cvilinkExe);
    const rcFound = !!refInst?.rcExe && fs.existsSync(refInst.rcExe);
    const sdkHeadersFound = !!refInst?.sdkHeaderPath && fs.existsSync(refInst.sdkHeaderPath);
    const sdkLibs32Found = !!refInst?.windowsSdkLibPath32 && fs.existsSync(refInst.windowsSdkLibPath32);
    const sdkLibs64Found = !!refInst?.windowsSdkLibPath64 && fs.existsSync(refInst.windowsSdkLibPath64);

    // Microsoft C/C++ extension check
    const cppExt = vscode.extensions?.getExtension ? vscode.extensions.getExtension('ms-vscode.cpptools') : undefined;
    const cppInstalled = !!cppExt;
    const cppEnabled = cppExt?.isActive ?? false;
    const cppVersion = cppExt?.packageJSON?.version;

    // Ninja check
    const ninja = await this.findNinja();

    // Debugger check
    const gdb32 = await this.gdbService.findGdb(false);
    const gdb64 = await this.gdbService.findGdb(true);
    const objcopy = this.findExecutableInPath('objcopy.exe') ?? (gdb64 ? path.join(path.dirname(gdb64), 'objcopy.exe') : undefined);
    const telemetryPath = path.join(this.context.extensionPath, 'bin', 'cvi_telemetry.exe');
    const telemetry = fs.existsSync(telemetryPath) ? telemetryPath : undefined;

    // Status evaluation
    const cviFound = installations.length > 0;
    const coreReady = cviFound && cppInstalled;
    const discreteReady = coreReady && ninja.found && clangFound && linkerFound && rcFound;
    const gdbReady = !!gdb32 || !!gdb64;

    let summary = 'All core and discrete build prerequisites are satisfied.';
    if (!cviFound) {
      summary = 'LabWindows/CVI installation not detected.';
    } else if (!cppInstalled) {
      summary = 'Microsoft C/C++ extension (ms-vscode.cpptools) is missing.';
    } else if (!discreteReady) {
      summary = 'Core CVI is available, but some discrete build tools (Ninja, RC, Clang) are missing.';
    } else if (!gdbReady) {
      summary = 'Build tools ready. GDB debugger is missing (required for native debugging).';
    }

    return {
      timestamp: new Date(),
      cvi: {
        found: cviFound,
        active,
        installations,
        discreteTools: {
          clang: { found: clangFound, path: refInst?.clangExe },
          linker: { found: linkerFound, path: refInst?.cvilinkExe },
          rc: { found: rcFound, path: refInst?.rcExe },
          sdkHeaders: { found: sdkHeadersFound, path: refInst?.sdkHeaderPath },
          sdkLibs32: { found: sdkLibs32Found, path: refInst?.windowsSdkLibPath32 },
          sdkLibs64: { found: sdkLibs64Found, path: refInst?.windowsSdkLibPath64 }
        }
      },
      cpptools: {
        installed: cppInstalled,
        enabled: cppEnabled,
        version: cppVersion
      },
      ninja,
      debugger: {
        gdb32,
        gdb64,
        objcopy: objcopy && fs.existsSync(objcopy) ? objcopy : undefined,
        telemetry
      },
      status: {
        coreReady,
        discreteReady,
        gdbReady,
        summary
      }
    };
  }

  /**
   * Logs a clean, human-readable report banner to the output channel.
   */
  logReport(report: CviPrerequisitesReport, targetOutput?: vscode.OutputChannel): void {
    const out = targetOutput ?? this.output;
    const bar = '='.repeat(80);
    const subbar = '-'.repeat(80);

    out.appendLine(bar);
    out.appendLine(' LabWindows/CVI Tools — Environment & Prerequisites Analysis');
    out.appendLine(` Timestamp: ${report.timestamp.toLocaleString()}`);
    out.appendLine(bar);
    out.appendLine('');

    // 1. LabWindows/CVI section
    if (report.cvi.found) {
      const active = report.cvi.active;
      out.appendLine(` [OK] LabWindows/CVI Installation(s): ${report.cvi.installations.length} detected`);
      for (const inst of report.cvi.installations) {
        const isAct = inst.root === active?.root ? ' (Active)' : '';
        out.appendLine(`      * ${inst.label}${isAct} : ${inst.root}`);
      }
      if (active) {
        out.appendLine(`      - compile.exe : ${active.compileExe ?? '<missing>'}`);
        out.appendLine(`      - cvi.exe     : ${active.ideExe ?? '<missing>'}`);
      }
      out.appendLine('');
      out.appendLine('      Discrete Toolchain Components:');
      const dt = report.cvi.discreteTools;
      out.appendLine(`      - Clang 3.3   : ${dt.clang.found ? `[OK] ${dt.clang.path}` : '[MISSING] clang.exe not found'}`);
      out.appendLine(`      - Linker      : ${dt.linker.found ? `[OK] ${dt.linker.path}` : '[MISSING] cvilink.exe not found'}`);
      out.appendLine(`      - Resource CC : ${dt.rc.found ? `[OK] ${dt.rc.path}` : '[MISSING] rc.exe not found'}`);
      out.appendLine(`      - SDK Headers : ${dt.sdkHeaders.found ? `[OK] ${dt.sdkHeaders.path}` : '[MISSING] SDKHeaderFiles not found'}`);
      out.appendLine(`      - SDK Libs 32 : ${dt.sdkLibs32.found ? `[OK] ${dt.sdkLibs32.path}` : '[MISSING] x86 libs not found'}`);
      out.appendLine(`      - SDK Libs 64 : ${dt.sdkLibs64.found ? `[OK] ${dt.sdkLibs64.path}` : '[MISSING] x64 libs not found'}`);
    } else {
      out.appendLine(' [FAIL] LabWindows/CVI Installation:');
      out.appendLine('      No LabWindows/CVI installation was detected in Program Files or CVI_DIR.');
      out.appendLine('      Configure "labwindowsCvi.installations" in VS Code settings.');
    }
    out.appendLine('');

    // 2. Microsoft C/C++ Extension section
    if (report.cpptools.installed) {
      out.appendLine(` [OK] Microsoft C/C++ Extension (ms-vscode.cpptools):`);
      out.appendLine(`      - Installed   : Yes (v${report.cpptools.version ?? 'unknown'})`);
      out.appendLine(`      - Status      : ${report.cpptools.enabled ? 'Active' : 'Installed (lazy-load)'}`);
    } else {
      out.appendLine(' [WARN] Microsoft C/C++ Extension (ms-vscode.cpptools):');
      out.appendLine('      Not installed. It is required for IntelliSense and native debugging in VS Code.');
    }
    out.appendLine('');

    // 3. Ninja Build System section
    if (report.ninja.found) {
      out.appendLine(` [OK] Ninja Build System:`);
      out.appendLine(`      - Executable  : ${report.ninja.path}`);
      out.appendLine(`      - Version     : ${report.ninja.version ?? 'detected'}`);
    } else {
      out.appendLine(' [WARN] Ninja Build System:');
      out.appendLine('      ninja.exe not found. Required for LabWindows/CVI discrete builds.');
      out.appendLine('      Install via: winget install Ninja-build.Ninja or run command "LabWindows/CVI: Check Prerequisites".');
    }
    out.appendLine('');

    // 4. Debugger & Helpers section
    out.appendLine(' [INFO] Debugger & Symbol Tools:');
    out.appendLine(`      - GDB 32-bit  : ${report.debugger.gdb32 ? `[OK] ${report.debugger.gdb32}` : '<not found>'}`);
    out.appendLine(`      - GDB 64-bit  : ${report.debugger.gdb64 ? `[OK] ${report.debugger.gdb64}` : '<not found>'}`);
    out.appendLine(`      - objcopy.exe : ${report.debugger.objcopy ? `[OK] ${report.debugger.objcopy}` : '<not found>'}`);
    out.appendLine(`      - Telemetry   : ${report.debugger.telemetry ? `[OK] ${report.debugger.telemetry}` : '<not found>'}`);
    out.appendLine('');

    out.appendLine(subbar);
    out.appendLine(` SUMMARY: ${report.status.summary}`);
    out.appendLine(bar);
    out.appendLine('');
  }

  /**
   * Executes an interactive environment analysis, bringing up the output window
   * and providing immediate status feedback to the user.
   */
  async checkPrerequisitesInteractive(): Promise<void> {
    this.output.show(true);
    const report = await this.analyze();
    this.logReport(report);

    if (report.status.coreReady && report.status.discreteReady && report.status.gdbReady) {
      void vscode.window.showInformationMessage(
        `LabWindows/CVI Environment Doctor: All prerequisites are satisfied (CVI, Ninja ${report.ninja.version ?? ''}, C/C++, GDB). Full report opened in output.`,
        'OK'
      );
      return;
    }

    if (!report.cvi.found) {
      void vscode.window.showErrorMessage(
        'LabWindows/CVI Environment Doctor: No CVI installation detected. Configure installation root in settings.',
        'Open Settings'
      ).then((choice) => {
        if (choice === 'Open Settings') {
          void vscode.commands.executeCommand('workbench.action.openSettings', 'labwindowsCvi.installations');
        }
      });
      return;
    }

    if (!report.cpptools.installed) {
      void vscode.window.showWarningMessage(
        'LabWindows/CVI Environment Doctor: Microsoft C/C++ extension is missing.',
        'Install Extension'
      ).then((choice) => {
        if (choice === 'Install Extension') {
          void vscode.commands.executeCommand('workbench.extensions.installExtension', 'ms-vscode.cpptools');
        }
      });
      return;
    }

    if (!report.ninja.found) {
      void vscode.window.showWarningMessage(
        'LabWindows/CVI Environment Doctor: Ninja build system is missing.',
        'Install Ninja Automatically'
      ).then(async (choice) => {
        if (choice === 'Install Ninja Automatically') {
          await this.installNinja();
        }
      });
      return;
    }

    if (!report.status.gdbReady) {
      void vscode.window.showInformationMessage(
        'LabWindows/CVI Environment Doctor: Build tools are ready, but GDB is not found (required for native debugging).',
        'Install GDB'
      ).then(async (choice) => {
        if (choice === 'Install GDB') {
          await this.gdbService.ensureGdb();
        }
      });
      return;
    }

    void vscode.window.showInformationMessage(
      `LabWindows/CVI Environment Doctor: ${report.status.summary}`,
      'OK'
    );
  }

  /**
   * Executes the startup check and logs the report.
   */
  async checkOnStartup(): Promise<void> {
    const report = await this.analyze();
    this.logReport(report);

    // If core CVI is missing, warn the user
    if (!report.cvi.found) {
      void vscode.window.showWarningMessage(
        'LabWindows/CVI: No installation detected. Please configure the installation root in settings.',
        'Open Settings',
        'Show Analysis'
      ).then((choice) => {
        if (choice === 'Open Settings') {
          void vscode.commands.executeCommand('workbench.action.openSettings', 'labwindowsCvi.installations');
        } else if (choice === 'Show Analysis') {
          this.output.show(true);
        }
      });
      return;
    }

    // If C/C++ extension is missing
    if (!report.cpptools.installed) {
      void vscode.window.showWarningMessage(
        'LabWindows/CVI: Microsoft C/C++ extension (ms-vscode.cpptools) is missing. Install it for IntelliSense and debugging?',
        'Install Extension',
        'Show Analysis'
      ).then((choice) => {
        if (choice === 'Install Extension') {
          void vscode.commands.executeCommand('workbench.extensions.installExtension', 'ms-vscode.cpptools');
        } else if (choice === 'Show Analysis') {
          this.output.show(true);
        }
      });
      return;
    }

    // If Ninja is missing, notify gently so user can install with 1 click
    if (!report.ninja.found) {
      void vscode.window.showInformationMessage(
        'LabWindows/CVI: Ninja build system was not found. Install it now to enable discrete parallel builds?',
        'Install Ninja',
        'Later'
      ).then(async (choice) => {
        if (choice === 'Install Ninja') {
          await this.installNinja();
        }
      });
    }
  }
}
