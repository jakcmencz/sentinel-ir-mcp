"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const test = require("node:test");

test("documented local agent smoke launches actual MCP tools without model or npm", () => {
    const script = path.join(__dirname, "..", "scripts", "offline-agent-smoke.cjs");
    const result = execFileSync(process.execPath, [script], { encoding: "utf8", timeout: 30000 });
    assert.match(result, /PASS: stdio handshake, three tools/);
    assert.match(result, /no local language model was used/);
});
