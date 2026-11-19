@echo off
setlocal

for /f "delims=" %%F in ('
powershell -NoProfile -Command "$v=Get-ChildItem *.vsix | Sort-Object {[version](($_.BaseName -replace '.*-',''))} -Descending | Select-Object -First 1; $v.FullName"
') do set "VSIX=%%F"

if not defined VSIX (
    echo No VSIX files found.
    exit /b 1
)

echo Ensuring Microsoft C/C++ extension is installed in profile "LabWindows"...
call code --install-extension ms-vscode.cpptools --profile "LabWindows"

echo Installing "%VSIX%"...
call code --install-extension "%VSIX%" --force --profile "LabWindows"

if errorlevel 1 (
    echo Installation failed.
    exit /b 1
)

echo Installation completed successfully.
