const RESOLVER = "https://1.12.12.12/resolve";
const HONG_KONG = "17.253.85.1";
const JAPAN = "210.130.0.1";
const AKAMAI_ALIAS = "hls-svod-aoc.itunes.apple.com.edgesuite.net";
const VOD_DOMAIN = /^vod-[a-z0-9-]+\.tv\.apple\.com$/;
const DNS_TTL = 20;
const GOOD_SPEED = 2800000;
const LOW_SPEED = 750000;
const MIN_VIDEO_BYTES = 512 * 1024;
const GOOD_ADDRESS_LIFETIME = 5 * 60 * 1000;
const SLOW_ADDRESS_LIFETIME = 5 * 60 * 1000;
const RETRY_INTERVAL = 3 * 60 * 1000;
const STORE_PREFIX = "apple-tv-direct-v1-";

function networkKey() {
  const { wifi, v4, v6 } = $network;
  return JSON.stringify([wifi?.bssid || wifi?.ssid, v4?.primaryInterface, v4?.primaryRouter,
    v4?.primaryAddress, v6?.primaryAddress]);
}

function readState(domain, network) {
  try {
    const state = JSON.parse($persistentStore.read(STORE_PREFIX + domain));
    if (state?.network === network && state.good && state.slow) return state;
  } catch (_) {
    // Old or corrupt state can be rebuilt from subsequent playback samples.
  }
  return { network, good: {}, slow: {} };
}

function saveState(domain, state) {
  return $persistentStore.write(JSON.stringify(state), STORE_PREFIX + domain);
}

function isPublicIPv4(address) {
  if (typeof address !== "string" || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(address)) return false;
  const octets = address.split(".").map(Number);
  const [a, b, c] = octets;
  return octets.every(octet => octet <= 255) && a > 0 && a < 224 &&
    a !== 10 && a !== 127 && !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113);
}

function queryDNS(name, subnet) {
  const url = `${RESOLVER}?name=${encodeURIComponent(name)}&type=A` +
    (subnet ? `&edns_client_subnet=${subnet}` : "");
  return new Promise(resolve => {
    $httpClient.get({ url, policy: "DIRECT", timeout: 2, "auto-redirect": false }, (error, response, body) => {
      if (error || response?.status !== 200) return resolve([]);
      try {
        const reply = JSON.parse(body);
        if (reply.Status !== 0 || !Array.isArray(reply.Answer)) return resolve([]);
        const ttl = Math.max(1, Math.min(DNS_TTL, ...reply.Answer.map(record => Number(record.TTL) || DNS_TTL)));
        resolve(reply.Answer.filter(record => record.type === 1 && isPublicIPv4(record.data))
          .map(record => ({ ip: record.data, ttl })));
      } catch (_) {
        resolve([]);
      }
    });
  });
}

async function discover(domain) {
  const queries = [queryDNS(domain, HONG_KONG), queryDNS(domain), queryDNS(domain, JAPAN)];
  // Apple's DNS returned this alternate CDN for AP1. Other VOD names retain their own CDN mapping.
  if (domain === "vod-ap1-aoc.tv.apple.com") queries.unshift(queryDNS(AKAMAI_ALIAS));
  const answers = (await Promise.all(queries)).flat();
  return answers.filter(({ ip }, index) => answers.findIndex(answer => answer.ip === ip) === index);
}

function rankCandidates(answers, state, now) {
  const good = new Map(Object.values(state.good)
    .filter(entry => isPublicIPv4(entry.ip) && now - entry.at < GOOD_ADDRESS_LIFETIME)
    .map(entry => [entry.ip, entry.speed]));
  const ranked = new Map(answers.map(answer => [answer.ip, answer]));
  for (const ip of good.keys()) {
    if (!ranked.has(ip)) ranked.set(ip, { ip, ttl: DNS_TTL });
  }
  return Array.from(ranked.values()).sort((left, right) => {
    const leftSlow = (state.slow[left.ip] || 0) > now;
    const rightSlow = (state.slow[right.ip] || 0) > now;
    if (leftSlow !== rightSlow) return Number(leftSlow) - Number(rightSlow);
    return (good.get(right.ip) || 0) - (good.get(left.ip) || 0);
  });
}

async function resolveDomain(domain) {
  if (!VOD_DOMAIN.test(domain)) return {};
  const network = networkKey();
  const state = readState(domain, network);
  const now = Date.now();
  const next = state.next;
  if (next && isPublicIPv4(next.ip) && next.expires > now && (state.slow[next.ip] || 0) <= now) {
    return { address: next.ip, ttl: Math.min(DNS_TTL, Math.max(1, Math.floor((next.expires - now) / 1000))) };
  }
  const answers = await discover(domain);
  if (networkKey() !== network) return {};
  const best = rankCandidates(answers, readState(domain, network), Date.now())[0];
  if (!best) return { server: "119.29.29.29" };
  console.log(`${domain} DIRECT ${best.ip}`);
  return { address: best.ip, ttl: best.ttl };
}

function api(method, path, body) {
  return new Promise(resolve => $httpAPI(method, path, body, resolve));
}

function playbackRequests(requests) {
  const byHost = new Map();
  for (const request of requests) {
    const host = String(request.remoteHost || "").replace(/:443$/, "").toLowerCase();
    if (!VOD_DOMAIN.test(host) || !/\/TV\.app\/Contents\/MacOS\/TV$/.test(request.processPath || "") ||
        request.policyName !== "DIRECT" || !isPublicIPv4(request.remoteAddress) ||
        !Number.isInteger(request.id) || !(request.inBytes >= MIN_VIDEO_BYTES)) continue;
    const previous = byHost.get(host);
    const speed = request.inCurrentSpeed || 0;
    const previousSpeed = previous?.inCurrentSpeed || 0;
    if (!previous || speed > previousSpeed || (speed === previousSpeed && request.inBytes > previous.inBytes)) {
      byHost.set(host, request);
    }
  }
  return byHost;
}

async function observePlayback(domain, request, network, now) {
  const state = readState(domain, network);
  const ip = request.remoteAddress;
  const previous = state.sample;
  const elapsed = previous ? (now - previous.at) / 1000 : 0;
  const sameRequest = previous?.id === request.id && previous.ip === ip && elapsed >= 18 && elapsed <= 65;
  const rate = sameRequest ? (request.inBytes - previous.bytes) / elapsed : 0;
  const speed = Number(request.inCurrentSpeed) || 0;
  const measured = Math.max(rate, speed);
  const isSlow = sameRequest && rate > 0 && rate < LOW_SPEED &&
    speed > 0 && speed < LOW_SPEED && previous.speed > 0 && previous.speed < LOW_SPEED;
  state.sample = { id: request.id, ip, at: now, bytes: request.inBytes, speed,
    slowCount: isSlow ? previous.slowCount + 1 : 0 };

  for (const address of Object.keys(state.good)) {
    if (now - state.good[address].at >= GOOD_ADDRESS_LIFETIME) delete state.good[address];
  }
  for (const address of Object.keys(state.slow)) {
    if (state.slow[address] <= now) delete state.slow[address];
  }
  if (measured >= GOOD_SPEED) {
    state.good[ip] = { ip, at: now, speed: measured };
    delete state.slow[ip];
  }
  if (!isSlow || state.pending?.id !== request.id) delete state.pending;

  if (state.sample.slowCount < 2 || now - (state.lastRetry || 0) < RETRY_INTERVAL) {
    saveState(domain, state);
    return;
  }
  if (!state.pending) {
    delete state.good[ip];
    state.slow[ip] = now + SLOW_ADDRESS_LIFETIME;
    // Let cached answers expire before asking the player to open a new connection.
    state.pending = { id: request.id, after: now + DNS_TTL * 1000 };
    saveState(domain, state);
    return;
  }
  if (now < state.pending.after) return;

  const choices = await discover(domain);
  const next = rankCandidates(choices, state, now)
    .find(candidate => candidate.ip !== ip && (state.slow[candidate.ip] || 0) <= now);
  if (next) {
    const live = await api("GET", "/v1/requests/active", {});
    const current = (live?.requests || []).find(entry => entry.id === request.id &&
      entry.startDate === request.startDate && entry.remoteHost === request.remoteHost &&
      entry.remoteAddress === ip && entry.policyName === "DIRECT" && entry.processPath === request.processPath);
    if (networkKey() !== network) return;
    if (!current || !(current.inCurrentSpeed > 0 && current.inCurrentSpeed < LOW_SPEED)) {
      delete state.pending;
      saveState(domain, state);
      return;
    }
    state.next = { ip: next.ip, expires: Date.now() + next.ttl * 1000 };
  }
  if (networkKey() !== network) return;
  delete state.pending;
  state.lastRetry = now;
  if (!saveState(domain, state) || !next) return;
  console.log(`${domain} DIRECT retry ${ip} -> ${next.ip}`);
  await api("POST", "/v1/requests/kill", { id: request.id });
}

async function monitor() {
  const network = networkKey();
  const { requests } = (await api("GET", "/v1/requests/active", {})) || {};
  if (!Array.isArray(requests)) return;
  const now = Date.now();
  await Promise.all(Array.from(playbackRequests(requests), ([domain, request]) =>
    observePlayback(domain, request, network, now)));
}

if (typeof $domain === "string") {
  resolveDomain($domain.toLowerCase().replace(/\.$/, "")).then($done, () => $done({}));
} else {
  monitor().then(() => $done(), error => {
    console.log(String(error));
    $done();
  });
}
