# Oh My Pi 简体中文覆盖层

本目录维护本地化资源和构建期转换逻辑。官方业务源码不提交汉化差异；main 通过 GitHub merge-upstream API 非强制同步官方 main。Release 从官方稳定 tag 的精确 commit 构建。

- AST 限定显示位置：TSX 文本/显示属性、CLI 和内置斜杠命令 description、帮助标题。设置在显示投影处翻译，不修改配置键、分组 ID 或枚举值。
- 英文回退；检查命令参数、URL 与命名占位符；不修改系统提示词、用户输入、模型返回、工具协议、JSON/RPC 字段、按键 ID。新增界面或动态模板可能仍为英文，不宣称全量汉化。
- 无新增运行时依赖；使用上游已有 Babel parser。UI 常量在构建期替换，设置只在显示投影时 Map 查找。
- 汉化二进制保留上游版本号，GitHub Release 使用 zh-vX.Y.Z-r1。编译版官方自更新禁用，避免被英文覆盖；升级从本仓库 Release 手动下载。
- 使用官方同版本 npm native leaf（保留上游版本验证）和上游构建脚本；仅构建并发布 Windows x64 独立二进制，在 Windows x64 GitHub 托管 Runner 运行烟测。历史多平台发行保留。
- 发布需通过转换测试、构建、Windows x64 烟测；附 SHA256 校验及上游版本、commit。无 npm 发布或官方发布凭据。
- 汉化二进制的 `omp --license` 在上游许可和第三方声明之后显示完整词典 MIT 声明。

词典基于 yebuwudong/omp-zh 的 dict.json 与 dict-extra.json（MIT，见 LICENSE-dictionary）；overrides.json 用于独立修订。不要添加机器标识的无条件替换。上游改动关键锚点时构建失败，需检查后修订。工作流每小时第 17 分钟及手动检查上游正式 Release。定时任务在同一上游版本的发布覆盖层与最新公开合格修订一致且没有匹配草稿时跳过构建。独立源码同步工作流每日北京时间 20:23 触发，仅在 UTC epoch 偶数日实际合并（约每 48 小时一次），亦支持手动同步和同步工作流配置变更时立即同步。发现尚未发布中文版的新稳定版本时，发行工作流额外执行源码同步。GitHub 定时触发可能延迟；上游 Release 不直接触发 Fork。若需同一上游版本重发，将 workflow 的 ZH_REVISION 增加。

参考 feigo313/oh-my-pi-zh 的资源隔离、yequ172672/oh-my-pi-cn 的显示层边界和 yebuwudong/omp-zh 的 AST 安全原则；未引入其它项目运行时代码。

词典固定版本：https://github.com/yebuwudong/omp-zh/tree/ffdaf6080ade61813b7d581d584d321ea77fa49d

发布时附带原生模块第三方版权声明。发布过程先建草稿、上传全部资产，再公开；同一提交可重试草稿，已公开版本不覆盖。

导出 HTML 的 viewer 内容哈希因构建期转换而变化，因此将校验过的 viewer 内联到汉化二进制生成的 HTML 中，避免指向不存在的官方 CDN 文件；官方共享 Markdown/高亮依赖保持不变。

## 审计加固记录

- URL 指纹忽略句末标点，同时校验 CLI flags、printf 格式符及命名占位符；AST 解析错误附带源文件路径，编辑器会去重完全相同的范围并拒绝冲突范围。
- JSX 显示属性使用 JavaScript 字符串表达式，双引号、反斜杠、换行及标记字符均由 JSON 编码保护。
- Release 修订号在显式 push/dispatch 时自动寻找可用版本。定时任务发现发布覆盖层有差异时也会分配新修订号，可补发建草稿前失败的构建。Bun 版本解析优先读取上游 CI，必要时回退 packageManager；原生包下载带重试和 SRI 校验。
- 仅上传本次 Windows x64 原生模块第三方声明，作为 Release 资产。
- 上游继承的 CI 在 push main 时请求上游专用自托管 Runner，Fork 中可能长期排队；PR 路径仍使用 GitHub 托管 Runner。Stale 工作流则使用 GitHub 托管 Runner 且已成功执行，不应与 CI 队列问题混为一谈。为保持上游文件零修改，本覆盖层不改写这两个工作流。
- embed-viewer.ts 只修改构建临时目录中的 HTML index 并生成内嵌 viewer 文本，不覆盖上游 viewer-html.ts。编译器将 process.env.PI_COMPILED 定义为 true，汉化二进制的官方自更新保护已生效。

- 新增全词典回归测试：合并后的 6,000+ 条映射逐项校验 URL、CLI flags、printf 指令及命名占位符，防止后续词典更新引入不兼容翻译。
- 正式发布工作流仅由 main 分支触发；验证分支不再触发正式构建。定时任务可恢复同一 main 提交上中断的 Release 草稿。

- 上游 main 定期同步使用 `upstream-sync.yml`；新稳定 Release 由 `zh-release.yml` 的 `sync-upstream` 作业额外同步。两者使用相同并发组和 GitHub 原生非强制合并 API；发生冲突时明确失败，不强推、不自动解决冲突。构建和发布仍使用本次运行固定的覆盖层提交与上游稳定 Tag，不受同步作业阻塞。仅修改发行工作流或本 README 不会触发同版本重发，需重发时使用手动触发。

- Release 决策使用独立 Python 单元测试。定时任务优先续用匹配当前提交的草稿，其余定时检查按 push 路径规则比较最新公开合格修订的 tag 提交。比较失败时停止本次发布。npm 原生包要求官方 registry 签名与经验证的 provenance、上游 ci.yml 身份、精确源码提交及实际归档摘要一致，安全地只提取普通文件；缺少证明时停止发布。

- 本地化构建在上游已有 `--smoke-test` 路径中额外断言内嵌 HTML viewer、设置显示投影和底层值保持；Windows CI 同时验证 `update --check` 拦截。只修改临时源码，不增加运行时依赖或公开 CLI 命令。
- 词典层删除被高优先级覆盖的重复键，保留原有效译文；dict.json、dict-extra.json 与 overrides.json 的键互不重复，由单测校验，同一英文键只在一层维护；构建将有效词典只序列化一次，压缩嵌入、烟测词典和字节统计共用同一份字节；计划审批按钮的“批准/细化”在 TSX 显示位置转换；帮助描述的固定译句改由单测校验，Windows 烟测只检查中文标题，上游改动该描述时回退英文、不阻断发布；命令尖括号占位符必须保留原拼写。编译版不再显示官方更新提醒。验证 npm 包时仅构造依赖元数据树，不执行或解包未验证代码；实际 tarball 独立绑定已验签的 provenance。


审计收尾：构建时压缩完整有效词典，无需执行 Linux Native 或静态猜测动态字符串；运行时仅在设置定义缓存未命中时临时解压，选取实际设置展示值，投影完成后不保留完整词典或中间 Map；正式构建和涉及发布代码的 PR 共享只读构建/Windows 烟测工作流，使用外部完整词典逐项校验 Windows 实际设置展示，另运行真实 `--export` 并解码检查 JSONL 会话载荷。测试专用修改不触发正式 Release。PR 验证只构建和测试，不发布。

第二轮复审收尾：单测文件修改也进入完整只读 PR 验收；纯发布编排与来源验证脚本的修改不自动发布同版本新修订，字典许可证变动则触发发布。PR 构建产物保留 7 天，新提交取消过时的专项检查。发布时拒绝指向其他提交的遗留同名 tag。
