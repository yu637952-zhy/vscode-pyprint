# Changelog

## 0.2.0

- 大日志不再整份打开：超过 40 MB（可配）改用只读虚拟文档显示折叠位置前后的窗口，
  绕开 VS Code「50 MB 以上文件无法与扩展同步」的限制
- 新增 `PyPrint: Search Log`（流式搜索全文，选中即定位）
- 新增 `PyPrint: Jump to Line in Latest Log`（按行号翻看被折叠的大段内容）
- 新增 `PyPrint: Open Log in System App`
- 截取窗口内每行默认截到 300 字符，可配；`[pyprint-summary]` 尾注不再混进显示内容

## 0.1.0

- 首个版本：`sitecustomize.py` hook（截断 + 折叠 + 全文落盘 + `[pyprint-summary]` 尾注）
- 命令：打开最近日志 / 历史选择 / 打开日志目录 / 安装与卸载 hook
- 状态栏显示最近一次运行的 `folded/total`
- 打开日志时自动定位到第一行被折叠的内容
