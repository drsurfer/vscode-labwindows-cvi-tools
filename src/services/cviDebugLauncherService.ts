import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CviParser } from '../model/cviParser';
import { CviWorkspaceService } from './cviWorkspaceService';
import { CviProjectSettingsService } from './cviProjectSettingsService';
import { CviGdbDebugService } from './cviGdbDebugService';
import { CviWorkspaceProjectRef, CviBuildMode } from '../model/types';
import { normalizeRuntimePath } from '../utils/pathUtils';

export interface ICviBuildLauncherHost {
  get buildMode(): CviBuildMode;
  build(rebuild: boolean, projectRef?: CviWorkspaceProjectRef): Promise<boolean>;
  resolveProjectEffectiveBuildConfig(
    item: CviWorkspaceProjectRef,
    activeRef?: CviWorkspaceProjectRef
  ): { mode: CviBuildMode; customName?: string; displayLabel: string };
}

export class CviDebugLauncherService {
  constructor(
    private readonly parser: CviParser,
    private readonly workspaces: CviWorkspaceService,
    private readonly projectSettings: CviProjectSettingsService,
    private readonly gdbService: CviGdbDebugService,
    private readonly buildHost: ICviBuildLauncherHost,
    private readonly output: vscode.OutputChannel,
    private readonly traceOutput: vscode.OutputChannel
  ) {}

  async prepareDebugConfiguration(projectRef?: CviWorkspaceProjectRef): Promise<vscode.DebugConfiguration | undefined> {
    const ref = projectRef ?? this.workspaces.activeProjectRef;
    if (!ref?.exists) {
      vscode.window.showErrorMessage('No existing CVI project is available for debugging.');
      return undefined;
    }
    const currentMode = this.buildHost.buildMode;
    if (currentMode === 'release' || currentMode === 'release64') {
      const debugMode: CviBuildMode = currentMode === 'release64' ? 'debug64' : 'debug';
      const answer = await vscode.window.showWarningMessage(
        `The active build mode is ${currentMode}. Switch to ${debugMode}, build the project and launch the VS Code debugger?`,
        'Switch and Debug', 'Cancel'
      );
      if (answer !== 'Switch and Debug') {
        return undefined;
      }
      await vscode.workspace.getConfiguration('labwindowsCvi').update('buildMode', debugMode, vscode.ConfigurationTarget.Workspace);
    }

    const success = await this.buildHost.build(false, ref);
    if (!success) {
      return undefined;
    }

    const project = this.workspaces.getProject(ref);
    const run = this.projectSettings.getSettings(ref).run;
    const effective = this.buildHost.resolveProjectEffectiveBuildConfig(ref, ref);
    const buildOptions = this.parser.getNativeBuildOptions(
      ref.absolutePath,
      this.workspaces.currentWorkspace?.path,
      effective.customName || effective.mode
    );
    const isExtended = buildOptions.debuggingLevel === 'Extended';
    const targetPath = this.parser.getTargetPath(ref.absolutePath, effective.customName || effective.mode);
    const useExternalHost = project?.targetType === 'Dynamic Link Library' && run.externalProcessPath.trim().length > 0;
    const rawExecutablePath = useExternalHost ? run.externalProcessPath.trim() : targetPath;
    if (!rawExecutablePath) {
      vscode.window.showErrorMessage(`The output target for ${ref.name} could not be resolved from the CVI project.`);
      return undefined;
    }
    const executablePath = normalizeRuntimePath(rawExecutablePath);
    if (!fs.existsSync(executablePath)) {
      vscode.window.showErrorMessage(`The executable does not exist: ${executablePath}`);
      return undefined;
    }

    // Verify cpptools extension
    const cppExt = vscode.extensions.getExtension('ms-vscode.cpptools') || vscode.extensions.getExtension('ms-vscode.cpptools-extension-pack');
    if (!cppExt) {
      const answer = await vscode.window.showWarningMessage(
        'Native debugging in VS Code requires the "C/C++" extension (ms-vscode.cpptools). Would you like to install it now?',
        'Install Extension', 'Cancel'
      );
      if (answer === 'Install Extension') {
        await vscode.commands.executeCommand('workbench.extensions.installExtension', 'ms-vscode.cpptools');
      }
      return undefined;
    }

    const envObj = this.projectSettings.parseEnvironment(run.environmentOptions);
    const envList = Object.entries(envObj).map(([name, value]) => ({ name, value }));
    const workingDir = run.workingDirectory.trim() ? normalizeRuntimePath(run.workingDirectory.trim()) : path.dirname(executablePath);
    const argsList = run.arguments.trim() ? this.projectSettings.parseArguments(run.arguments) : [];

    const is64 = this.buildHost.buildMode === 'debug64' || this.buildHost.buildMode === 'release64';
    const gdbPath = await this.gdbService.ensureGdb(is64);
    if (!gdbPath) {
      return undefined;
    }

    // Ensure DWARF symbols are enabled via objcopy and stoppoint FDE is injected for 32-bit
    await this.gdbService.enableDwarfSymbols(executablePath);

    // Clean up previous dump files
    const exitDumpPathNormalized = path.join(os.tmpdir(), 'cvi_res_dump_exit.txt').replace(/\\/g, '/');
    const liveDumpPathNormalized = path.join(os.tmpdir(), 'cvi_res_dump_live.txt').replace(/\\/g, '/');
    const trapScriptPath = path.join(os.tmpdir(), 'cvi_gdb_exit_trap.gdb').replace(/\\/g, '/');
    try {
      if (fs.existsSync(exitDumpPathNormalized)) {
        fs.unlinkSync(exitDumpPathNormalized);
      }
      if (fs.existsSync(liveDumpPathNormalized)) {
        fs.unlinkSync(liveDumpPathNormalized);
      }
    } catch { /* ignore */ }

    // Find all return addresses of main for silent leak detection trap
    const mainRetAddrs = await this.gdbService.findMainReturnAddresses(executablePath, gdbPath);
    let gdbTrapScript = 'set breakpoint pending on\n';

    // Source static Python GDB hooks script (initializes resource tracking & debug printf)
    const hooksScriptPath = path.win32.join(this.gdbService.extensionPath, 'data', 'scripts', 'cvi_gdb_hooks.py').replace(/\\/g, '/');
    const hasPythonHooks = fs.existsSync(hooksScriptPath);
    if (hasPythonHooks) {
      gdbTrapScript += `source ${hooksScriptPath}\n`;
      // Install Python internal silent exit trap hooks on all main ret addresses and termination functions
      const explicitAddrsArg = mainRetAddrs.join(' ');
      gdbTrapScript += `cvi_install_exit_trap "${exitDumpPathNormalized}" ${explicitAddrsArg}\n`;
      for (const retAddr of mainRetAddrs) {
        this.traceOutput.appendLine(`[CVI Debug] Configured silent internal exit leak trap at main return: ${retAddr}`);
      }
    } else {
      // Fallback GDB script breakpoints if Python hooks script is unavailable
      for (const retAddr of mainRetAddrs) {
        this.traceOutput.appendLine(`[CVI Debug] Configured silent exit leak trap at main return: ${retAddr}`);
        gdbTrapScript += `break *${retAddr}\ncommands\nsilent\ncvi_dump_resources "${exitDumpPathNormalized}"\ncontinue\nend\n`;
      }
      gdbTrapScript += `break CloseCVIRTE\ncommands\nsilent\ncvi_dump_resources "${exitDumpPathNormalized}"\ncontinue\nend\n`;
      gdbTrapScript += `break exit\ncommands\nsilent\ncvi_dump_resources "${exitDumpPathNormalized}"\ncontinue\nend\n`;
      gdbTrapScript += `break _exit\ncommands\nsilent\ncvi_dump_resources "${exitDumpPathNormalized}"\ncontinue\nend\n`;
      gdbTrapScript += `break ExitProcess\ncommands\nsilent\ncvi_dump_resources "${exitDumpPathNormalized}"\ncontinue\nend\n`;
    }

    const breakOnRuntimeErrors = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('debug.breakOnRuntimeErrors', true);
    if (breakOnRuntimeErrors) {
      this.traceOutput.appendLine('[CVI Debug] Configured break interception for CVI runtime and library errors.');
      if (is64) {
        const hookOffset = 247;
        const msgExpr = '(char*)$rdx';
        const sevExpr = '$rcx';

        gdbTrapScript += `break ReportUPError\ncommands\nsilent\ntb *ReportUPError+${hookOffset}\ncommands\nsilent\nprintf "\\n================================================================================\\n"\nif ${sevExpr} == 1\nprintf " [LABWINDOWS/CVI FATAL RUN-TIME ERROR]\\n A FATAL run-time memory error occurred in user code!\\n"\nelse\nprintf " [LABWINDOWS/CVI RUN-TIME CHECK ERROR]\\n Execution paused because a LabWindows/CVI Run-Time Check failed!\\n"\nend\nprintf "\\n CVI Error: %s\\n\\n", ${msgExpr}\nprintf " Offending line is highlighted in the VS Code editor.\\n"\nprintf " Check Call Stack and Variables in VS Code to inspect the state.\\n================================================================================\\n\\n"\nreturn\nend\ncontinue\nend\n`;
      } else {
        // 32-bit x86: ReportUPError is cdecl. Intercept at entry point safely without stack distortion
        gdbTrapScript += `break ReportUPError\ncommands\nprintf "\\n================================================================================\\n [LABWINDOWS/CVI RUN-TIME CHECK ERROR]\\n Execution paused because a LabWindows/CVI Run-Time Check failed!\\n Check Call Stack and Variables in VS Code to inspect the offending line.\\n================================================================================\\n\\n"\nend\n`;
      }
      gdbTrapScript += `break _UPLibReportError\ncommands\nprintf "\\n================================================================================\\n [LABWINDOWS/CVI LIBRARY ERROR]\\n Execution paused: A LabWindows/CVI library function reported a run-time error.\\n Check Call Stack in VS Code to identify the library call.\\n================================================================================\\n\\n"\nend\n`;
      gdbTrapScript += `break _UPLibBreakpoint\ncommands\nprintf "\\n================================================================================\\n [LABWINDOWS/CVI BREAKPOINT]\\n Execution paused: Breakpoint() triggered from LabWindows/CVI code.\\n================================================================================\\n\\n"\nend\n`;
      gdbTrapScript += `break CVIAssert\ncommands\nprintf "\\n================================================================================\\n [LABWINDOWS/CVI ASSERTION FAILURE]\\n Execution paused: A LabWindows/CVI assertion (CVIAssert) failed.\\n Check the offending condition and Call Stack in VS Code.\\n================================================================================\\n\\n"\nend\n`;
    }
    fs.writeFileSync(trapScriptPath, gdbTrapScript, 'utf8');

    const setupCommands: any[] = [
      {
        description: 'Set debugger target architecture',
        text: is64 ? 'set architecture i386:x86-64' : 'set architecture i386',
        ignoreFailures: true
      },
      {
        description: 'Enable pretty-printing for gdb',
        text: '-enable-pretty-printing',
        ignoreFailures: true
      },
      {
        description: 'Do not stop on DLL load/unload events',
        text: 'set stop-on-solib-events 0',
        ignoreFailures: true
      },
      {
        description: 'Allow pending breakpoints for shared libraries',
        text: 'set breakpoint pending on',
        ignoreFailures: true
      },
      {
        description: 'Disable thread creation/exit log spam',
        text: 'set print thread-events off',
        ignoreFailures: true
      },
      {
        description: 'Disable kernel debug event noise',
        text: 'set debugevents off',
        ignoreFailures: true
      },
      {
        description: 'Disable kernel exception event trapping on break',
        text: 'set debugexceptions off',
        ignoreFailures: true
      },
      {
        description: 'Keep breakpoints always inserted',
        text: 'set breakpoint always-inserted on',
        ignoreFailures: true
      },
      {
        description: 'Install silent exit resource trap',
        text: `source ${trapScriptPath}`,
        ignoreFailures: true
      }
    ];

    const toolchainDataDir = path.win32.join(path.win32.dirname(gdbPath), 'share', 'gdb');
    const hasDataDir = fs.existsSync(toolchainDataDir);
    // Load all DWARF CUs eagerly so indirect function-pointer calls across CUs (e.g. struct vtables)
    // always resolve callee line tables during F11 Step Into (CVI omits CU high_pc/ranges metadata).
    const miDebuggerArgs = [
      ...(hasDataDir ? [`--data-directory="${toolchainDataDir}"`] : []),
      '--readnow'
    ].join(' ');

    const debugConfig: vscode.DebugConfiguration = {
      name: `CVI Debug (GDB): ${ref.name}`,
      type: 'cppdbg',
      request: 'launch',
      targetArchitecture: is64 ? 'x64' : 'x86',
      cviArchitecture: is64 ? 'x64' : 'x86',
      cviExtendedDebugging: isExtended,
      cviDebuggingLevel: buildOptions.debuggingLevel,
      cviExitDumpPath: exitDumpPathNormalized,
      cviLiveDumpPath: liveDumpPathNormalized,
      program: executablePath,
      args: argsList,
      stopAtEntry: false,
      cwd: workingDir,
      environment: envList,
      externalConsole: true,
      MIMode: 'gdb',
      miDebuggerPath: gdbPath,
      miDebuggerArgs,
      unknownBreakpointHandling: 'stop',
      logging: {
        programOutput: true,
        exceptions: false,
        moduleLoad: false
      },
      setupCommands
    };

    this.traceOutput.appendLine(`[CVI Debug] Prepared VS Code native debugging session (GDB) for ${executablePath}...`);
    this.traceOutput.appendLine(`  Debugger : ${gdbPath}`);
    return debugConfig;
  }

  async debugWithVsCode(projectRef?: CviWorkspaceProjectRef): Promise<boolean> {
    const debugConfig = await this.prepareDebugConfiguration(projectRef);
    if (!debugConfig) {
      return false;
    }
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    return await vscode.debug.startDebugging(workspaceFolder, debugConfig);
  }
}
