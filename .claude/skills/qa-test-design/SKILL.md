---
name: qa-test-design
description: Design and review test cases for a Makwell feature, git range, PR or written requirement before writing or running tests. Runs requirements analysis, test case proposal and a five-reviewer critique with an 85% coverage gate.
---

<!-- Adapted from Akansh09/agentic-qa-workflow (MIT, (c) 2026 Akansh Singhal). The TMS/Jira phase is removed. -->

# QA test design

Design critique-validated test cases. This complements `/qa-my-app:*`: this skill decides **what** to test; the qa-my-app tasks and Playwright suite **run** it.

## Workflow: spawn agents in order

For each phase, read the agent file in `.claude/agents/` and pass its full contents as the agent prompt, then append the output of earlier phases. Do not paraphrase the instructions. **Stop after each phase**, show the result, and wait for the user before the next one.

1. **Requirements and impact** — `qa-design-requirements.md`, plus the user's input below.
2. **Test case proposal** — `qa-design-test-cases.md`, plus the phase 1 output.
3. **Critique** — `qa-design-critique.md`, plus phases 1–2. If coverage is below 85%, revise the cases and critique again.

## Output

Save the approved cases to `QA-tests/designs/<feature-slug>.md`. Then, if asked, turn them into Playwright tests under `tests/` or QA tasks under `QA-tests/tasks/`, following AGENTS.md (every change gets a test; raise `tests/regression-baseline.json`).

## Input

$ARGUMENTS
