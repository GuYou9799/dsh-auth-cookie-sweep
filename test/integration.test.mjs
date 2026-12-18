import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";

import { attachCookiePurge, authCookieName, deletionCookie, normalizeConfig } from "../lib/purge.js";

/** Encode a claim-only cookie value the way the Host does: v1.<base64url(JSON)>.<sig>. */
function cookieValue(issuedAt) {
  const body = Buffer.from(JSON.stringify({ version: 1, issuedAt, expiresAt: issuedAt + 2592000000 })).toString("base64url");
  return `v1.${body}.${"c".repeat(43)}`;
}

/** A Host that behaves like DSH: mints one authority-bound cookie per launch. */
async function startHost() {
  const settings = normalizeConfig({});
  let mintCounter = 0;
  const server = createServer((request, response) => {
    const authority = request.headers.host;
    mintCounter += 1;
    const value = cookieValue(1_800_000_000_000 + mintCounter * 1000);
    const minted = `${authCookieName(authority)}=${value}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict`;
    attachCookiePurge(request, response, { ...settings, secure: false });
    response.writeHead(303, {
      "cache-control": "no-store",
      location: "./",
      "set-cookie": minted,
    });
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, port: server.address().port };
}

function cookieHeader(jar) {
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

/** One launch: the browser sends its whole jar for 127.0.0.1, whatever the port. */
function launch(port, authority, jar) {
  const cookie = cookieHeader(jar);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: "/?token=launch-token",
        headers: { host: authority, cookie },
      },
      (response) => {
        response.resume();
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            location: response.headers.location,
            setCookies: response.headers["set-cookie"] ?? [],
            cookieHeaderBytes: Buffer.byteLength(cookie),
          }),
        );
      },
    );
    request.on("error", reject);
    request.end();
  });
}

/** Apply the Set-Cookie lines the browser would apply, then store the minted cookie. */
function settle(jar, authority, result) {
  for (const raw of result.setCookies) {
    const name = raw.slice(0, raw.indexOf("="));
    if (raw.includes("Max-Age=0")) jar.delete(name);
  }
  const mintedName = `${authCookieName(authority)}`;
  const mintedRaw = result.setCookies.find((raw) => raw.startsWith(`${mintedName}=`));
  if (mintedRaw !== undefined) jar.set(mintedName, mintedRaw.slice(mintedName.length + 1, mintedRaw.indexOf(";")));
}

test("the launch jar stays bounded over hundreds of launches and keeps the newest 16 other authorities", async (t) => {
  const { server, port } = await startHost();
  t.after(() => server.close());

  const jar = new Map();
  let largestHeader = 0;
  let purges = 0;
  let firstPurgeAt = 0;

  for (let launchIndex = 0; launchIndex < 300; launchIndex += 1) {
    // Each launch binds a fresh ephemeral port, hence a fresh authority.
    const authority = `127.0.0.1:${41000 + launchIndex}`;
    const result = await launch(port, authority, jar);
    assert.equal(result.status, 303);
    assert.equal(result.location, "./");

    const deletions = result.setCookies.filter((raw) => raw.includes("Max-Age=0"));
    if (deletions.length > 0) {
      purges += 1;
      if (firstPurgeAt === 0) firstPurgeAt = launchIndex + 1;
    }
    const minted = `${authCookieName(authority)}`;
    for (const raw of result.setCookies) {
      if (!raw.includes("Max-Age=0")) assert.ok(raw.startsWith(`${minted}=`), "the minted cookie is never dropped");
    }

    settle(jar, authority, result);
    largestHeader = Math.max(largestHeader, result.cookieHeaderBytes);

    // Without the sweeper this would be 300 cookies (~22 KiB header). With it,
    // the jar holds the newest 16 other authorities, the current launch and at
    // most minStaleCookies - 1 = 2 stragglers: 19 cookies at the very most.
    assert.ok(jar.size <= 19, `jar stayed small at launch ${launchIndex + 1}: ${jar.size}`);
  }

  assert.ok(purges > 0, "the sweeper actually fired");
  assert.ok(firstPurgeAt > 16, `the newest 16 other authorities were kept: first purge at launch ${firstPurgeAt}`);
  assert.ok(largestHeader < 4096, `cookie header stayed small: ${largestHeader} bytes`);
  assert.ok(jar.size <= 19);
});

test("a jar with more than 16 foreign authorities is trimmed to the newest 16 plus the current one", async (t) => {
  const { server, port } = await startHost();
  t.after(() => server.close());

  const jar = new Map();
  for (let index = 0; index < 20; index += 1) {
    jar.set(
      `${authCookieName(`127.0.0.1:${41000 + index}`)}`,
      cookieValue(1_700_000_000_000 + index * 1000),
    );
  }
  assert.equal(jar.size, 20);

  const authority = "127.0.0.1:54326";
  const result = await launch(port, authority, jar);
  const deletions = result.setCookies.filter((raw) => raw.includes("Max-Age=0"));
  assert.equal(deletions.length, 4, "only the superseded cookies beyond the retained 16 are expired");
  const deletedNames = deletions.map((raw) => raw.slice(0, raw.indexOf("=")));
  const oldestFour = [3, 2, 1, 0].map((index) => `${authCookieName(`127.0.0.1:${41000 + index}`)}`);
  assert.deepEqual(deletedNames, oldestFour, "the 4 oldest authorities go; the newest 16 stay");
  assert.ok(deletedNames.every((name) => jar.has(name)), "every deleted name was part of the poisoned jar");

  settle(jar, authority, result);
  assert.equal(jar.size, 17, "the newest 16 foreign cookies plus the current launch's cookie survive");
  assert.ok(result.setCookies.some((raw) => raw.startsWith(`${authCookieName(authority)}=`)));
});

test("deletions carry the same attributes as the Host cookie", () => {
  assert.equal(
    deletionCookie("dsh-auth-abc", false),
    "dsh-auth-abc=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict",
  );
});
