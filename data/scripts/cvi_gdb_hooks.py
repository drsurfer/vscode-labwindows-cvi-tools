# cvi_gdb_hooks.py - LabWindows/CVI GDB Debugger Hooks
# Provides silent runtime initialization, OutputDebugString capture, and resource dump commands.

import gdb
import re
import struct

class _CviSetEnableResourceTrackingHook(gdb.Breakpoint):
    """Silent internal breakpoint on SetEnableResourceTracking to monitor dynamic tracking state."""
    def __init__(self, spec):
        super().__init__(spec, internal=True)

    def stop(self):
        try:
            frame = gdb.newest_frame()
            arch = frame.architecture().name()
            inferior = gdb.selected_inferior()
            if '64' in arch:
                try:
                    val = int(frame.read_register('rcx'))
                except Exception:
                    val = int(gdb.parse_and_eval('(long long)$rcx'))
            else:
                try:
                    esp = int(frame.read_register('esp'))
                except Exception:
                    esp = int(gdb.parse_and_eval('(unsigned long)$esp'))
                val = struct.unpack('<I', inferior.read_memory(esp + 4, 4))[0]
            gdb.write(f'[CVI_RESOURCE_TRACKING_STATE] {val}\n', gdb.STDOUT)
        except Exception:
            pass
        return False

for sym in ['cvirte!SetEnableResourceTracking', 'SetEnableResourceTracking', '_SetEnableResourceTracking']:
    try:
        _CviSetEnableResourceTrackingHook(sym)
        break
    except Exception:
        pass

class _CviDebugPrintfHook(gdb.Breakpoint):
    """Silent internal breakpoint on OutputDebugStringA to capture DebugPrintf output."""
    def __init__(self, spec):
        super().__init__(spec, internal=True)

    def stop(self):
        try:
            frame = gdb.newest_frame()
            arch = frame.architecture().name()
            inferior = gdb.selected_inferior()
            if '64' in arch:
                try:
                    str_ptr = int(frame.read_register('rcx'))
                except Exception:
                    str_ptr = int(gdb.parse_and_eval('(unsigned long long)$rcx'))
            else:
                try:
                    esp = int(frame.read_register('esp'))
                except Exception:
                    esp = int(gdb.parse_and_eval('(unsigned long)$esp'))
                str_ptr = struct.unpack('<I', inferior.read_memory(esp + 4, 4))[0]
            if str_ptr != 0:
                msg = None
                try:
                    char_ptr_type = gdb.lookup_type('char').pointer()
                    msg = gdb.Value(str_ptr).cast(char_ptr_type).string('utf-8', 'replace', 1024)
                except Exception:
                    try:
                        mem = inferior.read_memory(str_ptr, 512)
                        null_idx = bytes(mem).find(b'\0')
                        if null_idx != -1:
                            mem = mem[:null_idx]
                        raw_bytes = bytes(mem)
                        try:
                            msg = raw_bytes.decode('utf-8')
                        except UnicodeDecodeError:
                            msg = raw_bytes.decode('latin1', 'replace')
                    except Exception:
                        msg = None
                if msg:
                    for line in msg.splitlines():
                        if line:
                            gdb.write('[CVI_DEBUG_PRINTF] ' + line + '\n', gdb.STDOUT)
        except Exception:
            pass
        return False

for sym in ['KERNELBASE!OutputDebugStringA', 'OutputDebugStringA']:
    try:
        _CviDebugPrintfHook(sym)
        break
    except Exception:
        pass

_cvi_global_buf_addr = None

def _get_scheduler_locking():
    try:
        out = gdb.execute("show scheduler-locking", to_string=True) or ""
        m = re.search(r"mode is\s+(\w+)", out)
        if m:
            return m.group(1).lower()
    except Exception:
        pass
    return "off"

def _cvi_do_dump_resources(path_str):
    global _cvi_global_buf_addr
    path_str = path_str.strip().strip('"').strip("'")
    if not path_str:
        return
    prev_sched = _get_scheduler_locking()
    if prev_sched != "on":
        try:
            gdb.execute("set scheduler-locking on", to_string=True)
        except Exception:
            pass
    try:
        if _cvi_global_buf_addr is None:
            # Allocate non-CRT memory via Windows VirtualAlloc so cvirte.dll does not track it as a leak
            try:
                res = gdb.parse_and_eval("(void*)VirtualAlloc(0, 512, 0x3000, 4)")
                _cvi_global_buf_addr = int(res)
            except Exception:
                for alloc_fn in ["malloc", "_malloc", "CVI_Alloc"]:
                    try:
                        res = gdb.parse_and_eval("(void*)" + alloc_fn + "(512)")
                        _cvi_global_buf_addr = int(res)
                        break
                    except Exception:
                        pass
        if _cvi_global_buf_addr:
            try:
                raw = (path_str + '\0').encode('utf-8')
                gdb.selected_inferior().write_memory(_cvi_global_buf_addr, raw)
                for dump_fn in ["__CVI_Resource_DumpToFile", "_CVI_Resource_DumpToFile"]:
                    try:
                        gdb.parse_and_eval("(int)" + dump_fn + "((const char*)" + str(_cvi_global_buf_addr) + ")")
                        return
                    except Exception:
                        pass
            except Exception:
                pass
        # Fallback to direct string evaluation if memory write is unsupported
        for dump_fn in ["__CVI_Resource_DumpToFile", "_CVI_Resource_DumpToFile"]:
            try:
                gdb.parse_and_eval('(int)' + dump_fn + '("' + path_str + '")')
                return
            except Exception:
                pass
    finally:
        if prev_sched != "on":
            try:
                gdb.execute("set scheduler-locking " + prev_sched, to_string=True)
            except Exception:
                pass

class _CviDumpResourcesCmd(gdb.Command):
    """Dump CVI active resources into file using a persistent VirtualAlloc buffer to prevent CRT heap leaks."""
    def __init__(self):
        super().__init__("cvi_dump_resources", gdb.COMMAND_USER)

    def invoke(self, arg, from_tty):
        _cvi_do_dump_resources(arg)

class _CviExitTrapBp(gdb.Breakpoint):
    """Silent internal breakpoint at program exit to dump final leaks without pausing execution."""
    def __init__(self, spec, dump_path):
        super().__init__(spec, internal=True)
        self.dump_path = dump_path

    def stop(self):
        try:
            _cvi_do_dump_resources(self.dump_path)
        except Exception:
            pass
        return False

class _CviInstallExitTrapCmd(gdb.Command):
    """Install silent exit traps for leak detection."""
    def __init__(self):
        super().__init__("cvi_install_exit_trap", gdb.COMMAND_USER)

    def invoke(self, arg, from_tty):
        args = arg.split()
        if not args:
            return
        dump_path = args[0].strip().strip('"').strip("'")
        # Optional explicit addresses passed as arguments
        for explicit_addr in args[1:]:
            spec = explicit_addr if explicit_addr.startswith('*') else f"*{explicit_addr}"
            try:
                _CviExitTrapBp(spec, dump_path)
            except Exception:
                pass
        # Common exit entry points across CRT and Windows API
        exit_symbols = [
            "CloseCVIRTE",
            "_CloseCVIRTE",
            "exit",
            "_exit",
            "quick_exit",
            "ExitProcess",
            "KERNEL32!ExitProcess",
            "msvcrt!exit",
            "ucrtbase!exit"
        ]
        for sym in exit_symbols:
            try:
                _CviExitTrapBp(sym, dump_path)
            except Exception:
                pass

try:
    _CviDumpResourcesCmd()
    _CviInstallExitTrapCmd()
except Exception:
    pass
