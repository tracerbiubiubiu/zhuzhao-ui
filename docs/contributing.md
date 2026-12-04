# 贡献指南 — 从设计依据到可复核交付

进入本仓工作先读根 [AGENTS.md](../AGENTS.md)；它保留门禁、账号、提交和评审协议。本篇面向贡献者给出执行顺序，启动细节见[开发与联调](guides/development.md)。

## 先确认改动范围

UI 页面和请求封装由本仓维护；共享 HTTP/IAM/迁移规则以主仓 [standards.md](../../zhuzhao/docs/standards.md) 为准。新增页面先对[UI 约束](design/frontend-ui.md)与主仓[场景矩阵](../../zhuzhao/docs/phase4/03-scenarios-and-tests.md)，不要从历史报告推导当前接口。

Phase5已完成五仓main承接。按所有者本会话确认，五仓全部改动使用短分支经PR合入main，完整适用检查通过后允许单维护者自行合入；取代Phase4小批直推和旧phase5当前分支口径。新建Codex工作分支使用`codex/`前缀。远端保护/required checks是否生效另核G02/G03，不能因文档更新自行push、合并、发版或切共享环境。

## 提交规范与机械检查

采用主仓公约 §12-9 的消息规则：Conventional Commit（scope 可省且仅一个），主题说明 ≤50 个 Unicode 字符、不以句号结尾、主题与非空正文之间空一行；中文写清改动、原因和验证。所有新提交含 merge 均检查，历史不改写。

在本仓根目录执行：

```bash
pnpm hooks                # 仅当前 worktree 安装 pre-commit/commit-msg/pre-push
pnpm test:commit-lint      # 隔离临时 Git 夹具中的消息规则反例
# 需要核对待推送窗口时，先刷新远端引用；网络失败不能写成已同步：
git fetch origin
pnpm commit-lint           # 核对当前分支的待推提交
```

钩子依赖 Python 3 + Git，不新增 npm 依赖；安装保留 common hooksPath，避免改变其他工作树。`pre-commit` 显示其他在途文件，`commit-msg` 校验消息及跨主题重题，`pre-push` 再按实际推送 refs 检查；CI 的 `commit-policy` job 用事件 before/after 或 PR base/head，缺对象失败，不拿 checkout HEAD 替代事件窗口。

历史豁免固定接入点以 [scripts/commit-policy-baseline](../scripts/commit-policy-baseline) 为准，当前为 `152258638abaa3bd3daa656255a794c5422a0e58`，不得随 HEAD 滚动隐藏新违规。普通分支首次推到官方 UI 仓时，三个入口还会核对远端已发布的 `refs/heads/main`，打印取样时间和 OID，检查两条基线之外的所有可达提交，包括合入的旁支。

`pnpm commit-lint` 有当前分支的 `origin` 跟踪引用时直接离线检查。未跟踪时，只有能确定单一官方 UI 普通分支目标才查询远端。目标已存在时仍使用固定接入点。pre-push 以 Git 给出的实际目的地和旧 OID 为准，CI 则核对 push 事件、runner 上下文和 origin。已确认首推但无法核实远端 main 时检查失败。本地只读取远端引用，CI 可按完整 OID 补取对象。已有分支更新、强推、删除、标签、新建 main 和 PR 沿用各自的提交范围。

可用以下命令严格检查指定的历史范围。

```bash
python3 scripts/commit-policy.py range --strict --before <完整旧SHA> --after <完整新SHA>
```

消息与首推范围的黑盒用例随 `pnpm test:commit-lint` 一起运行。

## 提交与交付顺序

1. `git status` 核对本批归属；并行工作树索引不代表文件归属。
2. 先用`pnpm quality:plan`核对`base..HEAD`及在途改动分类，再运行`pnpm quality:check`的文档/参考检查和[测试指南](guides/testing.md)要求的针对验证；完整档会明确要求另在独占环境跑`pnpm gate`六件并退出失败，本地分类入口不自动操作共享业务栈。后端契约变化按[codegen流程](guides/development.md#类型生成与契约接线)同步。混合批取最高适用组合，未知从严；不能以路径/扩展名把正式协议、运行输入、产品测试、CI或门禁规则降为普通文档。
3. 只用显式路径提交；禁止 `git add -A`、`git commit -a`、无路径裸 `git commit`。提交后核对 `git show --stat`。
4. 获授权推送前按主仓公约做 fetch、端点与新增差集核对；多人并发由单一会话推送。改史操作须独占，不能卷走其他会话 staged 内容。
5. 推送后核实本次 CI run success。本地门禁与远端 CI 各有证据，badge 只是入口；未推送时不要声称 CI 已通过。

交付固定附**改动摘要 / 影响面 / 验证证据**三节，写明分类计划及完整适用组合，未跑与未覆盖范围明确写出；未通过完整适用门禁不得标记完成。`quality-gate`聚合CI结果，远端保护配置另行授权，不因本批指南生效而自动变更。当前指南和设计进入本仓 `docs/`，正式时点报告进入 [review/reports](review/reports/README.md)，原日志留本地忽略目录。
