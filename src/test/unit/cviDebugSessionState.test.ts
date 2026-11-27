import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import * as vscode from 'vscode';
import { CviDebugSessionStateService, isSuppressedStoppedEvent } from '../../services/cviDebugSessionState';
import { CviResourceTrackerService } from '../../services/cviResourceTrackerService';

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
});
