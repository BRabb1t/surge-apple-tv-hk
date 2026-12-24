# Apple TV 直连优选

适用于 Surge Mac 规则模式和 macOS TV App。模块将 `vod-*.tv.apple.com` 点播流量交给 `DIRECT`。登录、授权、目录和其他域名沿用原配置。

## 安装与升级

1. 将 `Apple-TV-Direct.sgmodule` 和 `apple-tv-direct.js` 一起复制到 Surge 配置目录。升级前备份这两个文件。
2. 停用旧的「Apple TV 香港直连」，启用「Apple TV 直连优选」，确保已打开脚本功能。替换文件后运行 `surge-cli reload`。
3. 重新播放影片。TV App 有时会复用原有连接，如仍旧卡顿，可完全退出 TV App 再打开。停用模块即可恢复原有分流和 DNS。

## 如何选择节点

- 脚本只查询播放域名本身的 IPv4 记录。通过 DIRECT 并行请求 DNSPod 两个 HTTPS 入口，使用默认解析和香港、台湾、新加坡、日本的固定 ECS 提示。提示仅影响候选范围，不能保证机房位置。不会把本机局域网地址或播放历史发给 DNS 服务。
- 首个有效结果返回后最多再收集 350 毫秒，总等待上限 1.2 秒。按区域交错排列并去重，交给 Surge 进行连接尝试。缓存最长 20 秒。查询全部失败时回退到 Surge 标准 DNS，视频仍按 DIRECT 分流。
- 通过本机 Surge API 查看近期和活跃请求。只采纳近 5 分钟、本机相同 IPv4 地址的 TV 直连点播样本。流量至少 512 KiB 且下载峰值达到 32 Mbps 的候选优先，再比较 TCP 连接耗时。其他候选中优先试新地址。只使用当前 DNS 返回的 IP。
- 如果连接超时且未分配本地、远端地址，读取最近 90 秒同一网卡日志里明确尝试过的地址并暂时避开。若所有候选均失败，保留它们并将缓存降至最多 3 秒。脚本不会主动断开播放连接。

## 验证

```sh
node --test apple-tv-direct.test.js
surge-cli rule explain vod-ap1-aoc.tv.apple.com
surge-cli dns lookup vod-ap1-aoc.tv.apple.com
surge-cli dump active | grep '<TV> HTTPS vod-'
```

检查实际播放域名的最终策略为 `DIRECT`，DNS 来源为 `apple-tv-direct-dns`。单次可能只有一个可用地址。下载峰值和连接延迟只能辅助选路，无法证明持续吞吐或实际播放分辨率。
