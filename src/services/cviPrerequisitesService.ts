import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CviInstallation } from '../model/types';
import { CviInstallationService } from './cviInstallationService';
import { CviGdbDebugService } from './cviGdbDebugService';
import {
  findExecutableOnPath,
  findExecutableInWinGetPackages,
  executeWinGetCommand,
  downloadAndExtractZipNative,
  formatWindowsLocalDateTime
} from '../utils/win32Utils';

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
    isOptional: boolean;
  };
  debugger: {
    gdb32?: string;
    gdb64?: string;
    objcopy?: string;
    telemetry?: string;
    debuggerReady: boolean;
  };
  status: {
    coreReady: boolean;
    discreteReady: boolean;
    gdbReady: boolean;
    debuggingReady: boolean;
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
   * Discovers ninja.exe from user settings, global storage, PATH, WinGet, or common Windows locations.
   */
  async findNinja(): Promise<{ found: boolean; path?: string; version?: string; isOptional: boolean }> {
    const config = vscode.workspace.getConfiguration('labwindowsCvi');
    const customNinja = config.get<string>('ninjaPath', '').trim();
    if (customNinja) {
      const normalized = path.win32.normalize(customNinja);
      if (fs.existsSync(normalized)) {
        const ver = await this.getNinjaVersion(normalized);
        return { found: true, path: normalized, version: ver, isOptional: true };
      }
    }

    // 1. Bundled native toolchain inside extension (bin/toolchain/ninja.exe)
    const bundledNinja = path.win32.join(this.context.extensionPath, 'bin', 'toolchain', 'ninja.exe');
    if (fs.existsSync(bundledNinja)) {
      const ver = await this.getNinjaVersion(bundledNinja);
      return { found: true, path: bundledNinja, version: ver, isOptional: true };
    }

    // 2. Managed globalStorage binary
    const managedNinja = path.win32.join(this.context.globalStorageUri.fsPath, 'bin', 'ninja.exe');
    if (fs.existsSync(managedNinja)) {
      const ver = await this.getNinjaVersion(managedNinja);
      return { found: true, path: managedNinja, version: ver, isOptional: true };
    }

    // 3. System PATH via where.exe
    const wherePath = findExecutableOnPath('ninja.exe');
    if (wherePath && fs.existsSync(wherePath)) {
      const ver = await this.getNinjaVersion(wherePath);
      return { found: true, path: wherePath, version: ver, isOptional: true };
    }

    // 4. WinGet packages directory
    const wingetNinja = findExecutableInWinGetPackages('ninja.exe', /ninja/i);
    if (wingetNinja && fs.existsSync(wingetNinja)) {
      const ver = await this.getNinjaVersion(wingetNinja);
      return { found: true, path: wingetNinja, version: ver, isOptional: true };
    }

    // 4. Common Windows installation locations
    const userProfile = process.env.USERPROFILE || 'C:\\Users\\Default';
    const commonLocations = [
      'C:\\Program Files\\Ninja\\ninja.exe',
      'C:\\ProgramData\\chocolatey\\bin\\ninja.exe',
      'C:\\tools\\ninja\\ninja.exe',
      'C:\\ninja\\ninja.exe',
      path.win32.join(userProfile, 'scoop', 'shims', 'ninja.exe')
    ];

    for (const candidate of commonLocations) {
      const normalized = path.win32.normalize(candidate);
      if (fs.existsSync(normalized)) {
        const ver = await this.getNinjaVersion(normalized);
        return { found: true, path: normalized, version: ver, isOptional: true };
      }
    }

    return { found: false, isOptional: true };
  }

  private getNinjaVersion(ninjaPath: string): Promise<string | undefined> {
    return new Promise((resolve) => {
      cp.execFile(ninjaPath, ['--version'], { timeout: 3000, windowsHide: true }, (error, stdout) => {
        if (error) {
          resolve(undefined);
        } else {
          resolve(stdout.trim());
        }
      });
    });
  }

  /**
   * Prompts user and offers to install Ninja when discrete compilation is explicitly requested.
   * Treats Ninja as an optional performance accelerator, not a blocking system failure.
   */
  async ensureNinja(): Promise<string | undefined> {
    const existing = await this.findNinja();
    if (existing.found && existing.path) {
      return existing.path;
    }

    const installAction = 'Install Ninja Automatically';
    const settingsAction = 'Configure Path Manually';
    const answer = await vscode.window.showInformationMessage(
      'Ninja build system was not found. It is recommended for discrete parallel builds (you can also use Compile.exe legacy driver). Would you like to install Ninja automatically?',
      installAction,
      settingsAction,
      'Later'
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
   * Autonomously installs Ninja via WinGet or direct release download without invoking PowerShell.
   */
  async installNinja(): Promise<string | undefined> {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'LabWindows/CVI: Installing Ninja Build System...',
        cancellable: false
      },
      async (progress) => {
        // Attempt 1: WinGet package installation
        progress.report({ message: 'Attempting installation via WinGet (Ninja-build.Ninja)...' });
        this.output.appendLine('[CVI Tools] Installing Ninja via WinGet...');
        const wingetResult = await executeWinGetCommand(
          ['install', '--id', 'Ninja-build.Ninja', '--silent', '--accept-package-agreements', '--accept-source-agreements'],
          this.output,
          { progress }
        );

        if (wingetResult.success) {
          const found = await this.findNinja();
          if (found.found && found.path) {
            this.output.appendLine(`[CVI Tools] WinGet installed Ninja successfully at: ${found.path}`);
            return found.path;
          }
        }

        // Attempt 2: Direct release download into globalStorage bin without PowerShell
        progress.report({ message: 'Downloading standalone ninja-win.zip from GitHub releases...' });
        const binDir = path.win32.join(this.context.globalStorageUri.fsPath, 'bin');
        const targetNinjaExe = path.win32.join(binDir, 'ninja.exe');
        const downloadUrl = 'https://github.com/ninja-build/ninja/releases/download/v1.12.1/ninja-win.zip';

        this.output.appendLine(`[CVI Tools] Downloading Ninja archive natively to ${binDir}...`);
        const downloaded = await downloadAndExtractZipNative(downloadUrl, binDir, this.output, { targetFile: targetNinjaExe });

        if (downloaded && fs.existsSync(targetNinjaExe)) {
          this.output.appendLine(`[CVI Tools] Ninja binary extracted successfully to ${targetNinjaExe}`);
          return targetNinjaExe;
        }

        return undefined;
      }
    );

    if (result) {
      const ver = await this.getNinjaVersion(result);
      void vscode.window.showInformationMessage(`Ninja ${ver ?? ''} was installed successfully.`);
      return result;
    } else {
      void vscode.window.showWarningMessage(
        'Automatic Ninja installation failed. You can continue using Compile.exe (legacy driver) or install Ninja manually (winget install Ninja-build.Ninja).'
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
    const cppExt = (vscode.extensions?.getExtension ? vscode.extensions.getExtension('ms-vscode.cpptools') : undefined) ??
      (vscode.extensions?.getExtension ? vscode.extensions.getExtension('ms-vscode.cpptools-extension-pack') : undefined);
    const cppInstalled = !!cppExt;
    const cppEnabled = cppExt?.isActive ?? false;
    const cppVersion = cppExt?.packageJSON?.version;

    // Ninja, debugger & symbol tools checks (run async tool lookups in parallel)
    const [ninja, gdb32, gdb64] = await Promise.all([
      this.findNinja(),
      this.gdbService.findGdb(false),
      this.gdbService.findGdb(true)
    ]);
    const rawObjcopy = await this.gdbService.findObjcopy(gdb64 ?? gdb32);
    const objcopy = rawObjcopy && fs.existsSync(rawObjcopy) ? rawObjcopy : undefined;
    const telemetryPath = path.win32.join(this.context.extensionPath, 'bin', 'cvi_telemetry.exe');
    const telemetry = fs.existsSync(telemetryPath) ? telemetryPath : undefined;

    // Status evaluation
    const cviFound = installations.length > 0;
    const coreReady = cviFound && cppInstalled;
    const discreteReady = coreReady && ninja.found && clangFound && linkerFound && rcFound;
    const debuggingReady = (!!gdb32 || !!gdb64) && !!objcopy;
    const gdbReady = !!gdb32 || !!gdb64;

    let summary: string;
    if (!cviFound) {
      summary = 'LabWindows/CVI installation not detected.';
    } else if (!cppInstalled) {
      summary = 'Microsoft C/C++ extension (ms-vscode.cpptools) is missing.';
    } else if (!debuggingReady) {
      summary = 'Core build ready. Native debugger (GDB/objcopy) missing for F5 debugging.';
    } else if (!discreteReady) {
      summary = 'Core CVI and debugging ready (legacy Compile.exe active). Discrete Ninja tools optional.';
    } else {
      summary = 'All core, discrete build, and native debugging prerequisites are satisfied.';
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
        objcopy,
        telemetry,
        debuggerReady: debuggingReady
      },
      status: {
        coreReady,
        discreteReady,
        gdbReady,
        debuggingReady,
        summary
      }
    };
  }

  /**
   * Logs a structured, human-readable report banner to the output channel.
   */
  logReport(report: CviPrerequisitesReport, targetOutput?: vscode.OutputChannel): void {
    const out = targetOutput ?? this.output;
    const bar = '='.repeat(80);
    const subbar = '-'.repeat(80);

    out.appendLine(bar);
    out.appendLine(' LabWindows/CVI Tools — Environment & Prerequisites Analysis');
    out.appendLine(` Timestamp: ${formatWindowsLocalDateTime(report.timestamp)}`);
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

    // 3. Ninja Build System section (Optional)
    if (report.ninja.found) {
      out.appendLine(` [OK] Ninja Build System:`);
      out.appendLine(`      - Executable  : ${report.ninja.path}`);
      out.appendLine(`      - Version     : ${report.ninja.version ?? 'detected'}`);
    } else {
      out.appendLine(' [INFO] Ninja Build System (Optional):');
      out.appendLine('      ninja.exe not found. Required only for discrete high-speed builds.');
      out.appendLine('      Compile.exe (legacy driver) remains fully operational.');
      out.appendLine('      To install: run command "LabWindows/CVI: Check Prerequisites" or "winget install Ninja-build.Ninja".');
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
   * Ensures the Microsoft C/C++ extension (ms-vscode.cpptools) is installed and active
   * in the current VS Code profile. If missing from the current profile, automatically
   * invokes VS Code's internal extension installer which handles profile linking
   * and conflict resolution without prompt fatigue.
   */
  async ensureCpptoolsInCurrentProfile(): Promise<boolean> {
    const existing = (vscode.extensions?.getExtension ? vscode.extensions.getExtension('ms-vscode.cpptools') : undefined) ??
      (vscode.extensions?.getExtension ? vscode.extensions.getExtension('ms-vscode.cpptools-extension-pack') : undefined);

    if (existing) {
      return true;
    }

    this.output.appendLine('[CVI Tools] Microsoft C/C++ extension (ms-vscode.cpptools) not detected in active profile. Triggering profile sync/install...');
    try {
      await vscode.commands.executeCommand('workbench.extensions.installExtension', 'ms-vscode.cpptools');
      this.output.appendLine('[CVI Tools] Profile extension installation command dispatched for ms-vscode.cpptools.');
      const verified = (vscode.extensions?.getExtension ? vscode.extensions.getExtension('ms-vscode.cpptools') : undefined) ??
        (vscode.extensions?.getExtension ? vscode.extensions.getExtension('ms-vscode.cpptools-extension-pack') : undefined);
      return !!verified;
    } catch (err: any) {
      this.output.appendLine(`[CVI Tools] Warning: Failed to automatically install ms-vscode.cpptools in active profile: ${err?.message || err}`);
      return false;
    }
  }

  /**
   * Executes an interactive environment analysis, bringing up the output window
   * and providing immediate status feedback to the user.
   */
  async checkPrerequisitesInteractive(): Promise<void> {
    this.output.show(true);
    let report = await this.analyze();

    if (!report.cpptools.installed) {
      const synced = await this.ensureCpptoolsInCurrentProfile();
      if (synced) {
        report = await this.analyze();
      }
    }

    this.logReport(report);

    if (report.status.coreReady && report.status.discreteReady && report.status.debuggingReady) {
      void vscode.window.showInformationMessage(
        `LabWindows/CVI Doctor: All prerequisites satisfied (CVI, Ninja ${report.ninja.version ?? ''}, C/C++, GDB). Full report opened in output.`,
        'OK'
      );
      return;
    }

    if (!report.cvi.found) {
      void vscode.window.showErrorMessage(
        'LabWindows/CVI Doctor: No CVI installation detected. Configure installation root in settings.',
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
        'LabWindows/CVI Doctor: Microsoft C/C++ extension is missing in the active profile.',
        'Install Extension'
      ).then((choice) => {
        if (choice === 'Install Extension') {
          void vscode.commands.executeCommand('workbench.extensions.installExtension', 'ms-vscode.cpptools');
        }
      });
      return;
    }

    if (!report.status.debuggingReady) {
      void vscode.window.showInformationMessage(
        'LabWindows/CVI Doctor: Build tools ready, but GDB or objcopy is missing (required for native debugging).',
        'Install GDB via WinGet',
        'Configure Path'
      ).then(async (choice) => {
        if (choice === 'Install GDB via WinGet') {
          await this.gdbService.ensureGdb();
        } else if (choice === 'Configure Path') {
          void vscode.commands.executeCommand('workbench.action.openSettings', 'labwindowsCvi.gdbPath');
        }
      });
      return;
    }

    if (!report.ninja.found) {
      void vscode.window.showInformationMessage(
        'LabWindows/CVI Doctor: Core tools are ready. Ninja is missing (required only if you prefer discrete parallel builds over Compile.exe).',
        'Install Ninja Automatically',
        'Keep Compile.exe'
      ).then(async (choice) => {
        if (choice === 'Install Ninja Automatically') {
          await this.installNinja();
        }
      });
      return;
    }

    void vscode.window.showInformationMessage(
      `LabWindows/CVI Doctor: ${report.status.summary}`,
      'OK'
    );
  }

  /**
   * Executes the startup check and logs the report non-intrusively.
   */
  async checkOnStartup(): Promise<void> {
    let report = await this.analyze();

    // Auto-sync C/C++ extension in current profile if missing
    if (!report.cpptools.installed) {
      const synced = await this.ensureCpptoolsInCurrentProfile();
      if (synced) {
        report = await this.analyze();
      }
    }

    const allOk = report.status.coreReady && report.status.discreteReady && report.status.debuggingReady;
    if (allOk) {
      this.output.appendLine('LabWindows/CVI Tools ok');
    } else {
      this.logReport(report);
      this.output.show(true);
    }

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

    // If C/C++ extension is still missing after auto-sync attempt, notify user
    if (!report.cpptools.installed) {
      void vscode.window.showWarningMessage(
        'LabWindows/CVI: Microsoft C/C++ extension (ms-vscode.cpptools) is missing in the active profile. Install it for IntelliSense and debugging?',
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

    // If Ninja is missing, gently offer optional acceleration without error banners
    if (!report.ninja.found) {
      const config = vscode.workspace.getConfiguration('labwindowsCvi');
      const preferredEngine = config.get<string>('buildEngine', 'ninja');
      if (preferredEngine === 'ninja') {
        void vscode.window.showInformationMessage(
          'LabWindows/CVI: Ninja is not installed. You can install it for discrete multi-core builds or use Compile.exe.',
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
}
