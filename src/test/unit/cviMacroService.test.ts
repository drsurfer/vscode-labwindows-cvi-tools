import { test, describe } from 'node:test';
import * as assert from 'node:assert';
import '../setup';
import { expandCviMacros, getDefaultMacroContext, CviMacroContext } from '../../services/cviMacroService';

describe('CviMacroService & Special Variables Unit Tests', () => {
  const context: CviMacroContext = getDefaultMacroContext({
    cviDir: 'C:\\Program Files (x86)\\National Instruments\\CVI2020',
    projectPath: 'D:\\Projects\\MegaLib\\MegaLib.prj',
    targetPath: 'D:\\Projects\\MegaLib\\bin\\Debug\\MegaLib_dbg.lib',
    buildConfig: 'Debug',
    vxiPnpDir: 'C:\\Program Files (x86)\\IVI Foundation\\VISA\\WinNT',
    iviDir: 'C:\\Program Files\\IVI Foundation\\IVI',
    winDir: 'C:\\Windows',
    sysDir: 'C:\\Windows\\System32',
    pubDocsDir: 'C:\\Users\\Public\\Documents\\National Instruments\\CVI',
    sharedDir: 'C:\\Program Files (x86)\\National Instruments\\Shared\\CVI',
    targetFileVer: '2.5.1.0',
    targetProdVer: '3.0.0.0'
  });

  test('resolves all 16 CVI special variables accurately', () => {
    assert.strictEqual(expandCviMacros('%CVIDIR%', context), 'C:\\Program Files (x86)\\National Instruments\\CVI2020');
    assert.strictEqual(expandCviMacros('%CVIPROJDIR%', context), 'D:\\Projects\\MegaLib');
    assert.strictEqual(expandCviMacros('%CVIPROJNAME%', context), 'MegaLib');
    assert.strictEqual(expandCviMacros('%CVIPROJPATH%', context), 'D:\\Projects\\MegaLib\\MegaLib.prj');
    assert.strictEqual(expandCviMacros('%CVITARGETDIR%', context), 'D:\\Projects\\MegaLib\\bin\\Debug');
    assert.strictEqual(expandCviMacros('%CVITARGETNAME%', context), 'MegaLib_dbg');
    assert.strictEqual(expandCviMacros('%CVITARGETPATH%', context), 'D:\\Projects\\MegaLib\\bin\\Debug\\MegaLib_dbg.lib');
    assert.strictEqual(expandCviMacros('%CVIBUILDCONFIG%', context), 'Debug');
    assert.strictEqual(expandCviMacros('%CVIVXIPNPDIR%', context), 'C:\\Program Files (x86)\\IVI Foundation\\VISA\\WinNT');
    assert.strictEqual(expandCviMacros('%CVIIVIDIR%', context), 'C:\\Program Files\\IVI Foundation\\IVI');
    assert.strictEqual(expandCviMacros('%CVIWINDIR%', context), 'C:\\Windows');
    assert.strictEqual(expandCviMacros('%CVISYSDIR%', context), 'C:\\Windows\\System32');
    assert.strictEqual(expandCviMacros('%CVIPUBDOCSDIR%', context), 'C:\\Users\\Public\\Documents\\National Instruments\\CVI');
    assert.strictEqual(expandCviMacros('%CVISHAREDDIR%', context), 'C:\\Program Files (x86)\\National Instruments\\Shared\\CVI');
    assert.strictEqual(expandCviMacros('%CVITARGETFILEVER%', context), '2.5.1.0');
    assert.strictEqual(expandCviMacros('%CVITARGETPRODVER%', context), '3.0.0.0');
  });

  test('resolves macros case-insensitively', () => {
    assert.strictEqual(expandCviMacros('%cvidir%', context), 'C:\\Program Files (x86)\\National Instruments\\CVI2020');
    assert.strictEqual(expandCviMacros('%CviProjName%', context), 'MegaLib');
    assert.strictEqual(expandCviMacros('%cvitargetname%', context), 'MegaLib_dbg');
    assert.strictEqual(expandCviMacros('%CviBuildConfig%', context), 'Debug');
  });

  test('prioritizes longer prefix macros over shorter ones', () => {
    // %CVITARGETPATH% vs %CVITARGETNAME% vs %CVITARGETDIR%
    const cmd = 'copy "%CVITARGETPATH%" "%CVITARGETDIR%\\%CVITARGETNAME%_copy.lib"';
    const expected = 'copy "D:\\Projects\\MegaLib\\bin\\Debug\\MegaLib_dbg.lib" "D:\\Projects\\MegaLib\\bin\\Debug\\MegaLib_dbg_copy.lib"';
    assert.strictEqual(expandCviMacros(cmd, context), expected);

    // %CVIIVIDIR% vs %CVIDIR%
    const cmdIvi = '"%CVIDIR%\\bin\\tool.exe" --ivi "%CVIIVIDIR%"';
    const expectedIvi = '"C:\\Program Files (x86)\\National Instruments\\CVI2020\\bin\\tool.exe" --ivi "C:\\Program Files\\IVI Foundation\\IVI"';
    assert.strictEqual(expandCviMacros(cmdIvi, context), expectedIvi);
  });

  test('preserves non-CVI environment variables and cmd syntax', () => {
    const cmd = 'set PATH=%PATH%;%CVIDIR%\\bin && for %%i in (*.obj) do echo %%i';
    const expected = 'set PATH=%PATH%;C:\\Program Files (x86)\\National Instruments\\CVI2020\\bin && for %%i in (*.obj) do echo %%i';
    assert.strictEqual(expandCviMacros(cmd, context), expected);
  });
});
