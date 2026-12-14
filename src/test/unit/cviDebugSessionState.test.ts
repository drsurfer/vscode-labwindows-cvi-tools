import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CviDebugSessionStateService, isCviDebugSession, isSuppressedStoppedEvent } from '../../services/cviDebugSessionState';
import { resolveBuildConfigFlags } from '../../model/cviBuildOptionsModel';
import { CviResourceTrackerService } from '../../services/cviResourceTrackerService';
import { CviBuildService, guardBuildWhileDebugging } from '../../services/cviBuildService';
import { CviDiscreteBuildService } from '../../services/cviDiscreteBuildService';
import { CviDebugLauncherService } from '../../services/cviDebugLauncherService';
import { CviParser } from '../../model/cviParser';
import { MockOutputChannel } from '../mockVscode';

describe('CviDebugSessionState & Breakpoint Performance Tests', () => {
  test('auto-resumes transient Signal 0 caused by live setBreakpoints while running and skips Debug view switch', () => {
    const executedCommands: string[] = [];
    const originalExec = vscode.commands.executeCommand;
    (vscode.commands as any).executeCommand = async (cmd: string) => {
      executedCommands.push(cmd);
      return undefined;
    };

    try {
      const traceLines: string[] = [];
      const mockTrace: any = { appendLine: (l: string) => traceLines.push(l) };
      const svc = new CviDebugSessionStateService(mockTrace);

      const sentRequests: Array<{ command: string; args: any }> = [];
      const mockSession: any = {
        id: 'sess-live-bp',
        name: 'CVI Debug (GDB): BigApp',
        type: 'cppdbg',
        configuration: { cviProject: 'BigApp.prj', stopAtEntry: false },
        customRequest: async (command: string, args: any) => {
          sentRequests.push({ command, args });
          return {};
        }
      };

      const tracker = svc.createTrackerForSession(mockSession);

      // 1. Target begins running after configurationDone
      tracker.onWillReceiveMessage?.({ type: 'request', command: 'configurationDone' });

      // 2. User sets a breakpoint while running (NOT a pause request)
      tracker.onWillReceiveMessage?.({ type: 'request', command: 'setBreakpoints', arguments: {} });

      // 3. MIEngine emits Signal 0 exception from -exec-interrupt
      const stoppedMsg: any = {
        type: 'event',
        event: 'stopped',
        body: {
          reason: 'exception',
          text: 'Signal 0',
          threadId: 1,
          allThreadsStopped: true
        }
      };
      tracker.onDidSendMessage?.(stoppedMsg);

      assert.strictEqual(isSuppressedStoppedEvent(stoppedMsg), true, 'Transient Signal 0 stop must be flagged suppressed');
      assert.strictEqual(stoppedMsg.body.reason, 'pause', 'Reason must be downgraded from exception to prevent error widget');
      assert.strictEqual(stoppedMsg.body.preserveFocusHint, true, 'preserveFocusHint must be true to keep editor focus intact');
      assert.strictEqual(stoppedMsg.body.text, undefined);
      assert.strictEqual(sentRequests.length, 1, 'Must issue continue request immediately');
      assert.strictEqual(sentRequests[0].command, 'continue');
      assert.strictEqual(executedCommands.includes('workbench.view.debug'), false, 'Must NOT switch sidebar on transient live-breakpoint stop');
      assert.ok(traceLines.some((l) => l.includes('Resumed execution transparently')));

      svc.dispose();
    } finally {
      (vscode.commands as any).executeCommand = originalExec;
    }
  });

  test('does NOT misclassify 64-bit hex addresses containing 0x0000... as Signal 0 live-breakpoint interrupts', () => {
    const executedCommands: string[] = [];
    const originalExec = vscode.commands.executeCommand;
    (vscode.commands as any).executeCommand = async (cmd: string) => {
      executedCommands.push(cmd);
      return undefined;
    };

    try {
      const svc = new CviDebugSessionStateService();
      const sentRequests: Array<{ command: string; args: any }> = [];
      const mockSession: any = {
        id: 'sess-hex-addr',
        name: 'CVI Debug (GDB): MTX',
        type: 'cppdbg',
        configuration: { cviProject: 'MTX.prj', stopAtEntry: false },
        customRequest: async (command: string, args: any) => {
          sentRequests.push({ command, args });
          return {};
        }
      };

      const tracker = svc.createTrackerForSession(mockSession);
      tracker.onWillReceiveMessage?.({ type: 'request', command: 'configurationDone' });
      tracker.onWillReceiveMessage?.({ type: 'request', command: 'setBreakpoints', arguments: {} });

      const stoppedMsg: any = {
        type: 'event',
        event: 'stopped',
        body: {
          reason: 'exception',
          text: 'Hit breakpoint 2 at 0x00007ff8e02b2a90.',
          threadId: 1,
          allThreadsStopped: true
        }
      };
      tracker.onDidSendMessage?.(stoppedMsg);

      assert.strictEqual(isSuppressedStoppedEvent(stoppedMsg), false, 'Breakpoint stop with 64-bit 0x0000... address must NOT be suppressed');
      assert.strictEqual(sentRequests.length, 0, 'Must NOT auto-resume on real breakpoint exception');
      assert.strictEqual(executedCommands.includes('workbench.view.debug'), true, 'Must reveal Debug sidebar');

      svc.dispose();
    } finally {
      (vscode.commands as any).executeCommand = originalExec;
    }
  });

  test('does NOT suppress Signal 0 when user explicitly clicked Pause and switches to Debug sidebar', () => {
    const executedCommands: string[] = [];
    const originalExec = vscode.commands.executeCommand;
    (vscode.commands as any).executeCommand = async (cmd: string) => {
      executedCommands.push(cmd);
      return undefined;
    };

    try {
      const svc = new CviDebugSessionStateService();
      const sentRequests: Array<{ command: string; args: any }> = [];
      const mockSession: any = {
        id: 'sess-user-pause',
        name: 'CVI Debug (GDB): BigApp',
        type: 'cppdbg',
        configuration: { cviProject: 'BigApp.prj', stopAtEntry: false },
        customRequest: async (command: string, args: any) => {
          sentRequests.push({ command, args });
          return {};
        }
      };

      const tracker = svc.createTrackerForSession(mockSession);
      tracker.onWillReceiveMessage?.({ type: 'request', command: 'configurationDone' });
      tracker.onWillReceiveMessage?.({ type: 'request', command: 'pause' });

      const stoppedMsg: any = {
        type: 'event',
        event: 'stopped',
        body: {
          reason: 'exception',
          text: 'Signal 0',
          threadId: 1
        }
      };
      tracker.onDidSendMessage?.(stoppedMsg);

      assert.strictEqual(isSuppressedStoppedEvent(stoppedMsg), false, 'User-requested Pause must NOT be suppressed');
      assert.strictEqual(stoppedMsg.body.reason, 'pause');
      assert.strictEqual(stoppedMsg.body.description, 'Paused by user');
      assert.strictEqual(sentRequests.length, 0, 'Must NOT auto-continue after explicit user Pause');
      assert.strictEqual(executedCommands.includes('workbench.view.debug'), true, 'Must switch sidebar to Debug view on pause');

      svc.dispose();
    } finally {
      (vscode.commands as any).executeCommand = originalExec;
    }
  });

  test('switches sidebar to Debug view immediately on genuine breakpoint hit', () => {
    const executedCommands: string[] = [];
    const originalExec = vscode.commands.executeCommand;
    (vscode.commands as any).executeCommand = async (cmd: string) => {
      executedCommands.push(cmd);
      return undefined;
    };

    try {
      const svc = new CviDebugSessionStateService();
      const mockSession: any = {
        id: 'sess-bp-hit',
        name: 'CVI Debug (GDB): BigApp',
        type: 'cppdbg',
        configuration: { cviProject: 'BigApp.prj', stopAtEntry: false },
        customRequest: async () => ({})
      };

      const tracker = svc.createTrackerForSession(mockSession);
      tracker.onWillReceiveMessage?.({ type: 'request', command: 'configurationDone' });

      const stoppedMsg: any = {
        type: 'event',
        event: 'stopped',
        body: {
          reason: 'breakpoint',
          threadId: 1
        }
      };
      tracker.onDidSendMessage?.(stoppedMsg);

      assert.strictEqual(isSuppressedStoppedEvent(stoppedMsg), false);
      assert.strictEqual(executedCommands.includes('workbench.view.debug'), true, 'Genuine breakpoint must switch to Debug sidebar');

      svc.dispose();
    } finally {
      (vscode.commands as any).executeCommand = originalExec;
    }
  });

  test('CviResourceTrackerService issues zero extra MI requests on normal breakpoint hit', async () => {
    const mockOut: any = { appendLine: () => {} };
    const trackerFactoryCalls: Array<vscode.DebugAdapterTrackerFactory> = [];
    const origRegister = vscode.debug.registerDebugAdapterTrackerFactory;
    (vscode.debug as any).registerDebugAdapterTrackerFactory = (_type: string, factory: vscode.DebugAdapterTrackerFactory) => {
      trackerFactoryCalls.push(factory);
      return new vscode.Disposable(() => {});
    };

    try {
      const svc = new CviResourceTrackerService(mockOut, mockOut);
      const customRequests: string[] = [];
      const mockSession: any = {
        id: 'sess-zero-mi',
        name: 'CVI Debug (GDB): BigApp',
        type: 'cppdbg',
        configuration: { cviProject: 'BigApp.prj', cviExtendedDebugging: true },
        customRequest: async (command: string) => {
          customRequests.push(command);
          return {};
        }
      };

      assert.strictEqual(trackerFactoryCalls.length, 1);
      const adapterTracker = trackerFactoryCalls[0].createDebugAdapterTracker(mockSession) as vscode.DebugAdapterTracker;
      assert.ok(adapterTracker);

      await adapterTracker.onDidSendMessage?.({
        type: 'event',
        event: 'stopped',
        body: { reason: 'breakpoint', threadId: 1 }
      });

      assert.strictEqual(customRequests.length, 0, 'Must issue ZERO extra stackTrace or evaluate requests on normal breakpoint');
      svc.dispose();
    } finally {
      (vscode.debug as any).registerDebugAdapterTrackerFactory = origRegister;
    }
  });

  test('Resource Tracking auto-refresh triggers automatically on breakpoint after debounce and cancels on continue', async () => {
    const trackerFactoryCalls: Array<vscode.DebugAdapterTrackerFactory> = [];
    const startListeners: Array<(session: vscode.DebugSession) => void> = [];
    const origRegister = vscode.debug.registerDebugAdapterTrackerFactory;
    const origOnStart = vscode.debug.onDidStartDebugSession;

    (vscode.debug as any).registerDebugAdapterTrackerFactory = (_type: string, factory: vscode.DebugAdapterTrackerFactory) => {
      trackerFactoryCalls.push(factory);
      return new vscode.Disposable(() => {});
    };
    (vscode.debug as any).onDidStartDebugSession = (listener: (session: vscode.DebugSession) => void) => {
      startListeners.push(listener);
      return new vscode.Disposable(() => {});
    };

    try {
      const mockOut: any = new MockOutputChannel('Test');
      const svc = new CviResourceTrackerService(mockOut, mockOut);
      const evalExpressions: string[] = [];
      const mockSession: any = {
        id: 'sess-auto-refresh',
        name: 'CVI Debug (GDB): App',
        type: 'cppdbg',
        configuration: { cviProject: 'App.prj', cviExtendedDebugging: true },
        customRequest: async (command: string, args: any) => {
          if (command === 'evaluate') {
            evalExpressions.push(args?.expression ?? '');
          }
          return { result: '' };
        }
      };

      for (const l of startListeners) l(mockSession);
      const adapterTracker = trackerFactoryCalls[0].createDebugAdapterTracker(mockSession) as vscode.DebugAdapterTracker;

      // Stop at breakpoint: 0 ms should NOT fire synchronously, ~450 ms SHOULD fire automatically
      await adapterTracker.onDidSendMessage?.({
        type: 'event',
        event: 'stopped',
        body: { reason: 'breakpoint', threadId: 1 }
      });
      assert.strictEqual(evalExpressions.length, 0, 'Must defer refresh so 0 ms breakpoint highlight stays instant');

      await new Promise((resolve) => setTimeout(resolve, 480));
      assert.ok(evalExpressions.some((e) => e.includes('cvi_dump_resources')), 'Auto-refresh must run automatically after debounce');

      // Stop then immediately continue within 400 ms: pending refresh must cancel
      const countBeforeContinue = evalExpressions.length;
      await adapterTracker.onDidSendMessage?.({
        type: 'event',
        event: 'stopped',
        body: { reason: 'step', threadId: 1 }
      });
      adapterTracker.onWillReceiveMessage?.({ type: 'request', command: 'continue' });
      await new Promise((resolve) => setTimeout(resolve, 460));
      assert.strictEqual(evalExpressions.length, countBeforeContinue, 'Pending auto-refresh must cancel on continue');

      svc.dispose();
    } finally {
      (vscode.debug as any).registerDebugAdapterTrackerFactory = origRegister;
      (vscode.debug as any).onDidStartDebugSession = origOnStart;
    }
  });

  test('blocks single/batch build, rebuild, clean, and file compile when a debug session is active', async () => {
    const warnings: string[] = [];
    const origWarn = vscode.window.showWarningMessage;
    const origActive = vscode.debug.activeDebugSession;
    (vscode.window as any).showWarningMessage = async (msg: string) => {
      warnings.push(msg);
      return undefined;
    };

    try {
      const parser = new CviParser();
      const projectRef = { index: 1, name: 'App', relativePath: 'App.prj', absolutePath: 'C:\\App\\App.prj', exists: true };
      const fakeWorkspaces = { activeProjectRef: projectRef, currentWorkspace: undefined } as any;
      const out = new MockOutputChannel('CVI') as any;
      const builds = new CviBuildService(parser, fakeWorkspaces, {} as any, {} as any, {} as any, out, out, {} as any);
      const discrete = new CviDiscreteBuildService(parser, fakeWorkspaces, {} as any, {} as any, {} as any, {} as any, out, out, {} as any);
      builds.setDiscreteBuildService(discrete);

      // Not debugging -> helper does not block
      (vscode.debug as any).activeDebugSession = undefined;
      assert.strictEqual(guardBuildWhileDebugging('build', out), false);

      // Active debug session -> blocks all compilation/clean/batch actions
      (vscode.debug as any).activeDebugSession = { id: 'active-1', name: 'CVI Debug (GDB): App', type: 'cppdbg' };
      assert.strictEqual(guardBuildWhileDebugging('build', out), true);
      assert.strictEqual(await builds.build(false, projectRef), false);
      assert.strictEqual(await builds.build(true, projectRef), false);
      await builds.clean(projectRef);
      await builds.batchBuildModal(projectRef);
      assert.strictEqual(await builds.compileFile('C:\\App\\main.c', projectRef), false);
      assert.strictEqual(await discrete.build(false, projectRef), false);
      await discrete.clean(projectRef);

      assert.ok(warnings.length >= 7, 'Each blocked build/clean/batch/compile action must notify user cleanly');
      assert.ok(warnings.every((w) => w.includes('Stop debugging first')));
    } finally {
      (vscode.window as any).showWarningMessage = origWarn;
      (vscode.debug as any).activeDebugSession = origActive;
    }
  });

  test('isCviDebugSession identifies CVI sessions and rejects unrelated cppdbg sessions', () => {
    assert.strictEqual(isCviDebugSession({ type: 'cvi', name: 'Anything', configuration: {} } as any), true);
    assert.strictEqual(isCviDebugSession({ type: 'cppdbg', name: 'CVI Debug (GDB): App', configuration: {} } as any), true);
    assert.strictEqual(isCviDebugSession({ type: 'cppdbg', name: 'Native', configuration: { cviProject: 'App.prj' } } as any), true);
    assert.strictEqual(isCviDebugSession({ type: 'cppdbg', name: 'Native', configuration: { cviArchitecture: 'x64' } } as any), true);
    assert.strictEqual(isCviDebugSession({ type: 'cppdbg', name: 'Other C++ App', configuration: { program: 'D:\\foo\\app.exe' } } as any), false);
    assert.strictEqual(isCviDebugSession({ type: 'node', name: 'CVI Script', configuration: {} } as any), false);
  });

  test('resolveBuildConfigFlags handles standard modes and custom build configurations', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-cfg-flags-'));
    const prjPath = path.join(tmpDir, 'test.prj');
    fs.writeFileSync(
      prjPath,
      [
        '[Project Header]',
        'Version = 1900',
        '[Custom Build Config 1]',
        'Config Name = "FastRelease64"',
        'Is Release = True',
        'Is 64-Bit = True',
        '[Custom Build Config 2]',
        'Config Name = "DevDebug32"',
        'Is Release = False',
        'Is 64-Bit = False'
      ].join('\n'),
      'utf8'
    );
    try {
      assert.deepStrictEqual(resolveBuildConfigFlags(prjPath, 'debug'), { isDebug: true, is64: false });
      assert.deepStrictEqual(resolveBuildConfigFlags(prjPath, 'release64'), { isDebug: false, is64: true });
      assert.deepStrictEqual(resolveBuildConfigFlags(prjPath, 'debug', 'fastrelease64'), { isDebug: false, is64: true });
      assert.deepStrictEqual(resolveBuildConfigFlags(prjPath, 'release64', 'DevDebug32'), { isDebug: true, is64: false });
      assert.deepStrictEqual(resolveBuildConfigFlags(prjPath, 'debug64', 'NonExistent'), { isDebug: true, is64: true });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('CviDebugLauncherService passes --readnow in miDebuggerArgs so GDB indexes all DWARF CUs for indirect F11 stepping', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-gdb-readnow-'));
    const prjPath = path.join(tmpDir, 'App.prj');
    const exePath = path.join(tmpDir, 'App64_debug.exe');
    const gdbBinDir = path.join(tmpDir, 'toolchain');
    const gdbDataDir = path.join(gdbBinDir, 'share', 'gdb');
    const gdbExe = path.join(gdbBinDir, 'gdb.exe');
    fs.mkdirSync(gdbDataDir, { recursive: true });
    fs.writeFileSync(gdbExe, '', 'utf8');
    fs.writeFileSync(exePath, '', 'utf8');
    fs.writeFileSync(
      prjPath,
      [
        '[Project Header]',
        'Version = 2000',
        'Target Type = "Executable"',
        '[Create Executable]',
        'Executable File_Debug64 Is Rel = True',
        'Executable File_Debug64 Rel Path = "App64_debug.exe"',
        '[Default Build Config Debug64]',
        'Target Name = "App64_debug.exe"',
        'Debugging Level = "Extended"'
      ].join('\n'),
      'utf8'
    );

    try {
      const parser = new CviParser();
      const ref = { index: 0, name: 'App', relativePath: 'App.prj', absolutePath: prjPath, exists: true };
      const fakeWs: any = { currentWorkspace: undefined, activeProjectRef: ref, getProject: () => parser.parseProject(prjPath) };
      const fakeSettings: any = {
        getSettings: () => ({ run: { arguments: '', workingDirectory: '', environmentOptions: '', externalProcessPath: '' } }),
        parseEnvironment: () => ({}),
        parseArguments: () => []
      };
      const fakeGdb: any = {
        extensionPath: tmpDir,
        ensureGdb: async () => gdbExe,
        findMainReturnAddresses: async () => [],
        enableDwarfSymbols: async () => true
      };
      const fakeBuildHost: any = {
        buildMode: 'debug64',
        build: async () => true,
        resolveProjectEffectiveBuildConfig: () => ({ mode: 'debug64', displayLabel: 'Debug64' })
      };
      const mainOut = new MockOutputChannel('CVI') as any;
      const traceOut = new MockOutputChannel('CVI Trace') as any;
      const launcher = new CviDebugLauncherService(parser, fakeWs, fakeSettings, fakeGdb, fakeBuildHost, mainOut, traceOut);
      const cfg = await launcher.prepareDebugConfiguration(ref);
      assert.ok(cfg, 'prepareDebugConfiguration must return a config');
      assert.ok(String(cfg.miDebuggerArgs).includes('--readnow'), `miDebuggerArgs must include --readnow, got: ${cfg.miDebuggerArgs}`);
      assert.ok(String(cfg.miDebuggerArgs).includes(`--data-directory="${gdbDataDir}"`), 'miDebuggerArgs must preserve bundled data-directory');
      assert.strictEqual(mainOut.lines.length, 0, 'Detailed GDB preparation logs must not clutter main Output');
      assert.ok(traceOut.lines.some((line: string) => line.includes('[CVI Debug] Configured break interception')), 'Break interception log must go to Build Trace');
      assert.ok(traceOut.lines.some((line: string) => line.includes('[CVI Debug] Prepared VS Code native debugging session (GDB)')), 'GDB prepared log must go to Build Trace');
      assert.ok(traceOut.lines.some((line: string) => line.includes('Debugger :')), 'Debugger path log must go to Build Trace');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('batchBuildModal emits a blank line in Output and Build Trace between consecutive configurations', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-batch-blank-'));
    const prjPath = path.join(tmpDir, 'App.prj');
    const cwsPath = path.join(tmpDir, 'App.cws');
    fs.writeFileSync(
      prjPath,
      [
        '[Project Header]',
        'Version = 2600',
        'Target Type = "Executable"',
        '[Default Build Config Debug]',
        'Config Name = "Debug"',
        'Is 64-Bit = False',
        'Is Release = False',
        '[Default Build Config Release]',
        'Config Name = "Release"',
        'Is 64-Bit = False',
        'Is Release = True'
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      cwsPath,
      '[Workspace Header]\nVersion = 2600\nNumber of Projects = 1\nActive Project = 1\nProject 0001 = "App.prj"\n',
      'utf8'
    );

    const origActive = vscode.debug.activeDebugSession;
    const origQuickPick = vscode.window.showQuickPick;
    let pickStep = 0;
    (vscode.debug as any).activeDebugSession = undefined;
    (vscode.window as any).showQuickPick = async (items: any[]) => {
      pickStep++;
      if (pickStep === 1) {
        return [items[0], items[1]];
      }
      return items[0];
    };

    try {
      const parser = new CviParser();
      const projectRef = { index: 1, name: 'App', relativePath: 'App.prj', absolutePath: prjPath, exists: true };
      const fakeWorkspaces: any = {
        currentWorkspace: { path: cwsPath, name: 'App', activeProjectIndex: 1, projects: [projectRef] },
        activeProjectRef: projectRef,
        synchronizeLibrariesForWorkspace: () => undefined,
        refresh: () => undefined
      };
      const mainOut = new MockOutputChannel('LabWindows/CVI') as any;
      const traceOut = new MockOutputChannel('LabWindows/CVI Build Trace') as any;
      const builds = new CviBuildService(parser, fakeWorkspaces, {} as any, {} as any, {} as any, mainOut, traceOut, {} as any);
      builds.setDiscreteBuildService({
        build: async () => {
          mainOut.appendLine('Build complete. 1 succeeded, 0 up-to-date, 0 failed');
          return true;
        },
        clean: async () => {
          mainOut.appendLine('Cleaned');
        }
      } as any);

      await builds.batchBuildModal(projectRef);

      const secondHeaderIdx = mainOut.lines.indexOf('Batch building configuration: Release =========');
      assert.ok(secondHeaderIdx > 1, `Expected second configuration header in Output, got: ${JSON.stringify(mainOut.lines)}`);
      assert.strictEqual(mainOut.lines[secondHeaderIdx - 1], '', 'Expected a blank separator line before second batch target in Output');

      const secondTraceIdx = traceOut.lines.findIndex((line: string) => line.includes('Setting build mode to: Release'));
      assert.ok(secondTraceIdx > 0);
      assert.strictEqual(traceOut.lines[secondTraceIdx - 1], '', 'Expected a blank separator line before second batch target in Build Trace');
    } finally {
      (vscode.window as any).showQuickPick = origQuickPick;
      (vscode.debug as any).activeDebugSession = origActive;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('batchBuildModal discovers [Custom Build Config N] sections and formats rebuilding/cleaning headers', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvi-batch-custom-'));
    const prjPath = path.join(tmpDir, 'CustomApp.prj');
    const cwsPath = path.join(tmpDir, 'CustomApp.cws');
    fs.writeFileSync(
      prjPath,
      [
        '[Project Header]',
        'Version = 2600',
        'Target Type = "Executable"',
        '[Default Build Config Debug]',
        'Config Name = "Debug"',
        'Is 64-Bit = False',
        'Is Release = False',
        '[Custom Build Configs]',
        'Num Custom Build Configs = 1',
        '[Custom Build Config 1]',
        'Config Name = "Profiling64"',
        'Is 64-Bit = True',
        'Is Release = False'
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      cwsPath,
      '[Workspace Header]\nVersion = 2600\nNumber of Projects = 1\nActive Project = 1\nProject 0001 = "CustomApp.prj"\n',
      'utf8'
    );

    const origActive = vscode.debug.activeDebugSession;
    const origQuickPick = vscode.window.showQuickPick;
    const origGetConfiguration = vscode.workspace.getConfiguration;
    const configValues: Record<string, any> = { buildMode: 'debug', customBuildConfiguration: '', buildEngine: 'ninja' };
    const seenModes: string[] = [];
    let capturedCustomPick: any;
    let pickStep = 0;
    (vscode.debug as any).activeDebugSession = undefined;
    (vscode.workspace as any).getConfiguration = () => ({
      get: (key: string, fallback?: any) => (key in configValues ? configValues[key] : fallback),
      update: async (key: string, value: any) => {
        configValues[key] = value;
      }
    });
    (vscode.window as any).showQuickPick = async (items: any[]) => {
      pickStep++;
      if (pickStep === 1) {
        capturedCustomPick = items.find((it) => it.isCustom && it.customName === 'Profiling64');
        return capturedCustomPick ? [capturedCustomPick] : [];
      }
      return items.find((it) => it.action === 'clean');
    };

    try {
      const parser = new CviParser();
      const projectRef = { index: 1, name: 'CustomApp', relativePath: 'CustomApp.prj', absolutePath: prjPath, exists: true };
      const fakeWorkspaces: any = {
        currentWorkspace: { path: cwsPath, name: 'CustomApp', activeProjectIndex: 1, projects: [projectRef] },
        activeProjectRef: projectRef,
        synchronizeLibrariesForWorkspace: () => undefined,
        refresh: () => undefined
      };
      const mainOut = new MockOutputChannel('LabWindows/CVI') as any;
      const traceOut = new MockOutputChannel('LabWindows/CVI Build Trace') as any;
      const builds = new CviBuildService(parser, fakeWorkspaces, {} as any, {} as any, {} as any, mainOut, traceOut, {} as any);
      builds.setDiscreteBuildService({
        build: async () => true,
        clean: async () => {
          seenModes.push(vscode.workspace.getConfiguration('labwindowsCvi').get<string>('buildMode', ''));
        }
      } as any);

      await builds.batchBuildModal(projectRef);

      assert.ok(capturedCustomPick, 'Expected Profiling64 custom configuration in Batch Build QuickPick');
      assert.strictEqual(capturedCustomPick.mode, 'debug64', 'Expected custom config base mode to reflect Is 64-Bit = True, Is Release = False');
      assert.ok(
        mainOut.lines.includes('Batch cleaning configuration: Profiling64 ========='),
        `Expected cleaning batch header, got: ${JSON.stringify(mainOut.lines)}`
      );
      assert.strictEqual(seenModes[0], 'debug64', 'Expected batch loop to apply custom config base buildMode debug64');
    } finally {
      (vscode.workspace as any).getConfiguration = origGetConfiguration;
      (vscode.window as any).showQuickPick = origQuickPick;
      (vscode.debug as any).activeDebugSession = origActive;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
