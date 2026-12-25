"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { pathToFileURL } = require("url");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { ListRootsRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const { createServer } = require("../src/server");
const { makeFixture, connectStdio, call } = require("./helpers");

async function connectWithRoots(getRoots, serverOptions = {}) {
    const server = createServer(serverOptions);
    const client = new Client({ name: "roots-test", version: "0.0.0" }, { capabilities: { roots: { listChanged: true } } });
    client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: getRoots() }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return { client, close: async () => { await client.close(); await server.close(); } };
}

test("without folder arguments the server uses the client's MCP roots", async () => {
    const fx = makeFixture();
    let roots = [{ uri: pathToFileURL(fx.project).href, name: "project" }];
    const c = await connectWithRoots(() => roots);
    try {
        assert.equal((await call(c.client, "analyze_file", { path: "server.js" })).isError, undefined);
        assert.match((await call(c.client, "analyze_file", { path: "../outside/private.js" })).text, /Access denied/);

        roots = [{ uri: pathToFileURL(fx.outside).href }];
        const r = await call(c.client, "analyze_file", { path: "private.js" });
        assert.equal(r.isError, undefined, "roots are re-read on every call");
        assert.match((await call(c.client, "analyze_file", { path: "../project/server.js" })).text, /Access denied/);
    } finally {
        await c.close();
        fx.cleanup();
    }
});

test("folder arguments take precedence over client roots", async () => {
    const fx = makeFixture();
    const c = await connectWithRoots(() => [{ uri: pathToFileURL(fx.outside).href }], { roots: [fx.project] });
    try {
        assert.equal((await call(c.client, "analyze_file", { path: "server.js" })).isError, undefined);
        assert.match((await call(c.client, "analyze_file", { path: `${fx.outside}/private.js` })).text, /Access denied/);
    } finally {
        await c.close();
        fx.cleanup();
    }
});

test("non-file roots are ignored", async () => {
    const c = await connectWithRoots(() => [{ uri: "https://example.com/repo" }]);
    try {
        assert.match((await call(c.client, "analyze_file", { path: "x.js" })).text, /No allowed folders/);
    } finally {
        await c.close();
    }
});

test("with no folders and no client roots only analyze_code works", async () => {
    const client = await connectStdio([]);
    try {
        const file = await call(client, "analyze_file", { path: "package.json" });
        assert.equal(file.isError, true);
        assert.match(file.text, /No allowed folders/);
        assert.match((await call(client, "analyze_directory", {})).text, /No allowed folders/);
        assert.equal((await call(client, "analyze_code", { code: "module.exports = 1" })).isError, undefined);
    } finally {
        await client.close();
    }
});

test("a folder named like ..cache inside the allowed folder is inside; .. is not", () => {
    const fs = require("fs");
    const path = require("path");
    const os = require("os");
    const { resolveInside, AccessError } = require("../src/paths");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "sentinel-ir-dotdot-"));
    try {
        const root = path.join(base, "proj");
        fs.mkdirSync(path.join(root, "..cache"), { recursive: true });
        fs.writeFileSync(path.join(root, "..cache", "x.js"), "1\n");
        fs.writeFileSync(path.join(base, "out.js"), "1\n");
        const real = fs.realpathSync(root);
        assert.equal(resolveInside("..cache/x.js", [real]).display, "..cache/x.js");
        assert.throws(() => resolveInside("../out.js", [real]), AccessError);
        assert.throws(() => resolveInside("..", [real]), AccessError);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("unavailable explicit folders never widen access to client roots", async () => {
    const fx = makeFixture();
    const c = await connectWithRoots(() => [{ uri: pathToFileURL(fx.outside).href }], {
        roots: [require("path").join(fx.project, "removed-project")]
    });
    try {
        assert.match((await call(c.client, "analyze_file", {path:"private.js"})).text,/No allowed folders/);
        assert.match((await call(c.client, "analyze_directory", {})).text,/No allowed folders/);
        assert.equal((await call(c.client, "analyze_code", {code:"const ok=1;"})).isError,undefined);
    } finally { await c.close(); fx.cleanup(); }
});

test("remote root paths are rejected before any filesystem call", () => {
    const fs = require("fs");
    const { rootsFromUris, canonicalRoots, localFolderPath } = require("../src/paths");
    const calls = [];
    const originals = {realpathSync:fs.realpathSync,statSync:fs.statSync};
    fs.realpathSync = (p) => { calls.push(p); throw new Error("touched filesystem"); };
    fs.statSync = (p) => { calls.push(p); throw new Error("touched filesystem"); };
    try {
        assert.deepEqual(rootsFromUris([{uri:"file://offline.invalid/share"},{uri:"file:/noncanonical"}]),[]);
        assert.deepEqual(canonicalRoots(["//offline.invalid/share","\\\\offline.invalid\\share"]),[]);
    } finally { Object.assign(fs,originals); }
    assert.deepEqual(calls,[]);
    assert.throws(()=>localFolderPath("\\\\?\\UNC\\offline.invalid\\share","win32"),/network path/);
    assert.equal(localFolderPath("\\\\?\\C:\\project","win32"),"C:\\project");
});

test("a real stdio client that stalls roots receives a bounded refusal and can recover", {timeout:25000}, async () => {
    const fx = makeFixture();
    const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
    const { BIN } = require("./helpers");
    const client = new Client({name:"stalled-roots",version:"1"}, {capabilities:{roots:{listChanged:true}}});
    let stalled = true;
    client.setRequestHandler(ListRootsRequestSchema, async () => {
        if (stalled) await new Promise(() => {});
        return {roots:[{uri:pathToFileURL(fx.project).href}]};
    });
    try {
        await client.connect(new StdioClientTransport({command:process.execPath,args:[BIN],stderr:"pipe"}));
        const result = await client.callTool({name:"analyze_file",arguments:{path:"server.js"}},undefined,{timeout:12000});
        assert.equal(result.isError,true);
        assert.match(result.content[0].text,/MCP roots request did not complete/);
        stalled = false;
        assert.equal((await call(client,"analyze_file",{path:"server.js"})).isError,undefined);
        assert.equal((await call(client,"analyze_directory",{})).isError,undefined);
    } finally {await client.close(); fx.cleanup();}
});

test("setup and audit configuration refuse textual network folders before touching disk", () => {
    const fs = require("fs");
    const { validateProject } = require("../src/setup");
    const { normalizeAuditDir, assertOutsideProjects } = require("../src/auditLog");
    const calls = [];
    const originals = {realpathSync:fs.realpathSync,statSync:fs.statSync};
    fs.realpathSync = (p) => { calls.push(p); throw new Error("touched filesystem"); };
    fs.statSync = (p) => { calls.push(p); throw new Error("touched filesystem"); };
    try {
        const remote = "//offline.invalid/share";
        assert.throws(()=>validateProject(remote,{}),/network path/);
        assert.throws(()=>normalizeAuditDir(remote),/network path/);
        assert.throws(()=>assertOutsideProjects(remote,[]),/network path/);
    } finally { Object.assign(fs,originals); }
    assert.deepEqual(calls,[]);
});
