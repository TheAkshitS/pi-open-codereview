# Changelog

## [0.1.0]

Initial release.

- Tools: `ocr_review`, `ocr_delegate`, `ocr_scan`, `ocr_fix`, `ocr_loop`,
  `ocr_viewer`, `ocr_config`, `ocr_rules`, `ocr_pr`.
- Commands: `/ocr` router plus `/ocr-review`, `/ocr-review-delegate`,
  `/ocr-scan`, `/ocr-fix`, `/ocr-loop`, `/ocr-config`, `/ocr-rules`,
  `/ocr-viewer`, `/ocr-pr`, `/ocr-setup`, `/ocr-auth`, `/ocr-sessions`.
- Safe structured argument construction, JSON capture via `--output`, session
  id extraction for `--resume`, missing-binary and git-version guardrails.
- Live progress from ocr's stderr (`--progress off|phases|detail`) through a
  streaming exec path that still captures the complete result.
- Delegation mode using ocr's deterministic preview/rule/diff pipeline.
- High-confidence auto-fix with ambiguity guards and a verified fix loop.
- In-pi config inspection (redacted), rule resolution and scaffolding.
- Detached `ocr viewer` launch with URL/PID/log reporting; launches are tracked
  per address, a repeat call reuses the running viewer, `action: "stop"`
  (`/ocr-viewer --stop`) ends it, and quitting pi stops the viewers the session
  started.
- GitHub PR / GitLab MR review with explicitly confirmed posting.
- SARIF 2.1.0 (`--sarif`) and standalone Markdown (`--save-md`) exporters, plus
  an interactive findings navigator (`--interactive`).
- Bundled `open-codereview` skill.
