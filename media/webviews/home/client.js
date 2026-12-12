(function () {
  const vscode = acquireVsCodeApi();

  // Command buttons
  document.querySelectorAll('[data-command]').forEach((button) => {
    button.addEventListener('click', () => {
      const cmd = button.getAttribute('data-command');
      if (cmd) {
        vscode.postMessage({ command: cmd });
      }
    });
  });

  // External URL links
  document.querySelectorAll('[data-url]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      const url = el.getAttribute('data-url');
      if (url) {
        vscode.postMessage({ command: 'openUrl', value: url });
      }
    });
  });

  // Build engine radio change handler
  document.querySelectorAll('input[name="buildEngineRadio"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      if (e.target.checked) {
        vscode.postMessage({
          command: 'setBuildEngine',
          value: e.target.value
        });
      }
    });
  });

  // Show at startup checkbox
  const showAtStartupCheckbox = document.getElementById('showAtStartup');
  if (showAtStartupCheckbox) {
    showAtStartupCheckbox.addEventListener('change', (e) => {
      vscode.postMessage({ command: 'toggleShowAtStartup', value: e.target.checked });
    });
  }
}());
