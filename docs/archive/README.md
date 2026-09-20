# 归档文档

点对点审查、修复记录、已完成的移植/重写报告，以及 v0.1 需求原稿。
**不是当前规范。** 现用文档从 [README.md](../../README.md) 和 [docs/](../) 进入。

| 文件 | 日期 | 内容 |
|---|---|---|
| `codex_terminal_static_code_review_2026-08-17.md` | 08-17 | 最早的全面静态审查（Windows / TypeScript） |
| `GROK_CLEANUP_AUDIT_2026-08-17.md` | 08-17 | Grok 清理审计 |
| `TermBridge_PRD_v0.1.docx` / `TermBridge_Technical_Design_v0.1.docx` | 08 | 需求与技术设计原稿；现行历史基线是 [PRD.md](../PRD.md)、[TECHNICAL_DESIGN.md](../TECHNICAL_DESIGN.md) |
| `PROJECT_REVIEW_2026-09-05.md` / `FIX_REPORT_2026-09-05.md` | 09-05 | R01–R17 审查与修复 |
| `PERFORMANCE_REVIEW_2026-09-05.md` / `PERFORMANCE_FIXES_2026-09-05.md` / `PERFORMANCE_REVIEW_2026-09-06.md` | 09-05/06 | 性能审查三连 |
| `STABILITY_REVIEW_2026-09-08.md` / `STABILITY_FIXES_2026-09-08.md` | 09-08 | 稳定性审查与修复 |
| `REVIEW_FIXES_2026-09-12.md` | 09-12 | F01–F27 修复记录 |
| `LOOP_FINDINGS.md` | 09-11 起 | 19 方向实机审计；探针脚本在本机 `review-artifacts/`（gitignore） |
| `MACOS_PORT.md` | 移植当时 | macOS 移植完成记录（TypeScript 时代） |
| `ARCHITECTURE_REVIEW.md` | 09-14 | 契约/结构整改计划（多数已落地） |
| `RUST_REWRITE_REPORT.md` | 09-14 | Phase 1 交付与性能表；切换说明已被后续默认 Rust 取代 |
| `bench/` | 09-16 | S2 基线与终测 JSON（TypeScript vs Rust）；汇总表在 [TS_VS_RUST.md](../TS_VS_RUST.md) |
| [CLEANUP_2026-09-18.md](CLEANUP_2026-09-18.md) | 09-18 | S2 后死代码、构建残留、取消清理和恢复行为修复 |

已完成的阶段计划与迁移明细仍在 `docs/RUST_PHASE2_PLAN.md`、`docs/S2_PLAN.md`、`tests/MIGRATION.md`。
