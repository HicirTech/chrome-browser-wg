/** Every user-facing string, in one place. */

import type { TunnelState } from "../../shared/host-protocol";
import type { UiErrorCode } from "./messages";

export const ERROR_TEXT: Readonly<Record<UiErrorCode, string>> = {
  host_missing: "没有找到本地客户端。在 wg-split 文件夹里运行 wg-split-host.exe register，再重新打开这个窗口。",
  host_forbidden: "本地客户端拒绝了这个扩展。请重新运行 wg-split-host.exe register。",
  host_failed: "和本地客户端通信失败。",
  host_unresponsive: "本地客户端没有回应，已经断开它。点「重新连接」或重新打开设置页，会启动一个新的客户端。",
  bad_request: "本地客户端不认识这个请求，扩展和客户端的版本可能不一致。",
  no_profile: "还没有导入 WireGuard 配置。",
  config_invalid: "WireGuard 配置无效。",
  storage_failed: "读写本机保存的配置失败。",
  endpoint_unresolved: "解析不了 WireGuard 服务器的地址。",
  handshake_timeout: "WireGuard 服务器没有回应握手。",
  internal: "本地客户端出错了。",
};

export const TUNNEL_STATE_TEXT: Readonly<Record<TunnelState, string>> = {
  down: "未连接",
  connecting: "连接中",
  up: "已连接",
  failed: "连接失败",
};

export const TEXT = {
  appName: "WG Split",
  settings: "设置",
  modeDomains: "按网站",
  modeGlobal: "全局",
  modeGlobalHint: "全局模式下，浏览器的所有网站都走 VPN，直到切回按网站或关闭浏览器。",
  currentSite: "当前网站",
  routeThisSite: "走 VPN",
  siteNotRoutable: "这个页面不能走 VPN（浏览器内部页面或本机地址）。",
  siteRule: "开启后，这个网站和它的子域名都走 VPN，直到关掉开关、关闭所有打开过它的标签页，或者退出浏览器。",
  pageSites: "这个页面还加载了",
  pageSitesHint: "页面用到的其他网站默认直连。页面显示不全时，可以把它们也打开。",
  routedSites: "正在走 VPN 的网站",
  noRoutedSites: "还没有网站走 VPN。",
  removeSite: "不再走 VPN",
  reconnect: "重新连接",
  openSettings: "打开设置",
  lastHandshake: (secondsAgo: number): string => `最近握手 ${secondsAgo} 秒前`,
  traffic: (received: string, sent: string): string => `收 ${received} · 发 ${sent}`,
  optionsTitle: "WG Split 设置",
  optionsIntro: "扩展负责决定哪些网站走 VPN；WireGuard 隧道由本地客户端 wg-split-host.exe 运行，配置也只保存在本机，用 Windows DPAPI 加密。",
  hostSection: "本地客户端",
  hostReady: (version: string): string => `已连接本地客户端，版本 ${version}。`,
  hostSetup: "下载或构建出 wg-split 文件夹后，在其中运行 wg-split-host.exe register，它会为 Chrome 和 Edge 注册本地客户端（只写当前用户的注册表，不需要管理员权限）。",
  hostChecking: "正在联系本地客户端…",
  hostUnavailable: "暂时联系不上本地客户端，原因见上方提示。",
  profileSection: "WireGuard 配置",
  noProfile: "还没有导入配置。在 wg-easy 里为这台电脑新建一个客户端，下载它的 .conf 文件后在下面导入。",
  profileUnknown: "联系上本地客户端后才能读到配置。配置保存在本机，不会因此丢失。",
  importSection: "导入配置",
  chooseFile: "选择 .conf 文件",
  pasteHint: "或者把配置内容粘贴到这里",
  importAction: "导入",
  imported: "已导入。正在走 VPN 的网站会用新配置重新连接。",
  deleteProfile: "删除配置",
  confirmDelete: "删除本机保存的 WireGuard 配置？正在走 VPN 的网站会断开。",
  cancel: "取消",
  confirm: "删除",
  fieldEndpoint: "服务器",
  fieldAddresses: "本机隧道地址",
  fieldDns: "DNS",
  fieldAllowedIps: "AllowedIPs",
  fieldPublicKey: "本机公钥",
  fieldPeerPublicKey: "服务器公钥",
  fieldMtu: "MTU",
  fieldKeepalive: "保活",
  keepaliveOff: "关闭",
  keepaliveSeconds: (seconds: number): string => `${seconds} 秒`,
  showDetail: "详细信息",
} as const;

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

export const formatBytes = (bytes: number): string => {
  let value = bytes;
  let unit = 0;

  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }

  return `${unit === 0 ? value : value.toFixed(1)} ${BYTE_UNITS[unit]}`;
};
