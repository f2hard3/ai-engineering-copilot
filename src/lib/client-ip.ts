import type { IncomingMessage } from "node:http";
import { isIPv4 } from "node:net";

function normalizeIp(address: string | undefined): string {
  if (!address) {
    return "";
  }

  return address.startsWith("::ffff:") ? address.slice(7) : address;
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map(Number);
  return (
    ((parts[0] ?? 0) << 24) |
    ((parts[1] ?? 0) << 16) |
    ((parts[2] ?? 0) << 8) |
    (parts[3] ?? 0)
  ) >>> 0;
}

function isPrivateIpv4(ip: string): boolean {
  if (!isIPv4(ip)) {
    return false;
  }

  const value = ipv4ToInt(ip);
  const in10 = (value & 0xff000000) >>> 0 === 0x0a000000;
  const in172 = (value & 0xfff00000) >>> 0 === 0xac100000;
  const in192 = (value & 0xffff0000) >>> 0 === 0xc0a80000;
  const inLoopback = (value & 0xff000000) >>> 0 === 0x7f000000;

  return in10 || in172 || in192 || inLoopback;
}

/** Parses comma-separated trusted proxy IPs, trimming whitespace and empty entries. */
export function parseTrustedProxyIps(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }

  return raw
    .split(",")
    .map((entry) => normalizeIp(entry.trim()))
    .filter((entry) => entry.length > 0);
}

/** Checks whether the direct socket peer belongs to a trusted proxy allowlist (or private network in non-production). */
export function isTrustedProxyAddress(
  remoteAddress: string | undefined,
  trustedProxies?: string[],
  options?: { allowPrivateFallback?: boolean },
): boolean {
  const normalized = normalizeIp(remoteAddress);

  if (!normalized) {
    return false;
  }

  if (trustedProxies !== undefined) {
    return trustedProxies
      .map((entry) => normalizeIp(entry.trim()))
      .includes(normalized);
  }

  if (options?.allowPrivateFallback === false) {
    return false;
  }

  return normalized === "::1" || isPrivateIpv4(normalized);
}

/**
 * Resolves the client IP address. Forwarding headers are only honored when
 * trustProxy is enabled and the direct socket peer is a trusted proxy.
 */
export function resolveClientIp(
  req: IncomingMessage,
  options?: {
    trustProxy?: boolean;
    trustedProxies?: string[];
    allowPrivateFallback?: boolean;
  },
): string {
  const peerIp = normalizeIp(req.socket.remoteAddress);

  if (
    options?.trustProxy &&
    isTrustedProxyAddress(peerIp, options.trustedProxies, {
      ...(options.allowPrivateFallback !== undefined
        ? { allowPrivateFallback: options.allowPrivateFallback }
        : {}),
    })
  ) {
    const realIpHeader = req.headers["x-real-ip"];
    if (typeof realIpHeader === "string" && realIpHeader.trim().length > 0) {
      return normalizeIp(realIpHeader.trim());
    }

    const forwardedFor = req.headers["x-forwarded-for"];
    if (typeof forwardedFor === "string" && forwardedFor.trim().length > 0) {
      const candidate = forwardedFor.split(",").at(-1)?.trim();
      if (candidate) {
        return normalizeIp(candidate);
      }
    }
  }

  return peerIp || "unknown";
}
