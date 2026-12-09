# Apple TV 直连优选

面向 **Surge Mac 的规则模式**。模块只为 `vod-*.tv.apple.com` 添加 `DIRECT` 规则，并动态查询对应的 CDN。AP1 点播域名会额外查询 Apple DNS 曾返回的 Akamai 路径。

TV App 开始播放后，脚本每 30 秒读取 Surge 的本地连接统计，优先重用当前网络中最近实播跑快的地址。连续低速且有可用备用地址时，脚本会让对应的点播连接重新建立。暂停和零流量不计为低速，自动重连至少相隔三分钟。模块只以直连测速和播放，实际分辨率由 Apple TV 根据片源、设备和可用带宽决定。

## 安装

1. 把 `Apple-TV-Direct.sgmodule` 和 `apple-tv-direct.js` 放在 Surge Mac 的配置目录里。
2. 在 Surge 的模块列表中启用「Apple TV 直连优选」。如果启用了旧的「Apple TV 香港直连」模块，停用旧模块以免 DNS 映射重叠。

旧模块引用的 `apple-tv-hk.js` 仍可单独使用。运行 `node --test apple-tv-direct.test.js` 可以验证 DNS、流量统计和重连逻辑。
