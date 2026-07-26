import { Router, type Request, type Response } from "express";
import fs from "fs";
import path from "path";
import os from "os";
import { google } from "googleapis";
import { requireAuth } from "../middlewares/auth.js";

const router = Router();

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
type LogLevel = "info" | "success" | "error" | "warning" | "debug";
interface LogEntry {
  level: LogLevel;
  message: string;
  timestamp: string;
}

type AttachmentFormat = "pdf" | "docx" | "xlsx" | "pptx";

interface OAuthCredentials {
  client_id: string;
  client_secret: string;
  redirect_uris: string[];
}

type CampaignStatus = "preparing" | "running" | "paused" | "stopped" | "done";
type ItemStatus = "pending" | "sending" | "sent" | "failed" | "retrying";

interface QueueItem {
  id: string;
  email: string;
  name?: string;
  vars: Record<string, string>;
  resolvedBody: string;
  resolvedSubject: string;
  resolvedDisplayName: string;
  resolvedFilename: string;
  status: ItemStatus;
  retries: number;
  error?: string;
}

type SseListener = (data: string) => void;

interface Campaign {
  id: string;
  userId: number;
  workspaceId: string;
  storageKey: string;
  items: QueueItem[];
  status: CampaignStatus;
  stopRequested: boolean;
  workers: number;
  delayMs: number;
  // Pause/resume mechanism
  pausePromise: Promise<void> | null;
  pauseResolve: (() => void) | null;
  // Stats
  startedAt: number;
  sentTimestamps: number[];
  // Attachments
  attachmentHtml: string;
  attachmentFormat: AttachmentFormat;
  from: string;
  // SSE
  logs: LogEntry[];
  sseListeners: Set<SseListener>;
}

// ---------------------------------------------------------------------------
// In-memory campaign store
// ---------------------------------------------------------------------------
const _campaigns = new Map<string, Campaign>();

// ---------------------------------------------------------------------------
// Storage helpers (per-user, per-workspace on disk)
// ---------------------------------------------------------------------------
function storageDir(userId: number, workspaceId: string): string {
  return path.join(os.tmpdir(), "gmail-sender", String(userId), workspaceId);
}

function getStorageKey(userId: number, workspaceId: string): string {
  return `${userId}:${workspaceId}`;
}

function credPath(userId: number, workspaceId: string): string {
  return path.join(storageDir(userId, workspaceId), "credentials.json");
}

function tokenPath(userId: number, workspaceId: string): string {
  return path.join(storageDir(userId, workspaceId), "token.json");
}

function ensureDir(userId: number, workspaceId: string): void {
  fs.mkdirSync(storageDir(userId, workspaceId), { recursive: true });
}

function loadCredentials(userId: number, workspaceId: string): OAuthCredentials | null {
  try {
    const p = credPath(userId, workspaceId);
    if (!fs.existsSync(p)) return null;
    const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
    // Support both "web" and "installed" credential shapes
    const app = (raw.web ?? raw.installed ?? raw) as Record<string, unknown>;
    if (!app.client_id || !app.client_secret) return null;
    const redirectUris = (app.redirect_uris as string[] | undefined) ?? [];
    return {
      client_id: app.client_id as string,
      client_secret: app.client_secret as string,
      redirect_uris: redirectUris,
    };
  } catch {
    return null;
  }
}

function saveCredentials(userId: number, workspaceId: string, raw: unknown): void {
  ensureDir(userId, workspaceId);
  fs.writeFileSync(credPath(userId, workspaceId), JSON.stringify(raw, null, 2));
}

function loadToken(userId: number, workspaceId: string): unknown | null {
  try {
    const p = tokenPath(userId, workspaceId);
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, "utf8")) as unknown;
  } catch {
    return null;
  }
}

function saveToken(userId: number, workspaceId: string, token: unknown): void {
  ensureDir(userId, workspaceId);
  fs.writeFileSync(tokenPath(userId, workspaceId), JSON.stringify(token, null, 2));
}

function clearToken(userId: number, workspaceId: string): void {
  try {
    const p = tokenPath(userId, workspaceId);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// OAuth2 helpers
// ---------------------------------------------------------------------------

/**
 * Return the canonical OAuth redirect URI for this deployment.
 * Uses the Replit dev domain so Google can redirect back to the app.
 */
function getOAuthRedirectUri(): string {
  // REPLIT_DOMAINS / REPLIT_DEV_DOMAIN are always set in a Replit environment.
  const raw = process.env.REPLIT_DEV_DOMAIN ?? process.env.REPLIT_DOMAINS ?? "";
  const domain = raw.split(",")[0].trim();
  if (domain) {
    return `https://${domain}/callback`;
  }
  // Local development fallback
  return "http://localhost:3000/callback";
}

/**
 * Detect the credential type.
 * Google Desktop credentials have an "installed" key.
 * Web Application credentials have a "web" key.
 */
function getCredentialType(raw: Record<string, unknown>): "web" | "installed" | "unknown" {
  if (raw.web) return "web";
  if (raw.installed) return "installed";
  return "unknown";
}

/**
 * Create an OAuth2 client.
 * When redirectUri is omitted, falls back to the Replit-hosted callback URL.
 * Do NOT pass credentials.redirect_uris here — those may be localhost Desktop URIs.
 */
function createOAuth2Client(credentials: OAuthCredentials, redirectUri?: string) {
  return new google.auth.OAuth2(
    credentials.client_id,
    credentials.client_secret,
    redirectUri ?? getOAuthRedirectUri(),
  );
}

// ---------------------------------------------------------------------------
// Logging helpers
// ---------------------------------------------------------------------------
function log(level: LogLevel, message: string): LogEntry {
  return { level, message, timestamp: new Date().toISOString() };
}

function _campaignLog(campaign: Campaign, level: LogLevel, message: string): void {
  const entry = log(level, message);
  campaign.logs.push(entry);
  if (campaign.logs.length > 200) campaign.logs.splice(0, campaign.logs.length - 200);
  _ssePush(campaign, { type: "log", level, message, timestamp: entry.timestamp });
}

function _ssePush(campaign: Campaign, data: Record<string, unknown>): void {
  const text = `data: ${JSON.stringify(data)}\n\n`;
  for (const listener of campaign.sseListeners) {
    try { listener(text); } catch { /* ignore disconnected clients */ }
  }
}

// ---------------------------------------------------------------------------
// Queue stats
// ---------------------------------------------------------------------------
function getCampaignStats(campaign: Campaign) {
  const total = campaign.items.length;
  const sent = campaign.items.filter((i) => i.status === "sent").length;
  const failed = campaign.items.filter((i) => i.status === "failed").length;
  const sending = campaign.items.filter((i) => i.status === "sending").length;
  const retrying = campaign.items.filter((i) => i.status === "retrying").length;
  const pending = campaign.items.filter((i) => i.status === "pending").length;
  const remaining = pending + sending + retrying;

  // Sliding window speed: emails sent in the last 60 seconds
  const now = Date.now();
  const windowMs = 60_000;
  campaign.sentTimestamps = campaign.sentTimestamps.filter((t) => now - t < windowMs);
  const speed = campaign.sentTimestamps.length; // emails/min

  // ETA in seconds
  let eta = 0;
  if (speed > 0 && remaining > 0) {
    eta = Math.ceil((remaining / speed) * 60);
  }

  return { total, sent, failed, sending, retrying, pending, remaining, speed, eta };
}

function emitStats(campaign: Campaign): void {
  _ssePush(campaign, { type: "stats", ...getCampaignStats(campaign) });
}

// ---------------------------------------------------------------------------
// Quota / rate-limit detection
// ---------------------------------------------------------------------------
function isQuotaError(err: unknown): boolean {
  const e = err as { code?: number; status?: number; message?: string; errors?: Array<{ reason?: string }> };
  if (e.code === 429 || e.status === 429) return true;
  if (e.message && /quota exceeded|rate limit|too many requests/i.test(e.message)) return true;
  if (Array.isArray(e.errors)) {
    return e.errors.some((er) => /quotaExceeded|rateLimitExceeded|userRateLimitExceeded/i.test(er.reason ?? ""));
  }
  return false;
}

function isPermanentError(err: unknown): boolean {
  const e = err as { code?: number; status?: number };
  const code = e.code ?? e.status;
  if (code === 400 || code === 403 || code === 404) return true;
  return false;
}

function getBackoffSeconds(retries: number): number {
  // 30s, 60s, 120s, 240s, max 3600s
  return Math.min(30 * Math.pow(2, retries - 1), 3600);
}

// ---------------------------------------------------------------------------
// Attachment generation
// ---------------------------------------------------------------------------
async function generateAttachmentBase64(
  html: string,
  format: AttachmentFormat,
  filename: string,
  vars: Record<string, string>,
): Promise<string> {
  const resolvedHtml = applyTags(html, vars);

  if (format === "pdf") {
    // Use puppeteer to render HTML → PDF
    const puppeteer = await import("puppeteer");
    const browser = await puppeteer.default.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      await page.setContent(resolvedHtml, { waitUntil: "networkidle0" });
      const pdf = await page.pdf({ format: "A4", printBackground: true });
      return Buffer.from(pdf).toString("base64");
    } finally {
      await browser.close();
    }
  }

  if (format === "docx") {
    const htmlToDocx = await import("html-to-docx");
    const buffer = await (htmlToDocx.default as (html: string) => Promise<Buffer>)(resolvedHtml);
    return buffer.toString("base64");
  }

  if (format === "xlsx") {
    const ExcelJS = await import("exceljs");
    const wb = new ExcelJS.default.Workbook();
    const ws = wb.addWorksheet("Sheet1");
    const { convert } = await import("html-to-text");
    const text = convert(resolvedHtml, { wordwrap: false });
    const rows = text.split("\n").filter((r) => r.trim());
    rows.forEach((row) => ws.addRow([row]));
    const buf = await wb.xlsx.writeBuffer();
    return Buffer.from(buf as ArrayBuffer).toString("base64");
  }

  if (format === "pptx") {
    const PptxGenJS = await import("pptxgenjs");
    const pptx = new PptxGenJS.default();
    const slide = pptx.addSlide();
    const { convert } = await import("html-to-text");
    const text = convert(resolvedHtml, { wordwrap: false });
    slide.addText(text, { x: 0.5, y: 0.5, w: "90%", h: "90%", fontSize: 12, wrap: true });
    const buf = (await pptx.write({ outputType: "arraybuffer" })) as ArrayBuffer;
    return Buffer.from(buf).toString("base64");
  }

  throw new Error(`Unknown format: ${format}`);
}

// ---------------------------------------------------------------------------
// Tag helpers (matching original)
// ---------------------------------------------------------------------------
const _LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
function _randomInt(min: number, max: number) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}
function _randomInvoice(): string {
  const digits = (n: number) =>
    String(_randomInt(0, Math.pow(10, n) - 1)).padStart(n, "0");
  const letters = Array.from({ length: 4 }, () =>
    _LETTERS[_randomInt(0, _LETTERS.length - 1)],
  ).join("");
  return `${digits(5)}-${letters}-${digits(4)}`;
}
function _randomNumberTag(): string {
  const length = _randomInt(12, 15);
  const first = String(_randomInt(1, 9));
  const rest = Array.from({ length: length - 1 }, () => String(_randomInt(0, 9))).join("");
  return first + rest;
}
function _randomAmount(): string {
  const dollars = _randomInt(100, 9999);
  const cents = _randomInt(0, 99);
  return `$${dollars}.${String(cents).padStart(2, "0")}`;
}
function _capitalize(s: string): string {
  return s.length ? s[0].toUpperCase() + s.slice(1) : s;
}

function applyTags(text: string, vars: Record<string, string>): string {
  let out = text;
  for (const [k, v] of Object.entries(vars)) {
    out = out.split(`#${k}#`).join(v);
  }
  return out;
}

function buildVars(email: string, name: string): Record<string, string> {
  const nameParts = name.trim().split(/\s+/);
  const firstName = _capitalize(nameParts[0] ?? "");
  const lastName = nameParts.length > 1 ? _capitalize(nameParts[nameParts.length - 1] ?? "") : "";
  const emailDomain = email.split("@")[1] ?? "";
  const company = _capitalize(emailDomain.split(".")[0] ?? "");
  const now = new Date();
  const campaignDateStr = now.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  const campaignTimeStr = now.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
  return {
    EMAIL: email,
    NAME: name || firstName,
    FIRSTNAME: firstName,
    LASTNAME: lastName,
    COMPANY: company,
    INVOICE: _randomInvoice(),
    NUMBER: _randomNumberTag(),
    AMOUNT: _randomAmount(),
    DATE: campaignDateStr,
    TIME: campaignTimeStr,
    RANDOM: Math.random().toString(36).slice(2, 8).toUpperCase(),
  };
}

function resolveFilename(template: string, vars: Record<string, string>, ext: string): string {
  if (!template.trim()) return `document${ext}`;
  const resolved = applyTags(template, vars);
  return resolved.endsWith(ext) ? resolved : `${resolved}${ext}`;
}

// ---------------------------------------------------------------------------
// MIME email builder + send
// ---------------------------------------------------------------------------
function buildMimeEmail(params: {
  from: string;
  displayName?: string;
  to: string;
  subject: string;
  body: string;
  attachmentBase64?: string;
  attachmentFilename?: string;
  attachmentMime?: string;
}): string {
  const fromHeader = params.displayName
    ? `"${params.displayName.replace(/"/g, "'")}" <${params.from}>`
    : params.from;

  const boundary = `----=_Part_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const subject64 = Buffer.from(params.subject || "(no subject)").toString("base64");
  const bodyB64 = Buffer.from(params.body || "").toString("base64");

  if (!params.attachmentBase64) {
    const raw = [
      `From: ${fromHeader}`,
      `To: ${params.to}`,
      `Subject: =?UTF-8?B?${subject64}?=`,
      `MIME-Version: 1.0`,
      `Content-Type: text/html; charset=UTF-8`,
      `Content-Transfer-Encoding: base64`,
      ``,
      bodyB64,
    ].join("\r\n");
    return Buffer.from(raw).toString("base64url");
  }

  const raw = [
    `From: ${fromHeader}`,
    `To: ${params.to}`,
    `Subject: =?UTF-8?B?${subject64}?=`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    ``,
    `--${boundary}`,
    `Content-Type: text/html; charset=UTF-8`,
    `Content-Transfer-Encoding: base64`,
    ``,
    bodyB64,
    ``,
    `--${boundary}`,
    `Content-Type: ${params.attachmentMime ?? "application/octet-stream"}; name="${params.attachmentFilename ?? "document"}"`,
    `Content-Transfer-Encoding: base64`,
    `Content-Disposition: attachment; filename="${params.attachmentFilename ?? "document"}"`,
    ``,
    params.attachmentBase64,
    ``,
    `--${boundary}--`,
  ].join("\r\n");
  return Buffer.from(raw).toString("base64url");
}

const FORMAT_MIME: Record<AttachmentFormat, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const FORMAT_EXT: Record<AttachmentFormat, string> = {
  pdf: ".pdf",
  docx: ".docx",
  xlsx: ".xlsx",
  pptx: ".pptx",
};

async function sendGmailMessage(
  userId: number,
  workspaceId: string,
  params: {
    from: string;
    displayName?: string;
    to: string;
    subject: string;
    body: string;
    attachmentBase64?: string;
    attachmentFilename?: string;
    attachmentFormat?: AttachmentFormat;
  },
): Promise<{ messageId: string }> {
  const credentials = loadCredentials(userId, workspaceId);
  if (!credentials) throw new Error("No credentials — upload credentials.json first");
  const token = loadToken(userId, workspaceId);
  if (!token) throw new Error("Not authenticated — complete OAuth first");

  const oauth2Client = createOAuth2Client(credentials);
  oauth2Client.setCredentials(token as Parameters<typeof oauth2Client.setCredentials>[0]);
  oauth2Client.on("tokens", (tokens) => {
    // Persist refreshed tokens automatically
    const current = loadToken(userId, workspaceId) as Record<string, unknown> ?? {};
    saveToken(userId, workspaceId, { ...current, ...tokens });
  });

  const gmail = google.gmail({ version: "v1", auth: oauth2Client });
  const raw = buildMimeEmail({
    from: params.from,
    displayName: params.displayName,
    to: params.to,
    subject: params.subject,
    body: params.body,
    attachmentBase64: params.attachmentBase64,
    attachmentFilename: params.attachmentFilename,
    attachmentMime: params.attachmentFormat ? FORMAT_MIME[params.attachmentFormat] : undefined,
  });

  const result = await gmail.users.messages.send({ userId: "me", requestBody: { raw } });
  return { messageId: result.data.id ?? "" };
}

// ---------------------------------------------------------------------------
// Sleep helper
// ---------------------------------------------------------------------------
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Queue worker loop
// ---------------------------------------------------------------------------
async function runWorker(campaign: Campaign, workerIndex: number): Promise<void> {
  const MAX_RETRIES = 5;

  while (campaign.status !== "stopped") {
    // Wait while paused
    if (campaign.pausePromise) {
      _campaignLog(campaign, "warning", `Worker ${workerIndex + 1} waiting (paused)…`);
      await campaign.pausePromise;
      if (campaign.status === "stopped") break;
    }

    // Pick next pending item
    const item = campaign.items.find((i) => i.status === "pending");
    if (!item) break;

    item.status = "sending";
    emitStats(campaign);
    _campaignLog(campaign, "info", `[W${workerIndex + 1}] Sending to ${item.email}…`);

    try {
      // Generate attachment if configured
      let attachmentBase64: string | undefined;
      let attachmentFilename: string | undefined;

      if (campaign.attachmentHtml) {
        attachmentBase64 = await generateAttachmentBase64(
          campaign.attachmentHtml,
          campaign.attachmentFormat,
          item.resolvedFilename,
          item.vars,
        );
        attachmentFilename = item.resolvedFilename;
      }

      const result = await sendGmailMessage(campaign.userId, campaign.workspaceId, {
        from: campaign.from,
        displayName: item.resolvedDisplayName || undefined,
        to: item.email,
        subject: item.resolvedSubject,
        body: item.resolvedBody,
        attachmentBase64,
        attachmentFilename,
        attachmentFormat: campaign.attachmentHtml ? campaign.attachmentFormat : undefined,
      });

      item.status = "sent";
      campaign.sentTimestamps.push(Date.now());
      _campaignLog(campaign, "success", `[W${workerIndex + 1}] Sent to ${item.email} (${result.messageId})`);
      emitStats(campaign);

      // Delay before next send (rate limiting)
      if (campaign.delayMs > 0) {
        await sleep(campaign.delayMs);
      }
    } catch (err: unknown) {
      const e = err as Error;

      if (isQuotaError(err)) {
        // Put item back to pending; pause entire campaign
        item.status = "pending";
        item.retries++;
        const backoffSec = getBackoffSeconds(item.retries);
        _campaignLog(
          campaign,
          "warning",
          `[W${workerIndex + 1}] Rate limit hit for ${item.email} — pausing campaign, retry in ${backoffSec}s (attempt ${item.retries})`,
        );
        emitStats(campaign);

        // Pause all workers via the shared pause mechanism
        if (campaign.status === "running") {
          campaign.status = "paused";
          campaign.pausePromise = new Promise<void>((resolve) => {
            campaign.pauseResolve = resolve;
          });
          _ssePush(campaign, { type: "paused", reason: "rate_limit", retryAfterSec: backoffSec });

          // Auto-resume after backoff
          void (async () => {
            await sleep(backoffSec * 1000);
            if (campaign.status === "paused" && campaign.pauseResolve) {
              campaign.status = "running";
              campaign.pauseResolve();
              campaign.pausePromise = null;
              campaign.pauseResolve = null;
              _campaignLog(campaign, "info", `Resuming after ${backoffSec}s backoff…`);
              _ssePush(campaign, { type: "resumed" });
              emitStats(campaign);
            }
          })();
        }
        // Worker will loop back and wait on the pause promise
      } else if (isPermanentError(err)) {
        item.status = "failed";
        item.error = e.message;
        _campaignLog(campaign, "error", `[W${workerIndex + 1}] Permanent failure for ${item.email}: ${e.message}`);
        emitStats(campaign);
      } else {
        // Transient error — retry with backoff
        item.retries++;
        if (item.retries <= MAX_RETRIES) {
          const backoffSec = Math.min(5 * item.retries, 60);
          item.status = "pending";
          _campaignLog(
            campaign,
            "warning",
            `[W${workerIndex + 1}] Transient error for ${item.email}: ${e.message} — retrying in ${backoffSec}s (attempt ${item.retries})`,
          );
          emitStats(campaign);
          await sleep(backoffSec * 1000);
        } else {
          item.status = "failed";
          item.error = e.message;
          _campaignLog(campaign, "error", `[W${workerIndex + 1}] Failed after ${item.retries} attempts for ${item.email}: ${e.message}`);
          emitStats(campaign);
        }
      }
    }
  }

  // This worker is done
  const stillActive = campaign.items.some((i) => i.status === "pending" || i.status === "sending" || i.status === "retrying");
  const workersDone = campaign.items.every((i) => i.status === "sent" || i.status === "failed");

  if (!stillActive || workersDone || campaign.status === "stopped") {
    // Check if we're the last active worker
    const anyStillPending = campaign.items.some((i) => i.status === "pending" || i.status === "sending");
    if (!anyStillPending && campaign.status !== "stopped") {
      campaign.status = "done";
      const stats = getCampaignStats(campaign);
      _campaignLog(campaign, "info", `Campaign complete — ${stats.sent} sent, ${stats.failed} failed`);
      _ssePush(campaign, { type: "done", ...stats });
    }
  }
}

// ---------------------------------------------------------------------------
// Launch campaign workers
// ---------------------------------------------------------------------------
async function runCampaign(campaign: Campaign): Promise<void> {
  campaign.status = "running";
  _ssePush(campaign, { type: "started", total: campaign.items.length });
  emitStats(campaign);

  const workerPromises: Promise<void>[] = [];
  for (let i = 0; i < campaign.workers; i++) {
    workerPromises.push(runWorker(campaign, i));
  }

  await Promise.all(workerPromises);

  // Ensure we emit done if not already done
  if (campaign.status !== "done" && campaign.status !== "stopped") {
    campaign.status = "done";
    const stats = getCampaignStats(campaign);
    _ssePush(campaign, { type: "done", ...stats });
  }
}

// ===========================================================================
// Routes
// ===========================================================================

// ---------------------------------------------------------------------------
// POST /api/gmail/credentials
// ---------------------------------------------------------------------------
router.post("/credentials", requireAuth, (req: Request, res: Response) => {
  const { workspaceId, credentials } = req.body as {
    workspaceId?: string;
    credentials?: unknown;
  };
  const logs: LogEntry[] = [];

  if (!workspaceId?.trim()) {
    res.status(400).json({ error: "workspaceId is required" });
    return;
  }
  if (!credentials || typeof credentials !== "object") {
    res.status(400).json({ error: "credentials must be a JSON object" });
    return;
  }

  try {
    const raw = credentials as Record<string, unknown>;
    const app = ((raw.web ?? raw.installed ?? raw) as Record<string, unknown>);
    if (!app.client_id || !app.client_secret) {
      logs.push(log("error", "Missing client_id or client_secret"));
      res.status(400).json({ success: false, message: "Invalid credentials JSON — missing client_id or client_secret", logs });
      return;
    }

    saveCredentials(req.user!.id, workspaceId, credentials);
    logs.push(log("success", `Credentials saved for workspace "${workspaceId}" (client_id: ${app.client_id})`));
    res.json({ success: true, message: "Credentials saved", logs });
  } catch (err) {
    logs.push(log("error", (err as Error).message));
    res.status(500).json({ success: false, message: (err as Error).message, logs });
  }
});

// ---------------------------------------------------------------------------
// GET /api/gmail/auth/status?workspaceId=x
// ---------------------------------------------------------------------------
router.get("/auth/status", requireAuth, (req: Request, res: Response) => {
  const workspaceId = String(req.query.workspaceId ?? "");
  if (!workspaceId) {
    res.status(400).json({ error: "workspaceId is required" });
    return;
  }
  const hasCredentials = !!loadCredentials(req.user!.id, workspaceId);
  const token = loadToken(req.user!.id, workspaceId);
  const authenticated = !!token;
  res.json({ authenticated, hasCredentials });
});

// ---------------------------------------------------------------------------
// GET /api/gmail/auth/start?workspaceId=x
// ---------------------------------------------------------------------------
router.get("/auth/start", requireAuth, (req: Request, res: Response) => {
  const workspaceId = String(req.query.workspaceId ?? "");
  if (!workspaceId) {
    res.status(400).json({ error: "workspaceId is required" });
    return;
  }
  const credentials = loadCredentials(req.user!.id, workspaceId);
  if (!credentials) {
    res.status(400).json({ error: "No credentials found. Upload credentials.json first." });
    return;
  }

  // Detect credential type — Desktop credentials redirect to localhost and are
  // not supported in a hosted web application.
  try {
    const rawFile = fs.readFileSync(credPath(req.user!.id, workspaceId), "utf8");
    const raw = JSON.parse(rawFile) as Record<string, unknown>;
    const credType = getCredentialType(raw);
    if (credType === "installed") {
      res.status(400).json({
        error:
          "Desktop OAuth credentials ('installed' type) are not supported in a hosted web application. " +
          "Please create a Web Application OAuth 2.0 client in Google Cloud Console and upload that credentials JSON instead.",
      });
      return;
    }
  } catch {
    // If we can't read the file, proceed — loadCredentials already validated the shape.
  }

  // Use the hosted Replit redirect URI — this must match what is registered
  // in Google Cloud Console under "Authorized redirect URIs".
  const redirectUri = getOAuthRedirectUri();
  const oauth2Client = createOAuth2Client(credentials, redirectUri);

  const url = oauth2Client.generateAuthUrl({
    access_type: "offline",
    scope: [
      "https://www.googleapis.com/auth/gmail.send",
      "https://www.googleapis.com/auth/gmail.readonly",
    ],
    prompt: "consent",
    state: workspaceId,
    redirect_uri: redirectUri,
  });

  res.json({ url, redirectUri });
});

// ---------------------------------------------------------------------------
// POST /api/gmail/auth/exchange
// ---------------------------------------------------------------------------
router.post("/auth/exchange", requireAuth, async (req: Request, res: Response) => {
  const { code, workspaceId, redirectUri } = req.body as {
    code?: string;
    workspaceId?: string;
    redirectUri?: string;
  };
  const logs: LogEntry[] = [];

  if (!code) {
    logs.push(log("error", "Missing authorization code"));
    res.status(400).json({ success: false, message: "Missing code", logs });
    return;
  }
  if (!workspaceId) {
    logs.push(log("error", "Missing workspaceId"));
    res.status(400).json({ success: false, message: "Missing workspaceId", logs });
    return;
  }

  const credentials = loadCredentials(req.user!.id, workspaceId);
  if (!credentials) {
    logs.push(log("error", "No credentials found — upload credentials.json first"));
    res.status(400).json({ success: false, message: "No credentials", logs });
    return;
  }

  // The redirect_uri used in getToken MUST match the one used in generateAuthUrl.
  // Accept it from the client (which received it from startAuth), falling back to
  // the server-computed value so the exchange always works even if the client
  // doesn't send it.
  const resolvedRedirectUri = redirectUri?.trim() || getOAuthRedirectUri();
  logs.push(log("info", `Using redirect_uri: ${resolvedRedirectUri}`));

  try {
    const oauth2Client = createOAuth2Client(credentials, resolvedRedirectUri);
    logs.push(log("info", "Exchanging authorization code for tokens…"));
    const { tokens } = await oauth2Client.getToken(code);
    saveToken(req.user!.id, workspaceId, tokens);
    logs.push(log("success", "Tokens saved successfully"));
    res.json({ success: true, message: "Authentication successful", logs });
  } catch (err) {
    const e = err as Error;
    logs.push(log("error", `Token exchange failed: ${e.message}`));
    res.json({ success: false, message: e.message, logs });
  }
});

// ---------------------------------------------------------------------------
// POST /api/gmail/auth/logout
// ---------------------------------------------------------------------------
router.post("/auth/logout", requireAuth, (req: Request, res: Response) => {
  const { workspaceId } = req.body as { workspaceId?: string };
  const logs: LogEntry[] = [];
  if (!workspaceId) {
    res.status(400).json({ success: false, message: "workspaceId is required", logs });
    return;
  }
  clearToken(req.user!.id, workspaceId);
  logs.push(log("info", `Token cleared for workspace "${workspaceId}"`));
  res.json({ success: true, message: "Signed out of Gmail", logs });
});

// ---------------------------------------------------------------------------
// GET /api/gmail/token/info?workspaceId=x
// ---------------------------------------------------------------------------
router.get("/token/info", requireAuth, async (req: Request, res: Response) => {
  const workspaceId = String(req.query.workspaceId ?? "");
  const logs: LogEntry[] = [];

  if (!workspaceId) {
    res.status(400).json({ email: "", logs: [log("error", "workspaceId is required")] });
    return;
  }

  const credentials = loadCredentials(req.user!.id, workspaceId);
  const token = loadToken(req.user!.id, workspaceId);

  if (!credentials || !token) {
    logs.push(log("error", "Not authenticated"));
    res.json({ email: "", logs });
    return;
  }

  try {
    const oauth2Client = createOAuth2Client(credentials);
    oauth2Client.setCredentials(token as Parameters<typeof oauth2Client.setCredentials>[0]);
    const gmail = google.gmail({ version: "v1", auth: oauth2Client });
    const profile = await gmail.users.getProfile({ userId: "me" });
    const email = profile.data.emailAddress ?? "Unknown";
    logs.push(log("success", `Authenticated as: ${email}`));
    res.json({ email, logs });
  } catch (err) {
    logs.push(log("error", (err as Error).message));
    res.json({ email: "", logs });
  }
});

// ---------------------------------------------------------------------------
// POST /api/gmail/test
// ---------------------------------------------------------------------------
router.post("/test", requireAuth, async (req: Request, res: Response) => {
  const { workspaceId } = req.body as { workspaceId?: string };
  const logs: LogEntry[] = [];

  if (!workspaceId) {
    res.status(400).json({ success: false, message: "workspaceId is required", logs });
    return;
  }

  const credentials = loadCredentials(req.user!.id, workspaceId);
  if (!credentials) {
    logs.push(log("error", "No credentials found"));
    res.json({ success: false, message: "No credentials loaded. Upload credentials first.", logs });
    return;
  }
  const token = loadToken(req.user!.id, workspaceId);
  if (!token) {
    logs.push(log("error", "No token found — authenticate first"));
    res.json({ success: false, message: "Not authenticated. Please sign in first.", logs });
    return;
  }

  try {
    const oauth2Client = createOAuth2Client(credentials);
    oauth2Client.setCredentials(token as Parameters<typeof oauth2Client.setCredentials>[0]);
    logs.push(log("info", "Gmail API request: GET /gmail/v1/users/me/profile"));

    const gmail = google.gmail({ version: "v1", auth: oauth2Client });
    const profileRes = await gmail.users.getProfile({ userId: "me" });

    logs.push(log("info", `HTTP Status: ${profileRes.status}`));
    const email = profileRes.data.emailAddress ?? "Unknown";
    const messagesTotal = profileRes.data.messagesTotal ?? null;
    logs.push(log("success", "Gmail API connection test PASSED"));
    logs.push(log("info", `Authenticated as: ${email}`));
    if (messagesTotal !== null) {
      logs.push(log("info", `Total messages in mailbox: ${messagesTotal.toLocaleString()}`));
    }

    res.json({ success: true, message: "Gmail API connection successful", details: { email, messagesTotal }, logs });
  } catch (err: unknown) {
    const e = err as Error & { response?: { status: number; statusText: string; data: unknown } };
    logs.push(log("error", `Connection test FAILED: ${e.message}`));
    if (e.response) {
      logs.push(log("error", `HTTP ${e.response.status} ${e.response.statusText}`));
      logs.push(log("error", `Response: ${JSON.stringify(e.response.data, null, 2)}`));
    }
    logs.push(log("error", `Stack:\n${e.stack ?? ""}`));
    res.json({ success: false, message: `Connection failed: ${e.message}`, logs });
  }
});

// ---------------------------------------------------------------------------
// POST /api/gmail/send  (single email)
// ---------------------------------------------------------------------------
router.post("/send", requireAuth, async (req: Request, res: Response) => {
  const logs: LogEntry[] = [];
  let httpStatus = 200;

  try {
    const { workspaceId, from, displayName, to, subject, body, attachmentBase64, attachmentFilename } = req.body as {
      workspaceId?: string;
      from?: string;
      displayName?: string;
      to?: string;
      subject?: string;
      body?: string;
      attachmentBase64?: string;
      attachmentFilename?: string;
    };

    if (!workspaceId || !from || !to) {
      res.status(400).json({ success: false, httpStatus: 400, logs: [log("error", "Missing required fields: workspaceId, from, to")] });
      return;
    }

    logs.push(log("info", `From: ${displayName ? `"${displayName}" <${from}>` : from}`));
    logs.push(log("info", `To: ${to}`));
    logs.push(log("info", `Subject: ${subject ?? "(none)"}`));

    const result = await sendGmailMessage(req.user!.id, workspaceId, {
      from, displayName, to,
      subject: subject ?? "",
      body: body ?? "",
      attachmentBase64,
      attachmentFilename,
    });

    httpStatus = 200;
    logs.push(log("success", `Sent successfully (message ID: ${result.messageId})`));
    res.json({ success: true, messageId: result.messageId, httpStatus, logs });
  } catch (err) {
    httpStatus = 500;
    logs.push(log("error", (err as Error).message));
    res.json({ success: false, messageId: null, httpStatus, logs });
  }
});

// ---------------------------------------------------------------------------
// POST /api/gmail/campaign/start
// ---------------------------------------------------------------------------
router.post("/campaign/start", requireAuth, async (req: Request, res: Response) => {
  try {
    const {
      workspaceId,
      from,
      senderDisplayName,
      subject,
      body,
      bodyLines,
      perRecipientBody,
      pdfHtml,
      attachmentFormat = "pdf",
      filenameTemplate,
      filenameLines,
      recipients,
      workers = 1,
      delayMs = 400,
    } = req.body as {
      workspaceId?: string;
      from?: string;
      senderDisplayName?: string;
      subject?: string;
      body?: string | null;
      bodyLines?: string[] | null;
      perRecipientBody?: Record<string, string> | null;
      pdfHtml?: string | null;
      attachmentFormat?: AttachmentFormat;
      filenameTemplate?: string | null;
      filenameLines?: string[] | null;
      recipients?: Array<{ email: string; name?: string | null }>;
      workers?: number;
      delayMs?: number;
    };

    if (!workspaceId || !from || !recipients?.length) {
      res.status(400).json({ error: "Missing required fields: workspaceId, from, recipients" });
      return;
    }

    const id = `c_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const ext = FORMAT_EXT[attachmentFormat] ?? ".pdf";
    const campaignDateStr = new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
    const campaignTimeStr = new Date().toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });

    let lineIndex = 0;
    let filenameLineIndex = 0;

    const items: QueueItem[] = recipients.map((r, i) => {
      const email = r.email.trim();
      const name = r.name?.trim() || email.split("@")[0];
      const vars = {
        ...buildVars(email, name ?? email),
        DATE: campaignDateStr,
        TIME: campaignTimeStr,
      };

      const bodyOverride = (perRecipientBody ?? {})[email.toLowerCase()];
      let baseBody = body ?? "";
      if (!bodyOverride && bodyLines?.length) {
        baseBody = bodyLines[lineIndex % bodyLines.length] ?? "";
        lineIndex++;
      }

      let activeFilenameTemplate = filenameTemplate?.trim() ?? "";
      if (filenameLines?.length) {
        activeFilenameTemplate = filenameLines[filenameLineIndex % filenameLines.length] ?? "";
        filenameLineIndex++;
      }

      return {
        id: `item_${i}`,
        email,
        name,
        vars,
        resolvedBody: applyTags(bodyOverride ?? baseBody, vars),
        resolvedSubject: applyTags(subject ?? "", vars),
        resolvedDisplayName: applyTags(senderDisplayName ?? "", vars),
        resolvedFilename: resolveFilename(activeFilenameTemplate, vars, ext),
        status: "pending",
        retries: 0,
      };
    });

    const campaign: Campaign = {
      id,
      userId: req.user!.id,
      workspaceId,
      storageKey: getStorageKey(req.user!.id, workspaceId),
      items,
      status: "preparing",
      stopRequested: false,
      workers: Math.max(1, Math.min(5, workers)),
      delayMs: Math.max(0, Math.min(30000, delayMs)),
      pausePromise: null,
      pauseResolve: null,
      startedAt: Date.now(),
      sentTimestamps: [],
      attachmentHtml: pdfHtml?.trim() ?? "",
      attachmentFormat,
      from,
      logs: [],
      sseListeners: new Set(),
    };

    _campaigns.set(id, campaign);

    // Fire-and-forget queue runner
    runCampaign(campaign).catch((err: unknown) => {
      const msg = (err as Error).message;
      _campaignLog(campaign, "error", `Fatal campaign error: ${msg}`);
      campaign.status = "done";
      _ssePush(campaign, { type: "done", error: msg, ...getCampaignStats(campaign) });
    });

    res.json({ campaignId: id });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/gmail/campaign/:campaignId/stream  (SSE)
// ---------------------------------------------------------------------------
router.get("/campaign/:campaignId/stream", requireAuth, (req: Request, res: Response) => {
  const campaign = _campaigns.get(String(req.params.campaignId));
  if (!campaign) {
    res.status(404).json({ error: "Campaign not found" });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  // Emit current state immediately for reconnecting clients
  res.write(`data: ${JSON.stringify({ type: "state", status: campaign.status, ...getCampaignStats(campaign) })}\n\n`);

  // Replay last 50 log entries
  campaign.logs.slice(-50).forEach((entry) => {
    res.write(`data: ${JSON.stringify({ type: "log", ...entry })}\n\n`);
  });

  const listener: SseListener = (data) => {
    try { res.write(data); } catch { /* client disconnected */ }
  };
  campaign.sseListeners.add(listener);

  // Keep-alive heartbeat
  const heartbeat = setInterval(() => {
    try { res.write(": heartbeat\n\n"); } catch { clearInterval(heartbeat); }
  }, 20_000);

  req.on("close", () => {
    clearInterval(heartbeat);
    campaign.sseListeners.delete(listener);
  });
});

// ---------------------------------------------------------------------------
// POST /api/gmail/campaign/:campaignId/pause
// ---------------------------------------------------------------------------
router.post("/campaign/:campaignId/pause", requireAuth, (req: Request, res: Response) => {
  const campaign = _campaigns.get(String(req.params.campaignId));
  if (!campaign) { res.status(404).json({ error: "Campaign not found" }); return; }
  if (campaign.status !== "running") {
    res.json({ success: true, message: `Campaign is already ${campaign.status}` });
    return;
  }

  campaign.status = "paused";
  campaign.pausePromise = new Promise<void>((resolve) => {
    campaign.pauseResolve = resolve;
  });
  _campaignLog(campaign, "warning", "Campaign paused by user");
  _ssePush(campaign, { type: "paused", reason: "user" });
  emitStats(campaign);
  res.json({ success: true, message: "Campaign paused" });
});

// ---------------------------------------------------------------------------
// POST /api/gmail/campaign/:campaignId/resume
// ---------------------------------------------------------------------------
router.post("/campaign/:campaignId/resume", requireAuth, (req: Request, res: Response) => {
  const campaign = _campaigns.get(String(req.params.campaignId));
  if (!campaign) { res.status(404).json({ error: "Campaign not found" }); return; }
  if (campaign.status !== "paused") {
    res.json({ success: true, message: `Campaign is ${campaign.status}, not paused` });
    return;
  }

  campaign.status = "running";
  if (campaign.pauseResolve) {
    campaign.pauseResolve();
    campaign.pausePromise = null;
    campaign.pauseResolve = null;
  }
  _campaignLog(campaign, "info", "Campaign resumed by user");
  _ssePush(campaign, { type: "resumed" });
  emitStats(campaign);
  res.json({ success: true, message: "Campaign resumed" });
});

// ---------------------------------------------------------------------------
// POST /api/gmail/campaign/:campaignId/stop
// ---------------------------------------------------------------------------
router.post("/campaign/:campaignId/stop", requireAuth, (req: Request, res: Response) => {
  const campaign = _campaigns.get(String(req.params.campaignId));
  if (!campaign) { res.status(404).json({ error: "Campaign not found" }); return; }
  if (campaign.status === "done" || campaign.status === "stopped") {
    res.json({ success: true, message: "Campaign already finished" });
    return;
  }

  campaign.status = "stopped";
  // Unblock any paused workers so they can exit
  if (campaign.pauseResolve) {
    campaign.pauseResolve();
    campaign.pausePromise = null;
    campaign.pauseResolve = null;
  }
  _campaignLog(campaign, "warning", "Campaign stopped by user");
  _ssePush(campaign, { type: "stopped", ...getCampaignStats(campaign) });
  res.json({ success: true, message: "Campaign stopped" });
});

// ---------------------------------------------------------------------------
// POST /api/gmail/bounces
// ---------------------------------------------------------------------------
router.post("/bounces", requireAuth, async (req: Request, res: Response) => {
  const { workspaceId, recipients } = req.body as {
    workspaceId?: string;
    recipients?: string[];
  };

  if (!workspaceId) {
    res.status(400).json({ error: "workspaceId is required" });
    return;
  }

  const credentials = loadCredentials(req.user!.id, workspaceId);
  const token = loadToken(req.user!.id, workspaceId);
  if (!credentials || !token) {
    res.status(400).json({ error: "Not authenticated" });
    return;
  }

  try {
    const oauth2Client = createOAuth2Client(credentials);
    oauth2Client.setCredentials(token as Parameters<typeof oauth2Client.setCredentials>[0]);
    const gmail = google.gmail({ version: "v1", auth: oauth2Client });

    const recipientSet = new Set((recipients ?? []).map((r) => r.toLowerCase()));
    const listRes = await gmail.users.messages.list({
      userId: "me",
      q: "from:mailer-daemon OR from:postmaster is:unread",
      maxResults: 50,
    });

    const msgStubs = listRes.data.messages ?? [];
    const bounced: Array<{ email: string; subject: string; receivedAt: string }> = [];
    const seenEmails = new Set<string>();

    for (const stub of msgStubs) {
      if (!stub.id) continue;
      try {
        const full = await gmail.users.messages.get({
          userId: "me",
          id: stub.id,
          format: "metadata",
          metadataHeaders: ["Subject", "Date"],
        });
        const headers = full.data.payload?.headers ?? [];
        const subject = headers.find((h) => h.name === "Subject")?.value ?? "";
        const date = headers.find((h) => h.name === "Date")?.value ?? "";
        const snippet = full.data.snippet ?? "";

        const emailRe = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
        const candidates = `${subject} ${snippet}`.match(emailRe) ?? [];
        for (const raw of candidates) {
          const lc = raw.toLowerCase();
          if (seenEmails.has(lc)) continue;
          if (recipientSet.size > 0 && !recipientSet.has(lc)) continue;
          seenEmails.add(lc);
          bounced.push({ email: lc, subject: subject.slice(0, 120), receivedAt: date });
        }
      } catch { /* skip */ }
    }

    const logs = [log("info", `Bounce scan: checked ${msgStubs.length} NDR message(s), found ${bounced.length} bounced address(es)`)];
    res.json({ bounced, count: bounced.length, scanned: msgStubs.length, logs });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

export default router;
