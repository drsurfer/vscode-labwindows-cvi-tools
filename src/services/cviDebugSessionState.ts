import * as vscode from 'vscode';

interface SessionExecutionState {
  isRunning: boolean;
  awaitingUserPause: boolean;
  awaitingLiveBreakpointSync: boolean;
  stopAtEntry: boolean;
  liveSyncTimer?: NodeJS.Timeout;
}

const suppressedStoppedMessages = new WeakSet<object>();

/**
 * Returns true if the given DAP `stopped` message was a transient internal interrupt
 * (e.g. Windows GDB `Signal 0` triggered when inserting breakpoints while running)
 * that has already been scheduled for transparent auto-resume.
 */
export function isSuppressedStoppedEvent(message: unknown): boolean {
  return typeof message === 'object' && message !== null && suppressedStoppedMessages.has(message);
}

/**
 * Identifies whether a VS Code debug session targets a LabWindows/CVI binary.
 */
export function isCviDebugSession(session: vscode.DebugSession): boolean {
  if (session.type === 'cvi') {
    return true;
  }
  if (session.type === 'cppdbg') {
    const name = session.name.toLowerCase();
    const config = session.configuration;
    return (
      name.includes('cvi') ||
      Boolean(config?.cviProject) ||
      Boolean(config?.cviArchitecture) ||
      (typeof config?.program === 'string' && config.program.toLowerCase().includes('cvi'))
    );
  }
  return false;
}

function isInterruptSignalDescription(body: any): boolean {
  const desc = String(body?.description || body?.text || '');
  return (
    desc.includes('Signal 0') ||
    desc.includes('SIGINT') ||
    desc.includes('Interrupt') ||
    /\b0x0+\b/i.test(desc)
  );
}

/**
 * Coordinates DAP execution state across CVI debug sessions so that:
 * 1. Transient `Signal 0` stops caused by live breakpoint updates while running are auto-resumed
 *    silently without halting in the main loop or triggering downstream trackers.
 * 2. Genuine breakpoint/pause/exception stops immediately reveal the Run & Debug sidebar.
 */
export class CviDebugSessionStateService implements vscode.Disposable {
  private readonly states = new Map<string, SessionExecutionState>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly traceOutput?: vscode.OutputChannel) {
    this.register();
  }

  private clearTimer(state: SessionExecutionState): void {
    if (state.liveSyncTimer) {
      clearTimeout(state.liveSyncTimer);
      state.liveSyncTimer = undefined;
    }
  }

  private getOrCreateState(session: vscode.DebugSession): SessionExecutionState {
    let state = this.states.get(session.id);
    if (!state) {
      state = {
        isRunning: false,
        awaitingUserPause: false,
        awaitingLiveBreakpointSync: false,
        stopAtEntry: Boolean(session.configuration?.stopAtEntry)
      };
      this.states.set(session.id, state);
    }
    return state;
  }

  private register(): void {
    this.disposables.push(
      vscode.debug.onDidTerminateDebugSession((session) => {
        const state = this.states.get(session.id);
        if (state) {
          this.clearTimer(state);
          this.states.delete(session.id);
        }
      })
    );

    const trackerFactory: vscode.DebugAdapterTrackerFactory = {
      createDebugAdapterTracker: (session: vscode.DebugSession) => {
        if (!isCviDebugSession(session)) {
          return undefined;
        }
        return this.createTrackerForSession(session);
      }
    };

    this.disposables.push(
      vscode.debug.registerDebugAdapterTrackerFactory('cppdbg', trackerFactory),
      vscode.debug.registerDebugAdapterTrackerFactory('cvi', trackerFactory)
    );
  }

  /**
   * Creates the DAP tracker hooks for a specific session (exposed for deterministic unit testing).
   */
  public createTrackerForSession(session: vscode.DebugSession): vscode.DebugAdapterTracker {
    const state = this.getOrCreateState(session);

    return {
      onWillReceiveMessage: (message: any) => {
        if (message?.type !== 'request') {
          return;
        }
        const cmd = message.command;
        if (cmd === 'configurationDone') {
          if (!state.stopAtEntry) {
            state.isRunning = true;
          }
          return;
        }
        if (cmd === 'continue' || cmd === 'next' || cmd === 'stepIn' || cmd === 'stepOut' || cmd === 'restart') {
          state.isRunning = true;
          state.awaitingUserPause = false;
          return;
        }
        if (cmd === 'pause') {
          state.awaitingUserPause = true;
          state.awaitingLiveBreakpointSync = false;
          this.clearTimer(state);
          return;
        }
        if (
          cmd === 'setBreakpoints' ||
          cmd === 'setFunctionBreakpoints' ||
          cmd === 'setExceptionBreakpoints' ||
          cmd === 'setDataBreakpoints'
        ) {
          if (state.isRunning && !state.awaitingUserPause) {
            state.awaitingLiveBreakpointSync = true;
            this.clearTimer(state);
            state.liveSyncTimer = setTimeout(() => {
              state.awaitingLiveBreakpointSync = false;
              state.liveSyncTimer = undefined;
            }, 15000);
          }
        }
      },
      onDidSendMessage: (message: any) => {
        if (message?.type !== 'event') {
          return;
        }
        if (message.event === 'continued') {
          state.isRunning = true;
          state.awaitingUserPause = false;
          return;
        }
        if (message.event === 'terminated' || message.event === 'exited') {
          state.isRunning = false;
          state.awaitingUserPause = false;
          state.awaitingLiveBreakpointSync = false;
          this.clearTimer(state);
          return;
        }
        if (message.event === 'stopped') {
          state.isRunning = false;
          const body = message.body || {};
          const isInterrupt = body.reason === 'exception' && isInterruptSignalDescription(body);

          if (isInterrupt && state.awaitingLiveBreakpointSync && !state.awaitingUserPause) {
            suppressedStoppedMessages.add(message);
            state.awaitingLiveBreakpointSync = false;
            this.clearTimer(state);

            // Prevent VS Code from rendering an Exception widget or stealing editor focus to the main loop
            body.reason = 'pause';
            body.description = 'Updating live breakpoints...';
            body.preserveFocusHint = true;
            delete body.text;

            this.traceOutput?.appendLine(
              '[CVI Debug] Resumed execution transparently after live breakpoint update (Signal 0 interrupt).'
            );
            const threadId = body.threadId ?? 1;
            void session.customRequest('continue', { threadId });
            return;
          }

          state.awaitingUserPause = false;
          state.awaitingLiveBreakpointSync = false;
          this.clearTimer(state);

          if (isInterrupt) {
            body.reason = 'pause';
            body.description = 'Paused by user';
            delete body.text;
          }

          const reason = body.reason ?? 'breakpoint';
          if (reason === 'breakpoint' || reason === 'exception' || reason === 'pause' || reason === 'entry') {
            void vscode.commands.executeCommand('workbench.view.debug');
          }
        }
      }
    };
  }

  dispose(): void {
    for (const state of this.states.values()) {
      this.clearTimer(state);
    }
    this.states.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }
}
