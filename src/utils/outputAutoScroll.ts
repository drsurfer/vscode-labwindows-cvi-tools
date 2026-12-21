import * as vscode from 'vscode';

/**
 * Checks whether a VS Code `TextDocument` / `TextEditor` backs the named `OutputChannel`.
 * Uses exact channel-name suffix delimiters so `'LabWindows/CVI'` does not match
 * `'LabWindows/CVI Build Trace'` or `'LabWindows/CVI Debug Output'`.
 */
export function isOutputChannelDocument(document: vscode.TextDocument, channelName: string): boolean {
  const uri = document?.uri;
  if (!uri || uri.scheme !== 'output' || !channelName) {
    return false;
  }
  let decodedPath = '';
  let decodedFull = '';
  try {
    decodedPath = decodeURIComponent(uri.path ?? '');
  } catch {
    decodedPath = uri.path ?? '';
  }
  try {
    decodedFull = decodeURIComponent(uri.toString());
  } catch {
    decodedFull = uri.toString();
  }
  const candidates = [decodedPath, decodedFull].filter(Boolean);
  return candidates.some(
    (candidate) =>
      candidate === channelName ||
      candidate.endsWith(`-${channelName}`) ||
      candidate.endsWith(`.${channelName}`) ||
      (!channelName.includes('/') && candidate.endsWith(`/${channelName}`))
  );
}

/**
 * Scrolls the given `output:` `TextEditor` cursor and viewport to the last printed line.
 */
export function scrollOutputEditorToBottom(editor: vscode.TextEditor): void {
  const lineCount = editor.document?.lineCount ?? 0;
  if (lineCount <= 0) {
    return;
  }
  try {
    const lastLine = lineCount - 1;
    const line = editor.document.lineAt(lastLine);
    const endPos = line.range.end;
    const selection = typeof vscode.Selection === 'function'
      ? new vscode.Selection(endPos, endPos)
      : ({ anchor: endPos, active: endPos } as vscode.Selection);
    const range = typeof vscode.Range === 'function'
      ? new vscode.Range(lastLine, endPos.character, lastLine, endPos.character)
      : ({ start: endPos, end: endPos } as vscode.Range);
    editor.selection = selection;
    editor.revealRange(range, vscode.TextEditorRevealType?.Default ?? 0);
  } catch {
    // Ignore transient errors if the Output editor is disposed or re-mounting
  }
}

/**
 * Wraps a `vscode.OutputChannel` so newly appended lines (and channel transitions to `show()`
 * after background writes) automatically scroll the visible Output panel editor to the bottom.
 */
export function createAutoScrollingOutputChannel(
  inner: vscode.OutputChannel,
  disposables: vscode.Disposable[] = []
): vscode.OutputChannel {
  let pendingScroll = false;
  let flushTimer: NodeJS.Timeout | undefined;
  let trailingTimer: NodeJS.Timeout | undefined;
  let lastScrollAt = 0;

  const findVisibleEditor = (): vscode.TextEditor | undefined => {
    const editors = vscode.window?.visibleTextEditors ?? [];
    return editors.find((editor) => isOutputChannelDocument(editor.document, inner.name));
  };

  const revealIfVisible = (): boolean => {
    const editor = findVisibleEditor();
    if (!editor) {
      return false;
    }
    scrollOutputEditorToBottom(editor);
    lastScrollAt = Date.now();
    return true;
  };

  const scheduleReveal = (forceDelayMs?: number): void => {
    pendingScroll = true;
    const now = Date.now();
    const minIntervalMs = 60;
    const delay = forceDelayMs ?? Math.max(15, minIntervalMs - (now - lastScrollAt));

    if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = undefined;
        if (pendingScroll && revealIfVisible()) {
          // Keep pendingScroll armed briefly for trailing IPC document flush unless idle
        }
      }, delay);
    }

    if (trailingTimer) {
      clearTimeout(trailingTimer);
    }
    trailingTimer = setTimeout(() => {
      trailingTimer = undefined;
      if (pendingScroll && revealIfVisible()) {
        pendingScroll = false;
      }
    }, Math.max(delay + 80, 140));
  };

  if (typeof vscode.workspace?.onDidChangeTextDocument === 'function') {
    disposables.push(
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (pendingScroll && isOutputChannelDocument(event.document, inner.name)) {
          if (revealIfVisible()) {
            // Re-arm short trailing check so final line stays pinned after multi-chunk writes
            if (trailingTimer) {
              clearTimeout(trailingTimer);
            }
            trailingTimer = setTimeout(() => {
              trailingTimer = undefined;
              if (pendingScroll && revealIfVisible()) {
                pendingScroll = false;
              }
            }, 80);
          }
        }
      })
    );
  }

  if (typeof vscode.window?.onDidChangeVisibleTextEditors === 'function') {
    disposables.push(
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        if (!pendingScroll) {
          return;
        }
        const match = editors.find((editor) => isOutputChannelDocument(editor.document, inner.name));
        if (match) {
          scrollOutputEditorToBottom(match);
          lastScrollAt = Date.now();
          scheduleReveal(60);
        }
      })
    );
  }

  return {
    get name(): string {
      return inner.name;
    },
    append(value: string): void {
      inner.append(value);
      scheduleReveal();
    },
    appendLine(value: string): void {
      inner.appendLine(value);
      scheduleReveal();
    },
    replace(value: string): void {
      inner.replace(value);
      scheduleReveal();
    },
    clear(): void {
      inner.clear();
      pendingScroll = true;
    },
    show(columnOrPreserveFocus?: unknown, preserveFocus?: boolean): void {
      if (typeof columnOrPreserveFocus === 'number') {
        (inner.show as (col: vscode.ViewColumn, preserveFocus?: boolean) => void)(
          columnOrPreserveFocus as vscode.ViewColumn,
          preserveFocus
        );
      } else {
        inner.show(columnOrPreserveFocus as boolean | undefined);
      }
      pendingScroll = true;
      revealIfVisible();
      scheduleReveal(60);
    },
    hide(): void {
      inner.hide();
    },
    dispose(): void {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (trailingTimer) {
        clearTimeout(trailingTimer);
        trailingTimer = undefined;
      }
      inner.dispose();
    }
  };
}

const CPPTOOLS_OUTPUT_CHANNEL_NAMES = [
  'C/C++',
  'C/C++ Configuration Warnings',
  'C/C++ Diagnostics'
];

/**
 * Checks whether a VS Code `TextDocument` backs an `ms-vscode.cpptools` output channel
 * (such as `'C/C++'` or `'C/C++ Configuration Warnings'`).
 */
export function isCpptoolsOutputChannelDocument(document: vscode.TextDocument): boolean {
  const uri = document?.uri;
  if (!uri || uri.scheme !== 'output') {
    return false;
  }
  return CPPTOOLS_OUTPUT_CHANNEL_NAMES.some((name) => isOutputChannelDocument(document, name));
}

/**
 * Installs a time-bounded startup guard that restores `targetOutput` (preserving editor focus)
 * whenever `ms-vscode.cpptools` switches the visible Output panel editor to a C/C++ channel
 * during extension startup. Leaves unrelated channels/panels untouched and auto-disposes after `windowMs`.
 */
export function installStartupOutputChannelGuard(
  targetOutput: vscode.OutputChannel,
  disposables: vscode.Disposable[] = [],
  windowMs = 12000
): vscode.Disposable {
  let active = true;
  let timer: NodeJS.Timeout | undefined;
  let subscription: vscode.Disposable | undefined;

  const stop = (): void => {
    if (!active) {
      return;
    }
    active = false;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    subscription?.dispose();
    subscription = undefined;
  };

  if (typeof vscode.window?.onDidChangeVisibleTextEditors === 'function') {
    subscription = vscode.window.onDidChangeVisibleTextEditors((editors) => {
      if (!active) {
        return;
      }
      if (editors.some((editor) => isCpptoolsOutputChannelDocument(editor.document))) {
        targetOutput.show(true);
      }
    });
    timer = setTimeout(stop, windowMs);
  } else {
    active = false;
  }

  const guard: vscode.Disposable = { dispose: stop };
  disposables.push(guard);
  return guard;
}
