# 参与 gcdwork 的开发

## 提交问题

先搜索已有 Issue。标题说明受影响的功能或文档，正文写明系统、Node.js 和 Git 版本、提交号、复现命令、实际与预期结果，并说明怎样判断已修复。贴日志前删去令牌、用户名、私人路径和任务内容。

## 准备分支

在 Issue 中确认范围。外部贡献者 Fork 后克隆自己的副本，从最新 main 新建分支。仓库内协作也请使用独立分支。按改动类型命名，例如 docs/test-count、fix/empty-input 或 test/worktree。每次只解决一个问题。

## 修改与提交

沿用相邻 TypeScript 文件的命名和排版。修改共用接口时检查前后端类型。更新使用说明时同步检查四种语言的 README。不要提交 data、.env、数据库、依赖目录、编译输出或聊天记录。

先检查 git status 和 git diff，再按文件名暂存，用 git diff --cached 复查。提交信息以 docs、fix、feat 或 test 标明类型，例如 `docs: remove stale test counts from READMEs`。

## 验证

在 Windows 上使用 Node.js 24 或更高版本及 Git 2.38 或更高版本。在仓库根目录执行以下命令。

```powershell
npm.cmd ci
npm.cmd test
git diff --check
```

代码变更另跑 `npm.cmd run build`。文档变更按修改后的说明实际执行相关命令，检查相对链接。记录总数、通过数和失败原因，遇到失败请保留可复现的步骤。

## 提交和审查 Pull Request

推送分支，向原仓库 main 创建 PR。关联 Issue，写明原因、变更文件、验证结果和影响范围。检查 Files changed，确认没有无关文件。维护者在独立目录拉取分支复验，说明发现的问题及验收标准。讨论请针对具体文件和行为。按反馈在原分支追加提交，确认合并后再检查 Issue 状态。
