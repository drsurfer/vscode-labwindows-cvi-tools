/**
 * Utility functions for text processing and newline normalization.
 */

/**
 * Normalizes output text from external processes and tools by stripping abnormal
 * carriage returns (\r\r\n -> \n, \r\n -> \n) to prevent double-spaced lines in VS Code OutputChannel.
 */
export function normalizeOutputText(text: string): string {
  if (!text) {
    return '';
  }
  return text.replace(/\r\r+\n/g, '\n').replace(/\r+\n/g, '\n');
}

/**
 * Escapes regex metacharacters in a literal string.
 */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Escapes HTML special characters for safe interpolation into webview markup.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
