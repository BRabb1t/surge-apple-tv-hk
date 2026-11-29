const RESOLVER = "https://1.12.12.12/resolve";
const ECS = "17.253.85.1";
const fallback = () => $done({ server: "119.29.29.29" });

function resolve(domain) {
  const url = RESOLVER + "?name=" + encodeURIComponent(domain) + "&type=A&edns_client_subnet=" + ECS;
  $httpClient.get({ url, policy: "DIRECT", timeout: 3 }, (error, response, body) => {
    if (error || !response || response.status !== 200) return fallback();
    try {
      const reply = JSON.parse(body);
      const answers = reply.Status === 0 && Array.isArray(reply.Answer)
        ? reply.Answer.filter(record => record.type === 1)
        : [];
      if (!answers.length) return fallback();
      $done({
        addresses: answers.map(record => record.data),
        ttl: Math.min(...reply.Answer.map(record => record.TTL))
      });
    } catch (_) {
      fallback();
    }
  });
}

resolve($domain);
