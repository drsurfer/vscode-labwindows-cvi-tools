import * as vscode from 'vscode';
import { CviThreadInfo, CviThreadTrackerService } from '../services/cviThreadTrackerService';
import { renderWebviewTemplate, webviewLocalResourceRoots } from '../utils/webviewUtils';

export class CviCpuStripchartPanel {
  public static currentPanel: CviCpuStripchartPanel | undefined;
  public static readonly viewType = 'labwindowsCviCpuStripchart';

  private readonly _panel: vscode.WebviewPanel;
  private readonly _extensionUri: vscode.Uri;
  private _disposables: vscode.Disposable[] = [];

  public static createOrShow(extensionUri: vscode.Uri, tracker: CviThreadTrackerService): CviCpuStripchartPanel {
    const column = vscode.window.activeTextEditor
      ? vscode.window.activeTextEditor.viewColumn
      : undefined;

    if (CviCpuStripchartPanel.currentPanel) {
      CviCpuStripchartPanel.currentPanel._panel.reveal(column);
      return CviCpuStripchartPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      CviCpuStripchartPanel.viewType,
      'Process Threads [Experimental]',
      column || vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: webviewLocalResourceRoots(extensionUri)
      }
    );

    CviCpuStripchartPanel.currentPanel = new CviCpuStripchartPanel(panel, extensionUri, tracker);
    return CviCpuStripchartPanel.currentPanel;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    private readonly tracker: CviThreadTrackerService
  ) {
    this._panel = panel;
    this._extensionUri = extensionUri;

    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
    this._panel.webview.onDidReceiveMessage((msg) => {
      if (msg?.type === 'ready') {
        const isInactive = !this.tracker.isSessionActive;
        this.setSessionActive(!isInactive);

        const info = this.tracker.processInfo;
        if (info) {
          this.updateData({
            processName: info.processName || 'CVI Process',
            processId: info.processId,
            cpuPercent: info.cpuPercent,
            cpuHistory: info.cpuHistory,
            threads: info.threads
          });
        }
      } else if (msg?.command === 'suspendThread' && typeof msg.tid === 'number') {
        void this.tracker.suspendThread(msg.tid);
      } else if (msg?.command === 'resumeThread' && typeof msg.tid === 'number') {
        void this.tracker.resumeThread(msg.tid);
      }
    }, null, this._disposables);

    this._panel.webview.html = this._getHtmlForWebview(!this.tracker.isSessionActive);

    // Initial update if process info is already present
    const info = this.tracker.processInfo;
    if (info && this.tracker.isSessionActive) {
      this.updateData({
        processName: info.processName || 'CVI Process',
        processId: info.processId,
        cpuPercent: info.cpuPercent,
        cpuHistory: info.cpuHistory,
        threads: info.threads
      });
    }
  }

  public setSessionActive(active: boolean): void {
    if (!this._panel.visible) {
      return;
    }
    void this._panel.webview.postMessage({
      type: 'sessionState',
      active
    });
  }

  public updateData(payload: {
    processName: string;
    processId?: number;
    cpuPercent?: number;
    cpuHistory?: Array<{ time: number; cpuPercent: number }>;
    threads: CviThreadInfo[];
  }): void {
    if (!this._panel.visible) {
      return;
    }
    void this._panel.webview.postMessage({
      type: 'telemetry',
      data: payload
    });
  }

  public dispose(): void {
    CviCpuStripchartPanel.currentPanel = undefined;
    this._panel.dispose();
    while (this._disposables.length) {
      const x = this._disposables.pop();
      if (x) {
        x.dispose();
      }
    }
  }

  private _getHtmlForWebview(initialInactive: boolean): string {
    return renderWebviewTemplate(this._panel.webview, this._extensionUri, 'cpu-stripchart', {
      BODY_CLASS: initialInactive ? 'session-inactive' : '',
      INITIAL_INACTIVE: initialInactive ? 'true' : 'false',
      PID_LABEL: initialInactive ? 'PID: Offline' : 'PID: Waiting',
      INITIAL_METRIC: initialInactive ? '--' : '0.0%',
      THREAD_BADGE: initialInactive ? 'Offline' : '0 Threads',
      EMPTY_MSG: initialInactive
        ? 'No active CVI debugging session. Threads and telemetry appear during debug.'
        : 'Waiting for CVI debug session telemetry…'
    });
  }
}
