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
        this.outputChannel.appendLine(`--- Session started at ${now}: ${session.name} ---`);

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
        this.outputChannel.appendLine(`--- Session terminated at ${now} ---\n`);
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
              // Filter out CVI compiler-internal User Protection / RTC variables (_UP_@...) from Variables response
              if (message.type === 'response' && message.command === 'variables' && Array.isArray(message.body?.variables)) {
                message.body.variables = this.filterInternalVariables(message.body.variables);
              }

              if (message.type === 'event' && message.event === 'output') {
                const outText = message.body?.output;
                const category = message.body?.category;
                if (typeof outText === 'string') {
                  this.processDapOutput(outText, category);
                }
              }
            }
          };
        }
      })
    );
  }

  /**
   * Filters out compiler-internal CVI instrumentation variables (such as _UP_@... Runtime Checking variables)
   * which cannot be inspected by GDB (-var-create fails with "@") and clutter the Locals / Variables window.
   */
  filterInternalVariables(variables: any[]): any[] {
    if (!Array.isArray(variables)) {
      return variables;
    }
    return variables.filter((v) => {
      const name = v?.name;
      if (typeof name !== 'string') {
        return true;
      }
      // Omit CVI User Protection / Runtime Checking variables containing _UP_@
      if (name.includes('_UP_@')) {
        return false;
      }
      // Omit internal stoppoint / compiler runtime symbols
      if (name.startsWith('___cvi_')) {
        return false;
      }
      // Omit failed var-create internal artifacts with @ symbol
      const val = v?.value;
      if (typeof val === 'string' && val.includes('-var-create: unable to create variable object') && name.includes('@')) {
        return false;
      }
      return true;
    });
  }

  /**
   * Processes raw DAP output text from GDB / MIEngine, extracting user DebugPrintf / OutputDebugString messages.
   */
  processDapOutput(rawText: string, category?: string): void {
    if (!rawText) {
      return;
    }

    const lines = rawText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];
      if (!line || !line.trim()) {
        continue;
      }

      // If GDB emitted a raw MI log stream record &"...", unwrap the GDB C-string
      const gdbLogMatch = line.match(/^&"([\s\S]*)"\s*$/);
      if (gdbLogMatch) {
        line = gdbLogMatch[1].replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }

      line = line.trim();
      if (!line) {
        continue;
      }

      let payload: string | undefined;

      // 1. Tagged CVI DebugPrintf output from GDB Python hook
      const cviTagMatch = line.match(/\[CVI_DEBUG_PRINTF\]\s*(.*)$/);
      if (cviTagMatch) {
        payload = cviTagMatch[1];
      } else {
        // 2. Fallback: GDB-wrapped warning message: "warning: <payload>" or "OutputDebugString: <payload>"
        const warningMatch = line.match(/^\s*(?:warning:\s*|OutputDebugString:\s*|gdb:\s*warning:\s*)(.*)$/i);
        if (warningMatch) {
          payload = warningMatch[1];
        }
      }

      if (!payload) {
        continue;
      }

      const cleanPayload = payload.trim();
      if (!cleanPayload || this.isDebuggerInfrastructureLine(cleanPayload) || this.isIgnoredDiagnostic(cleanPayload)) {
        continue;
      }

      // Automatically show window if not already shown
      const autoShow = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('debug.showDebugOutputWindow', true);
      if (autoShow && !this.hasShownForCurrentSession) {
        this.outputChannel.show(true);
        this.hasShownForCurrentSession = true;
      }

      // Append cleanly to Debug Output Window
      this.outputChannel.appendLine(cleanPayload);
    }
  }

  /**
   * Determines if a console line is internal GDB / MIEngine / CVI extension infrastructure noise
   * rather than application user output.
   */
  isDebuggerInfrastructureLine(line: string): boolean {
    const t = line.trim();
    if (!t) return true;

    // GDB MI protocol output markers
    if (/^[=~*^&@]\S*/.test(t)) return true;
    if (t === '(gdb)' || t.startsWith('(gdb)')) return true;

    // GDB banner & license
    if (/^GNU\s+gdb/i.test(t)) return true;
    if (/^Copyright\s+\(C\)/i.test(t)) return true;
    if (/^License\s+GPL/i.test(t)) return true;
    if (/^This\s+is\s+free\s+software/i.test(t)) return true;
    if (/^There\s+is\s+NO\s+WARRANTY/i.test(t)) return true;
    if (/^Type\s+["']show/i.test(t)) return true;
    if (/^This\s+GDB\s+was\s+configured/i.test(t)) return true;
    if (/^For\s+bug\s+reporting/i.test(t)) return true;
    if (/^Find\s+the\s+GDB\s+manual/i.test(t)) return true;
    if (/^\+[-+]+\+/.test(t)) return true;
    if (/^\|\s+/.test(t)) return true;
    if (/^e\[[0-9;]+m/.test(t)) return true;
    if (/^\\e\[[0-9;]+m/.test(t)) return true;

    // MIEngine lifecycle & module messages
    if (/^Loaded\s+['"].*['"]/i.test(t)) return true;
    if (/^Loading\s+module:/i.test(t)) return true;
    if (/^The\s+program\s+['"].*['"]\s+has\s+exited/i.test(t)) return true;
    if (/^Execute\s+debugger\s+commands/i.test(t)) return true;
    if (/^Reading\s+symbols\s+from/i.test(t)) return true;
    if (/^Breakpoint\s+\d+/i.test(t)) return true;
    if (/^Thread\s+\d+/i.test(t)) return true;
    if (/^\[New\s+Thread/i.test(t)) return true;
    if (/^\[Thread\s+\d+/i.test(t)) return true;
    if (/^\[Inferior\s+\d+/i.test(t)) return true;
    if (/^TargetArchitecture\s+/i.test(t)) return true;
    if (/^ERROR:\s+/i.test(t)) return true;
    if (/^Error:\s+/i.test(t)) return true;
    if (/^Warning:\s+Debuggee\s+TargetArchitecture/i.test(t)) return true;
    if (/^Warning:\s+Debuggee\s+architecture/i.test(t)) return true;

    // CVI runtime & trap notifications
    if (t.includes('[LABWINDOWS/CVI')) return true;
    if (t.includes('[CVI Resources]')) return true;
    if (t.includes('[CVI Runtime]')) return true;
    if (/^={5,}/.test(t)) return true;
    if (/^-{5,}/.test(t)) return true;
    if (t.startsWith('CVI Error:')) return true;
    if (t.startsWith('Execution paused')) return true;
    if (t.startsWith('Offending line is')) return true;
    if (t.startsWith('Check Call Stack')) return true;

    return false;
  }

  /**
   * Determines if a string is internal Windows OS / GDB diagnostic noise rather than user DebugPrintf output.
   */
  isIgnoredDiagnostic(text: string): boolean {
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
    if (/WinTypes\.dll/i.test(t)) return true;
    if (/clbcatq\.dll/i.test(t)) return true;
    if (/BCP47Langs\.dll/i.test(t)) return true;
    if (/propsys\.dll/i.test(t)) return true;
    if (/wininet\.dll/i.test(t)) return true;
    if (/dui70\.dll/i.test(t)) return true;
    if (/duser\.dll/i.test(t)) return true;

    // GDB internal diagnostics & MI notifications
    if (/TargetArchitecture/i.test(t)) return true;
    if (/Debuggee.*architecture/i.test(t)) return true;
    if (/Cannot find bounds of current function/i.test(t)) return true;
    if (/section \.debug_frame/i.test(t)) return true;
    if (/could not find DLL/i.test(t)) return true;
    if (/No symbol .* in current context/i.test(t)) return true;
    if (/Error in sourced command file/i.test(t)) return true;
    if (/breakpoint pending/i.test(t)) return true;
    if (/GDB:\s*/i.test(t)) return true;
    if (/shared library/i.test(t)) return true;
    if (/An error occurred while processing modules/i.test(t)) return true;
    if (/Failed to find thread/i.test(t)) return true;
    if (/not in line table/i.test(t)) return true;
    if (/Source file is more recent/i.test(t)) return true;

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
