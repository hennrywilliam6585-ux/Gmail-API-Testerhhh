import { Router, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { db, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { requireAuth, JWT_SECRET } from "../middlewares/auth.js";

const router = Router();

// ---------------------------------------------------------------------------
// Seed — ensure a default account exists on startup
// ---------------------------------------------------------------------------
export async function seedDefaultUser(): Promise<void> {
  try {
    const existing = await db.select().from(usersTable).limit(1);
    if (existing.length === 0) {
      const passwordHash = await bcrypt.hash("4824", 12);
      await db.insert(usersTable).values({
        username: "Black4824",
        passwordHash,
        status: "active",
      });
      console.log("[auth] Default account created (Black4824)");
    }
  } catch (err) {
    console.error("[auth] Failed to seed default user:", err);
  }
}

// Run on startup
void seedDefaultUser();

// ---------------------------------------------------------------------------
// POST /api/auth/login
// ---------------------------------------------------------------------------
router.post("/login", async (req: Request, res: Response) => {
  const { username, password } = req.body as {
    username?: string;
    password?: string;
  };
  if (!username?.trim() || !password) {
    res.status(400).json({ error: "Username and password are required" });
    return;
  }

  try {
    const [user] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.username, username.trim()))
      .limit(1);

    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      res.status(401).json({ error: "Invalid username or password" });
      return;
    }

    if (user.status === "disabled") {
      res.status(403).json({ error: "Account is disabled." });
      return;
    }

    const token = jwt.sign(
      { id: user.id, username: user.username, tokenVersion: user.tokenVersion },
      JWT_SECRET,
      { expiresIn: 7 * 24 * 3600 },
    );

    res.json({ token, username: user.username });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/auth/me
// ---------------------------------------------------------------------------
router.get("/me", requireAuth, (req: Request, res: Response) => {
  res.json({ id: req.user!.id, username: req.user!.username });
});

export default router;
