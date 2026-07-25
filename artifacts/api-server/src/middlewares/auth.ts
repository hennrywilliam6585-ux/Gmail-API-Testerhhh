import type { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { db, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";

export const JWT_SECRET = process.env.SESSION_SECRET ?? "fallback-dev-secret";

export interface AuthUser {
  id: number;
  username: string;
  tokenVersion: number;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

// ---------------------------------------------------------------------------
// Short-term per-user cache — avoids a DB round-trip on every request.
// ---------------------------------------------------------------------------
interface CacheEntry {
  user: AuthUser;
  validUntil: number;
  tokenVersion: number;
}
const _authCache = new Map<number, CacheEntry>();
const AUTH_CACHE_TTL_MS = 15_000;

export function invalidateAuthCache(userId: number): void {
  _authCache.delete(userId);
}

// ---------------------------------------------------------------------------
// requireAuth
// ---------------------------------------------------------------------------
export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  // Primary: Authorization: Bearer <token>
  // Fallback: ?token= query param — needed for SSE (EventSource has no custom headers).
  const header = req.headers.authorization;
  let rawToken: string | null = null;
  if (header?.startsWith("Bearer ")) {
    rawToken = header.slice(7);
  } else if (typeof req.query.token === "string" && req.query.token) {
    rawToken = req.query.token;
  }

  if (!rawToken) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  let payload: AuthUser;
  try {
    payload = jwt.verify(rawToken, JWT_SECRET) as AuthUser;
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
    return;
  }

  // Check cache hit
  const cached = _authCache.get(payload.id);
  if (
    cached &&
    cached.validUntil > Date.now() &&
    cached.tokenVersion === (payload.tokenVersion ?? 0)
  ) {
    req.user = cached.user;
    next();
    return;
  }

  // DB lookup
  try {
    const [dbUser] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.id, payload.id))
      .limit(1);

    if (!dbUser) {
      res.status(401).json({ error: "Account not found — please sign in again" });
      return;
    }
    if (dbUser.status === "disabled") {
      res.status(401).json({ error: "Account is disabled." });
      return;
    }
    if (dbUser.tokenVersion !== (payload.tokenVersion ?? 0)) {
      res.status(401).json({ error: "Session was revoked — please sign in again" });
      return;
    }

    const user: AuthUser = {
      id: dbUser.id,
      username: dbUser.username,
      tokenVersion: dbUser.tokenVersion,
    };
    _authCache.set(payload.id, {
      user,
      validUntil: Date.now() + AUTH_CACHE_TTL_MS,
      tokenVersion: dbUser.tokenVersion,
    });
    req.user = user;
    next();
  } catch {
    res.status(500).json({ error: "Auth check failed" });
  }
}
