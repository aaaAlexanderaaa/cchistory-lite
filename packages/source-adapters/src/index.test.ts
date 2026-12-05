/**
 * Main test entry point for source-adapters.
 * Tests are split into multiple files under core/ and platforms/
 */

import "./core/registry.test.js";
import "./core/discovery.test.js";
import "./core/projections.test.js";
import "./core/ask-user.test.js";
import "./core/tokens.test.js";
import "./core/utils.test.js";
import "./core/path-utils.test.js";
import "./core/jsonl-records.test.js";
import "./core/session-grouping.test.js";
import "./core/directory-preview.test.js";
import "./core/file-read-plan.test.js";
import "./core/read-budget.test.js";
import "./core/decoded-record.test.js";
import "./core/time-window-pruning.test.js";
import "./platforms/cursor.test.js";
import "./platforms/deepseek-harness.test.js";
import "./platforms/opencode-sqlite.test.js";
import "./platforms/hermes.test.js";
import "./platforms/pi-family.test.js";
import "./platforms/cline-family.test.js";
import "./platforms/antigravity.test.js";
import "./platforms/antigravity-sqlite.test.js";
import "./platforms/openclaw.test.js";
import "./platforms/opencode.test.js";
import "./platforms/claude.test.js";
import "./platforms/codex.test.js";
import "./platforms/gemini.test.js";
import "./platforms/amp.test.js";
import "./platforms/lobechat.test.js";
import "./platforms/factory-droid.test.js";
import "./platforms/codebuddy.test.js";
import "./platforms/accio.test.js";
import "./platforms/zcode.test.js";
import "./platforms/kimi.test.js";
import "./platforms/cursor-agent.test.js";
import "./platforms/grok.test.js";
import "./platforms/grok-bot.test.js";
import "./inventory/agent-config-reader.test.js";
import "./inventory/startup/startup.test.js";
import "./inventory/startup/token-estimate.test.js";
