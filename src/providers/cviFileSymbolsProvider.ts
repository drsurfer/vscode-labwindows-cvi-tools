import * as path from 'path';
import * as vscode from 'vscode';
import {
  CviSourceSymbol,
  CviSymbolService,
  buildHeaderFromSourceSymbols,
  buildSourceFromSourceSymbols,
  formatSourceSymbolList,
  isSourceOrHeader,
  normalizeSourceSymbolDeclaration
} from '../services/cviSymbolService';

type FileSymbolNode = CviSourceSymbol | { kind: 'placeholder'; label: string };

const OUTLINE_DOUBLE_CLICK_MS = 450;

export class CviFileSymbolsProvider implements vscode.TreeDataProvider<FileSymbolNode> {
  private readonly changeEmitter = new vscode.EventEmitter<FileSymbolNode | undefined | null | void>();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private selectedFile?: string;
  private view?: vscode.TreeView<FileSymbolNode>;
  private sortMode: 'position' | 'name' | 'category' = 'position';
  private followCursor = true;
  private filterText = '';
  private filterOnType = false;
  private lastReveal?: { key: string; timestamp: number };

  constructor(private readonly symbols: CviSymbolService) {}

  attachView(view: vscode.TreeView<FileSymbolNode>): void {
    this.view = view;
    this.updateDescription();
  }

  setSelectedFile(filePath: string | undefined): void {
    const normalized = filePath && isSourceOrHeader(filePath) ? path.normalize(filePath) : undefined;
    if (normalized === this.selectedFile) {
      return;
    }
    this.selectedFile = normalized;
    this.updateDescription();
    this.refresh();
  }

  refresh(): void {
    this.changeEmitter.fire();
  }

  getSelectedFile(): string | undefined {
    return this.selectedFile;
  }

  getSortMode(): 'position' | 'name' | 'category' {
    return this.sortMode;
  }

  setSortMode(mode: 'position' | 'name' | 'category'): void {
    if (this.sortMode === mode) return;
    this.sortMode = mode;
    this.refresh();
  }

  isFollowCursor(): boolean {
    return this.followCursor;
  }

  setFollowCursor(enabled: boolean): void {
    this.followCursor = enabled;
  }

  getFilterText(): string {
    return this.filterText;
  }

  isFilterOnType(): boolean {
    return this.filterOnType;
  }

  setFilterText(text: string): void {
    this.filterText = text.trim();
    this.updateDescription();
    this.refresh();
  }

  async toggleFilterOnType(): Promise<void> {
    if (this.filterOnType) {
      this.filterOnType = false;
      this.filterText = '';
      void vscode.commands.executeCommand('setContext', 'labwindowsCvi.outlineFilterOnType', false);
      this.updateDescription();
      this.refresh();
      void vscode.window.setStatusBarMessage('Outline: filter cleared', 1500);
      return;
    }

    const inputBox = vscode.window.createInputBox();
    inputBox.title = 'Outline: Filter on Type';
    inputBox.placeholder = 'Type to filter symbols (e.g. panelCB, main, static)...';
    inputBox.value = this.filterText;

    inputBox.onDidChangeValue((value) => {
      this.setFilterText(value);
    });

    inputBox.onDidAccept(() => {
      const val = inputBox.value.trim();
      if (val) {
        this.filterOnType = true;
        this.setFilterText(val);
        void vscode.commands.executeCommand('setContext', 'labwindowsCvi.outlineFilterOnType', true);
      } else {
        this.filterOnType = false;
        this.setFilterText('');
        void vscode.commands.executeCommand('setContext', 'labwindowsCvi.outlineFilterOnType', false);
      }
      inputBox.dispose();
    });

    inputBox.onDidHide(() => {
      if (this.filterText) {
        this.filterOnType = true;
        void vscode.commands.executeCommand('setContext', 'labwindowsCvi.outlineFilterOnType', true);
      } else {
        this.filterOnType = false;
        void vscode.commands.executeCommand('setContext', 'labwindowsCvi.outlineFilterOnType', false);
      }
      inputBox.dispose();
    });

    inputBox.show();
  }

  getParent(_element: FileSymbolNode): vscode.ProviderResult<FileSymbolNode> {
    return undefined;
  }

  async currentSymbols(): Promise<CviSourceSymbol[]> {
    return this.selectedFile ? this.symbols.symbolsForFile(this.selectedFile) : [];
  }

  async reveal(symbol: CviSourceSymbol, now = Date.now()): Promise<void> {
    const key = `${path.resolve(symbol.filePath).toLowerCase()}:${symbol.line}:${symbol.character}:${symbol.qualifiedName || symbol.name}`;
    const isDoubleClick = Boolean(
      this.lastReveal &&
      this.lastReveal.key === key &&
      now - this.lastReveal.timestamp <= OUTLINE_DOUBLE_CLICK_MS
    );
    this.lastReveal = { key, timestamp: now };

    if (symbol.isDeclaration && isDoubleClick) {
      this.lastReveal = undefined;
      const jumped = await this.goToImplementation(symbol);
      if (jumped) {
        return;
      }
    }

    await this.openSymbolLocation(symbol);
  }

  async goToImplementation(symbol?: CviSourceSymbol): Promise<boolean> {
    if (!symbol) {
      return false;
    }
    const implementation = await this.symbols.findImplementation(symbol);
    if (!implementation) {
      void vscode.window.setStatusBarMessage(
        `CVI: no implementation found for ${symbol.label || symbol.qualifiedName || symbol.name}`,
        2200
      );
      return false;
    }
    await this.openSymbolLocation(implementation);
    return true;
  }

  private async openSymbolLocation(symbol: CviSourceSymbol): Promise<void> {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(symbol.filePath));
    const editor = await vscode.window.showTextDocument(document, { preview: true, preserveFocus: true });
    const position = new vscode.Position(symbol.line, symbol.character);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  async onEditorCursorMoved(editor: vscode.TextEditor): Promise<void> {
    if (!this.followCursor || !this.selectedFile || !this.view) return;
    // Do not call reveal if the view is not currently visible to avoid stealing
    // active sidebar focus away from Run & Debug or other sidebar containers!
    if (!this.view.visible) return;
    if (path.normalize(editor.document.uri.fsPath) !== this.selectedFile) return;

    const cursorLine = editor.selection.active.line;
    const symbols = await this.currentSymbols();
    if (!symbols.length) return;

    let best: CviSourceSymbol | undefined;
    for (const s of symbols) {
      if (s.line <= cursorLine) {
        best = s;
      } else {
        break;
      }
    }
    if (!best && symbols.length > 0) {
      best = symbols[0];
    }

    if (best) {
      try {
        await this.view.reveal(best, { select: true, focus: false });
      } catch {
        // Ignore if view is not visible or reveal is not ready
      }
    }
  }

  async copySymbol(symbol?: CviSourceSymbol): Promise<void> {
    if (!symbol) return;
    await vscode.env.clipboard.writeText(symbol.signature);
    void vscode.window.setStatusBarMessage(`CVI: copied ${symbol.label || symbol.qualifiedName || symbol.name}`, 1800);
  }

  async copySymbolDeclaration(symbol?: CviSourceSymbol): Promise<void> {
    if (!symbol) return;
    const declaration = symbol.declaration || normalizeSourceSymbolDeclaration(symbol.signature);
    await vscode.env.clipboard.writeText(declaration);
    void vscode.window.setStatusBarMessage(`CVI: copied declaration for ${symbol.label || symbol.qualifiedName || symbol.name}`, 1800);
  }

  async copyAllSymbols(asDeclarations = false): Promise<void> {
    if (!this.selectedFile) {
      void vscode.window.showWarningMessage('Select a C/C++ source/header file first.');
      return;
    }
    const symbols = await this.currentSymbols();
    if (!symbols.length) {
      void vscode.window.showWarningMessage('No symbols were detected in the selected file.');
      return;
    }
    const text = asDeclarations
      ? symbols.map((symbol) => symbol.declaration || normalizeSourceSymbolDeclaration(symbol.signature)).join('\n') + '\n'
      : formatSourceSymbolList(symbols, this.selectedFile, 'text');
    await vscode.env.clipboard.writeText(text);
    void vscode.window.showInformationMessage(`Copied ${symbols.length} symbol${symbols.length === 1 ? '' : 's'} to the clipboard.`);
  }

  async exportSymbols(): Promise<void> {
    if (!this.selectedFile) {
      void vscode.window.showWarningMessage('Select a C/C++ source/header file first.');
      return;
    }
    const symbols = await this.currentSymbols();
    if (!symbols.length) {
      void vscode.window.showWarningMessage('No symbols were detected in the selected file.');
      return;
    }
    const choice = await vscode.window.showQuickPick([
      { label: 'Markdown report (.md)', value: 'markdown' as const, extension: '.symbols.md' },
      { label: 'Plain text (.txt)', value: 'text' as const, extension: '.symbols.txt' },
      { label: 'JSON (.json)', value: 'json' as const, extension: '.symbols.json' }
    ], { title: 'Export File Symbols' });
    if (!choice) return;
    const source = path.parse(this.selectedFile);
    const target = await vscode.window.showSaveDialog({
      title: 'Export File Symbols',
      defaultUri: vscode.Uri.file(path.join(source.dir, `${source.name}${choice.extension}`)),
      filters: choice.value === 'markdown'
        ? { Markdown: ['md'] }
        : choice.value === 'json' ? { JSON: ['json'] } : { Text: ['txt'] }
    });
    if (!target) return;
    const content = formatSourceSymbolList(symbols, this.selectedFile, choice.value);
    await vscode.workspace.fs.writeFile(target, Buffer.from(content, 'utf8'));
    const action = await vscode.window.showInformationMessage(`Exported ${symbols.length} symbol(s) to ${target.fsPath}.`, 'Open');
    if (action === 'Open') {
      const document = await vscode.workspace.openTextDocument(target);
      await vscode.window.showTextDocument(document, { preview: false });
    }
  }

  async generateHeader(): Promise<void> {
    if (!this.selectedFile) {
      void vscode.window.showWarningMessage('Select a C/C++ source/header file first.');
      return;
    }
    const symbols = await this.currentSymbols();
    const fnSymbols = symbols.filter((s) => s.kind === vscode.SymbolKind.Function || s.kind === vscode.SymbolKind.Method || s.kind === vscode.SymbolKind.Constructor);
    if (!fnSymbols.length) {
      void vscode.window.showWarningMessage('No function/method declaration or definition was detected in the selected file.');
      return;
    }
    const source = path.parse(this.selectedFile);
    const isCpp = ['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx'].includes(source.ext.toLowerCase());
    const headerExtension = isCpp ? '.hpp' : '.h';
    const target = await vscode.window.showSaveDialog({
      title: 'Generate Header From File Symbols',
      defaultUri: vscode.Uri.file(path.join(source.dir, `${source.name}${headerExtension}`)),
      filters: isCpp ? { 'C++ Header': ['hpp', 'h'] } : { 'C Header': ['h'] }
    });
    if (!target) return;
    const content = buildHeaderFromSourceSymbols(symbols, this.selectedFile);
    await vscode.workspace.fs.writeFile(target, Buffer.from(content, 'utf8'));
    const action = await vscode.window.showInformationMessage(`Generated header from ${fnSymbols.length} detected symbol(s): ${target.fsPath}`, 'Open');
    if (action === 'Open') {
      const document = await vscode.workspace.openTextDocument(target);
      await vscode.window.showTextDocument(document, { preview: false });
    }
  }

  async generateSource(): Promise<void> {
    if (!this.selectedFile) {
      void vscode.window.showWarningMessage('Select a C/C++ source/header file first.');
      return;
    }
    const symbols = await this.currentSymbols();
    const fnSymbols = symbols.filter((s) => s.kind === vscode.SymbolKind.Function || s.kind === vscode.SymbolKind.Method || s.kind === vscode.SymbolKind.Constructor);
    if (!fnSymbols.length) {
      void vscode.window.showWarningMessage('No function/method declaration or definition was detected in the selected file.');
      return;
    }
    const source = path.parse(this.selectedFile);
    const selectedExt = source.ext.toLowerCase();
    const isC = selectedExt === '.c';
    const isHeader = ['.h', '.hh', '.hpp', '.hxx'].includes(selectedExt);
    const sourceExtension = isC ? '.c' : '.cpp';
    const defaultName = isHeader ? `${source.name}${sourceExtension}` : `${source.name}_generated${sourceExtension}`;
    const target = await vscode.window.showSaveDialog({
      title: 'Generate Source From File Symbols',
      defaultUri: vscode.Uri.file(path.join(source.dir, defaultName)),
      filters: isC ? { 'C Source': ['c'] } : { 'C++ Source': ['cpp', 'cc', 'cxx'] }
    });
    if (!target) return;
    const content = buildSourceFromSourceSymbols(symbols, this.selectedFile);
    await vscode.workspace.fs.writeFile(target, Buffer.from(content, 'utf8'));
    const action = await vscode.window.showInformationMessage(`Generated source stubs from ${fnSymbols.length} detected symbol(s): ${target.fsPath}`, 'Open');
    if (action === 'Open') {
      const document = await vscode.workspace.openTextDocument(target);
      await vscode.window.showTextDocument(document, { preview: false });
    }
  }

  getTreeItem(node: FileSymbolNode): vscode.TreeItem {
    if ('kind' in node && node.kind === 'placeholder') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon('info');
      return item;
    }
    const sym = node as CviSourceSymbol;
    const displayName = sym.label || sym.qualifiedName || sym.name;
    const item = new vscode.TreeItem(displayName, vscode.TreeItemCollapsibleState.None);
    if (sym.isDeclaration) {
      item.description = 'declaration';
    }
    item.tooltip = sym.isDeclaration
      ? `${sym.signature}\n${sym.filePath}:${sym.line + 1}\nDouble-click to go to implementation`
      : `${sym.signature}\n${sym.filePath}:${sym.line + 1}`;
    item.contextValue = sym.isDeclaration ? 'cviFileSymbolDeclaration' : 'cviFileSymbol';
    item.iconPath = new vscode.ThemeIcon(
      sym.kind === vscode.SymbolKind.Constant
        ? 'symbol-constant'
        : sym.kind === vscode.SymbolKind.Variable
          ? 'symbol-variable'
          : sym.kind === vscode.SymbolKind.Method
            ? 'symbol-method'
            : sym.kind === vscode.SymbolKind.Constructor
              ? 'symbol-constructor'
              : 'symbol-function'
    );
    item.command = { command: 'labwindowsCvi.revealFileSymbol', title: 'Reveal CVI file symbol', arguments: [sym] };
    return item;
  }

  async getChildren(): Promise<FileSymbolNode[]> {
    if (!this.selectedFile) {
      return [{ kind: 'placeholder', label: 'Select a C/C++ source or header file in CVI Workspace.' }];
    }
    const symbols = await this.symbols.symbolsForFile(this.selectedFile);
    if (!symbols.length) {
      return [{ kind: 'placeholder', label: 'No symbols found in the selected file.' }];
    }

    let result = symbols;
    if (this.filterText) {
      const query = this.filterText.toLowerCase();
      result = symbols.filter((s) =>
        (s.label || s.name).toLowerCase().includes(query) ||
        (s.signature && s.signature.toLowerCase().includes(query))
      );
      if (!result.length) {
        return [{ kind: 'placeholder', label: `No symbols match "${this.filterText}".` }];
      }
    }

    const sorted = [...result];
    if (this.sortMode === 'name') {
      sorted.sort((a, b) => (a.label || a.name).localeCompare(b.label || b.name) || a.line - b.line);
    } else if (this.sortMode === 'category') {
      const categoryScore = (s: CviSourceSymbol): number => {
        if (s.kind === vscode.SymbolKind.Constant) return 1;
        if (s.kind === vscode.SymbolKind.Variable) return 2;
        return 3;
      };
      sorted.sort((a, b) => categoryScore(a) - categoryScore(b) || a.line - b.line || (a.label || a.name).localeCompare(b.label || b.name));
    } else {
      // 'position'
      sorted.sort((a, b) => a.line - b.line || (a.label || a.name).localeCompare(b.label || b.name));
    }

    return sorted;
  }

  private updateDescription(): void {
    if (this.view) {
      const base = this.selectedFile ? path.basename(this.selectedFile) : 'No file selected';
      this.view.description = this.filterText ? `${base} (filter: "${this.filterText}")` : base;
    }
  }
}

/**
 * Collects file-system paths of currently open text tabs (or visible editors as fallback).
 */
export function collectOpenTextFilePaths(): string[] {
  const paths = new Set<string>();
  const tabGroups = (vscode.window as unknown as { tabGroups?: { all?: Array<{ tabs?: Array<{ input?: unknown }> }> } }).tabGroups;
  if (tabGroups && Array.isArray(tabGroups.all)) {
    for (const group of tabGroups.all) {
      for (const tab of group.tabs ?? []) {
        const input = tab?.input as { uri?: vscode.Uri } | undefined;
        if (input?.uri?.scheme === 'file' && input.uri.fsPath) {
          paths.add(path.normalize(input.uri.fsPath));
        }
      }
    }
    return Array.from(paths);
  }
  const visibleEditors = vscode.window.visibleTextEditors;
  if (Array.isArray(visibleEditors)) {
    for (const ed of visibleEditors) {
      if (ed?.document?.uri?.scheme === 'file' && ed.document.uri.fsPath) {
        paths.add(path.normalize(ed.document.uri.fsPath));
      }
    }
  }
  return Array.from(paths);
}

/**
 * Keeps the Outline view synchronized with open C/C++ source/header editors, clearing it to the
 * initial empty state once all source/header windows are closed.
 */
export function syncOutlineWithEditors(
  provider: Pick<CviFileSymbolsProvider, 'getSelectedFile' | 'setSelectedFile'>,
  activeEditor: vscode.TextEditor | undefined,
  openFilePaths: readonly string[] = collectOpenTextFilePaths()
): void {
  if (activeEditor?.document?.uri?.scheme === 'file' && isSourceOrHeader(activeEditor.document.uri.fsPath)) {
    provider.setSelectedFile(activeEditor.document.uri.fsPath);
    return;
  }

  const openSourcePaths = openFilePaths
    .filter((filePath) => isSourceOrHeader(filePath))
    .map((filePath) => path.normalize(filePath));

  if (openSourcePaths.length === 0) {
    provider.setSelectedFile(undefined);
    return;
  }

  const current = provider.getSelectedFile();
  if (current) {
    const normalizedCurrent = path.normalize(current).toLowerCase();
    const stillOpen = openSourcePaths.some((filePath) => filePath.toLowerCase() === normalizedCurrent);
    if (!stillOpen) {
      provider.setSelectedFile(undefined);
    }
  }
}
