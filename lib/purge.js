/**
 * Host-side stale-cookie sweeper for DeepSeek Harness.
 *
 * Why this exists: `dsh-host-webserver` binds an OS-assigned port on every
 * launch, and the browser-session cookie from `dsh-client-connection` is bound
 * to `<host>:<port>` in both its deterministic name and its signed payload.
 * A new port therefore means a new cookie *name*, so every launch adds one more
 * `dsh-auth-*` cookie to the browser jar. Cookies are not port-scoped, so the
 * jar keeps sending all of them and the Cookie request header grows until
 * Node's 16 KiB header limit rejects the request with 431.
 *
 * The sweep cannot live in the request path alone: Node parses (and rejects)
 * the headers before any JavaScript listener runs. It lives in the *response*
 * path: expire the cookies this launch does not need with `Max-Age=0`, so the
 * browser drops them and the header stops growing. Reaching that response once
 * the header is already over the limit is `header-budget.js`'s job — it raises
 * the parser's budget so this sweep gets to run on the poisoned request.
 *
 * This module is deliberately dependency-free and side-effect-free outside the
 * supplied `response`, so it can be unit-tested without a running Host.
 */

import { createHash } from "node:crypto";

/** The prefix the Host uses for browser-session cookies. */
export const AUTH_COOKIE_PREFIX = "dsh-auth-";

/**
 * DSH 0.3.0-rc.4's `dsh-host-authentication-token` expires every generated
 * `dsh-auth-*` cookie on the launch-token response except the newest 16 for
 * other authorities (`RETAINED_OTHER_COOKIES = 16`), so concurrent tabs and
 * instances on other ports keep their session. The sweeper applies the same
 * retention rule on every response: it only expires cookies upstream itself
 * considers superseded, and leaves the newest 16 foreign authorities alone.
 */
export const RETAINED_OTHER_COOKIES = 16;

/** Generated names are `dsh-auth-` followed by 43 base64url characters. */
const GENERATED_COOKIE_NAME = /^dsh-auth-[A-Za-z0-9_-]{43}$/u;

/** Read a base64url string back to bytes, or undefined when it is not base64url. */
function decodeBase64Url(text) {
  if (!/^[A-Za-z0-9_-]*$/u.test(text)) return undefined;
  return Buffer.from(text.replaceAll("-", "+").replaceAll("_", "/"), "base64");
}

/** Split a Cookie header into [name, value] pairs without decoding the values. */
function cookiePairs(headerValue) {
  const pairs = [];
  for (const segment of headerValue.split(";")) {
    const at = segment.indexOf("=");
    if (at !== -1) pairs.push([segment.slice(0, at).trim(), segment.slice(at + 1).trim()]);
  }
  return pairs;
}

/**
 * Issue time a cookie value claims, read without checking its signature.
 * Mirrors `claimedIssuedAt()` in `dsh-host-authentication-token` 0.3.0-rc.4:
 * the second dot-separated segment is base64url JSON carrying a numeric
 * `issuedAt`. Another Harness home signs with a secret this process does not
 * hold, so the claim only orders cookies for expiry — as it does upstream —
 * and never authenticates. An unreadable value counts as issued at time zero.
 *
 * @param {unknown} value - the cookie value.
 * @returns {number} claimed issue time in epoch milliseconds, or 0.
 */
export function claimedIssuedAt(value) {
  if (typeof value !== "string") return 0;
  const encoded = value.split(".")[1];
  if (typeof encoded !== "string" || encoded.length === 0) return 0;
  const body = decodeBase64Url(encoded);
  if (body === undefined) return 0;
  try {
    const decoded = JSON.parse(body.toString("utf8"));
    return decoded !== null &&
      typeof decoded === "object" &&
      !Array.isArray(decoded) &&
      typeof decoded.issuedAt === "number" &&
      Number.isSafeInteger(decoded.issuedAt)
      ? decoded.issuedAt
      : 0;
  } catch {
    return 0;
  }
}

/** The `Expires` value every browser already treats as "in the past". */
const DELETION_EXPIRES = "Thu, 01 Jan 1970 00:00:00 GMT";

/**
 * Response header that marks a response as having already expired its cookies.
 * The health page's repair endpoint sets it, which keeps the generic sweep from
 * adding the same `Set-Cookie` values a second time.
 */
export const REPAIR_HEADER = "x-dsh-auth-cookie-sweep";

/**
 * Derive the cookie audience exactly as the Host does: the `host[:port]` for
 * plain HTTP and the full `scheme://host[:port]` origin for TLS. Keeping this
 * byte-identical to `requestAudience()` in `dsh-client-connection` is what
 * makes the current launch's own cookie recognizable.
 *
 * @param {{ headers?: Record<string, unknown> }} request - the incoming request.
 * @param {boolean} secure - whether the listener serves TLS.
 * @returns {string | undefined} the authority, or undefined when unusable.
 */
export function authorityFrom(request, secure) {
  const raw = request?.headers?.host;
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  try {
    const url = new URL(`${secure ? "https:" : "http:"}//${raw}`);
    return secure ? url.origin : url.host;
  } catch {
    return undefined;
  }
}

/**
 * Compute the cookie name the Host mints for one authority.
 *
 * Mirrors `cookieName()` in `dsh-client-connection`: SHA-256 over the authority
 * text, base64url without padding, behind the shared prefix.
 *
 * @param {string} authority - the normalized authority.
 * @returns {string} the cookie name.
 */
export function authCookieName(authority) {
  const digest = createHash("sha256").update(authority).digest("base64");
  return AUTH_COOKIE_PREFIX + digest.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

/**
 * List the generated `dsh-auth-*` cookies in one Cookie header that the current
 * launch cannot use, mirroring rc.4's `supersededCookieNames()`:
 *
 * - the current authority's own cookie is never listed;
 * - the `retain` (default 16, upstream's `RETAINED_OTHER_COOKIES`) foreign
 *   cookies with the latest claimed issue time are retained — they may belong
 *   to a concurrent tab or a second Host running on its own port right now;
 * - every older one is listed for expiry, newest first, with equal times
 *   keeping request order.
 *
 * `retain = 0` lists every foreign generated cookie. Names are deduplicated
 * and the claimed issue time only orders them; it never authenticates.
 *
 * @param {string | undefined} cookieHeader - the raw `Cookie` header.
 * @param {string | undefined} authority - the authority of the current listener.
 * @param {number} [retain] - how many foreign authorities to keep (default 16).
 * @returns {string[]} names to expire.
 */
export function staleAuthCookies(cookieHeader, authority, retain = RETAINED_OTHER_COOKIES) {
  if (typeof cookieHeader !== "string" || authority === undefined) return [];
  if (!cookieHeader.includes(AUTH_COOKIE_PREFIX)) return [];
  const current = authCookieName(authority);
  const issued = new Map();
  for (const [name, value] of cookiePairs(cookieHeader)) {
    if (name !== current && GENERATED_COOKIE_NAME.test(name)) issued.set(name, claimedIssuedAt(value));
  }
  const keep = Number.isInteger(retain) && retain > 0 ? retain : 0;
  return [...issued]
    .sort(([, left], [, right]) => right - left)
    .slice(keep)
    .map(([name]) => name);
}

/**
 * Serialize one cookie-expiry header. The attributes mirror the Host's own
 * cookie (`Path=/`, `HttpOnly`, `SameSite=Strict`, plus `Secure` on TLS) so the
 * browser matches and removes the exact cookie rather than creating a variant.
 *
 * @param {string} name - the cookie name.
 * @param {boolean} secure - whether the listener serves TLS.
 * @returns {string} the `Set-Cookie` value.
 */
export function deletionCookie(name, secure) {
  const attributes = `${name}=; Max-Age=0; Path=/; Expires=${DELETION_EXPIRES}; HttpOnly; SameSite=Strict`;
  return secure ? `${attributes}; Secure` : attributes;
}

/**
 * Decide whether this request should carry cookie expiries.
 *
 * Two independent triggers keep concurrent Hosts working: a small number of
 * foreign cookies is tolerated (they may belong to another instance running on
 * its own port right now), while a large jar or an already-dangerous header is
 * cleaned regardless. That way one extra `dsh web` never logs the other one
 * out, but months of launches still cannot accumulate.
 *
 * @param {string[]} stale - foreign cookie names seen in this request.
 * @param {string | undefined} cookieHeader - the raw `Cookie` header.
 * @param {{ minStaleCookies: number, maxCookieHeaderBytes: number }} options - thresholds.
 * @returns {boolean} whether to install the expiries.
 */
export function shouldExpire(stale, cookieHeader, options) {
  if (stale.length === 0) return false;
  if (stale.length >= options.minStaleCookies) return true;
  const bytes = typeof cookieHeader === "string" ? Buffer.byteLength(cookieHeader) : 0;
  return bytes >= options.maxCookieHeaderBytes;
}

/**
 * Normalize the plugin config: unknown values fall back to safe defaults and
 * every clamp keeps the sweeper from ever running unbounded.
 *
 * `maxDeletions` defaults high enough to clear a fully poisoned jar in one
 * response (the observed failure was ~72 cookies), while `maxHeaderBytes` is
 * the rescue budget from `header-budget.js`; `0` disables the rescue. The budget
 * is only a floor at activation: `budget-state.js` grows it to several times
 * the largest jar seen on a previous launch, without a fixed ceiling, so any jar
 * is rescued without a manual clean.
 *
 * `retainOtherCookies` defaults to 16, the number of other-authority cookies
 * DSH 0.3.0-rc.4 itself keeps on token exchange; only cookies beyond that set
 * are considered superseded. Set it to 0 to expire every foreign cookie.
 *
 * @param {unknown} config - raw plugin config from the profile.
 * @returns {{ minStaleCookies: number, maxCookieHeaderBytes: number, maxDeletions: number, maxHeaderBytes: number, retainOtherCookies: number, secure: boolean | undefined }} settings.
 */
export function normalizeConfig(config) {
  const source = config !== null && typeof config === "object" ? config : {};
  const integer = (value, fallback, minimum, maximum) =>
    Number.isInteger(value) ? Math.min(maximum, Math.max(minimum, value)) : fallback;
  return {
    minStaleCookies: integer(source.minStaleCookies, 3, 1, 256),
    maxCookieHeaderBytes: integer(source.maxCookieHeaderBytes, 4096, 512, 16384),
    maxDeletions: integer(source.maxDeletions, 256, 1, 512),
    maxHeaderBytes: Number.isInteger(source.maxHeaderBytes)
      ? Math.max(0, source.maxHeaderBytes)
      : 128 * 1024,
    retainOtherCookies: integer(source.retainOtherCookies, RETAINED_OTHER_COOKIES, 0, 256),
    secure: typeof source.secure === "boolean" ? source.secure : undefined,
  };
}

/** Read a `set-cookie` value as an array. */
function asList(value) {
  if (value === undefined) return [];
  return Array.isArray(value) ? value.slice() : [value];
}

/** Find the `set-cookie` key regardless of its casing, as Node accepts both. */
function findSetCookieKey(headers) {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === "set-cookie") return key;
  }
  return undefined;
}

/** Copy caller headers into a mutable object (arrays of pairs included). */
function headerObject(headers) {
  if (headers === undefined || headers === null) return {};
  if (Array.isArray(headers)) {
    const object = {};
    for (const entry of headers) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const key = String(entry[0]);
      const previous = object[key];
      object[key] = previous === undefined ? String(entry[1]) : [].concat(previous, String(entry[1]));
    }
    return object;
  }
  if (typeof headers === "object") return { ...headers };
  return {};
}

/**
 * Install the expiries on one response.
 *
 * The Host writes its session cookie through `res.writeHead(status, headers)`
 * (and also through the `(status, statusMessage, headers)` form), so wrapping
 * `writeHead` is where extra `Set-Cookie` values can still be added. The
 * wrapper merges with whatever the handler already set instead of replacing
 * it: the launch redirect keeps its minted cookie, and the stale ones ride
 * along in the same response.
 *
 * @param {{ headers?: Record<string, any> }} request - the incoming request.
 * @param {import("node:http").ServerResponse} response - the response to decorate.
 * @param {{ minStaleCookies: number, maxCookieHeaderBytes: number, maxDeletions: number, retainOtherCookies?: number, secure?: boolean }} options - settings.
 * @returns {number} how many cookies this response expires (0 = untouched).
 */
export function attachCookiePurge(request, response, options) {
  const cookieHeader = request?.headers?.cookie;
  const secure = options.secure === true;
  const stale = staleAuthCookies(cookieHeader, authorityFrom(request, secure), options.retainOtherCookies);
  if (!shouldExpire(stale, cookieHeader, options)) return 0;

  const names = stale.slice(0, options.maxDeletions);
  const deletions = names.map((name) => deletionCookie(name, secure));
  const writeHead = response.writeHead;

  response.writeHead = function writeHeadWithCookiePurge(statusCode, statusMessage, headers) {
    const hasMessage = typeof statusMessage === "string";
    const message = hasMessage ? statusMessage : undefined;
    const explicit = headerObject(hasMessage ? headers : statusMessage);
    // A response that already carries this marker expired its cookies itself
    // (the health page's repair endpoint); adding the expiries twice would
    // duplicate every Set-Cookie value.
    if (Object.keys(explicit).some((key) => key.toLowerCase() === REPAIR_HEADER)) {
      return message === undefined
        ? writeHead.call(this, statusCode, explicit)
        : writeHead.call(this, statusCode, message, explicit);
    }
    const key = findSetCookieKey(explicit);
    const existing = key === undefined ? asList(response.getHeader("set-cookie")) : asList(explicit[key]);
    if (key !== undefined) delete explicit[key];
    // Never emit the same expiry twice: another layer may already have staged
    // it (the repair endpoint, or a second plugin instance sharing the server).
    const staged = new Set(existing.map((value) => String(value).split("=")[0].trim()));
    const fresh = deletions.filter((value) => !staged.has(value.split("=")[0].trim()));
    explicit["set-cookie"] = existing.concat(fresh);
    return message === undefined
      ? writeHead.call(this, statusCode, explicit)
      : writeHead.call(this, statusCode, message, explicit);
  };

  return deletions.length;
}