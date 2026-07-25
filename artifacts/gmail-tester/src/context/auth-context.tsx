import { createContext, useCallback, useContext, useEffect, useState } from "react";

interface AuthUser {
  id: number;
  username: string;
}

interface AuthState {
  token: string | null;
  user: AuthUser | null;
}

interface AuthContextValue extends AuthState {
  isAuthenticated: boolean;
  login: (username: string, password: string) => Promise<void>;
  logout: () => void;
}

function parseJwt(token: string): AuthUser | null {
  try {
    const payload = JSON.parse(atob(token.split(".")[1]));
    if (!payload?.id || !payload?.username) return null;
    return { id: payload.id as number, username: payload.username as string };
  } catch {
    return null;
  }
}

function loadStoredState(): AuthState {
  try {
    const token = localStorage.getItem("app_token");
    if (!token) return { token: null, user: null };
    const user = parseJwt(token);
    if (!user) {
      localStorage.removeItem("app_token");
      return { token: null, user: null };
    }
    return { token, user };
  } catch {
    return { token: null, user: null };
  }
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<AuthState>(loadStoredState);

  const logout = useCallback(() => {
    localStorage.removeItem("app_token");
    setState({ token: null, user: null });
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err as { error?: string }).error ?? "Login failed");
    }
    const { token } = (await res.json()) as { token: string };
    const user = parseJwt(token);
    if (!user) throw new Error("Invalid server response");
    localStorage.setItem("app_token", token);
    setState({ token, user });
  }, []);

  // Poll /api/auth/me every 30s — auto-logout if session is revoked.
  useEffect(() => {
    if (!state.token) return;
    const check = async () => {
      try {
        const res = await fetch("/api/auth/me", {
          headers: { Authorization: `Bearer ${state.token}` },
        });
        if (res.status === 401 || res.status === 403) logout();
      } catch { /* Network error — keep session */ }
    };
    void check();
    const interval = setInterval(() => void check(), 30_000);
    return () => clearInterval(interval);
  }, [state.token, logout]);

  return (
    <AuthContext.Provider value={{ ...state, login, logout, isAuthenticated: !!state.token }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
