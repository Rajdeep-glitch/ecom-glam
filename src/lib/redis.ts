/**
 * Upstash Redis REST Client (Zero-Dependency, Serverless & Edge Compatible)
 * Uses UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN when configured.
 * Gracefully no-ops when Redis environment variables are not set.
 */

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

export function isRedisConfigured(): boolean {
  return Boolean(REDIS_URL && REDIS_TOKEN);
}

async function upstashCommand<T = any>(command: (string | number)[]): Promise<T | null> {
  if (!REDIS_URL || !REDIS_TOKEN) return null;

  try {
    const res = await fetch(REDIS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${REDIS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(command),
      cache: 'no-store',
    });

    if (!res.ok) return null;
    const json = await res.json();
    return (json?.result ?? null) as T | null;
  } catch {
    return null;
  }
}

export async function redisGet<T = any>(key: string): Promise<T | null> {
  const raw = await upstashCommand<string>(['GET', key]);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return raw as unknown as T;
  }
}

export async function redisSet(key: string, value: any, ttlSeconds: number): Promise<boolean> {
  const payload = typeof value === 'string' ? value : JSON.stringify(value);
  const res = await upstashCommand<string>(['SET', key, payload, 'EX', ttlSeconds]);
  return res === 'OK';
}

export async function redisDel(...keys: string[]): Promise<number> {
  if (keys.length === 0) return 0;
  const res = await upstashCommand<number>(['DEL', ...keys]);
  return res ?? 0;
}

export async function redisIncrWithExpiry(key: string, windowSeconds: number): Promise<number | null> {
  const count = await upstashCommand<number>(['INCR', key]);
  if (count === 1) {
    await upstashCommand(['EXPIRE', key, windowSeconds]);
  }
  return count;
}

export async function redisSAdd(setKey: string, member: string): Promise<void> {
  await upstashCommand(['SADD', setKey, member]);
}

export async function redisSMembers(setKey: string): Promise<string[]> {
  const res = await upstashCommand<string[]>(['SMEMBERS', setKey]);
  return Array.isArray(res) ? res : [];
}
