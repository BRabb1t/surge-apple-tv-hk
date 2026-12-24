# Apple TV 直连优选

适用于 Surge Mac 规则模式和 macOS TV App。模块将 `vod-*.tv.apple.com` 点播流量交给 `DIRECT`。登录、授权、目录和其他域名沿用原配置。

## 安装与升级

1. 将 `Apple-TV-Direct.sgmodule` 和 `apple-tv-direct.js` 一起复制到 Surge 配置目录。升级前备份这两个文件。
2. 停用旧的「Apple TV 香港直连」，启用「Apple TV 直连优选」，确保已打开脚本功能。替换文件后运行 `surge-cli reload`。
3. 重新播放影片。TV App 有时会复用原有连接，如仍旧卡顿，可完全退出 TV App 再打开。停用模块即可恢复原有分流和 DNS。

## 如何选择节点

- 脚本只查询播放域名本身的 IPv4 记录。通过 DIRECT 并行请求 DNSPod 两个 HTTPS 入口，使用默认解析和香港、台湾、新加坡、日本的固定 ECS 提示。提示仅影响候选范围，不能保证机房位置。不会把本机局域网地址或播放历史发给 DNS 服务。
- 首个有效结果返回后最多再收集 350 毫秒，DNS 查询最多等待 1.2 秒。按区域交错排列并去重，缓存最长 20 秒。查询全部失败时回退到 Surge 标准 DNS，视频仍按 DIRECT 分流。
- 通过本机 Surge API 查看近期和活跃请求。只采纳近 5 分钟、本机相同 IPv4 地址的 TV 直连点播样本。流量至少 512 KiB 且下载峰值达到 32 Mbps 的候选优先，之后优先尝试新地址。只使用当前 DNS 返回的 IP，不长期保存历史。
- 借鉴 [PeachTV-CDN](https://github.com/roninriddle/peach-tv-cdn/blob/3b086ef64a706e05dd8232b80e16068848b2604b/PeachTV-CDN.js) 的 TLS 计时思路。候选足够且剩余时间允许时，最多并行探测 5 个 IP。首个响应后再等最多 160 毫秒，解析与探测共用 1.25 秒预算。优先返回有实播速度优势且及时响应的地址，同档候选参考响应耗时。只有一个响应时，从其余候选中补一个备用地址。全部探测无结果时沿用 DNS 和历史排序。
- 探测只对公网 IP 根路径发送 DIRECT HTTPS HEAD，禁止 Cookie 和重定向，不带影片链接。直接访问 IP 常收到域名证书，Surge 中可能显示探测失败。脚本仅把证书名称不匹配（`-67602`）视作收到了 TLS 响应，不接受该证书。TV 实际播放仍按原域名验证证书。
- 如果连接超时且未分配本地、远端地址，读取最近 90 秒同一网卡日志里明确尝试过的地址并暂时避开。若所有候选均失败，保留它们并将缓存降至最多 3 秒。脚本不会主动断开播放连接。

## 验证

```sh
node --test apple-tv-direct.test.js
surge-cli rule explain vod-ap1-aoc.tv.apple.com
surge-cli dns lookup vod-ap1-aoc.tv.apple.com
surge-cli dump active | grep '<TV> HTTPS vod-'
```

检查实际播放域名的最终策略为 `DIRECT`，DNS 来源为 `apple-tv-direct-dns`。单次可能只有一个可用地址。下载峰值和连接延迟只能辅助选路，无法证明持续吞吐或实际播放分辨率。
