const RESOLVERS = ["1.12.12.12", "120.53.53.53"];
const DNS_TTL = 20;

function isPublicIPv4(address) {
  if (typeof address !== "string" || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(address) || /(^|\.)0\d/.test(address)) return false;
  const octets = address.split(".").map(Number);
  const [a, b, c] = octets;
  return octets.every(octet => octet <= 255) && a > 0 && a < 224 &&
    a !== 10 && a !== 127 && !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113);
}

function queryDNS(name, subnet, resolver) {
  const url = `https://${resolver}/resolve?name=${encodeURIComponent(name)}&type=A` +
    (subnet ? `&edns_client_subnet=${subnet}` : "");
  return new Promise(resolve => {
    $httpClient.get({ url, policy: "DIRECT", timeout: 2, "auto-redirect": false }, (error, response, body) => {
      if (error || response?.status !== 200) return resolve([]);
      try {
        const reply = JSON.parse(body);
        if (reply.Status !== 0 || !Array.isArray(reply.Answer)) return resolve([]);
        const ttl = Math.min(DNS_TTL, ...reply.Answer.map(record =>
          Number.isFinite(record.TTL) ? Math.max(1, record.TTL) : DNS_TTL));
        resolve(reply.Answer.filter(record => record.type === 1 && isPublicIPv4(record.data))
          .map(record => ({ address: record.data, ttl })));
      } catch (_) {
        resolve([]);
      }
    });
  });
}

// Timers are cancelled when Surge completes the DNS script. Never wait for a
// stalled resolver or for the local request history on the connection path.
function discover(domain) {
  // Sample nearby routes with ECS, plus the normal answer for this network.
  const subnets = ["17.253.85.1", "168.95.1.1", "165.21.83.88", undefined, "210.130.0.1"];
  return new Promise(finish => {
    const replies = [];
    let pending = subnets.length;
    let ready = false;
    const complete = () => {
      if (ready) return;
      ready = true;
      // Interleave regions so the first backup is usually a different route.
      const choices = new Map();
      for (let i = 0; replies.some(records => records.length > i); i++) {
        for (const records of replies) {
          const record = records?.[i];
          if (!record) continue;
          const previous = choices.get(record.address);
          if (!previous || previous.ttl > record.ttl) choices.set(record.address, record);
        }
      }
      finish([...choices.values()]);
    };
    setTimeout(complete, 1200);
    subnets.forEach((subnet, index) => {
      queryDNS(domain, subnet, RESOLVERS[index % RESOLVERS.length]).catch(() => []).then(records => {
        if (ready) return;
        if (records.length && !replies.length) setTimeout(complete, 350);
        if (records.length) replies[index] = records;
        if (!--pending) complete();
      });
    });
  });
}

function history(kind) {
  return new Promise(finish => {
    setTimeout(() => finish([]), 250);
    $httpAPI("GET", "/v1/requests/" + kind, {}, result =>
      finish(Array.isArray(result?.requests) ? result.requests : []));
  }).catch(() => []);
}

const VOD = /^vod-[a-z0-9-]+\.tv\.apple\.com$/;
const TARGET = 4000000; // 32 Mbit/s peak as a preference, not a bitrate guarantee.

function playbackScores(requests, network) {
  const scores = new Map();
  const now = Date.now() / 1000;
  function record(ip, at, speed, latency) {
    if (isPublicIPv4(ip) && (!scores.has(ip) || scores.get(ip).at < at)) {
      scores.set(ip, { at, speed, latency });
    }
  }
  for (const request of requests) {
    if (request?.policyName !== "DIRECT" || !String(request.processPath).endsWith("/TV.app/Contents/MacOS/TV") ||
        !VOD.test(String(request.remoteHost).replace(/:443$/, ""))) continue;
    const { remoteAddress, localAddress, failed, inBytes, inMaxSpeed, notes = [] } = request;
    const at = request.completedDate || request.startDate;
    if (!at || at < now - 300 || at > now || !Array.isArray(notes) || notes.some(line => typeof line !== "string")) continue;

    // A TCP timeout can leave both address fields empty. Only use explicit
    // attempts on this interface, never an IP inferred from a DNS answer.
    if (failed && !remoteAddress && !localAddress && network.primaryInterface && at >= now - 90 &&
        notes.some(line => line.includes("Disconnect: Connection timeout"))) {
      for (const line of notes) {
        const ip = line.match(/\[Socket\] Connecting with address: ([\d.]+),/)?.[1];
        if (ip && line.includes("(" + network.primaryInterface + ")")) record(ip, at, -1);
      }
      continue;
    }
    if (!network.primaryAddress || localAddress !== network.primaryAddress) continue;
    if (failed) {
      record(remoteAddress, at, -1);
    } else if (inBytes >= 512 * 1024 && inMaxSpeed > 0) {
      const connected = notes.find(line => line.includes("Connected to address " + remoteAddress + " in "));
      const latency = Number(connected?.match(/ in ([\d.]+)ms/)?.[1]) || Infinity;
      record(remoteAddress, at, inMaxSpeed, latency);
    }
  }
  return scores;
}

// Start all probes together, then allow a short window for an alternate route.
// No playback URL, cookies, redirects or certificate validation overrides.
function probeTLS(candidates, deadline) {
  const remaining = deadline - Date.now();
  if (candidates.length < 2 || remaining < 100) return Promise.resolve([]);
  return new Promise(resolve => {
    const replies = [];
    let pending = candidates.length;
    let finished = false;
    function finish() {
      if (finished) return;
      finished = true;
      resolve(replies);
    }
    setTimeout(finish, remaining);
    for (const item of candidates) {
      const start = Date.now();
      try {
        $httpClient.head({
          url: "https://" + item.address + "/", policy: "DIRECT", timeout: 1,
          "auto-cookie": false, "auto-redirect": false,
        }, (error, response) => {
          if (finished) return;
          // An IP literal commonly receives a certificate for a DNS name.
          // This proves a TLS response arrived, not that playback will succeed.
          if ((!error && response?.status >= 100) || /NSOSStatusErrorDomain:\s*-67602\b/.test(String(error))) {
            if (!replies.length) setTimeout(finish, 160);
            replies.push({ item, ms: Date.now() - start });
          }
          if (!--pending) finish();
        });
      } catch (_) {
        if (!--pending) finish();
      }
    }
  });
}

async function select(answers, scores, deadline) {
  if (!answers.length) return {}; // Surge's standard DNS, still subject to the DIRECT rule.
  const score = item => scores.get(item.address);
  const fast = answers.filter(item => score(item)?.speed >= TARGET);
  const fresh = answers.filter(item => !score(item));
  const slow = answers.filter(item => score(item)?.speed > 0 && score(item).speed < TARGET);
  fast.sort((a, b) => score(a).latency - score(b).latency || score(b).speed - score(a).speed);
  slow.sort((a, b) => score(b).speed - score(a).speed);
  // Surge may reorder multiple answers. Avoid racing a known slow IP against
  // a good one, but keep a second address when only one route is promising.
  const ranked = [...fast, ...fresh, ...slow];
  const count = Math.max(2, fast.length || fresh.length);
  let pool = ranked.length ? ranked.slice(0, count) : answers;
  // Include more than one untried route when only one fast node is known.
  const candidates = (fast.length === 1 && fresh.length ? [fast[0], ...fresh] : pool).slice(0, 5);
  const replies = await probeTLS(candidates, deadline);
  if (replies.length) {
    const tier = item => !score(item) ? 1 : score(item).speed >= TARGET ? 0 : 2;
    replies.sort((a, b) => tier(a.item) - tier(b.item) ||
      (tier(a.item) === 2 ? score(b.item).speed - score(a.item).speed : 0) || a.ms - b.ms);
    pool = replies.slice(0, 2).map(result => result.item);
    if (pool.length === 1) {
      const fallback = ranked.length ? ranked : answers;
      pool.push(fallback.find(item => !candidates.includes(item)) || fallback.find(item => item !== pool[0]));
    }
  }
  return {
    addresses: pool.map(item => item.address),
    ttl: Math.min(ranked.length ? DNS_TTL : 3, ...pool.map(item => item.ttl)),
  };
}

async function resolve(domain) {
  if (!VOD.test(domain)) return {};
  const deadline = Date.now() + 1250;
  const network = { ...$network.v4 };
  const [answers, recent, active] = await Promise.all([discover(domain), history("recent"), history("active")]);
  const changed = () => network.primaryAddress !== $network.v4?.primaryAddress ||
    network.primaryInterface !== $network.v4?.primaryInterface;
  if (changed()) return {};
  const result = await select(answers, playbackScores([...recent, ...active], network), deadline);
  return changed() ? {} : result;
}

resolve($domain.toLowerCase().replace(/\.$/, "")).then($done, () => $done({}));
