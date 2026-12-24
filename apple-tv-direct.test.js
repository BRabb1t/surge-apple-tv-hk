const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

const script = fs.readFileSync(require.resolve("./apple-tv-direct.js"), "utf8");
const ap1 = "vod-ap1-aoc.tv.apple.com";
const apple = "17.253.85.145";
const second = "17.253.85.146";
const taiwan = "17.253.117.135";
const local = "140.248.167.6";
const localAddress = "192.168.31.65";
const now = Date.UTC(2026, 11, 9);
const hk = "17.253.85.1";
const tw = "168.95.1.1";
const defaults = { [hk]: [apple, second], [tw]: [taiwan], "": [local] };

async function lookup({ domain = ap1, recent = [], active = [], replies = defaults, api = true } = {}) {
  const timers = [];
  const queried = [];
  const result = await new Promise((done, reject) => {
    vm.runInNewContext(script, {
      $domain: domain,
      $network: { v4: { primaryAddress: localAddress, primaryInterface: "en0" } },
      $done: done,
      Date: { now: () => now },
      setTimeout(fn, ms) { timers.push(setTimeout(fn, ms)); },
      $httpClient: {
        get(options, callback) {
          const url = new URL(options.url);
          if (options.policy !== "DIRECT" || options["auto-redirect"] !== false ||
              !["https://1.12.12.12", "https://120.53.53.53"].includes(url.origin) ||
              url.searchParams.get("name") !== domain.toLowerCase().replace(/\.$/, "")) {
            return reject(new Error("Unexpected DNS route or alias"));
          }
          const subnet = url.searchParams.get("edns_client_subnet") || "";
          queried.push(url.hostname);
          const records = replies[subnet] || [];
          if (records === "timeout") return;
          if (records === "broken") return callback(null, { status: 200 }, "{");
          if (records === "error") return callback("failed");
          const Answer = records.map(ip => typeof ip === "string" ? { type: 1, data: ip, TTL: 60 } : ip);
          callback(null, { status: 200 }, JSON.stringify({ Status: 0, Answer }));
        },
      },
      $httpAPI(method, path, body, callback) {
        if (method !== "GET" || !["/v1/requests/recent", "/v1/requests/active"].includes(path)) {
          return reject(new Error("Unexpected API call"));
        }
        if (!api) throw new Error("History unavailable");
        callback({ requests: path.endsWith("active") ? active : recent });
      },
    });
  });
  timers.forEach(clearTimeout);
  return { ...JSON.parse(JSON.stringify(result)), queried };
}

function stream(remoteAddress, overrides = {}) {
  return {
    remoteHost: ap1 + ":443", remoteAddress, localAddress, policyName: "DIRECT",
    processPath: "/System/Applications/TV.app/Contents/MacOS/TV",
    startDate: now / 1000 - 30, inBytes: 6000000, inMaxSpeed: 5000000, ...overrides,
  };
}

test("AP1 and other VOD names only use their own DNS and interleave routes", async () => {
  for (const domain of [ap1, "VOD-FA-AOC.tv.apple.com."]) {
    const result = await lookup({ domain });
    assert.deepEqual(result.addresses, [apple, taiwan, local, second]);
    assert.equal(result.ttl, 20);
    assert.equal(result.queried.length, 5);
    assert.equal(new Set(result.queried).size, 2);
  }
  assert.deepEqual((await lookup({ domain: "tv.apple.com" })).queried, []);
});

test("compare connection latency among high-throughput nodes and include active playback", async () => {
  const sample = (ip, ms) => stream(ip, { notes: ["[Socket] Connected to address " + ip + " in " + ms + "ms"] });
  const result = await lookup({ recent: [sample(local, 150), sample(second, 80)], active: [sample(taiwan, 50)] });
  assert.deepEqual(result.addresses, [taiwan, second, local]);
});

test("give another route a chance when the measured peak is too low", async () => {
  const recent = [stream(apple, { inMaxSpeed: 518269 }), stream(taiwan, { inMaxSpeed: 2500000 })];
  assert.deepEqual((await lookup({ recent })).addresses, [local, second]);
  assert.deepEqual((await lookup({ recent, replies: { "": [apple, taiwan] } })).addresses, [taiwan, apple]);
});

test("a timeout with no assigned socket addresses suppresses only attempted IPs on this interface", async () => {
  const attempt = ip => "[Socket] Connecting with address: " + ip + ", bound to the primary interface (en0) explicitly";
  const failed = stream(undefined, { localAddress: undefined, failed: true, inBytes: 0,
    notes: [attempt(apple), attempt(second), attempt(local).replace("en0", "en1"), "[Connection] Disconnect: Connection timeout"] });
  assert.deepEqual((await lookup({ recent: [failed] })).addresses, [taiwan, local]);
  const expired = { ...failed, startDate: now / 1000 - 100 };
  assert.equal((await lookup({ recent: [expired] })).addresses.length, 4);
});

test("new failure overrides stale success independently of API order, retaining a usable fallback", async () => {
  const failed = stream(apple, { failed: true, completedDate: now / 1000 - 2 });
  for (const recent of [[stream(apple), failed], [failed, stream(apple)]]) {
    assert.deepEqual((await lookup({ recent })).addresses, [taiwan, local, second]);
  }
  const result = await lookup({ recent: [failed], replies: { "": [apple] } });
  assert.deepEqual(result.addresses, [apple]);
  assert.equal(result.ttl, 3);
});

test("ignore unrelated, stale, proxied or off-network samples and do not resurrect expired addresses", async () => {
  const recent = [
    stream(taiwan, { policyName: "Proxy" }), stream(taiwan, { startDate: now / 1000 - 301 }),
    stream(taiwan, { remoteHost: "play-edge.itunes.apple.com:443" }), stream(taiwan, { localAddress: "192.168.0.18" }),
    stream(taiwan, { processPath: "/usr/bin/curl" }), stream("17.253.61.162"),
  ];
  assert.deepEqual((await lookup({ recent })).addresses, [apple, taiwan, local, second]);
});

test("de-duplicate records, honor the lowest TTL and reject private and fake IPs", async () => {
  const replies = { [hk]: [apple, "198.18.0.1", "192.168.31.1", "0177.0.0.1"], "": [{ type: 5, TTL: 4 }, apple, local] };
  const result = await lookup({ replies });
  assert.deepEqual(result.addresses, [apple, local]);
  assert.equal(result.ttl, 4);
});

test("return usable answers without waiting for a stuck DNS query or requiring playback history", async () => {
  const result = await lookup({ replies: { [tw]: "timeout", "": [local] }, api: false });
  assert.deepEqual(result.addresses, [local]);
});

test("delegate to normal DNS if all upstream replies are empty, invalid or failed", async () => {
  const result = await lookup({ replies: { [hk]: "broken", [tw]: "error", "": ["127.0.0.1"] } });
  assert.deepEqual(Object.keys(result), ["queried"]);
});
