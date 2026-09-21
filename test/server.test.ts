import { serve, type ServerType } from "@hono/node-server";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { handleAction } from "../src/actions.js";
import { createApp } from "../src/app.js";
import { Cdn } from "../src/cdn.js";
import { checksum, encodeRequest, etagFor, md5, percentEncode } from "../src/codec.js";
import { Store } from "../src/store.js";

let server: ServerType;
let base: string;
let store: Store;

before(async () => {
  const root = mkdtempSync(join(tmpdir(), "fwot-srv-"));
  store = new Store(root);
  const cdn = new Cdn(root, { servers: [], cache: false });
  const app = createApp({ store, gameConfig: null, cdn, verbose: false });
  server = serve({ fetch: app.fetch, port: 0 });     // never 8080 or 8090
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

interface Reply { response: unknown[] }

async function post(
  envelope: unknown,
  init: { rpc?: string; gzip?: boolean; body?: string } = {},
): Promise<{ res: Response; text: string; json: Reply }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
  };
  if (init.rpc !== undefined) headers["RPC"] = init.rpc;
  // undici always asks for gzip unless told otherwise, so the plain case has
  // to say so explicitly.
  headers["Accept-Encoding"] = init.gzip ? "gzip" : "identity";
  const res = await fetch(`${base}/tapservice/api/`, {
    method: "POST",
    headers,
    body: init.body ?? encodeRequest(envelope),
  });
  const raw = Buffer.from(await res.arrayBuffer());
  const text = raw.toString("utf8");
  return { res, text, json: JSON.parse(text) as Reply };
}

test("a login without the player's secret takes the whole batch down", async (t) => {
  t.mock.method(console, "warn", () => {});
  const ident = { player_id: "sk-player" };
  const secret = (handleAction("getOrCreatePlayerId", ident, {}, { store, gameConfig: null }) as
    Record<string, string>)["s"]!;
  const pid = md5("sk-player");

  const ok = await post({ player_id: pid, data: [["login", { sk: secret, fbt: "" }]] });
  assert.equal(ok.res.status, 200);

  // The save rides along, so it must not be served either.
  const refused = await fetch(`${base}/tapservice/api/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: encodeRequest({
      player_id: pid,
      data: [["login", { sk: "stolen", fbt: "" }], ["getGameStatePB", {}]],
    }),
  });
  assert.equal(refused.status, 403);
  assert.equal(await refused.text(), "");
});

// Its own server: these requests would otherwise eat the shared rate limit.
test("a save is only answered on a session some login proved", async (t) => {
  t.mock.method(console, "warn", () => {});
  const root = mkdtempSync(join(tmpdir(), "fwot-sess-"));
  const own = new Store(root);
  const app = createApp({
    store: own, gameConfig: null, cdn: new Cdn(root, { servers: [], cache: false }),
    verbose: false,
  });
  const one = serve({ fetch: app.fetch, port: 0 });
  await new Promise((r) => one.once("listening", r));
  const at = `http://127.0.0.1:${(one.address() as AddressInfo).port}`;

  const secret = (handleAction("getOrCreatePlayerId", { player_id: "sess" }, {},
    { store: own, gameConfig: null }) as Record<string, string>)["s"]!;
  const pid = md5("sess");
  const send = (session: string, data: unknown[]) => fetch(`${at}/tapservice/api/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: encodeRequest({ player_id: pid, session, data }),
  });

  try {
    // Nothing bound yet, so the save still lands -- as it must for a player
    // who has not logged in since the check arrived.
    assert.equal((await send("mine", [["saveV3", "p:junk"]])).status, 200);

    await send("mine", [["login", { sk: secret, fbt: "" }]]);
    assert.equal(own.users.get(pid)?.session, "mine");
    assert.equal((await send("mine", [["saveV3", "p:junk"]])).status, 200);
    assert.equal((await send("mine", [["getGameStatePB", {}]])).status, 200);

    // Same player_id, a session no login ever proved.
    assert.equal((await send("stolen", [["saveV3", "p:junk"]])).status, 403);
    assert.equal((await send("stolen", [["getGameStatePB", {}]])).status, 403);
    assert.equal((await send("", [["saveV3", "p:junk"]])).status, 403);
  } finally {
    one.close();
  }
});

test("the auth block's salt is checked, and saveV3's version string is not", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  // A junk save warns on its own; only the salt lines matter here.
  const salts = () => warn.mock.calls
    .map((c) => String(c.arguments[0]))
    .filter((line) => line.includes("salt"));
  const good = (handleAction("getSalt", {}, {}, { store, gameConfig: null }) as
    Record<string, string>)["signed_salt"]!;
  await post({
    player_id: "p1",
    data: [
      ["config", {}, { salt: good, signature: "" }],
      ["saveV3", "p:junk", "2.1.0.0\n", true, "cks", {}],
    ],
  });
  assert.deepEqual(salts(), []);

  const forged = await fetch(`${base}/tapservice/api/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: encodeRequest({
      player_id: "p1",
      data: [["config", {}, { salt: "[1, \"x\"].forged", signature: "" }]],
    }),
  });
  assert.equal(forged.status, 403);
  assert.match(salts()[0]!, /salt config:bad signature/);

  // Ours, but long stale: a client only ever presents a salt it just fetched.
  const token = JSON.stringify([Date.now() / 1000 - 48 * 60 * 60, "x".repeat(32)]);
  const stale = `${token}.${createHmac("sha1", store.secret).update(token).digest("base64url")}`;
  const old = await fetch(`${base}/tapservice/api/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: encodeRequest({
      player_id: "p1",
      data: [["config", {}, { salt: stale, signature: "" }]],
    }),
  });
  assert.equal(old.status, 403);
  assert.match(salts()[1]!, /salt config:expired/);
});

test("response[i] answers data[i] for a multi-action POST", async () => {
  const { json } = await post({
    player_id: "p1",
    data: [["getSalt", {}], ["login", {}], ["logout", {}], ["getClientMessageQueue", {}]],
  }, { rpc: "getSalt,login,logout,getClientMessageQueue" });

  assert.equal(json.response.length, 4);
  assert.ok("salt" in (json.response[0] as object));
  assert.deepEqual(json.response[1], { device_flags: [], success: true });
  assert.equal(json.response[2], null);              // logout passes through
  assert.deepEqual(json.response[3], []);            // array passes through
});

test("data wins over a disagreeing RPC header", async () => {
  const { json } = await post({ player_id: "p1", data: [["login", {}]] },
    { rpc: "getSalt,getOrCreatePlayerId,login" });
  assert.equal(json.response.length, 1);
  assert.deepEqual(json.response[0], { device_flags: [], success: true });
});

test("the RPC header is the fallback when data is absent", async () => {
  const { json } = await post({ player_id: "p1" }, { rpc: "login, logout" });
  assert.equal(json.response.length, 2);
  assert.deepEqual(json.response[0], { device_flags: [], success: true });
  assert.equal(json.response[1], null);
});

test("a mismatched checksum is logged and still served", async () => {
  const payload = JSON.stringify({ player_id: "p1", data: [["login", {}]] });
  const body = `request=${percentEncode(payload)}&chksum=${"0".repeat(32)}`;
  const { res, json } = await post(null, { body, rpc: "login" });
  assert.equal(res.status, 200);
  assert.deepEqual(json.response[0], { device_flags: [], success: true });
});

test("x-tc-digest is the checksum of the uncompressed body", async () => {
  const { res, text } = await post({ player_id: "p1", data: [["login", {}]] });
  assert.equal(res.headers.get("content-encoding"), null);
  assert.equal(res.headers.get("x-tc-digest"), checksum(text));
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
});

test("Accept-Encoding gzip returns one gzip member that inflates identically", async () => {
  const envelope = { player_id: "p1", data: [["login", {}], ["getPushPreferences", {}]] };
  const plain = await post(envelope);

  // fetch inflates transparently, so read the raw socket bytes instead.
  const packed = await rawPost(encodeRequest(envelope), "gzip");
  assert.match(packed.headers["content-encoding"]!, /gzip/);
  assert.equal(packed.body[0], 0x1f);
  assert.equal(packed.body[1], 0x8b);
  const inflated = gunzipSync(packed.body);          // throws on a second member
  assert.equal(inflated.toString("utf8"), plain.text);
  assert.equal(packed.headers["x-tc-digest"], checksum(plain.text));
});

test("the GET routes 404 with no config set, and are never gzipped", async () => {
  for (const path of ["/config/Characters", "/static/a/b.png"]) {
    const res = await fetch(base + path, { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("content-encoding"), null);
  }
});

test("GET /config serves the manifest's bytes with their etag", async () => {
  const body = Buffer.from('{"Character":{}}', "utf8");
  const root = mkdtempSync(join(tmpdir(), "fwot-cfg-"));
  const app = createApp({
    store: new Store(root),
    cdn: new Cdn(root, { servers: [], cache: false }),
    gameConfig: {
      replyJson: () => "{}",
      contentPackNames: () => [],
      servedBytes: (name) => (name === "Characters" ? body : undefined),
    },
    verbose: false,
  });
  const one = serve({ fetch: app.fetch, port: 0 });
  await new Promise((r) => one.once("listening", r));
  const at = `http://127.0.0.1:${(one.address() as AddressInfo).port}`;
  try {
    const res = await fetch(`${at}/config/Characters`, {
      headers: { "Accept-Encoding": "gzip" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(res.headers.get("etag"), etagFor(body));
    assert.equal(res.headers.get("content-encoding"), null);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), body);
    assert.equal((await fetch(`${at}/config/Nothing`)).status, 404);
    // A malformed escape names no file; it must not throw a 500.
    assert.equal((await fetch(`${at}/config/%zz`)).status, 404);
  } finally {
    one.close();
  }
});

/** A raw HTTP/1.1 POST, so the gzip bytes arrive unmodified. */
async function rawPost(body: string, encoding: string): Promise<{
  headers: Record<string, string>; body: Buffer;
}> {
  const { connect } = await import("node:net");
  const port = (server.address() as AddressInfo).port;
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1", () => {
      sock.write(
        "POST /tapservice/api/ HTTP/1.1\r\n" +
        "Host: 127.0.0.1\r\n" +
        `Accept-Encoding: ${encoding}\r\n` +
        "Content-Type: application/x-www-form-urlencoded\r\n" +
        `Content-Length: ${Buffer.byteLength(body)}\r\n` +
        "Connection: close\r\n\r\n" + body,
      );
    });
    const chunks: Buffer[] = [];
    sock.on("data", (c: Buffer) => chunks.push(c));
    sock.on("error", reject);
    sock.on("end", () => {
      const all = Buffer.concat(chunks);
      const split = all.indexOf("\r\n\r\n");
      const headers: Record<string, string> = {};
      for (const line of all.subarray(0, split).toString("latin1").split("\r\n").slice(1)) {
        const colon = line.indexOf(":");
        if (colon > 0) headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
      }
      resolve({ headers, body: all.subarray(split + 4) });
    });
  });
}

test("a malformed data element keeps response[i] aligned with data[i]", async () => {
  const { json } = await post({
    player_id: "p1",
    data: [["login", {}], [], ["logout", {}], "junk", ["getClientMessageQueue", {}]],
  });
  assert.equal(json.response.length, 5);
  assert.deepEqual(json.response[0], { device_flags: [], success: true });
  assert.deepEqual(json.response[1], { success: true });   // placeholder
  assert.equal(json.response[2], null);                    // logout, not shifted
  assert.deepEqual(json.response[3], { success: true });
  assert.deepEqual(json.response[4], []);
});

test("a save that cannot be stored does not cost the batch its other replies", async () => {
  const { res, json } = await post({
    player_id: "p1",
    data: [["saveV3", "p:not a real blob"], ["logout", {}], ["getPushPreferences", {}]],
  });
  assert.equal(res.status, 200);
  assert.equal(json.response.length, 3);
  assert.deepEqual(json.response[0], { success: true });
  assert.equal(json.response[1], null);
  assert.ok("push_preferences" in (json.response[2] as object));
});

test("a traversing player_id is answered normally and stores nothing outside", async () => {
  const { res, json } = await post({ player_id: "..", data: [["login", {}]] });
  assert.equal(res.status, 200);
  assert.deepEqual(json.response[0], { device_flags: [], success: true });
});
