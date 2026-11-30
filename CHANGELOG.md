# Changelog

## [0.2.0](https://github.com/TheAkshitS/pi-open-codereview/compare/v0.1.0...v0.2.0) (2026-11-30)


### Features

* add SARIF/Markdown exporters, doctor/auth/sessions commands, and hardened execution ([1f81064](https://github.com/TheAkshitS/pi-open-codereview/commit/1f8106407620ca14e18671fd731b22dbb283b52f))
* Open Code Review pi extension with review/scan/delegate/fix/loop/config/rules/viewer/PR workflows ([917f107](https://github.com/TheAkshitS/pi-open-codereview/commit/917f107444c56d8dd3dcb7267e1e71127ceea2ef))
* progress streaming, viewer lifecycle and hardened subprocess handling ([869a224](https://github.com/TheAkshitS/pi-open-codereview/commit/869a224734c6362f6a3ec20b132ec2f9ee7f9855))
* SARIF/Markdown reports, setup/auth/sessions commands, E2E suite, and hardening ([6428ffc](https://github.com/TheAkshitS/pi-open-codereview/commit/6428ffc5714e629874db091f9944047f26c2de47))

## [0.1.0]

Initial release.

- Tools: `ocr_review`, `ocr_delegate`, `ocr_scan`, `ocr_fix`, `ocr_loop`,
  `ocr_viewer`, `ocr_config`, `ocr_rules`, `ocr_pr`.
- Commands: `/ocr` router plus `/ocr-review`, `/ocr-review-delegate`,
  `/ocr-scan`, `/ocr-fix`, `/ocr-loop`, `/ocr-config`, `/ocr-rules`,
  `/ocr-viewer`, `/ocr-pr`.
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
- Interactive findings navigator (`--interactive`).
- Bundled `open-codereview` skill.
