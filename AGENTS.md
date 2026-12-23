# Commit guidelines · 提交规范

## English

- Write commit subjects and bodies in English by default.
- Use `type: summary` or `type(scope): summary`. Start the summary with an imperative verb. Choose a type such as `feat`, `fix`, `docs`, `test`, `refactor`, or `chore`.
- Keep [the English README](README.md) and [the Chinese README](README.zh-CN.md) in sync.

## 简体中文

- 提交标题和正文默认使用英文。
- 格式为 `type: summary` 或 `type(scope): summary`。摘要用动词原形开头，类型可选 `feat`、`fix`、`docs`、`test`、`refactor` 或 `chore` 等。
- 同步维护[英文 README](README.md) 和[中文 README](README.zh-CN.md)。

## Example · 示例

```text
docs: update the Veon logo usage guide
```

## Optional Git template · 可选的 Git 提交模板

Run once per clone to show these reminders in the commit editor. 每次克隆后在仓库内执行一次，即可在提交编辑器中看到提示。

```sh
git config --local commit.template .gitmessage
```
