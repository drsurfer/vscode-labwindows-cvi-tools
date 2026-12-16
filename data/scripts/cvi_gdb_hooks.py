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

_cvi_hooked_res_tracking_addrs = set()

def _install_set_enable_resource_tracking_hook():
    try:
        out = gdb.execute('info functions ^SetEnableResourceTracking$', to_string=True) or ''
    except Exception:
        return False
    any_installed = False
    for m in re.finditer(r'(0x[0-9a-fA-F]+)\s+(?:[A-Za-z0-9_]+!)?SetEnableResourceTracking\b', out):
        addr = int(m.group(1), 16)
        if addr in _cvi_hooked_res_tracking_addrs:
            any_installed = True
            continue
        _cvi_hooked_res_tracking_addrs.add(addr)
        try:
            # Hook exact entry address (*addr) so GDB does not skip push ebp and shift [esp+4] on x86
            _CviSetEnableResourceTrackingHook(f'*{hex(addr)}')
            any_installed = True
        except Exception:
            pass
    return any_installed

_install_set_enable_resource_tracking_hook()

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

class _CviRuntimeErrorBp(gdb.Breakpoint):
    """Stops cleanly in GDB before NI runtime error dialogs appear and emits structured error context."""
    def __init__(self, spec, kind, central_range=None):
        super().__init__(spec, internal=False)
        self.kind = kind  # 'central' | 'report_rte' | 'report_up' | 'lib' | 'breakpoint' | 'assert'
        self.central_range = central_range

    def _read_args(self, frame, arch):
        inferior = gdb.selected_inferior()
        if '64' in arch:
            try:
                sev = int(frame.read_register('rcx')) & 0xffffffff
                ptr = int(frame.read_register('rdx'))
            except Exception:
                sev = int(gdb.parse_and_eval('(unsigned int)$rcx'))
                ptr = int(gdb.parse_and_eval('(unsigned long long)$rdx'))
        else:
            try:
                esp = int(frame.read_register('esp'))
            except Exception:
                esp = int(gdb.parse_and_eval('(unsigned long)$esp'))
            sev, ptr = struct.unpack('<II', inferior.read_memory(esp + 4, 8))
        return sev, ptr

    def _read_c_string(self, ptr):
        if not ptr:
            return ''
        inferior = gdb.selected_inferior()
        try:
            mem = bytes(inferior.read_memory(ptr, 512))
            null_idx = mem.find(b'\0')
            if null_idx != -1:
                mem = mem[:null_idx]
            try:
                raw = mem.decode('utf-8')
            except UnicodeDecodeError:
                raw = mem.decode('latin1', errors='replace')
            return ' '.join(raw.replace('\r', '\n').split())
        except Exception:
            return ''

    def stop(self):
        try:
            frame = gdb.newest_frame()
            arch = frame.architecture().name()

            if self.kind == 'report_rte' and self.central_range is not None:
                try:
                    older = frame.older()
                    if older is not None:
                        caller_pc = int(older.pc())
                        if self.central_range[0] <= caller_pc <= self.central_range[1]:
                            return False
                except Exception:
                    pass

            if self.kind in ('central', 'report_rte'):
                sev, ptr = self._read_args(frame, arch)
                if self.kind == 'central' and sev == 0:
                    return False
                msg = self._read_c_string(ptr)
                is_fatal = (sev == 3)
                sev_tag = 'FATAL' if is_fatal else 'CHECK'
                header = (
                    ' [LABWINDOWS/CVI FATAL RUN-TIME ERROR]\n A FATAL run-time memory error occurred!'
                    if is_fatal
                    else ' [LABWINDOWS/CVI RUN-TIME CHECK ERROR]\n Execution paused because a LabWindows/CVI Run-Time Check failed!'
                )
                msg_line = f'\n CVI Error: {msg}\n' if msg else ''
                tag_line = f'[CVI_RUNTIME_ERROR] severity={sev_tag} msg={msg}\n'
                banner = (
                    f'\n{tag_line}'
                    f'================================================================================\n'
                    f'{header}\n'
                    f'{msg_line}\n'
                    f' Offending line is highlighted in the VS Code editor.\n'
                    f' Check Call Stack and Variables in VS Code to inspect the state.\n'
                    f'================================================================================\n\n'
                )
                gdb.write(banner, gdb.STDOUT)
                return True

            if self.kind == 'report_up':
                tag_line = '[CVI_RUNTIME_ERROR] severity=CHECK msg=\n'
                banner = (
                    f'\n{tag_line}'
                    f'================================================================================\n'
                    f' [LABWINDOWS/CVI RUN-TIME CHECK ERROR]\n'
                    f' Execution paused because a LabWindows/CVI Run-Time Check failed!\n'
                    f' Check Call Stack and Variables in VS Code to inspect the offending line.\n'
                    f'================================================================================\n\n'
                )
                gdb.write(banner, gdb.STDOUT)
                return True

            if self.kind == 'lib':
                banner = (
                    '\n[CVI_RUNTIME_ERROR] severity=LIB msg=A LabWindows/CVI library function reported a run-time error.\n'
                    '================================================================================\n'
                    ' [LABWINDOWS/CVI LIBRARY ERROR]\n'
                    ' Execution paused: A LabWindows/CVI library function reported a run-time error.\n'
                    ' Check Call Stack in VS Code to identify the library call.\n'
                    '================================================================================\n\n'
                )
                gdb.write(banner, gdb.STDOUT)
                return True

            if self.kind == 'breakpoint':
                banner = (
                    '\n================================================================================\n'
                    ' [LABWINDOWS/CVI BREAKPOINT]\n'
                    ' Execution paused: Breakpoint() triggered from LabWindows/CVI code.\n'
                    '================================================================================\n\n'
                )
                gdb.write(banner, gdb.STDOUT)
                return True

            if self.kind == 'assert':
                banner = (
                    '\n[CVI_RUNTIME_ERROR] severity=ASSERT msg=CVIAssert() failed.\n'
                    '================================================================================\n'
                    ' [LABWINDOWS/CVI ASSERTION FAILURE]\n'
                    ' Execution paused: A LabWindows/CVI assertion (CVIAssert) failed.\n'
                    ' Check the offending condition and Call Stack in VS Code.\n'
                    '================================================================================\n\n'
                )
                gdb.write(banner, gdb.STDOUT)
                return True
        except Exception:
            pass
        return True

_cvi_hooked_report_up_addrs = set()
_cvi_runtime_fallback_installed = False
_cvi_runtime_simple_installed = False
_cvi_new_objfile_connected = False

def _disassemble_last_direct_call_before_ret(arch, start_addr, max_bytes):
    insns = arch.disassemble(start_addr, start_addr + max_bytes)
    last_call = None
    end_addr = start_addr
    for ins in insns:
        end_addr = ins['addr']
        asm = ins['asm'].strip()
        if asm.startswith('ret'):
            return last_call, end_addr
        m = re.match(r'^call[ql]?\s+(0x[0-9a-fA-F]+)\b', asm)
        if m:
            last_call = int(m.group(1), 16)
    return None, end_addr

def _install_dynamic_traps_for_loaded_runtimes():
    global _cvi_runtime_fallback_installed
    try:
        out = gdb.execute('info functions ^ReportUPError$', to_string=True) or ''
    except Exception:
        return False

    addrs = []
    for m in re.finditer(r'(0x[0-9a-fA-F]+)\s+(?:[A-Za-z0-9_]+!)?ReportUPError\b', out):
        addrs.append(int(m.group(1), 16))

    if not addrs:
        return False

    try:
        arch = gdb.selected_inferior().architecture()
    except Exception:
        return False

    any_installed = False
    for report_up_addr in addrs:
        if report_up_addr in _cvi_hooked_report_up_addrs:
            any_installed = True
            continue
        _cvi_hooked_report_up_addrs.add(report_up_addr)
        try:
            central_addr, _ = _disassemble_last_direct_call_before_ret(arch, report_up_addr, 340)
            if central_addr:
                report_rte_addr, central_end = _disassemble_last_direct_call_before_ret(arch, central_addr, 1600)
                _CviRuntimeErrorBp(f'*{hex(central_addr)}', 'central')
                if report_rte_addr and report_rte_addr != central_addr:
                    _CviRuntimeErrorBp(f'*{hex(report_rte_addr)}', 'report_rte', central_range=(central_addr, central_end))
                any_installed = True
                continue
        except Exception:
            pass

        if not _cvi_runtime_fallback_installed:
            _cvi_runtime_fallback_installed = True
            for sym, kind in [('ReportUPError', 'report_up'), ('_UPLibReportError', 'lib')]:
                try:
                    _CviRuntimeErrorBp(sym, kind)
                except Exception:
                    pass
            any_installed = True
    return any_installed

def _on_cvi_new_objfile(event):
    try:
        obj = getattr(event, 'new_objfile', None)
        fname = (getattr(obj, 'filename', '') or '').lower()
        if any(name in fname for name in ('cvirte', 'instrsup', 'cvi_lvrt')):
            _install_set_enable_resource_tracking_hook()
            if _cvi_runtime_traps_requested:
                _install_dynamic_traps_for_loaded_runtimes()
    except Exception:
        pass

_cvi_runtime_traps_requested = False

try:
    gdb.events.new_objfile.connect(_on_cvi_new_objfile)
    _cvi_new_objfile_connected = True
except Exception:
    pass

class _CviInstallRuntimeTrapsCmd(gdb.Command):
    """Install architecture-agnostic runtime and library error traps on CVI runtime DLLs."""
    def __init__(self):
        super().__init__('cvi_install_runtime_traps', gdb.COMMAND_USER)

    def invoke(self, arg, from_tty):
        global _cvi_runtime_simple_installed, _cvi_new_objfile_connected, _cvi_runtime_traps_requested
        _cvi_runtime_traps_requested = True
        _install_set_enable_resource_tracking_hook()
        _install_dynamic_traps_for_loaded_runtimes()
        if not _cvi_new_objfile_connected:
            try:
                gdb.events.new_objfile.connect(_on_cvi_new_objfile)
                _cvi_new_objfile_connected = True
            except Exception:
                pass
        if not _cvi_runtime_simple_installed:
            _cvi_runtime_simple_installed = True
            for sym, kind in [('_UPLibBreakpoint', 'breakpoint'), ('CVIAssert', 'assert')]:
                try:
                    _CviRuntimeErrorBp(sym, kind)
                except Exception:
                    pass

try:
    _CviDumpResourcesCmd()
    _CviInstallExitTrapCmd()
    _CviInstallRuntimeTrapsCmd()
except Exception:
    pass
