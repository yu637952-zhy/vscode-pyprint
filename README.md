# PyPrint

> 治 VS Code 终端被 Python `print()` 刷屏：**终端只留摘要，全文不丢**。

## 痛点

```python
for words in all_words:
    corpus_idx.extend(temp)
    print('corpus_idx:', corpus_idx)     # 每一次都打印整个累积列表
```

跑 25 秒就能写出 **658 MB / 5819 行**——终端一直在滚，关键信息瞬间被冲走；就算用 VS Code 的输出面板也束手无策，因为 VS Code 的终端 API 不提供任何"限流/截断"能力。

## 它做什么

装一个 `sitecustomize.py` 到解释器的 `site-packages`，Python 启动时自动加载，**业务代码一行都不用改**：

| 行为 | 终端 | 日志文件 |
|---|---|---|
| 单行超过 1000 字符 | 截断显示 `...[truncated N chars]` | 保留原文 |
| 连续重复的输出 | 折叠（保留 3 条 + 定期汇总） | 保留每一行 |
| 每秒超过 50 行 | 折叠（每 200 行打一条汇总） | 保留每一行 |
| 进程退出 | 打印 `[pyprint] folded 5814 of 5819 lines; full output -> <path>` | 追加 `[pyprint-summary]` 供扩展定位 |

实测同一脚本：**658 MB → 45 行控制台输出 + 67 MB 完整日志**。

日志每行带序号 `[004000]`，可以直接和"folded 5814 / 5819"对上；`%TEMP%\pyprint\_latest.txt` 记录最近一次路径。

## 扩展提供的命令

| 命令 | 作用 |
|---|---|
| `PyPrint: Open Latest Log` | 打开最近一次日志；小文件直接打开并跳到**第一行被折叠的位置**，大文件打开截取窗口 |
| `PyPrint: Pick Log from History` | QuickPick 列出脚本名 / 折叠比例 / 大小 / 时间 |
| `PyPrint: Search Log` | 流式搜索整个日志（不整体加载），选中结果直接定位 |
| `PyPrint: Jump to Line in Latest Log` | 按行号打开窗口，用来翻看被折叠的大段内容 |
| `PyPrint: Open Log in System App` | 用系统默认程序打开（记事本 / Notepad++ 等） |
| `PyPrint: Open Log Folder` | 打开日志目录 |
| `PyPrint: Install Hook into Active Interpreter` | 把 hook 写入当前 Python 解释器的 `site-packages` |
| `PyPrint: Uninstall Hook from Active Interpreter` | 卸载（只删自己写的文件） |

状态栏常驻显示最近一次运行的 `folded/total`，点一下就能看全文。

### 日志太大打不开怎么办

VS Code 拒绝把 50 MB 以上的文件同步给扩展（报 *"Files above 50MB cannot be synchronized with extensions"*），所以超过 `pyprint.largeFileThresholdMB`（默认 40 MB）的日志不再整份打开，而是：

1. 打开一个**只读虚拟文档**，显示被折叠位置前后 `pyprint.excerptLines` 行（默认 400 行，每行默认截到 300 字符，保留 `[000123]` 序号）；
2. 弹窗提供三个入口：`Search Full Log`、`Open in System App`、`Open Log Folder`；
3. 想继续往后翻用 `Jump to Line`，想找具体内容用 `Search Log`（64 MB 日志实测：截取 10 ms，搜索 1 ms）。

## 安装

### 从 `.vsix`

```powershell
code --install-extension vscode-pyprint-0.2.0.vsix
```

### 从源码

```powershell
npm install
npm run compile
npm test          # 无需 Extension Host 的冒烟测试
npx @vscode/vsce package
code --install-extension vscode-pyprint-0.2.0.vsix
```

## 配置

| 设置 | 默认 | 说明 |
|---|---|---|
| `pyprint.logDir` | 空（用 `%TEMP%\pyprint`） | 日志目录，需与 `PYPRINT_LOG_DIR` 保持一致 |
| `pyprint.statusBar.enabled` | `true` | 是否显示状态栏摘要 |
| `pyprint.largeFileThresholdMB` | `40` | 超过这个大小改用截取窗口（VS Code 上限是 50 MB） |
| `pyprint.excerptLines` | `400` | 截取窗口显示多少行 |
| `pyprint.excerptLineWidth` | `300` | 窗口内每行最多多少字符（0 = 不截断） |

## 环境变量（由 hook 读取）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PYPRINT_OFF=1` | — | 完全恢复原生 `print` |
| `PYPRINT_LOG=0` | 开 | 只折叠，不落盘 |
| `PYPRINT_MAX_CHARS` | `1000` | 终端单行字符上限 |
| `PYPRINT_REPEAT_LIMIT` | `3` | 连续重复保留条数 |
| `PYPRINT_MAX_LINES_PER_SEC` | `50` | 每秒最多显示多少行，超出的折叠 |
| `PYPRINT_LOG_DIR` | `%TEMP%\pyprint` | 日志目录 |
| `PYPRINT_LOG_MAX_MB` | `64` | 单次日志上限 |

## 注意

- hook 会作用于该解释器下的**所有**进程，包括 Jupyter 内核；第三方库的超长输出也会被截断（日志里仍是原文）。
- `sitecustomize.py` 是 Python 的标准扩展点，若该目录已有同名文件且**不是** PyPrint 写的，扩展会拒绝覆盖。
- 只对被"安装过 hook"的解释器生效；重建虚拟环境后需要重新安装。

## 更新仓库（受限网络）

如果 `github.com:443` 被重置、只有 `api.github.com` 可用，`git push` 会失败。此时用：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\push-via-api.ps1
```

它会走 REST API 上传 blob / 建 commit / 更新 ref；网络恢复后照常 `git fetch && git reset --hard origin/main` 即可回到标准流程。

## License

MIT
