// Discord webhook URL allowlist. The URL is user-supplied (Settings) and the
// Worker POSTs to it, so it must be pinned to Discord's webhook endpoint or it
// becomes a server-side request forgery primitive.

const ALLOWED_HOSTS = new Set([
  'discord.com',
  'ptb.discord.com',
  'canary.discord.com',
  'discordapp.com',
  'ptb.discordapp.com',
  'canary.discordapp.com',
]);

const WEBHOOK_PATH_PREFIX = '/api/webhooks/';

/**
 * True only for https://{discord.com|discordapp.com, incl. ptb./canary.}
 * /api/webhooks/... on the default port with no credentials.
 */
export function isAllowedDiscordWebhookUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (url.port !== '') return false;
  if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase())) return false;
  // pathname is already dot-segment-normalized by the URL parser.
  if (!url.pathname.startsWith(WEBHOOK_PATH_PREFIX)) return false;
  if (url.pathname.length <= WEBHOOK_PATH_PREFIX.length) return false;
  return true;
}
