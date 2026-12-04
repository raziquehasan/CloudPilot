import {
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

export const GUEST_COOKIE = "cloudpilot_public_guest";
export const SESSION_TTL = 86400;

function sign(value: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(value)
    .digest("hex");
}

export function createGuestSession(secret: string) {
  const id = `guest:${randomUUID()}`;
  const expires = Math.floor(Date.now() / 1000) + SESSION_TTL;
  const payload = `${id}.${expires}`;

  return {
    id,
    token: `${payload}.${sign(payload, secret)}`,
  };
}

export function verifyGuestSession(
  token: string,
  secret: string
): string | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const [id, expires, signature] = parts;

  if (!/^guest:[0-9a-f-]{36}$/.test(id)) return null;
  if (!/^\d{1,12}$/.test(expires)) return null;
  if (!/^[0-9a-f]{64}$/.test(signature)) return null;

  const now = Math.floor(Date.now() / 1000);
  const expiry = Number(expires);

  if (expiry <= now || expiry > now + SESSION_TTL) {
    return null;
  }

  const expected = sign(`${id}.${expires}`, secret);

  if (!timingSafeEqual(
    Buffer.from(signature, "hex"),
    Buffer.from(expected, "hex")
  )) {
    return null;
  }

  return id;
}
