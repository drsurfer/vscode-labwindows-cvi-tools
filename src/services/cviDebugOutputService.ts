import * as vscode from 'vscode';

/**
 * Service providing a dedicated "LabWindows/CVI Debug Output" window in VS Code,
 * perfectly mirroring the native LabWindows/CVI IDE "Debug Output Window".
 *
 * In CVI, calls to `DebugPrintf(...)` format text and invoke Win32 `OutputDebugStringA`.
 * When debugging with GDB on Windows, these trigger an OUTPUT_DEBUG_STRING_EVENT which
 * GDB formats as `warning: <message>`. This service intercepts those DAP output events,
 * filters out OS/GDB noise, and routes the cleaned text to the dedicated Output Channel.
 */
export class CviDebugOutputService implements vscode.Disposable {
  private readonly outputChannel: vscode.OutputChannel;
  private readonly disposables: vscode.Disposable[] = [];
  private hasShownForCurrentSession = false;
  private activeSessionId?: string;

  constructor() {
    this.outputChannel = vscode.window.createOutputChannel('LabWindows/CVI Debug Output');
    this.disposables.push(this.outputChannel);
    this.registerCommands();
    this.registerDebugLifecycle();
  }

  show(preserveFocus: boolean = true): void {
    this.outputChannel.show(preserveFocus);
  }

  clear(): void {
    this.outputChannel.clear();
  }

  append(text: string): void {
    this.outputChannel.append(text);
  }

  appendLine(line: string): void {
    this.outputChannel.appendLine(line);
  }

  private registerCommands(): void {
    this.disposables.push(
      vscode.commands.registerCommand('labwindowsCvi.showDebugOutputWindow', () => {
        this.show(false);
      }),
      vscode.commands.registerCommand('labwindowsCvi.clearDebugOutputWindow', () => {
        this.clear();
      })
    );
  }

  private isCviSession(session: vscode.DebugSession): boolean {
    if (session.type === 'cvi') {
      return true;
    }
    if (session.type === 'cppdbg') {
      const name = session.name.toLowerCase();
      const config = session.configuration;
      return name.includes('cvi') || !!config?.cviProject || !!config?.cviArchitecture || !!config?.program?.toLowerCase().includes('cvi');
    }
    return false;
  }

  private registerDebugLifecycle(): void {
    // 1. Session start
    this.disposables.push(
      vscode.debug.onDidStartDebugSession((session) => {
        if (!this.isCviSession(session)) {
          return;
        }

        this.activeSessionId = session.id;
        this.hasShownForCurrentSession = false;

        const clearOnStart = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('debug.clearDebugOutputOnStart', true);
        if (clearOnStart) {
          this.outputChannel.clear();
        }

        const now = new Date().toLocaleTimeString();
        this.outputChannel.appendLine(`================================================================================`);
        this.outputChannel.appendLine(`[LabWindows/CVI Debug Output] Session started at ${now}: ${session.name}`);
        this.outputChannel.appendLine(`================================================================================`);

        const autoShow = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('debug.showDebugOutputWindow', true);
        if (autoShow) {
          this.outputChannel.show(true);
          this.hasShownForCurrentSession = true;
        }
      })
    );

    // 2. Session terminate
    this.disposables.push(
      vscode.debug.onDidTerminateDebugSession((session) => {
        if (this.activeSessionId !== session.id) {
          return;
        }

        const now = new Date().toLocaleTimeString();
        this.outputChannel.appendLine(`--------------------------------------------------------------------------------`);
        this.outputChannel.appendLine(`[LabWindows/CVI Debug Output] Session terminated at ${now}`);
        this.outputChannel.appendLine(`================================================================================\n`);
        this.activeSessionId = undefined;
      })
    );

    // 3. Register Debug Adapter Tracker on cppdbg to capture DebugPrintf output
    this.disposables.push(
      vscode.debug.registerDebugAdapterTrackerFactory('cppdbg', {
        createDebugAdapterTracker: (session: vscode.DebugSession) => {
          if (!this.isCviSession(session)) {
            return undefined;
          }

          return {
            onDidSendMessage: (message: any) => {
              if (message.type === 'event' && message.event === 'output') {
                const outText = message.body?.output;
                if (typeof outText === 'string') {
                  this.processDapOutput(outText);
                }
              }
            }
          };
        }
      })
    );
  }

  /**
   * Processes raw DAP output text from GDB, extracting user DebugPrintf / OutputDebugString messages.
   */
  private processDapOutput(rawText: string): void {
    if (!rawText) {
      return;
    }

    const lines = rawText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // GDB wraps OutputDebugString events with "warning: <message>"
      const warningMatch = line.match(/^\s*(?:warning:\s*|OutputDebugString:\s*|gdb:\s*warning:\s*)(.*)$/i);
      if (!warningMatch) {
        continue;
      }

      const payload = warningMatch[1];
      if (!payload || this.isIgnoredDiagnostic(payload)) {
        continue;
      }

      // Automatically show window if not already shown
      const autoShow = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('debug.showDebugOutputWindow', true);
      if (autoShow && !this.hasShownForCurrentSession) {
        this.outputChannel.show(true);
        this.hasShownForCurrentSession = true;
      }

      // Append cleanly to Debug Output Window
      this.outputChannel.appendLine(payload);
    }
  }

  /**
   * Determines if a string is internal Windows OS / GDB diagnostic noise rather than user DebugPrintf output.
   */
  private isIgnoredDiagnostic(text: string): boolean {
    const t = text.trim();
    if (!t) {
      return true;
    }

    // Windows OS internal framework & telemetry traces (CTF, Shell, COM, DWM, etc.)
    if (/ctfhandler\.cpp/i.test(t)) return true;
    if (/inputswitch\.dll/i.test(t)) return true;
    if (/LogHr\(/i.test(t)) return true;
    if (/CallContext:/i.test(t)) return true;
    if (/shell\\ext\\/i.test(t)) return true;
    if (/onecore/i.test(t)) return true;
    if (/onecoreuap/i.test(t)) return true;
    if (/minkernel/i.test(t)) return true;
    if (/combase\.dll/i.test(t)) return true;
    if (/ole32\.dll/i.test(t)) return true;

    // GDB internal diagnostics & MI notifications
    if (/Cannot find bounds of current function/i.test(t)) return true;
    if (/section \.debug_frame/i.test(t)) return true;
    if (/could not find DLL/i.test(t)) return true;
    if (/No symbol .* in current context/i.test(t)) return true;
    if (/Error in sourced command file/i.test(t)) return true;
    if (/breakpoint pending/i.test(t)) return true;
    if (/GDB: /i.test(t)) return true;
    if (/shared library/i.test(t)) return true;

    return false;
  }

  dispose(): void {
    for (const d of this.disposables) {
      try {
        d.dispose();
      } catch {
        // ignore
      }
    }
    this.disposables.length = 0;
  }
}
