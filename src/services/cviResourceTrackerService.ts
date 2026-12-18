import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CviResourceItem, CviResourceSnapshot, formatBytes, parseResourceDump } from '../model/cviResourceModel';
import { isCviDebugSession, isSuppressedStoppedEvent } from './cviDebugSessionState';
import { formatWindowsLocalDateTime } from '../utils/win32Utils';

export type CviRuntimeErrorSeverity = 'FATAL' | 'CHECK' | 'LIB' | 'ASSERT';

export interface ParsedCviRuntimeError {
  severity: CviRuntimeErrorSeverity;
  message: string;
}

/**
 * Parses an atomic structured runtime error line emitted by `cvi_gdb_hooks.py`.
 */
export function parseCviRuntimeErrorTagLine(line: string): ParsedCviRuntimeError | undefined {
  const match = line.match(/\[CVI_RUNTIME_ERROR\]\s*severity=(FATAL|CHECK|LIB|ASSERT)\s+msg=(.*)$/);
  if (!match) {
    return undefined;
  }
  return {
    severity: match[1] as CviRuntimeErrorSeverity,
    message: match[2].trim()
  };
}

export class CviResourceTrackerService implements vscode.Disposable {
  private readonly _onDidChangeData = new vscode.EventEmitter<void>();
  public readonly onDidChangeData: vscode.Event<void> = this._onDidChangeData.event;

  private currentSnapshot: CviResourceSnapshot | null = null;
  private lastSessionLeaks: CviResourceSnapshot | null = null;
  private exitSnapshot: CviResourceSnapshot | null = null;
  private activeCviSession: vscode.DebugSession | null = null;
  private liveDumpFilePath: string | null = null;
  private exitDumpFilePath: string | null = null;
  private disposables: vscode.Disposable[] = [];
  private isRefreshing = false;
  private sessionExitedNaturally = false;
  private sessionAbortedByUser = false;
  private sessionStartTime = 0;
  private cviBufAllocated = false;
  private isTrackingDynamicallyEnabled = false;
  private wasTrackingEverEnabledInSession = false;
  private refreshDebounceTimer?: NodeJS.Timeout;
  private runtimeErrorDecorationType?: vscode.TextEditorDecorationType;
  private hasPendingRuntimeError = false;
  private isPendingErrorFatal = false;
  private pendingErrorMessage = '';
  private outputLineBuffer = '';
  private stoppedThreadId?: number;
  private hasHighlightedCurrentStop = false;
  private hasNotifiedCurrentRuntimeError = false;
  private pendingLegacySeverity?: CviRuntimeErrorSeverity;

  private readonly trace: vscode.OutputChannel;

  constructor(
    private readonly output: vscode.OutputChannel,
    traceOutput?: vscode.OutputChannel
  ) {
    this.trace = traceOutput ?? output;
    this.registerDebugLifecycle();
  }

  get snapshot(): CviResourceSnapshot | null {
    return this.currentSnapshot ?? this.lastSessionLeaks;
  }

  get isSessionActive(): boolean {
    return !!this.activeCviSession;
  }

  get isTrackingActive(): boolean {
    const isExtended = this.activeCviSession?.configuration?.cviExtendedDebugging === true;
    return isExtended || this.isTrackingDynamicallyEnabled || (this.lastSessionLeaks !== null);
  }

  get hasLeaks(): boolean {
    return !!this.lastSessionLeaks && this.lastSessionLeaks.items.length > 0;
  }

  private registerDebugLifecycle(): void {
    // 1. Session start
    this.disposables.push(
      vscode.debug.onDidStartDebugSession((session) => {
        if (!isCviDebugSession(session)) {
          return;
        }
        this.activeCviSession = session;
        this.lastSessionLeaks = null;
        this.sessionStartTime = Date.now();
        this.cviBufAllocated = false;
        this.isTrackingDynamicallyEnabled = session.configuration?.cviExtendedDebugging === true;
        this.wasTrackingEverEnabledInSession = this.isTrackingDynamicallyEnabled;
        this.liveDumpFilePath = session.configuration?.cviLiveDumpPath ?? path.join(os.tmpdir(), 'cvi_res_dump_live.txt');
        this.exitDumpFilePath = session.configuration?.cviExitDumpPath ?? path.join(os.tmpdir(), 'cvi_res_dump_exit.txt');
        this.clearDumpFiles();
        this.resetRuntimeErrorStopState();
        this.outputLineBuffer = '';
        this.sessionExitedNaturally = false;
        this.sessionAbortedByUser = false;

        this.currentSnapshot = {
          sessionId: session.id,
          timestamp: new Date(),
          isActiveSession: true,
          totalBytes: 0,
          items: [],
          summary: {
            totalCount: 0,
            memoryCount: 0,
            uiCount: 0,
            fileCount: 0,
            threadCount: 0,
            communicationCount: 0,
            otherCount: 0
          }
        };

        this.trace.appendLine(`[CVI Resources] Debug session started: ${session.name}. Resource tracker initialized.`);
        this._onDidChangeData.fire();
      })
    );

    // 2. Session terminate
    this.disposables.push(
      vscode.debug.onDidTerminateDebugSession((session) => {
        if (this.activeCviSession?.id !== session.id) {
          return;
        }
        this.cancelDebouncedRefresh();
        this.clearRuntimeErrorDecoration();
        this.finalizeSession();
      })
    );

    // 3. Debug adapter tracker for breakpoints / pause
    this.disposables.push(
      vscode.debug.registerDebugAdapterTrackerFactory('cppdbg', {
        createDebugAdapterTracker: (session: vscode.DebugSession) => {
          if (!isCviDebugSession(session)) {
            return undefined;
          }

          return {
            onWillReceiveMessage: (message: any) => {
              if (message.type === 'request' && (
                message.command === 'continue' ||
                message.command === 'next' ||
                message.command === 'stepIn' ||
                message.command === 'stepOut' ||
                message.command === 'restart' ||
                message.command === 'disconnect' ||
                message.command === 'terminate'
              )) {
                this.cancelDebouncedRefresh();
                this.resetRuntimeErrorStopState();
                this.clearRuntimeErrorDecoration();
                this.clearLiveDump();
                if ((message.command === 'disconnect' || message.command === 'terminate') && !this.sessionExitedNaturally) {
                  this.sessionAbortedByUser = true;
                }
              }
            },
            onWillStopSession: () => {
              if (!this.sessionExitedNaturally) {
                this.sessionAbortedByUser = true;
              }
            },
            onDidSendMessage: async (message: any) => {
              if (message.type === 'response' && (
                message.command === 'continue' ||
                message.command === 'next' ||
                message.command === 'stepIn' ||
                message.command === 'stepOut'
              )) {
                this.resetRuntimeErrorStopState();
                this.clearRuntimeErrorDecoration();
                this.clearLiveDump();
              }
              if (message.type === 'event' && message.event === 'output') {
                const outText = message.body?.output ?? '';

                if (outText.includes('[CVI_RESOURCE_TRACKING_STATE] 1')) {
                  this.isTrackingDynamicallyEnabled = true;
                  this.wasTrackingEverEnabledInSession = true;
                  this.trace.appendLine('[CVI Resources] Dynamic resource tracking enabled via SetEnableResourceTracking(1).');
                  this._onDidChangeData.fire();
                  return;
                } else if (outText.includes('[CVI_RESOURCE_TRACKING_STATE] 0')) {
                  this.isTrackingDynamicallyEnabled = false;
                  this.trace.appendLine('[CVI Resources] Dynamic resource tracking disabled via SetEnableResourceTracking(0).');
                  this._onDidChangeData.fire();
                  return;
                }

                this.processRuntimeErrorOutput(outText, session);
                return;
              }

              if (message.type === 'event' && message.event === 'continued') {
                this.resetRuntimeErrorStopState();
                this.clearRuntimeErrorDecoration();
                this.clearLiveDump();
                return;
              }

              if (message.type === 'event' && message.event === 'exited') {
                this.resetRuntimeErrorStopState();
                this.outputLineBuffer = '';
                this.clearRuntimeErrorDecoration();
                this.sessionExitedNaturally = true;
                this.trace.appendLine(`[CVI Resources] Target process exited naturally (code: ${message.body?.exitCode ?? 0}).`);
                return;
              }

              if (message.type === 'event' && message.event === 'stopped') {
                if (isSuppressedStoppedEvent(message)) {
                  return;
                }

                this.stoppedThreadId = message.body?.threadId ?? 1;
                this.flushRuntimeErrorOutputBuffer(session);

                const reason = message.body?.reason ?? 'breakpoint';
                const rawExceptionDesc = String(message.body?.description || message.body?.text || '');
                if (this.hasPendingRuntimeError && reason === 'exception' && /breakpoint/i.test(rawExceptionDesc)) {
                  const cleanSummary = `LabWindows/CVI ${this.isPendingErrorFatal ? 'FATAL ' : ''}Run-Time Error${this.pendingErrorMessage ? `: ${this.pendingErrorMessage}` : ''}`;
                  message.body.description = cleanSummary;
                  if (typeof message.body?.text === 'string') {
                    message.body.text = cleanSummary;
                  }
                } else if (
                  !this.hasPendingRuntimeError &&
                  reason === 'exception' &&
                  !/breakpoint|Signal 0|SIGINT|Interrupt|\b0x0+\b/i.test(rawExceptionDesc)
                ) {
                  this.notifyRuntimeError('FATAL', rawExceptionDesc || 'Unhandled CPU exception (e.g. Segmentation fault)', session);
                }

                // Highlight offending source line when an actual CVI runtime error or fatal exception occurred
                // (avoids issuing competing stackTrace MI commands on every normal breakpoint).
                if (this.hasPendingRuntimeError) {
                  void this.highlightErrorLineFromSession(session, this.stoppedThreadId ?? 1);
                } else {
                  this.clearRuntimeErrorDecoration();
                }

                // Deferred live resource refresh after breakpoint stop (allows 0 ms breakpoint highlight/UI reveal first).
                const autoRefresh = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('resourceTracking.autoRefreshOnBreakpoint', true);
                if (autoRefresh && this.isTrackingActive) {
                  if (reason === 'breakpoint' || reason === 'pause' || reason === 'entry' || reason === 'step') {
                    this.trace.appendLine(`[CVI Resources] Target stopped at ${reason}. Scheduling deferred live resource query...`);
                    this.scheduleDebouncedRefresh(session, 400);
                  }
                }
              }
            }
          };
        }
      })
    );
  }

  private cancelDebouncedRefresh(): void {
    if (this.refreshDebounceTimer) {
      clearTimeout(this.refreshDebounceTimer);
      this.refreshDebounceTimer = undefined;
    }
  }

  private scheduleDebouncedRefresh(session: vscode.DebugSession, delayMs: number = 400): void {
    this.cancelDebouncedRefresh();
    this.refreshDebounceTimer = setTimeout(() => {
      this.refreshDebounceTimer = undefined;
      if (this.activeCviSession?.id === session.id) {
        void this.refreshFromSession(session);
      }
    }, delayMs);
  }

  /**
   * Triggers an evaluation inside GDB to dump active CVI resources and refreshes the tree.
   */
  async refreshFromSession(session?: vscode.DebugSession): Promise<void> {
    const targetSession = session ?? this.activeCviSession ?? vscode.debug.activeDebugSession;
    if (!targetSession || this.isRefreshing) {
      return;
    }

    this.isRefreshing = true;

    try {
      const livePath = this.liveDumpFilePath ?? targetSession.configuration?.cviLiveDumpPath ?? path.join(os.tmpdir(), 'cvi_res_dump_live.txt');
      this.liveDumpFilePath = livePath;
      if (!this.exitDumpFilePath) {
        this.exitDumpFilePath = targetSession.configuration?.cviExitDumpPath ?? path.join(os.tmpdir(), 'cvi_res_dump_exit.txt');
      }

      this.clearLiveDump();
      const normalizedDumpPath = livePath.replace(/\\/g, '/');

      // 1. Ensure CVI resource tracking level is active (level 3 = full tracking) for Extended debugging only
      const is64 = targetSession.configuration?.cviArchitecture !== 'x86';
      const primarySetDbg = is64 ? '__SetCurrentDebuggingLevel' : '_SetCurrentDebuggingLevel';
      const fallbackSetDbg = is64 ? '_SetCurrentDebuggingLevel' : '__SetCurrentDebuggingLevel';
      const primaryDump = is64 ? '__CVI_Resource_DumpToFile' : '_CVI_Resource_DumpToFile';
      const fallbackDump = is64 ? '_CVI_Resource_DumpToFile' : '__CVI_Resource_DumpToFile';

      const isExtended = targetSession.configuration?.cviExtendedDebugging === true;

      if (!this.cviBufAllocated) {
        if (isExtended) {
          try {
            await targetSession.customRequest('evaluate', { expression: `-exec call (void)${primarySetDbg}(3)`, context: 'repl' });
          } catch {
            try {
              await targetSession.customRequest('evaluate', { expression: `-exec call (void)${fallbackSetDbg}(3)`, context: 'repl' });
            } catch {
              // ignore
            }
          }
        }
        this.cviBufAllocated = true;
      }

      // Check if resource tracking is currently active (either Extended or dynamic SetEnableResourceTracking)
      let isTrackingOn = isExtended || this.isTrackingDynamicallyEnabled;
      if (!isTrackingOn) {
        try {
          const res = await targetSession.customRequest('evaluate', {
            expression: '-exec call (int)GetEnableResourceTracking()',
            context: 'repl'
          });
          const resStr = typeof res?.result === 'string' ? res.result : JSON.stringify(res);
          if (resStr.includes('= 1')) {
            isTrackingOn = true;
            this.isTrackingDynamicallyEnabled = true;
            this.wasTrackingEverEnabledInSession = true;
          }
        } catch {
          // ignore
        }
      }

      if (!isTrackingOn) {
        return;
      }

      // 2. Invoke resource dump directly to normalized dump file path
      let dumpSuccess = false;
      try {
        let dumpCmd = `-exec cvi_dump_resources "${normalizedDumpPath}"`;
        let res = await targetSession.customRequest('evaluate', {
          expression: dumpCmd,
          context: 'repl'
        });
        let resStr = typeof res?.result === 'string' ? res.result : JSON.stringify(res);

        // If cvi_dump_resources is not recognized (e.g. session started without trap script), fallback to direct call
        if (resStr.includes('Undefined command') || resStr.includes('No symbol') || resStr.includes('error') || resStr.includes('Error')) {
          dumpCmd = `-exec call (int)${primaryDump}("${normalizedDumpPath}")`;
          res = await targetSession.customRequest('evaluate', {
            expression: dumpCmd,
            context: 'repl'
          });
          resStr = typeof res?.result === 'string' ? res.result : JSON.stringify(res);
          if (resStr.includes('No symbol') || resStr.includes('error') || resStr.includes('Error')) {
            dumpCmd = `-exec call (int)${fallbackDump}("${normalizedDumpPath}")`;
            res = await targetSession.customRequest('evaluate', {
              expression: dumpCmd,
              context: 'repl'
            });
            resStr = typeof res?.result === 'string' ? res.result : JSON.stringify(res);
          }
        }

        // Check if GDB reported an error or abandoned execution
        if (/abandoned|stopped in another thread|Critical error|SIGTRAP|exception|0xc0000374/i.test(resStr)) {
          this.trace.appendLine('[CVI Resources] ⚠️ Live resource query was safely abandoned by GDB to protect process memory.');
        } else if (fs.existsSync(livePath)) {
          const stat = fs.statSync(livePath);
          this.trace.appendLine(`[CVI Resources] Dump file generated: ${livePath} (${stat.size} bytes).`);
          dumpSuccess = true;
        }
      } catch (err: any) {
        const msg = err?.message || String(err);
        this.trace.appendLine(`[CVI Resources] Dump command failed: ${msg}`);
      }

      // 3. Read dump file if generated
      if (dumpSuccess && fs.existsSync(livePath)) {
        const content = fs.readFileSync(livePath, 'utf8');
        const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        let defaultSourceFile = vscode.window.activeTextEditor?.document.fileName;
        if (!defaultSourceFile && workspaceRoot) {
          try {
            const findC = (dir: string): string | undefined => {
              const entries = fs.readdirSync(dir, { withFileTypes: true });
              for (const e of entries) {
                if (e.isFile() && e.name.endsWith('.c') && !e.name.startsWith('.')) {
                  return path.join(dir, e.name);
                }
                if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== '.git') {
                  const sub = findC(path.join(dir, e.name));
                  if (sub) {
                    return sub;
                  }
                }
              }
              return undefined;
            };
            defaultSourceFile = findC(workspaceRoot);
          } catch {
            // ignore
          }
        }
        const expectedArtifactLength = normalizedDumpPath.length + 1;
        const parsed = parseResourceDump(content, workspaceRoot, defaultSourceFile, expectedArtifactLength);
        parsed.sessionId = targetSession.id;
        parsed.isActiveSession = true;
        this.currentSnapshot = parsed;
        this.trace.appendLine(`[CVI Resources] Parsed ${parsed.items.length} active resource allocations (${formatBytes(parsed.totalBytes)}).`);
      } else if (!dumpSuccess) {
        this.trace.appendLine('[CVI Resources] Note: Live resource snapshot not generated (inferior call skipped or unavailable). Full leak analysis is performed upon program exit.');
      }
    } catch (error) {
      this.trace.appendLine(`[CVI Resources] Error querying resource tracker: ${error}`);
    } finally {
      this.isRefreshing = false;
      this._onDidChangeData.fire();
    }
  }

  /**
   * Finalizes session upon program exit, checking if any resources were leaked.
   */
  private finalizeSession(): void {
    if (this.sessionAbortedByUser || !this.sessionExitedNaturally) {
      this.trace.appendLine('[CVI Resources] Execution was stopped or aborted manually. Leak notification popup suppressed.');
      this.lastSessionLeaks = {
        timestamp: new Date(),
        isActiveSession: false,
        isCleanExit: false,
        totalBytes: 0,
        items: [],
        summary: {
          totalCount: 0,
          memoryCount: 0,
          uiCount: 0,
          fileCount: 0,
          threadCount: 0,
          communicationCount: 0,
          otherCount: 0
        }
      };
      this.clearDumpFiles();
      this.activeCviSession = null;
      this.currentSnapshot = null;
      this._onDidChangeData.fire();
      return;
    }

    // In standalone unit tests without an active session, default to true;
    // in real sessions, check if Extended debugging was configured or dynamic tracking was enabled.
    const isExtended = this.activeCviSession ? this.activeCviSession.configuration?.cviExtendedDebugging === true : true;
    const wasTrackingActive = isExtended || this.wasTrackingEverEnabledInSession;

    if (!wasTrackingActive) {
      this.trace.appendLine('[CVI Resources] Resource tracking was not active for this session (Standard debugging without SetEnableResourceTracking(1)). Exit leak check skipped.');
      this.lastSessionLeaks = null;
      this.currentSnapshot = null;
      this.activeCviSession = null;
      this.clearDumpFiles();
      this._onDidChangeData.fire();
      return;
    }

    const exitFile = this.exitDumpFilePath ?? path.join(os.tmpdir(), 'cvi_res_dump_exit.txt');
    const exitFileExists = fs.existsSync(exitFile);

    if (exitFileExists) {
      const content = fs.readFileSync(exitFile, 'utf8');
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      let defaultSourceFile = vscode.window.activeTextEditor?.document.fileName;
      if (!defaultSourceFile && workspaceRoot) {
        try {
          const findC = (dir: string): string | undefined => {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const e of entries) {
              if (e.isFile() && e.name.endsWith('.c') && !e.name.startsWith('.')) {
                return path.join(dir, e.name);
              }
              if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== '.git') {
                const sub = findC(path.join(dir, e.name));
                if (sub) {
                  return sub;
                }
              }
            }
            return undefined;
          };
          defaultSourceFile = findC(workspaceRoot);
        } catch {
          // ignore
        }
      }
      const expectedArtifactLength = (exitFile?.length ?? 50) + 1;
      const parsed = parseResourceDump(content, workspaceRoot, defaultSourceFile, expectedArtifactLength);
      if (parsed.items.length > 0) {
        const leakedItems = parsed.items.map((item) => ({ ...item, isLeaked: true }));
        this.lastSessionLeaks = {
          ...parsed,
          isActiveSession: false,
          isCleanExit: false,
          items: leakedItems
        };

        this.trace.appendLine(`[CVI Resources] ⚠️ Program terminated with ${leakedItems.length} unreleased resources (${formatBytes(this.lastSessionLeaks.totalBytes)}).`);
        for (const item of leakedItems) {
          const varStr = item.variableName ? ` [${item.variableName}]` : '';
          const loc = item.sourceFile ? ` at ${path.basename(item.sourceFile)}:${item.lineNumber ?? 0}` : '';
          this.trace.appendLine(`  - [${item.typeLabel}] ${item.id}${varStr}${loc} (${formatBytes(item.sizeBytes)})`);
        }

        const notify = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('resourceTracking.notifyOnLeaks', true);
        if (notify) {
          void vscode.window.showWarningMessage(
            `LabWindows/CVI: ${leakedItems.length} resource leak(s) detected (${formatBytes(this.lastSessionLeaks.totalBytes)}). Check the CVI Resource Tracking view.`,
            'Open View'
          ).then((action) => {
            if (action === 'Open View') {
              void vscode.commands.executeCommand('workbench.view.debug');
            }
          });
        }
      } else {
        // Normal termination: Clean exit, no leaks
        this.lastSessionLeaks = {
          timestamp: new Date(),
          isActiveSession: false,
          isCleanExit: true,
          totalBytes: 0,
          items: [],
          summary: {
            totalCount: 0,
            memoryCount: 0,
            uiCount: 0,
            fileCount: 0,
            threadCount: 0,
            communicationCount: 0,
            otherCount: 0
          }
        };
        this.trace.appendLine('[CVI Resources] ✅ Program terminated cleanly. No resource leaks detected.');
      }
    } else {
      // Normal termination without exit dump (target exited cleanly without leaks)
      this.lastSessionLeaks = {
        timestamp: new Date(),
        isActiveSession: false,
        isCleanExit: true,
        totalBytes: 0,
        items: [],
        summary: {
          totalCount: 0,
          memoryCount: 0,
          uiCount: 0,
          fileCount: 0,
          threadCount: 0,
          communicationCount: 0,
          otherCount: 0
        }
      };
      if (this.sessionExitedNaturally) {
        this.trace.appendLine('[CVI Resources] ✅ Program terminated cleanly. No resource leaks detected.');
      } else {
        this.trace.appendLine('[CVI Resources] Debug session ended.');
      }
    }

    // Clean up temporary dump files
    this.clearDumpFiles();

    this.activeCviSession = null;
    this.currentSnapshot = null;
    this._onDidChangeData.fire();
  }

  private clearLiveDump(): void {
    if (this.liveDumpFilePath && fs.existsSync(this.liveDumpFilePath)) {
      try {
        fs.unlinkSync(this.liveDumpFilePath);
      } catch {
        // ignore
      }
    }
  }

  private clearDumpFiles(): void {
    this.clearLiveDump();
    if (this.exitDumpFilePath && fs.existsSync(this.exitDumpFilePath)) {
      try {
        fs.unlinkSync(this.exitDumpFilePath);
      } catch {
        // ignore
      }
    }
  }

  clear(): void {
    this.currentSnapshot = null;
    this.lastSessionLeaks = null;
    this._onDidChangeData.fire();
  }

  async exportReport(): Promise<void> {
    const snap = this.snapshot;
    if (!snap || snap.items.length === 0) {
      vscode.window.showInformationMessage('No CVI resource data available to export.');
      return;
    }

    const lines: string[] = [
      '# LabWindows/CVI Resource Tracking Report',
      `* Generated: ${formatWindowsLocalDateTime(new Date())}`,
      `* Status: ${snap.isActiveSession ? 'Active Debug Session' : snap.isCleanExit ? 'Clean Exit (No Leaks)' : 'Terminated with Leaks'}`,
      `* Total Tracked Items: ${snap.summary.totalCount}`,
      `* Total Tracked Memory: ${formatBytes(snap.totalBytes)}`,
      '',
      '## Summary by Category',
      `- Dynamic Memory: ${snap.summary.memoryCount}`,
      `- User Interface: ${snap.summary.uiCount}`,
      `- Files & Handles: ${snap.summary.fileCount}`,
      `- Threads & Synchronization: ${snap.summary.threadCount}`,
      `- Communication: ${snap.summary.communicationCount}`,
      `- Other: ${snap.summary.otherCount}`,
      '',
      '## Allocated Resources',
      '| Handle / Address | Type | Size | Source Location | Leaked |',
      '| ---------------- | ---- | ---- | --------------- | ------ |'
    ];

    for (const item of snap.items) {
      const loc = item.sourceFile ? `${path.basename(item.sourceFile)}:${item.lineNumber ?? 0}` : '-';
      lines.push(`| \`${item.id}\` | ${item.typeLabel} | ${formatBytes(item.sizeBytes) || '-'} | ${loc} | ${item.isLeaked ? '⚠️ YES' : 'No'} |`);
    }

    const doc = await vscode.workspace.openTextDocument({
      content: lines.join('\n'),
      language: 'markdown'
    });
    await vscode.window.showTextDocument(doc);
  }

  private resetRuntimeErrorStopState(): void {
    this.hasPendingRuntimeError = false;
    this.isPendingErrorFatal = false;
    this.pendingErrorMessage = '';
    this.stoppedThreadId = undefined;
    this.hasHighlightedCurrentStop = false;
    this.hasNotifiedCurrentRuntimeError = false;
    this.pendingLegacySeverity = undefined;
  }

  private processRuntimeErrorOutput(outText: string, session?: vscode.DebugSession): void {
    if (!outText) {
      return;
    }
    this.outputLineBuffer += outText;
    const lines = this.outputLineBuffer.split(/\r?\n/);
    this.outputLineBuffer = lines.pop() ?? '';
    for (const line of lines) {
      this.handleRuntimeErrorLine(line, session);
    }
  }

  private flushRuntimeErrorOutputBuffer(session?: vscode.DebugSession): void {
    const trailing = this.outputLineBuffer.trim();
    this.outputLineBuffer = '';
    if (trailing) {
      this.handleRuntimeErrorLine(trailing, session);
    }
    if (this.pendingLegacySeverity && !this.hasNotifiedCurrentRuntimeError) {
      this.notifyRuntimeError(this.pendingLegacySeverity, this.pendingErrorMessage, session);
    }
  }

  private handleRuntimeErrorLine(line: string, session?: vscode.DebugSession): void {
    if (!line.trim()) {
      return;
    }
    const parsed = parseCviRuntimeErrorTagLine(line);
    if (parsed) {
      this.notifyRuntimeError(parsed.severity, parsed.message, session);
      return;
    }

    const errorMatch = line.match(/CVI Error:\s*(.+)$/);
    if (errorMatch) {
      this.pendingErrorMessage = errorMatch[1].trim();
      if (this.pendingLegacySeverity && !this.hasNotifiedCurrentRuntimeError) {
        this.notifyRuntimeError(this.pendingLegacySeverity, this.pendingErrorMessage, session);
      }
      return;
    }

    if (this.hasNotifiedCurrentRuntimeError) {
      return;
    }

    if (line.includes('[LABWINDOWS/CVI FATAL RUN-TIME ERROR]')) {
      this.hasPendingRuntimeError = true;
      this.isPendingErrorFatal = true;
      this.pendingLegacySeverity = 'FATAL';
    } else if (line.includes('[LABWINDOWS/CVI RUN-TIME CHECK ERROR]')) {
      this.hasPendingRuntimeError = true;
      this.isPendingErrorFatal = false;
      this.pendingLegacySeverity = 'CHECK';
    } else if (line.includes('[LABWINDOWS/CVI LIBRARY ERROR]')) {
      this.notifyRuntimeError('LIB', 'A library function reported an error. Check Call Stack in VS Code.', session);
    } else if (line.includes('[LABWINDOWS/CVI ASSERTION FAILURE]')) {
      this.notifyRuntimeError('ASSERT', 'CVIAssert() failed. Check Call Stack in VS Code.', session);
    }
  }

  private notifyRuntimeError(severity: CviRuntimeErrorSeverity, message: string, session?: vscode.DebugSession): void {
    const cleanMsg = message.trim();
    this.hasPendingRuntimeError = true;
    this.isPendingErrorFatal = severity === 'FATAL';
    if (cleanMsg) {
      this.pendingErrorMessage = cleanMsg;
    }
    this.pendingLegacySeverity = undefined;

    if (!this.hasNotifiedCurrentRuntimeError) {
      this.hasNotifiedCurrentRuntimeError = true;
      const showToasts = vscode.workspace.getConfiguration('labwindowsCvi').get<boolean>('debug.showRuntimeErrorToasts', true);
      const detail = this.pendingErrorMessage ? `: ${this.pendingErrorMessage}` : '';
      if (severity === 'FATAL') {
        this.output.appendLine(`[CVI Runtime] 🛑 LabWindows/CVI FATAL Run-Time Error encountered!${detail}`);
        if (showToasts) {
          void vscode.window.showErrorMessage(`LabWindows/CVI FATAL Run-Time Error${detail}`);
        }
      } else if (severity === 'CHECK') {
        this.output.appendLine(`[CVI Runtime] ⚠️ LabWindows/CVI Run-Time Check Error encountered!${detail}`);
        if (showToasts) {
          void vscode.window.showWarningMessage(`LabWindows/CVI Run-Time Check${detail}`);
        }
      } else if (severity === 'LIB') {
        const libMsg = this.pendingErrorMessage || 'A library function reported an error. Check Call Stack in VS Code.';
        this.output.appendLine(`[CVI Runtime] ⚠️ LabWindows/CVI Library Error encountered! ${libMsg}`);
        if (showToasts) {
          void vscode.window.showWarningMessage(`LabWindows/CVI Library Error: ${libMsg}`);
        }
      } else {
        const assertMsg = this.pendingErrorMessage || 'CVIAssert() failed. Check Call Stack in VS Code.';
        this.output.appendLine(`[CVI Runtime] ⚠️ LabWindows/CVI Assertion Failed! ${assertMsg}`);
        if (showToasts) {
          void vscode.window.showWarningMessage(`LabWindows/CVI Assertion: ${assertMsg}`);
        }
      }
    }

    if (session && this.stoppedThreadId !== undefined && !this.hasHighlightedCurrentStop) {
      void this.highlightErrorLineFromSession(session, this.stoppedThreadId);
    }
  }

  private async highlightErrorLineFromSession(session: vscode.DebugSession, threadId: number): Promise<void> {
    try {
      const trace = await session.customRequest('stackTrace', { threadId, levels: 25 });
      if (trace?.stackFrames && Array.isArray(trace.stackFrames)) {
        // Detect if this stop is caused by CVI runtime checks or library errors
        const isCviRuntimeStop = this.hasPendingRuntimeError || trace.stackFrames.some((f: any) =>
          typeof f.name === 'string' && /ReportUPError|_UPLib|CVIAssert|_LocalsRuntimeCheck|cvirte\.dll!|instrsup\.dll!|cvi_lvrt\.dll!/i.test(f.name)
        );
        if (!isCviRuntimeStop) {
          this.clearRuntimeErrorDecoration();
          return;
        }

        // Find the first frame that belongs to user code (existing source file path)
        const userFrame = trace.stackFrames.find((f: any) =>
          f.source?.path && fs.existsSync(f.source.path) && typeof f.line === 'number' && f.line > 0
        );

        if (userFrame) {
          this.hasHighlightedCurrentStop = true;
          await this.highlightOffendingLine(userFrame.source.path, userFrame.line);
        }
      }
    } catch (err) {
      this.trace.appendLine(`[CVI Runtime] Could not determine offending line: ${String(err)}`);
    }
  }

  private async highlightOffendingLine(filePath: string, lineNumber: number): Promise<void> {
    try {
      const doc = await vscode.workspace.openTextDocument(filePath);
      const editor = await vscode.window.showTextDocument(doc, { preserveFocus: false, preview: false });
      const lineIdx = Math.max(0, lineNumber - 1);
      const lineRange = doc.lineAt(lineIdx).range;

      const badgeText = this.pendingErrorMessage
        ? `   ${this.isPendingErrorFatal ? '🛑 [FATAL: ' : '⚠️ ['}${this.pendingErrorMessage}]`
        : (this.isPendingErrorFatal ? '   🛑 [LabWindows/CVI FATAL Run-Time Error]' : '   ⚠️ [LabWindows/CVI Run-Time Error Check Failed]');

      const hoverText = this.pendingErrorMessage
        ? `**LabWindows/CVI ${this.isPendingErrorFatal ? 'FATAL ' : ''}Run-Time Error**\n\n> ⚠️ **${this.pendingErrorMessage}**\n\nExecution paused at this line. Inspect Call Stack and Variables in VS Code to analyze state.`
        : '**LabWindows/CVI Run-Time Error**\n\nExecution paused at this line because a CVI Run-time check failed (e.g. uninitialized local variable, array bounds violation, or assertion).';

      if (this.runtimeErrorDecorationType) {
        this.runtimeErrorDecorationType.dispose();
      }

      this.runtimeErrorDecorationType = vscode.window.createTextEditorDecorationType({
        backgroundColor: this.isPendingErrorFatal ? 'rgba(255, 30, 30, 0.3)' : 'rgba(255, 68, 68, 0.25)',
        isWholeLine: true,
        border: this.isPendingErrorFatal ? '1px solid rgba(255, 30, 30, 0.9)' : '1px solid rgba(255, 68, 68, 0.7)',
        overviewRulerColor: '#ff4444',
        overviewRulerLane: vscode.OverviewRulerLane.Full,
        after: {
          contentText: badgeText,
          color: this.isPendingErrorFatal ? '#ff4d4d' : '#ff6b6b',
          fontWeight: 'bold',
          fontStyle: 'italic'
        }
      });

      editor.setDecorations(this.runtimeErrorDecorationType, [
        {
          range: lineRange,
          hoverMessage: new vscode.MarkdownString(hoverText)
        }
      ]);
      editor.revealRange(lineRange, vscode.TextEditorRevealType.InCenter);
      this.trace.appendLine(`[CVI Runtime] Highlighted offending source line: ${path.basename(filePath)}:${lineNumber}`);
    } catch (err) {
      this.trace.appendLine(`[CVI Runtime] Error opening document for error line highlight: ${String(err)}`);
    }
  }

  private clearRuntimeErrorDecoration(): void {
    this.pendingErrorMessage = '';
    this.isPendingErrorFatal = false;
    if (this.runtimeErrorDecorationType) {
      for (const editor of vscode.window.visibleTextEditors ?? []) {
        editor.setDecorations(this.runtimeErrorDecorationType, []);
      }
      this.runtimeErrorDecorationType.dispose();
      this.runtimeErrorDecorationType = undefined;
    }
  }

  dispose(): void {
    this.cancelDebouncedRefresh();
    this.clearRuntimeErrorDecoration();
    this.runtimeErrorDecorationType?.dispose();
    this.finalizeSession();
    for (const d of this.disposables) {
      d.dispose();
    }
    this._onDidChangeData.dispose();
  }
}
