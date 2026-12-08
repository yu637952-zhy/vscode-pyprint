"""
PyPrint hook —— 由 VS Code 扩展 "PyPrint" 安装到某个解释器的 site-packages 目录。

Python 启动时会自动导入 sitecustomize（除非用 -S 运行），
所以这个文件对本解释器下运行的每个脚本都生效，不用改任何业务代码。

作用：给 print 加两道保险，防止刷屏，同时把被折叠/截断的内容完整留档
  1) 单行太长 -> 终端里截断（默认 1000 字符），日志里保留原文
  2) 连续重复的输出 -> 终端里折叠，日志里保留每一行
  3) 每秒超过 50 行 -> 终端里折叠，日志里保留每一行
  4) 全部原始输出写入日志文件（默认 %TEMP%\\pyprint\\*.log，上限 64 MB）
  5) 退出时在日志末尾追加 [pyprint-summary]，供扩展定位被折叠的位置

临时关闭：  $env:PYPRINT_OFF = "1"
只关日志：  $env:PYPRINT_LOG = "0"
调整阈值：  $env:PYPRINT_MAX_CHARS = "400"; $env:PYPRINT_REPEAT_LIMIT = "2"
改速率上限：$env:PYPRINT_MAX_LINES_PER_SEC = "20"
改日志目录：$env:PYPRINT_LOG_DIR = "D:\\code\\logs"
彻底移除：  删除本文件即可
"""
import atexit
import builtins
import os
import sys
import tempfile
import time

if os.environ.get("PYPRINT_OFF") != "1":

    _MAX_CHARS = int(os.environ.get("PYPRINT_MAX_CHARS", "1000"))
    _REPEAT_LIMIT = int(os.environ.get("PYPRINT_REPEAT_LIMIT", "3"))
    _RATE_LIMIT = int(os.environ.get("PYPRINT_MAX_LINES_PER_SEC", "50"))
    _LOG_ON = os.environ.get("PYPRINT_LOG") != "0"
    _LOG_MAX_BYTES = int(float(os.environ.get("PYPRINT_LOG_MAX_MB", "64")) * 1024 * 1024)
    _LOG_DIR = os.environ.get("PYPRINT_LOG_DIR") or os.path.join(
        tempfile.gettempdir(), "pyprint")

    _raw_print = builtins.print
    _state = {"sig": None, "hits": 0, "folded": 0, "lines": 0,
              "written": 0, "truncated_log": False, "path": None,
              "win_start": 0.0, "win_count": 0}
    _log = None

    def _open_log():
        global _log
        if not _LOG_ON or _log is not None:
            return _log
        try:
            os.makedirs(_LOG_DIR, exist_ok=True)
            stem = os.path.splitext(os.path.basename(sys.argv[0] or "python"))[0] or "python"
            name = f"{stem}-{os.getpid()}-{time.strftime('%H%M%S')}.log"
            _state["path"] = os.path.join(_LOG_DIR, name)
            _log = open(_state["path"], "w", encoding="utf-8", errors="replace")
            with open(os.path.join(_LOG_DIR, "_latest.txt"), "w",
                      encoding="utf-8") as pointer:
                pointer.write(_state["path"])
        except OSError:
            _state["path"] = None
        return _log

    def _write_log(number, text):
        try:
            log = _open_log()
            if log is None or _state["truncated_log"]:
                return
            entry = f"[{number:06d}] {text}\n"
            size = len(entry.encode("utf-8", "replace"))
            if _state["written"] + size > _LOG_MAX_BYTES:
                _state["truncated_log"] = True
                log.write(f"[pyprint] log limit {_LOG_MAX_BYTES} bytes reached, "
                          f"rest of the output was not saved\n")
                return
            _state["written"] += size
            log.write(entry)
        except (OSError, ValueError):
            global _log
            _log = None          # 日志出问题就静默放弃，绝不能影响用户程序

    def _flatten(value):
        text = value if isinstance(value, str) else str(value)
        if len(text) > _MAX_CHARS:
            text = f"{text[:_MAX_CHARS]}...[truncated {len(text)} chars]"
        return text

    def _guarded_print(*args, **kwargs):
        sep = kwargs.get("sep") or " "
        full = sep.join(a if isinstance(a, str) else str(a) for a in args)
        _state["lines"] += 1
        _write_log(_state["lines"], full)

        now = time.monotonic()
        if now - _state["win_start"] >= 1.0:
            _state["win_start"] = now
            _state["win_count"] = 0
        _state["win_count"] += 1

        line = sep.join(_flatten(a) for a in args)
        sig = line[:60]
        if sig == _state["sig"]:
            _state["hits"] += 1
        else:
            _state["sig"] = sig
            _state["hits"] = 1

        too_fast = _state["win_count"] > _RATE_LIMIT
        too_often = _state["hits"] > _REPEAT_LIMIT
        if too_fast or too_often:
            _state["folded"] += 1
            if _state["folded"] % 200 == 0:
                _raw_print(f"[pyprint] folded {_state['folded']} lines (see log)",
                           **kwargs)
            return
        _raw_print(line, **kwargs)

    @atexit.register
    def _report():
        if _log is not None:
            try:
                _log.write(f"[pyprint-summary] folded={_state['folded']} "
                           f"total={_state['lines']} "
                           f"truncated={int(_state['truncated_log'])}\n")
                _log.close()
            except OSError:
                pass
        parts = []
        if _state["folded"]:
            parts.append(f"folded {_state['folded']} of {_state['lines']} lines")
        if _state["truncated_log"]:
            parts.append("log size cap hit")
        if parts and _state["path"]:
            parts.append(f"full output -> {_state['path']}")
        if parts:
            _raw_print("[pyprint] " + "; ".join(parts), file=sys.stderr)

    builtins.print = _guarded_print
