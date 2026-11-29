const RESOLVER = "https://1.12.12.12/resolve";
const ECS = "17.253.85.1";

function query(domain, type, recordType) {
  const url = RESOLVER + "?name=" + encodeURIComponent(domain)
    + "&type=" + type + "&edns_client_subnet=" + ECS;
  return new Promise(resolve => {
    $httpClient.get({ url, policy: "DIRECT", timeout: 3 }, (error, response, body) => {
      if (error || !response || response.status !== 200) return resolve([]);
      try {
        const reply = JSON.parse(body);
        if (reply.Status !== 0 || !Array.isArray(reply.Answer)) return resolve([]);
        const ttl = Math.min(...reply.Answer.map(record => record.TTL));
        resolve(reply.Answer.filter(record => record.type === recordType)
          .map(record => ({ address: record.data, ttl })));
      } catch (_) {
        resolve([]);
      }
    });
  });
}

Promise.all([query($domain, "A", 1), query($domain, "AAAA", 28)]).then(parts => {
  const records = [].concat(...parts);
  if (!records.length) return $done({ server: "119.29.29.29" });
  $done({
    addresses: records.map(record => record.address),
    ttl: Math.min(...records.map(record => record.ttl))
  });
});
