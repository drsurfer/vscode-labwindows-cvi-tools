import * as path from 'path';

/**
 * Minimal in-memory mock of the 'vscode' API for fast, headless unit tests.
 */

export class MockOutputChannel {
  name: string;
  lines: string[] = [];
  rawText: string = '';
  isVisible: boolean = false;

  constructor(name: string) {
    this.name = name;
  }

  append(value: string): void {
    this.rawText += value;
    this.lines.push(value);
  }

  appendLine(value: string): void {
    this.rawText += value + '\n';
    this.lines.push(value);
  }

  clear(): void {
    this.lines = [];
    this.rawText = '';
  }

  show(preserveFocus?: boolean): void {
    this.isVisible = true;
  }

  hide(): void {
    this.isVisible = false;
  }

  dispose(): void {
    this.clear();
  }
}

export class MockDisposable {
  private isDisposed = false;
  constructor(private readonly fn?: () => void) {}
  dispose(): void {
    if (!this.isDisposed) {
      this.isDisposed = true;
      if (this.fn) this.fn();
    }
  }
}

export class MockEventEmitter<T> {
  private listeners: ((e: T) => void)[] = [];
  event = (listener: (e: T) => void) => {
    this.listeners.push(listener);
    return new MockDisposable(() => {
      const idx = this.listeners.indexOf(listener);
      if (idx >= 0) this.listeners.splice(idx, 1);
    });
  };
  fire(data: T): void {
    for (const l of this.listeners) l(data);
  }
  dispose(): void {
    this.listeners = [];
  }
}

export function createMockVscode(configOverrides: Record<string, any> = {}) {
  const outputChannels = new Map<string, MockOutputChannel>();
  const config: Record<string, any> = {
    'labwindowsCvi.debug.showDebugOutputWindow': true,
    'labwindowsCvi.debug.clearDebugOutputOnStart': true,
    'labwindowsCvi.debug.showRuntimeErrorToasts': true,
    'labwindowsCvi.resourceTracking.autoRefreshOnBreakpoint': true,
    ...configOverrides
  };

  return {
    Disposable: MockDisposable,
    EventEmitter: MockEventEmitter,
    TreeItemCollapsibleState: {
      None: 0,
      Collapsed: 1,
      Expanded: 2
    },
    TreeItem: class MockTreeItem {
      label: string;
      collapsibleState?: number;
      description?: string;
      tooltip?: string;
      contextValue?: string;
      iconPath?: any;
      command?: any;
      constructor(label: string, collapsibleState?: number) {
        this.label = label;
        this.collapsibleState = collapsibleState;
      }
    },
    ThemeIcon: class MockThemeIcon {
      constructor(public id: string, public color?: any) {}
    },
    ThemeColor: class MockThemeColor {
      constructor(public id: string) {}
    },
    ProgressLocation: {
      SourceControl: 1,
      Window: 10,
      Notification: 15
    },
    QuickPickItemKind: {
      Separator: -1,
      Default: 0
    },
    ConfigurationTarget: {
      Global: 1,
      Workspace: 2,
      WorkspaceFolder: 3
    },
    Uri: {
      file: (fsPath: string) => ({ scheme: 'file', fsPath, path: fsPath.replace(/\\/g, '/'), toString: () => `file://${fsPath}` }),
      joinPath: (base: { fsPath: string }, ...segments: string[]) => {
        const joined = path.join(base.fsPath, ...segments);
        return { scheme: 'file', fsPath: joined, path: joined.replace(/\\/g, '/'), toString: () => `file://${joined}` };
      }
    },
    Position: class MockPosition {
      constructor(public line: number, public character: number) {}
    },
    Selection: class MockSelection {
      constructor(public anchor: any, public active: any) {}
    },
    SymbolKind: {
      Method: 5,
      Constructor: 8,
      Function: 11,
      Variable: 12,
      Constant: 13
    },
    Range: class MockRange {
      constructor(public startLine: number, public startCharacter: number, public endLine: number, public endCharacter: number) {}
    },
    Diagnostic: class MockDiagnostic {
      constructor(public range: any, public message: string, public severity?: number) {}
    },
    DiagnosticSeverity: {
      Error: 0,
      Warning: 1,
      Information: 2,
      Hint: 3
    },
    MarkdownString: class MockMarkdownString {
      constructor(public value: string = '') {}
    },
    TextEditorRevealType: {
      Default: 0,
      InCenter: 1,
      InCenterIfOutsideViewport: 2,
      AtTop: 3
    },
    OverviewRulerLane: {
      Left: 1,
      Center: 2,
      Right: 4,
      Full: 7
    },
    window: {
      activeTextEditor: undefined as any,
      visibleTextEditors: [] as any[],
      onDidChangeActiveTextEditor: () => new MockDisposable(),
      tabGroups: {
        all: [] as any[],
        close: async () => true
      },
      createOutputChannel: (name: string) => {
        const ch = new MockOutputChannel(name);
        outputChannels.set(name, ch);
        return ch as any;
      },
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      withProgress: async (_options: any, task: (progress: any, token: any) => Promise<any>) =>
        await task({ report: () => undefined }, { isCancellationRequested: false }),
      createWebviewPanel: (_viewType: string, title: string) => ({
        title,
        webview: {
          html: '',
          cspSource: 'vscode-webview:',
          asWebviewUri: (uri: any) => uri,
          postMessage: async () => true,
          onDidReceiveMessage: () => new MockDisposable()
        },
        onDidDispose: () => new MockDisposable(),
        reveal: () => undefined,
        dispose: () => undefined
      })
    },
    ViewColumn: {
      Active: -1,
      Beside: -2,
      One: 1,
      Two: 2,
      Three: 3
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: undefined as any[] | undefined,
      workspaceFile: undefined as any,
      getWorkspaceFolder: () => undefined as any,
      updateWorkspaceFolders: () => true,
      onDidGrantWorkspaceTrust: () => new MockDisposable(),
      onDidChangeWorkspaceFolders: () => new MockDisposable(),
      onDidSaveTextDocument: () => new MockDisposable(),
      getConfiguration: (section?: string) => ({
        get: <T>(key: string, defaultValue?: T): T => {
          const fullKey = section ? `${section}.${key}` : key;
          if (fullKey in config) return config[fullKey] as T;
          if (key in config) return config[key] as T;
          return defaultValue as T;
        },
        update: async () => undefined
      }),
      onDidChangeConfiguration: () => new MockDisposable()
    },
    debug: {
      activeDebugSession: undefined as any,
      onDidStartDebugSession: () => new MockDisposable(),
      onDidTerminateDebugSession: () => new MockDisposable(),
      registerDebugAdapterTrackerFactory: () => new MockDisposable()
    },
    commands: {
      registerCommand: () => new MockDisposable(),
      executeCommand: async () => undefined
    },
    extensions: {
      getExtension: (_id: string) => ({
        id: 'ms-vscode.cpptools',
        isActive: true,
        packageJSON: { version: '1.22.11' }
      }),
      all: []
    },
    DataTransferItem: class {
      constructor(public readonly value: any) {}
    },
    _getOutputChannel: (name: string) => outputChannels.get(name)
  };
}
