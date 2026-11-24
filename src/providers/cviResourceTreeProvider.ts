import * as path from 'path';
import * as vscode from 'vscode';
import { CviResourceCategory, CviResourceItem, CviStackFrame, formatBytes } from '../model/cviResourceModel';
import { CviResourceTrackerService } from '../services/cviResourceTrackerService';

export type CviResourceTreeNode = CviStatusNode | CviCategoryGroupNode | CviResourceItemNode | CviStackFrameNode;

export class CviResourceTreeProvider implements vscode.TreeDataProvider<CviResourceTreeNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<CviResourceTreeNode | undefined | void>();
  public readonly onDidChangeTreeData: vscode.Event<CviResourceTreeNode | undefined | void> = this._onDidChangeTreeData.event;

  constructor(
    private readonly tracker: CviResourceTrackerService,
    private readonly isExtendedCheck?: () => boolean
  ) {
    this.tracker.onDidChangeData(() => {
      this._onDidChangeTreeData.fire();
    });
  }

  refresh(): void {
    void this.tracker.refreshFromSession();
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: CviResourceTreeNode): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: CviResourceTreeNode): Promise<CviResourceTreeNode[]> {
    if (!element) {
      return this.getRootNodes();
    }

    if (element instanceof CviCategoryGroupNode) {
      return element.items.map((item) => new CviResourceItemNode(item));
    }

    if (element instanceof CviResourceItemNode) {
      if (element.item.stackFrames && element.item.stackFrames.length > 0) {
        return element.item.stackFrames.map((frame, index) => new CviStackFrameNode(frame, index, element.item.sourceFile));
      }
      if (element.item.callStack && element.item.callStack.length > 0) {
        return element.item.callStack.map((frame, index) => new CviStackFrameNode(frame, index, element.item.sourceFile));
      }
      return [];
    }

    return [];
  }

  private getRootNodes(): CviResourceTreeNode[] {
    const isExtended = this.isExtendedCheck ? this.isExtendedCheck() : false;
    const isTrackingActive = isExtended || this.tracker.isTrackingActive;

    if (!isTrackingActive) {
      const msg = "Enable resource tracking by selecting the 'Extended' debugging level or by calling SetEnableResourceTracking if you select the 'Standard' debugging level.";
      return [
        new CviStatusNode(
          msg,
          '',
          new vscode.ThemeIcon('info', new vscode.ThemeColor('descriptionForeground')),
          msg
        )
      ];
    }

    const nodes: CviResourceTreeNode[] = [];
    const snap = this.tracker.snapshot;
    const isSessionActive = this.tracker.isSessionActive;

    // Status header
    if (isSessionActive) {
      const count = snap?.summary.totalCount ?? 0;
      const bytesStr = snap ? ` (${formatBytes(snap.totalBytes)})` : '';
      nodes.push(
        new CviStatusNode(
          count > 0 ? `Active Debug Session: ${count} resources${bytesStr}` : 'Active Debug Session: Ready',
          count > 0 ? 'Paused at breakpoint / live tracking' : 'No allocations recorded yet (or click 🔄 Refresh to query live state)',
          new vscode.ThemeIcon(count > 0 ? 'database' : 'debug-pause', new vscode.ThemeColor('charts.green'))
        )
      );
    } else if (snap?.isCleanExit) {
      nodes.push(
        new CviStatusNode(
          'Clean Exit: No leaks detected',
          'All allocated resources were successfully freed before termination',
          new vscode.ThemeIcon('pass', new vscode.ThemeColor('charts.green'))
        )
      );
    } else if (snap && snap.items.length > 0) {
      nodes.push(
        new CviStatusNode(
          `⚠️ ${snap.items.length} Resource Leak(s) Detected`,
          `${formatBytes(snap.totalBytes)} unreleased memory / open handles`,
          new vscode.ThemeIcon('warning', new vscode.ThemeColor('errorForeground'))
        )
      );
    } else {
      nodes.push(
        new CviStatusNode(
          'No Active CVI Debug Session',
          'Start debugging (F5) with Extended Debugging to inspect live resources and leaks',
          new vscode.ThemeIcon('debug-alt', new vscode.ThemeColor('disabledForeground'))
        )
      );
      return nodes;
    }

    if (!snap || snap.items.length === 0) {
      return nodes;
    }

    // Categories
    const categories: Array<{ id: CviResourceCategory; label: string; icon: string; items: CviResourceItem[] }> = [
      {
        id: 'memory',
        label: 'Dynamic Memory',
        icon: 'database',
        items: snap.items.filter((i) => i.category === 'memory')
      },
      {
        id: 'ui',
        label: 'User Interface & Panels',
        icon: 'window',
        items: snap.items.filter((i) => i.category === 'ui')
      },
      {
        id: 'file',
        label: 'File & System Handles',
        icon: 'file',
        items: snap.items.filter((i) => i.category === 'file')
      },
      {
        id: 'thread',
        label: 'Threads & Synchronization',
        icon: 'sync',
        items: snap.items.filter((i) => i.category === 'thread')
      },
      {
        id: 'communication',
        label: 'Communication & I/O',
        icon: 'radio-tower',
        items: snap.items.filter((i) => i.category === 'communication')
      },
      {
        id: 'other',
        label: 'Other Resources',
        icon: 'package',
        items: snap.items.filter((i) => i.category === 'other')
      }
    ];

    for (const cat of categories) {
      if (cat.items.length > 0) {
        nodes.push(new CviCategoryGroupNode(cat.label, cat.items, cat.icon));
      }
    }

    return nodes;
  }
}

export class CviStatusNode extends vscode.TreeItem {
  constructor(label: string, description: string, icon: vscode.ThemeIcon, tooltip?: string) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.tooltip = tooltip ?? (description ? `${label} — ${description}` : label);
    this.iconPath = icon;
    this.contextValue = 'cviStatusNode';
  }
}

export class CviCategoryGroupNode extends vscode.TreeItem {
  constructor(
    label: string,
    public readonly items: CviResourceItem[],
    iconName: string
  ) {
    const totalBytes = items.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0);
    const sizeStr = totalBytes > 0 ? ` · ${formatBytes(totalBytes)}` : '';
    super(`${label} (${items.length}${sizeStr})`, vscode.TreeItemCollapsibleState.Expanded);
    this.iconPath = new vscode.ThemeIcon(iconName);
    this.contextValue = 'cviCategoryGroup';
  }
}

export class CviResourceItemNode extends vscode.TreeItem {
  constructor(public readonly item: CviResourceItem) {
    const hasStack = !!(item.callStack && item.callStack.length > 0);
    let displayLabel = item.id;
    if (item.variableName) {
      displayLabel = `${item.variableName} (${item.id})`;
    }
    super(displayLabel, hasStack ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);

    const parts: string[] = [];
    if (item.sizeBytes) {
      parts.push(formatBytes(item.sizeBytes));
    }
    if (item.details && item.details !== item.id && (!item.sizeBytes || !item.details.toLowerCase().includes('byte'))) {
      parts.push(item.details);
    }
    if (item.sourceFile) {
      parts.push(`${path.basename(item.sourceFile)}:${item.lineNumber ?? 0}`);
    }
    this.description = parts.join(' · ');

    const tooltipMd = new vscode.MarkdownString();
    tooltipMd.appendMarkdown(`### ${item.isLeaked ? '⚠️ Memory / Resource Leak' : 'CVI Allocated Resource'}\n\n`);
    if (item.variableName) {
      tooltipMd.appendMarkdown(`* **Variable**: \`${item.variableName}\`\n`);
    }
    tooltipMd.appendMarkdown(`* **Handle / Pointer**: \`${item.id}\`\n`);
    tooltipMd.appendMarkdown(`* **Type**: ${item.typeLabel}\n`);
    if (item.sizeBytes) {
      tooltipMd.appendMarkdown(`* **Size**: ${formatBytes(item.sizeBytes)} (${item.sizeBytes} bytes)\n`);
    }
    if (item.sourceFile) {
      tooltipMd.appendMarkdown(`* **Allocated at**: [\`${item.sourceFile}:${item.lineNumber ?? 1}\`](command:labwindowsCvi.openResourceLocation?${encodeURIComponent(JSON.stringify({ file: item.sourceFile, line: item.lineNumber }))})\n`);
    }
    if (item.callStack && item.callStack.length > 0) {
      tooltipMd.appendMarkdown('\n**Call Stack**:\n');
      for (const frame of item.callStack) {
        tooltipMd.appendMarkdown(`- \`${frame}\`\n`);
      }
    }
    tooltipMd.isTrusted = true;
    this.tooltip = tooltipMd;

    if (item.isLeaked) {
      this.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('errorForeground'));
    } else {
      switch (item.category) {
        case 'memory':
          this.iconPath = new vscode.ThemeIcon('database', new vscode.ThemeColor('symbolIcon.variableForeground'));
          break;
        case 'ui':
          this.iconPath = new vscode.ThemeIcon('window', new vscode.ThemeColor('symbolIcon.classForeground'));
          break;
        case 'file':
          this.iconPath = new vscode.ThemeIcon('file', new vscode.ThemeColor('symbolIcon.fileForeground'));
          break;
        case 'thread':
          this.iconPath = new vscode.ThemeIcon('sync', new vscode.ThemeColor('symbolIcon.eventForeground'));
          break;
        case 'communication':
          this.iconPath = new vscode.ThemeIcon('radio-tower', new vscode.ThemeColor('symbolIcon.interfaceForeground'));
          break;
        default:
          this.iconPath = new vscode.ThemeIcon('package');
          break;
      }
    }

    if (item.sourceFile) {
      this.command = {
        command: 'labwindowsCvi.openResourceLocation',
        title: 'Open Source Location',
        arguments: [{ file: item.sourceFile, line: item.lineNumber }]
      };
    }

    this.contextValue = 'cviResourceItem';
  }
}

export class CviStackFrameNode extends vscode.TreeItem {
  constructor(frame: string | CviStackFrame, index: number, fallbackFile?: string) {
    if (typeof frame === 'object') {
      const displayFile = path.basename(frame.sourceFile);
      super(`${frame.functionName} at ${displayFile}:${frame.lineNumber}`, vscode.TreeItemCollapsibleState.None);
      this.iconPath = new vscode.ThemeIcon('debug-stackframe');
      this.description = frame.sourceFile;
      this.command = {
        command: 'labwindowsCvi.openResourceLocation',
        title: 'Open Source Location',
        arguments: [{ file: frame.sourceFile, line: frame.lineNumber }]
      };
      return;
    }

    const frameText = frame;
    super(frameText, vscode.TreeItemCollapsibleState.None);
    this.iconPath = new vscode.ThemeIcon('debug-stackframe');

    // Parse "<function_name> at <file_path>:<line_number>"
    const stdMatch = frameText.match(/^(?:#\d+\s+)?([a-zA-Z0-9_]+)\s+at\s+(.+):(\d+)$/);
    if (stdMatch) {
      const funcName = stdMatch[1];
      const filePath = stdMatch[2].trim();
      const line = parseInt(stdMatch[3], 10);
      this.label = `${funcName} at ${path.basename(filePath)}:${line}`;
      this.description = filePath;
      this.command = {
        command: 'labwindowsCvi.openResourceLocation',
        title: 'Open Source Location',
        arguments: [{ file: filePath, line }]
      };
      return;
    }

    const locMatch = frameText.match(/([a-zA-Z0-9_\-\.\/\\]+\.[cChHpP]+)(?::(\d+))?/);
    if (locMatch) {
      const file = locMatch[1];
      const line = locMatch[2] ? parseInt(locMatch[2], 10) : 1;
      this.command = {
        command: 'labwindowsCvi.openResourceLocation',
        title: 'Open Source Location',
        arguments: [{ file, line }]
      };
    } else if (fallbackFile) {
      const lineMatch = frameText.match(/line\s+(\d+)/i) || frameText.match(/:(\d+)/);
      const line = lineMatch ? parseInt(lineMatch[1], 10) : 1;
      this.command = {
        command: 'labwindowsCvi.openResourceLocation',
        title: 'Open Source Location',
        arguments: [{ file: fallbackFile, line }]
      };
    }
  }
}
