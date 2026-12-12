import dns from 'dns/promises';
import net from 'net';
import path from 'path';

/**
 * Checks whether an IPv4 or IPv6 literal belongs to loopback, link-local,
 * carrier-grade NAT, unspecified, or private internal network ranges.
 */
export function isPrivateOrReservedIp(ipRaw: string): boolean {
  const ip = ipRaw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  if (ip.startsWith('::ffff:')) {
    return isPrivateOrReservedIp(ip.slice(7));
  }

  const version = net.isIP(ip);
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  if (version === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) return true;
    return false;
  }

  return true;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  'ip6-localhost',
  'ip6-loopback',
]);

/**
 * Validates that a remote media URL is strictly public http(s) and does not target
 * localhost, private LAN ranges, or cloud instance metadata endpoints.
 */
export async function assertSafePublicMediaUrl(
  rawUrl: string,
  resolveDns = true
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Provide a valid http:// or https:// video URL.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are supported.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Video URLs cannot include embedded credentials.');
  }

  const hostname = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !hostname ||
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new Error('Blocked private or local network address in video URL.');
  }

  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error('Blocked private or loopback IP address in video URL.');
    }
    return parsed;
  }

  if (resolveDns) {
    try {
      const records = await dns.lookup(hostname, { all: true });
      for (const rec of records) {
        if (isPrivateOrReservedIp(rec.address)) {
          throw new Error('Video URL resolves to a blocked private or internal network address.');
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('blocked')) {
        throw err;
      }
      // Allow downstream yt-dlp to report genuine DNS lookup issues if offline
    }
  }

  return parsed;
}

const SHELL_META_REGEX = /[;&|`$<>!\r\n]/;

function baseExecutableName(rawPath: string): string {
  return (rawPath.split(/[\\/]/).pop() || '').trim().toLowerCase();
}

/**
 * Ensures configured local binary paths match expected tool names
 * and contain no shell metacharacters, preventing arbitrary command substitution.
 */
export function validateToolExecutablePath(
  rawValue: string,
  toolKind: 'ffmpeg' | 'ytdlp' | 'whisper'
): string {
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.length > 300 || SHELL_META_REGEX.test(trimmed)) {
    throw new Error(`Invalid ${toolKind} path or command.`);
  }

  if (toolKind === 'ffmpeg') {
    const base = baseExecutableName(trimmed);
    if (base !== 'ffmpeg' && base !== 'ffmpeg.exe') {
      throw new Error('FFmpeg path must point to ffmpeg or ffmpeg.exe.');
    }
    return trimmed;
  }

  if (toolKind === 'ytdlp') {
    const base = baseExecutableName(trimmed);
    if (base !== 'yt-dlp' && base !== 'yt-dlp.exe') {
      throw new Error('yt-dlp path must point to yt-dlp or yt-dlp.exe.');
    }
    return trimmed;
  }

  // Whisper command: e.g. "python -m faster_whisper" or "python3 -m faster_whisper"
  const parts = trimmed.split(/\s+/);
  const exeBase = baseExecutableName(parts[0] || '');
  const allowedWhisperExes = new Set([
    'python',
    'python.exe',
    'python3',
    'python3.exe',
    'py',
    'py.exe',
    'faster-whisper',
    'faster-whisper.exe',
    'whisper',
    'whisper.exe',
  ]);
  if (!allowedWhisperExes.has(exeBase)) {
    throw new Error(
      'Whisper command must start with python, python3, py, faster-whisper, or whisper.'
    );
  }
  if (parts.slice(1).some((arg) => arg === '-c' || arg === '-e' || arg === '--eval')) {
    throw new Error('Whisper command cannot include inline interpreter flags.');
  }
  return trimmed;
}

export function isValidOverlayImageExtension(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return true;
  const ext = path.extname(trimmed).toLowerCase();
  return ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp';
}

export function isLoopbackHostHeader(host?: string): boolean {
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test((host || '').trim());
}

export function isLoopbackRemoteAddress(remoteAddress?: string): boolean {
  if (!remoteAddress) return false;
  const normalized = remoteAddress.trim().toLowerCase().replace(/^::ffff:/, '');
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}
