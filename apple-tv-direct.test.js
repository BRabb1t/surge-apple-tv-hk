const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const script = fs.readFileSync(require.resolve("./apple-tv-direct.js"), "utf8");
const domain = "vod-ap1-aoc.tv.apple.com";
const akamai = "23.195.119.78";
const apple = "17.253.85.145";

function createSurge() {
  const state = new Map();
  const killed = [];
  let now = Date.UTC(2026, 11, 9);
  const surge = {
    answerAkamai: akamai,
    answerApple: apple,
    router: "192.168.31.1",
    requests: [],
    killed,
    tick(rows) {
      now += 30000;
      this.requests = rows;
      return this.run();
    },
    run(lookup) {
      return new Promise((done, reject) => {
        vm.runInNewContext(script, {
          $domain: lookup,
          $network: { v4: { primaryRouter: this.router } },
          $done: done,
          console: { log() {} },
          Date: { now: () => now },
          $persistentStore: {
            read: key => state.get(key) ?? null,
            write: (data, key) => { state.set(key, data); return true; },
          },
          $httpClient: {
            get: (options, callback) => {
              if (options.policy !== "DIRECT") return reject(new Error("DNS query used a proxy"));
              const name = new URL(options.url).searchParams.get("name");
              const ip = name.endsWith("edgesuite.net") ? this.answerAkamai : this.answerApple;
              callback(null, { status: 200 }, JSON.stringify({ Status: 0, Answer: [
                { type: 1, data: ip, TTL: 60 },
              ] }));
            },
          },
          $httpAPI: (method, path, body, callback) => {
            if (method === "GET" && path === "/v1/requests/active") callback({ requests: this.requests });
            else if (method === "POST" && path === "/v1/requests/kill") {
              killed.push(body.id);
              callback({});
            } else reject(new Error(`Unexpected API call: ${method} ${path}`));
          },
        });
      });
    },
  };
  return surge;
}

function stream(overrides = {}) {
  return {
    id: 42,
    startDate: 1,
    remoteHost: `${domain}:443`,
    remoteAddress: akamai,
    policyName: "DIRECT",
    processPath: "/System/Applications/TV.app/Contents/MacOS/TV",
    inBytes: 6000000,
    inCurrentSpeed: 250000,
    ...overrides,
  };
}

test("AP1 uses its verified CDN mapping, and other hosts use their own DNS", async () => {
  const surge = createSurge();
  assert.equal((await surge.run(domain)).address, akamai);
  assert.equal((await surge.run("vod-fa-aoc.tv.apple.com")).address, apple);
  surge.answerAkamai = "198.18.0.1";
  surge.answerApple = "192.168.31.1";
  assert.equal((await surge.run(domain)).server, "119.29.29.29");
});

test("a fast address is preferred only on the network where it was measured", async () => {
  const surge = createSurge();
  await surge.tick([stream({ remoteAddress: apple, inCurrentSpeed: 5000000 })]);
  assert.equal((await surge.run(domain)).address, apple);
  surge.router = "192.168.0.1";
  assert.equal((await surge.run(domain)).address, akamai);
});

test("sustained slow playback changes DNS before retrying one direct TV connection", async () => {
  const surge = createSurge();
  await surge.tick([stream()]);
  await surge.tick([stream({ inBytes: 13500000 })]);
  await surge.tick([stream({ inBytes: 21000000 })]);
  assert.equal((await surge.run(domain)).address, apple);
  assert.deepEqual(surge.killed, []);
  await surge.tick([stream({ inBytes: 28500000 })]);
  await surge.tick([stream({ inBytes: 36000000 })]);
  assert.deepEqual(surge.killed, [42]);
});

test("idle or non-direct requests never trigger an automatic retry", async () => {
  const surge = createSurge();
  for (let sample = 0; sample < 5; sample++) {
    await surge.tick([stream({ inCurrentSpeed: 0 }), stream({ id: 43, policyName: "Paid VPS",
      inBytes: 6000000 + sample * 7000000 })]);
  }
  assert.deepEqual(surge.killed, []);
});

test("without a distinct candidate, a slow connection is left in place", async () => {
  const surge = createSurge();
  surge.answerApple = akamai;
  for (let sample = 0; sample < 5; sample++) {
    await surge.tick([stream({ inBytes: 6000000 + sample * 7500000 })]);
  }
  assert.equal((await surge.run(domain)).address, akamai);
  assert.deepEqual(surge.killed, []);
});
