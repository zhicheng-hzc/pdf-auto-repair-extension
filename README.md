# PDF 乱码修复器

**一键修复 WPS 文字导出的 PDF 在 Edge / Chrome 内置阅读器中数学符号变方框的问题。**

![Manifest V3](https://img.shields.io/badge/Manifest-V3-blue)
![Platform](https://img.shields.io/badge/Platform-Edge%20%7C%20Chromium-4EA1F3)
![Dependencies](https://img.shields.io/badge/Dependencies-none-brightgreen)
![License](https://img.shields.io/badge/License-MIT-green)

---

## 背景

用 WPS 文字（`WPS 文字` 菜单 → 导出 PDF）生成含公式的 PDF 后，用 Edge / Chrome 自带 PDF 阅读器打开，
公式里的数学斜体字母（如 $\boldsymbol{a}, \boldsymbol{b}, \boldsymbol{c}$、 $\mathbb{R}^{n}$ 中的 $n$、 $\sigma_i$ 等）会显示为 **方框/缺字**，
而 $\times$、 $=$、 $0$、 $\Sigma$、 $\mathbb{R}$ 等普通字符显示正常。同一文件在 VSCode（pdf.js）、poppler、WPS 等阅读器里却完全正常。

### 根因

WPS 的 PDF 导出存在两处不合规的叠加缺陷：

1. **字体嵌错**：数学字体（如 `DCWGQU+CambriaMath`）的 `FontFile2` 流里塞的不是单一字体，
   而是整个 Windows 的 `cambria.ttc`（TrueType Collection，含 Cambria 与 Cambria Math 两个 face，
   约 1.79 MB，`DCWGQU+` 子集前缀是假的）。PDF 规范要求 `FontFile2` 必须是单个字体程序；
   Edge/Chromium 的 PDFium 加载不了这种 TTC，于是把数学字体当缺失处理、回退到系统字体。
2. **ToUnicode 映射损坏**：数学斜体字母（码位 U+1D4xx–U+1D7xx，UTF-16 需用代理对）被 WPS 拆成了
   两个孤立的代理项条目（如 `<0723> <D835>`、`<073D> <DC5F>`），还有的映射到 `<0000>`。
   回退到系统字体后，渲染器只能依赖这份坏的 ToUnicode 找字符 → 找不到 → 方框。
   而 $\times$、 $=$、 $0$、 $\Sigma$、 $\mathbb{R}$ 的 ToUnicode 是好的，所以它们还能显示。

pdf.js / poppler 能直接读取 TTC 形式的嵌入字体，不看 ToUnicode，所以显示正常。

## 修复原理

扩展对 PDF 做两件事，然后用**PDF 增量更新**写回——不改动原有内容流、图片、批注与排版：

1. 把 `FontFile2` 里的 TTC 拆出**单一字体**（按 `/BaseFont` 名称匹配 face，如
   `CambriaMath` → `Cambria Math`），重算校验和后重嵌为普通 TTF；
2. 用该字体的 `cmap` 反向映射重建合法的 `ToUnicode`（正确生成代理对），
   让复制/搜索公式文字也恢复正常。

修复是幂等的：对已修复的文件再次检测会提示「未发现问题」。

## 功能

- **单文件诊断 + 一键修复**：点扩展图标自动分析当前 PDF，给出问题明细（TTC 集合内字体、损坏映射数量）；
  修复后可直接覆盖原文件并自动刷新 PDF 标签页
- **多种写回方式**：授权过的文件夹 / 已记住的文件句柄 → 点击即自动覆盖，无弹框；
  否则弹出系统保存框（文件名预填为原文件名、记住上次目录），选中原文件即可覆盖
- **授权文件夹**：一次授权，该文件夹及所有子文件夹内的 PDF 之后全自动覆盖
- **批量扫描修复**：递归扫描一个文件夹内所有 PDF，能修的直接自动覆盖，
  逐条标记「已自动修复 / 无需修复 / 只读无法修改 / 失败」并给出汇总
- **文件名规则**：下载/另存默认与源文件同名；可勾选「文件名加“_修复版”后缀」
- **手动选择文件 / 网页 PDF**：任意本地 PDF 可手动选择；网页 PDF 无法覆盖远程文件，改为下载修复版
- **纯本地处理**：所有解析与修复都在浏览器内完成，不发起任何网络请求，也不上传文件

## 安装

### 方式一：Microsoft Edge 加载项商店（计划中）

> 后续计划上架 **Microsoft Edge 加载项商店**（Edge Add-ons），上架后可直接在商店搜索安装、自动更新。
> 目前尚未上架，请先使用下方「方式二」手动加载。

### 方式二：手动加载（当前可用）

1. 打开 Edge 地址栏输入 `edge://extensions`，打开左下角「开发人员模式」；
2. 点击「加载解压缩的扩展」，选择本目录（`pdf-auto-repair-extension` 文件夹）
   （Chrome 对应 `chrome://extensions` → 开发者模式 → 加载已解压的扩展程序）；
3. 在扩展详情里确认「允许访问文件网址」已开启（加载解压缩的扩展默认开启）。

## 使用

### 修复当前 PDF

1. 在 Edge 里打开乱码的 PDF（内置阅读器），点击工具栏上的扩展图标；
2. 扩展会新开「PDF 乱码修复器」面板并自动诊断；
3. 点击「修复原文件并刷新 PDF 标签页」：
   - 首次对某位置的文件会弹出保存/覆盖确认框（文件名已预填原文件名，保存框会记住目录），
     选中原文件确认覆盖即可；
   - 想彻底不再弹框：先点「授权文件夹」，选择存放 PDF 的具体文件夹（见下方注意），
     之后该文件夹及子文件夹内的 PDF 点一下即自动覆盖 + 自动刷新；
   - 覆盖完成后自动刷新原来的 PDF 标签页，乱码消失。

> **注意（浏览器限制）**：Chromium 的 File System Access 黑名单禁止授权磁盘根目录（如 `C:\`）、
> 用户主目录本身、「文档 / 桌面 / 下载」这三个目录本身以及 Windows / Program Files / AppData 等系统目录
> （会提示“无法打开此文件夹，包含系统文件”）。请选择它们**内部**的子文件夹，
> 例如 `C:\Users\你的用户名\Documents\xwechat_files` 或 `...\msg\file\2026-12`。

### 批量扫描文件夹

1. 在面板的「批量修复：扫描文件夹内所有 PDF」区域点击「选择文件夹并扫描修复」；
2. 选择目标文件夹（含所有子文件夹都会被递归扫描）；
3. 每份 PDF 的结果实时列出：
   - 🟢 **已自动修复**：检测到问题并已直接覆盖修复；
   - 🔵 **无需修复**：未发现问题；
   - 🟡 **只读无法修改**：文件带只读属性，或文件夹无写入权限（文件保持原样）；
   - 🔴 **失败**：不是有效 PDF / 超过 200MB / 处理出错；
4. 完成后给出汇总；所选文件夹同时加入授权目录，之后单文件修复也不再弹框。
   正在 Edge 中打开的 PDF 修复后请刷新对应标签页。

### 其他入口

- **下载到“下载”文件夹** / **另存为…**：文件名默认与源文件相同，勾选复选框则加 `_修复版` 后缀；
  另存为时选中原文件即可覆盖；
- **选择文件**：手动挑一个本地 PDF（与当前标签页无关）。

## 常见问题（FAQ）

**Q: 为什么同一份 PDF 在 VSCode / WPS / 打印预览里正常，只有 Edge 方框？**
Edge/Chromium 的内置阅读器基于 PDFium：屏幕渲染走内嵌字体，加载失败后退回系统字体并依赖 ToUnicode；
而 pdf.js、poppler 能读 TTC、打印管线则重新排版，因此它们正常。详见「背景」。

**Q: 修复后 WPS / 其他阅读器还能正常打开吗？**
能。修复后的字体结构与 WPS 自己在同一文档里写出的其他 CID 字体（如 `FangSong_GB2312`、`Calibri`）
完全同构，都是标准的「单字体 TTF + Identity-H」，且其余内容字节未动。
已用 PDFium（Edge）与 poppler 两套独立引擎验证渲染一致。

**Q: 修复会改动文件里的什么？**
只通过增量更新替换两条流：`FontFile2`（单字体 TTF）与 `ToUnicode`（补全损坏的映射，原有合法条目保留），
原有字节全部保留。若几个字体共用一份 TTC 却要用其中不同的字体，会另写一条字体流并改写对应的 `FontDescriptor`。建议对重要文件先备份；**带数字签名的 PDF 修复后签名会失效**，请勿对已签名文件使用。

**Q: 为什么不能授权整个磁盘 / 用户目录 / 下载文件夹？**
Chromium 强制的安全黑名单（`chrome_file_system_access_permission_context.cc`），扩展无法绕过，请选其内部子文件夹。

**Q: 为什么“下载到下载文件夹”不用 `chrome.downloads` API？**
Edge 对 `blob:` URL 调 `chrome.downloads.download` 会忽略 `filename` 参数、把文件存成 UUID 名；
改用 `<a download>` 触发下载才能保留中文文件名，因此扩展也不需要 `downloads` 权限。

**Q: 支持修复其他类型的 PDF 字体问题吗？**
仅处理 `CIDFontType2` + `FontFile2` 为 TTC 集合（`ttcf`）这一 WPS 典型病灶；
字体未嵌入、字形缺失、CFF/Type3 等其他问题不在范围内。

## 权限与隐私

| 权限 | 用途 |
| --- | --- |
| `tabs` | 获取当前标签页的 PDF 地址、修复后刷新原标签页 |
| `<all_urls>`（主机权限） | 读取当前标签页的 PDF 字节（本地文件需开启「允许访问文件网址」） |

所有处理均在本地浏览器内完成，无任何外部请求、无遥测、无上传。

## 目录结构

```
pdf-auto-repair-extension/
├── manifest.json      # Manifest V3 清单
├── background.js      # 点击工具栏图标 → 打开修复面板
├── repair.html        # 修复面板页面
├── repair.js          # 面板交互：诊断展示、写回/授权/批量扫描/下载
├── repair-core.js     # 修复引擎：PDF 扫描、TTC→TTF、ToUnicode 重建、增量更新
├── README.md
└── icons/             # 16 / 32 / 48 / 128 图标
```

`repair-core.js` 无第三方依赖，仅使用浏览器原生 `DecompressionStream` / `CompressionStream`，
公开接口：

```js
const { problems, fixable } = await PdfRepair.analyze(bytes); // 诊断
const { fixed, bytes: newBytes, actions } = await PdfRepair.repair(bytes); // 修复
```

## 已知限制

- 不支持授权磁盘根、用户主目录、「文档 / 桌面 / 下载」本身及系统目录（浏览器黑名单）；
- 网页上的 PDF 不能覆盖远程原文件，只能下载修复版；
- 仅针对 `FontFile2` 为 TTC 集合的问题；不处理其他字体异常；
- 批量扫描跳过非 PDF 与超过 200MB 的文件，只读/无写权限的文件会标记而不会修改；
- 带数字签名的 PDF 修复后签名失效。

## 贡献与反馈

欢迎提交 Issue / PR：遇到无法修复的样本 PDF，请附上文件（或最小复现页）与
`edge://version` 信息。核心修复逻辑集中在 `repair-core.js`，改动请保持零依赖与幂等性。

## 致谢

- PDF 规范（ISO 32000-1）与 OpenType / sfnt 规范（TrueType Collection、`cmap` 格式 4/12、CMap 格式）
- Chromium File System Access 黑名单规则文档与源码
- 验证所依赖的开源工具：poppler、pdf.js
- DeepSeek-V4.1-Flash-1214 —— 协助定位根因、实现修复引擎与扩展功能

---

## 许可证

本项目基于 [MIT License](./LICENSE) 开源。
