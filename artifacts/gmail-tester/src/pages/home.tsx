import { useState, useCallback, useEffect, useRef } from "react";
import { useAuth } from "@/context/auth-context";
import {
  useGetAuthStatus,
  useUploadCredentials,
  useStartAuth,
  useLogout,
  useGetTokenInfo,
  useTestConnection,
  getGetAuthStatusQueryKey,
  getGetTokenInfoQueryKey,
} from "@workspace/api-client-react";
import { type LogEntry, LogPanel } from "@/components/log-panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import {
  Mail,
  ShieldCheck,
  PowerOff,
  ClipboardPaste,
  UploadCloud,
  Copy,
  ChevronDown,
  Settings2,
  Tag,
  FileText,
  Paperclip,
  Send,
  TerminalSquare,
  Zap,
  KeyRound,
  Eye,
  X,
  LogOut,
  StopCircle,
  Pause,
  Play,
  Activity,
  Timer,
  CheckCircle2,
  XCircle,
  Clock,
  Gauge,
  Users,
} from "lucide-react";

// ─── Constants ───────────────────────────────────────────────────────────────
const WORKSPACE_ID = "default";

const TEMPLATE_TAGS = [
  "NAME", "FIRSTNAME", "LASTNAME", "EMAIL", "COMPANY",
  "INVOICE", "NUMBER", "AMOUNT", "DATE", "TIME", "RANDOM",
];

type AttachmentFormat = "pdf" | "docx" | "xlsx" | "pptx";
const FORMAT_LABELS: Record<AttachmentFormat, string> = { pdf: "PDF", docx: "DOCX", xlsx: "XLSX", pptx: "PPTX" };

type CampaignStatus = "idle" | "running" | "paused" | "stopped" | "done";

interface QueueStats {
  total: number;
  sent: number;
  failed: number;
  sending: number;
  retrying: number;
  pending: number;
  remaining: number;
  speed: number;
  eta: number;
}

interface ComposeState {
  senderDisplayName: string;
  to: string;
  subject: string;
  body: string;
  pdfHtml: string;
  attachmentFilenameTemplate: string;
  attachmentFormat: AttachmentFormat;
}

function defaultCompose(): ComposeState {
  return {
    senderDisplayName: "",
    to: "",
    subject: "",
    body: "",
    pdfHtml: "",
    attachmentFilenameTemplate: "",
    attachmentFormat: "pdf",
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function extractLogs(result: unknown): LogEntry[] {
  if (!result) return [];
  const r = result as Record<string, unknown>;
  if (Array.isArray(r.logs)) return r.logs as LogEntry[];
  const nested = (r as { response?: { data?: { logs?: unknown } } }).response?.data;
  if (nested && Array.isArray((nested as Record<string, unknown>).logs)) {
    return (nested as { logs: LogEntry[] }).logs;
  }
  return [];
}

function parseRecipients(text: string): string[] {
  return text.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);
}

function parseRecipientEntry(entry: string): { name?: string; email: string } {
  const m = entry.match(/^(.*?)<(.+)>$/);
  if (m) {
    const name = m[1].trim().replace(/^"|"$/g, "");
    return { name: name || undefined, email: m[2].trim() };
  }
  return { email: entry.trim() };
}

function formatEta(seconds: number): string {
  if (seconds <= 0) return "—";
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m < 60) return `${m}m ${s}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// ─── Main Component ───────────────────────────────────────────────────────────
export function Home() {
  const { user, logout: appLogout } = useAuth();
  const { toast } = useToast();

  // ── Logs ──────────────────────────────────────────────────────────────────
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const appendLogs = useCallback((entries: LogEntry[]) => {
    setLogs((prev) => [...prev, ...entries]);
  }, []);
  const clearLogs = useCallback(() => setLogs([]), []);

  // ── Compose state ─────────────────────────────────────────────────────────
  const [compose, setCompose] = useState<ComposeState>(defaultCompose());
  const updateCompose = useCallback((key: keyof ComposeState, value: string) => {
    setCompose((prev) => ({ ...prev, [key]: value }));
  }, []);

  // Per-recipient body map (email → body override)
  const [perRecipientBody, setPerRecipientBody] = useState<Record<string, string>>({});
  // Multiple body lines (one per recipient, cycling)
  const [bodyLines, setBodyLines] = useState<string[] | null>(null);
  // Multiple filename lines
  const [filenameLines, setFilenameLines] = useState<string[] | null>(null);

  // ── Campaign settings ─────────────────────────────────────────────────────
  const [campaignWorkers, setCampaignWorkers] = useState(1);
  const [campaignDelayMs, setCampaignDelayMs] = useState(400);

  // ── Campaign / queue state ────────────────────────────────────────────────
  const [campaignId, setCampaignId] = useState<string | null>(null);
  const [campaignStatus, setCampaignStatus] = useState<CampaignStatus>("idle");
  const [queueStats, setQueueStats] = useState<QueueStats | null>(null);
  const [campaignRecipients, setCampaignRecipients] = useState<string[]>([]);
  const eventSourceRef = useRef<EventSource | null>(null);

  // ── Auth state ────────────────────────────────────────────────────────────
  const [authEmail, setAuthEmail] = useState<string | null>(null);
  const [isPolling, setIsPolling] = useState(false);

  // ── Cursor tracking for tag insertion ─────────────────────────────────────
  type FocusField = "senderDisplayName" | "subject" | "body" | "pdfHtml" | "attachmentFilenameTemplate";
  const lastFocusRef = useRef<FocusField>("body");
  const senderNameInputRef = useRef<HTMLInputElement>(null);
  const subjectInputRef = useRef<HTMLInputElement>(null);
  const bodyTextareaRef = useRef<HTMLTextAreaElement>(null);
  const pdfHtmlTextareaRef = useRef<HTMLTextAreaElement>(null);
  const filenameInputRef = useRef<HTMLInputElement>(null);
  const credentialsFileInputRef = useRef<HTMLInputElement>(null);
  const bodyFileInputRef = useRef<HTMLInputElement>(null);
  const perRecipientFileInputRef = useRef<HTMLInputElement>(null);
  const filenameFileInputRef = useRef<HTMLInputElement>(null);

  // ── PDF preview ───────────────────────────────────────────────────────────
  const [pdfPreviewOpen, setPdfPreviewOpen] = useState(false);
  const [previewRecipientIndex, setPreviewRecipientIndex] = useState(0);

  // ── Credentials drag-over ────────────────────────────────────────────────
  const [isDragOver, setIsDragOver] = useState(false);

  // Clean up SSE on unmount
  useEffect(() => () => { eventSourceRef.current?.close(); }, []);

  // ── API hooks ─────────────────────────────────────────────────────────────
  const { data: authStatus, refetch: refetchAuth } = useGetAuthStatus(
    { workspaceId: WORKSPACE_ID },
    {
      query: {
        refetchInterval: isPolling ? 3000 : false,
        queryKey: getGetAuthStatusQueryKey({ workspaceId: WORKSPACE_ID }),
      },
    },
  );

  useEffect(() => {
    if (isPolling && authStatus?.authenticated) {
      setIsPolling(false);
      toast({ title: "Authentication successful" });
    }
  }, [authStatus?.authenticated, isPolling, toast]);

  const isAuth = !!authStatus?.authenticated;
  const hasCreds = !!authStatus?.hasCredentials;

  const { refetch: getTokenInfo, isFetching: isGettingToken } = useGetTokenInfo(
    { workspaceId: WORKSPACE_ID },
    { query: { enabled: false, queryKey: getGetTokenInfoQueryKey({ workspaceId: WORKSPACE_ID }) } },
  );

  useEffect(() => {
    if (isAuth && !authEmail) {
      getTokenInfo().then((res) => {
        if (res.data) {
          appendLogs(res.data.logs);
          setAuthEmail(res.data.email);
        }
      });
    }
    if (!isAuth) setAuthEmail(null);
  }, [isAuth]); // eslint-disable-line react-hooks/exhaustive-deps

  const uploadCreds = useUploadCredentials({
    mutation: {
      onSuccess: (data) => {
        appendLogs(data.logs ?? []);
        if (data.success) {
          toast({ title: "Credentials saved" });
          void refetchAuth();
        } else {
          toast({ title: data.message, variant: "destructive" });
        }
      },
      onError: (err) => {
        appendLogs(extractLogs(err));
        toast({ title: "Upload failed", variant: "destructive" });
      },
    },
  });

  const { refetch: startAuth, isFetching: isStartingAuth } = useStartAuth(
    { workspaceId: WORKSPACE_ID },
    { query: { enabled: false, queryKey: getStartAuthQueryKey({ workspaceId: WORKSPACE_ID }) } },
  );

  const logoutMutation = useLogout({
    mutation: {
      onSuccess: (data) => {
        appendLogs(data.logs ?? []);
        setAuthEmail(null);
        void refetchAuth();
        toast({ title: "Signed out of Gmail" });
      },
    },
  });

  const testConn = useTestConnection({
    mutation: {
      onSuccess: (data) => {
        appendLogs(data.logs ?? []);
        if (data.success) {
          toast({ title: "Connection test passed" });
        } else {
          toast({ title: "Connection test failed", variant: "destructive" });
        }
      },
      onError: (err) => {
        appendLogs(extractLogs(err));
        toast({ title: "Test failed", variant: "destructive" });
      },
    },
  });

  // ── Credentials upload handlers ───────────────────────────────────────────
  const handleCredentialsFile = useCallback(
    (file: File) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        try {
          const json = JSON.parse(e.target?.result as string) as Record<string, unknown>;
          uploadCreds.mutate({ data: { workspaceId: WORKSPACE_ID, credentials: json } });
        } catch {
          toast({ title: "Invalid JSON file", variant: "destructive" });
        }
      };
      reader.readAsText(file);
    },
    [uploadCreds, toast],
  );

  const handleCredentialsPaste = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText();
      const json = JSON.parse(text) as Record<string, unknown>;
      uploadCreds.mutate({ data: { workspaceId: WORKSPACE_ID, credentials: json } });
    } catch {
      toast({ title: "Clipboard does not contain valid JSON", variant: "destructive" });
    }
  }, [uploadCreds, toast]);

  // ── Tag insertion ─────────────────────────────────────────────────────────
  const insertTagAtCursor = useCallback(
    (tag: string) => {
      const insert = `#${tag}#`;
      const fieldMap: Record<FocusField, React.RefObject<HTMLElement | null>> = {
        senderDisplayName: senderNameInputRef,
        subject: subjectInputRef,
        body: bodyTextareaRef,
        pdfHtml: pdfHtmlTextareaRef,
        attachmentFilenameTemplate: filenameInputRef,
      };
      const el = fieldMap[lastFocusRef.current]?.current as HTMLInputElement | HTMLTextAreaElement | null;
      if (el) {
        const start = el.selectionStart ?? el.value.length;
        const end = el.selectionEnd ?? el.value.length;
        const newVal = el.value.slice(0, start) + insert + el.value.slice(end);
        const key = lastFocusRef.current;
        updateCompose(key, newVal);
        requestAnimationFrame(() => {
          el.focus();
          el.setSelectionRange(start + insert.length, start + insert.length);
        });
      }
    },
    [updateCompose],
  );

  // ── Body file import ──────────────────────────────────────────────────────
  const handleImportTxt = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (ev) => {
        const text = (ev.target?.result as string) ?? "";
        const lines = text.split(/\r?\n/).filter((l) => l.trim());
        if (lines.length === 1) {
          updateCompose("body", lines[0]);
        } else {
          setBodyLines(lines);
          toast({ title: `${lines.length} body lines loaded` });
        }
      };
      reader.readAsText(file);
      e.target.value = "";
    },
    [updateCompose, toast],
  );

  // Per-recipient body files
  const handleImportPerRecipientTxt = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      if (!files.length) return;
      const updates: Record<string, string> = {};
      let loaded = 0;
      files.forEach((file) => {
        const email = file.name.replace(/\.txt$/i, "").toLowerCase();
        const reader = new FileReader();
        reader.onload = (ev) => {
          updates[email] = (ev.target?.result as string) ?? "";
          loaded++;
          if (loaded === files.length) {
            setPerRecipientBody((prev) => ({ ...prev, ...updates }));
            toast({ title: `${files.length} per-recipient body file(s) loaded` });
          }
        };
        reader.readAsText(file);
      });
      e.target.value = "";
    },
    [toast],
  );

  // Filename lines import
  const handleImportFilenameLines = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (ev) => {
        const lines = ((ev.target?.result as string) ?? "").split(/\r?\n/).filter((l) => l.trim());
        setFilenameLines(lines);
        toast({ title: `${lines.length} filename lines loaded` });
      };
      reader.readAsText(file);
      e.target.value = "";
    },
    [toast],
  );

  // ── Campaign / queue ──────────────────────────────────────────────────────
  const recipients = parseRecipients(compose.to);

  const openSseStream = useCallback((id: string) => {
    eventSourceRef.current?.close();
    const sseToken = localStorage.getItem("app_token") ?? "";
    const es = new EventSource(
      `/api/gmail/campaign/${id}/stream?token=${encodeURIComponent(sseToken)}`,
    );
    eventSourceRef.current = es;

    es.onmessage = (e) => {
      const event = JSON.parse(e.data as string) as Record<string, unknown>;
      switch (event.type) {
        case "state":
          setCampaignStatus(event.status as CampaignStatus);
          setQueueStats({
            total: Number(event.total ?? 0),
            sent: Number(event.sent ?? 0),
            failed: Number(event.failed ?? 0),
            sending: Number(event.sending ?? 0),
            retrying: Number(event.retrying ?? 0),
            pending: Number(event.pending ?? 0),
            remaining: Number(event.remaining ?? 0),
            speed: Number(event.speed ?? 0),
            eta: Number(event.eta ?? 0),
          });
          break;
        case "stats":
          setQueueStats({
            total: Number(event.total ?? 0),
            sent: Number(event.sent ?? 0),
            failed: Number(event.failed ?? 0),
            sending: Number(event.sending ?? 0),
            retrying: Number(event.retrying ?? 0),
            pending: Number(event.pending ?? 0),
            remaining: Number(event.remaining ?? 0),
            speed: Number(event.speed ?? 0),
            eta: Number(event.eta ?? 0),
          });
          break;
        case "paused":
          setCampaignStatus("paused");
          break;
        case "resumed":
        case "started":
          setCampaignStatus("running");
          break;
        case "stopped":
          setCampaignStatus("stopped");
          break;
        case "done":
          setCampaignStatus("done");
          es.close();
          break;
        case "log":
          appendLogs([{
            level: event.level as LogEntry["level"],
            message: event.message as string,
            timestamp: event.timestamp as string,
          }]);
          break;
      }
    };
    es.onerror = () => { /* ignore reconnect errors */ };
  }, [appendLogs]);

  const handleStartCampaign = async () => {
    if (!authEmail) {
      toast({ title: "Sign in to Gmail first", variant: "destructive" });
      return;
    }
    if (recipients.length === 0) {
      toast({ title: "Enter at least one recipient", variant: "destructive" });
      return;
    }

    const parsedRecipients = recipients.map((raw) => {
      const { name, email } = parseRecipientEntry(raw);
      return { email, name: name ?? null };
    });

    setCampaignStatus("running");
    setQueueStats(null);
    setCampaignRecipients(parsedRecipients.map((r) => r.email));

    try {
      const appToken = localStorage.getItem("app_token");
      const res = await fetch("/api/gmail/campaign/start", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(appToken ? { Authorization: `Bearer ${appToken}` } : {}),
        },
        body: JSON.stringify({
          workspaceId: WORKSPACE_ID,
          from: authEmail,
          senderDisplayName: compose.senderDisplayName || undefined,
          subject: compose.subject,
          body: compose.body,
          bodyLines: bodyLines ?? undefined,
          perRecipientBody: Object.keys(perRecipientBody).length > 0 ? perRecipientBody : undefined,
          pdfHtml: compose.pdfHtml || undefined,
          attachmentFormat: compose.attachmentFormat,
          filenameTemplate: filenameLines ? undefined : (compose.attachmentFilenameTemplate || undefined),
          filenameLines: filenameLines ?? undefined,
          recipients: parsedRecipients,
          workers: campaignWorkers,
          delayMs: campaignDelayMs,
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((err as { error?: string }).error ?? `HTTP ${res.status}`);
      }

      const { campaignId: id } = (await res.json()) as { campaignId: string };
      setCampaignId(id);
      openSseStream(id);
    } catch (err) {
      setCampaignStatus("idle");
      toast({ title: (err as Error).message, variant: "destructive" });
    }
  };

  const handlePause = async () => {
    if (!campaignId) return;
    const appToken = localStorage.getItem("app_token");
    await fetch(`/api/gmail/campaign/${campaignId}/pause`, {
      method: "POST",
      headers: { ...(appToken ? { Authorization: `Bearer ${appToken}` } : {}) },
    });
    setCampaignStatus("paused");
  };

  const handleResume = async () => {
    if (!campaignId) return;
    const appToken = localStorage.getItem("app_token");
    await fetch(`/api/gmail/campaign/${campaignId}/resume`, {
      method: "POST",
      headers: { ...(appToken ? { Authorization: `Bearer ${appToken}` } : {}) },
    });
    setCampaignStatus("running");
  };

  const handleStop = async () => {
    if (!campaignId) return;
    const appToken = localStorage.getItem("app_token");
    await fetch(`/api/gmail/campaign/${campaignId}/stop`, {
      method: "POST",
      headers: { ...(appToken ? { Authorization: `Bearer ${appToken}` } : {}) },
    });
    eventSourceRef.current?.close();
    setCampaignStatus("stopped");
  };

  const isRunning = campaignStatus === "running" || campaignStatus === "paused";
  const progressPct =
    queueStats && queueStats.total > 0
      ? Math.round(((queueStats.sent + queueStats.failed) / queueStats.total) * 100)
      : 0;

  // ── PDF preview helpers ───────────────────────────────────────────────────
  const sampleVars: Record<string, string> = {
    NAME: "Jane Doe", FIRSTNAME: "Jane", LASTNAME: "Doe", EMAIL: "jane@example.com",
    COMPANY: "Acme", INVOICE: "12345-ABCD-6789", NUMBER: "529458294727",
    AMOUNT: "$199.99", DATE: new Date().toLocaleDateString(), TIME: "10:00 AM", RANDOM: "X7K2Q1",
  };

  const isRealPreviewRecipient = previewRecipientIndex < recipients.length;
  const previewEntry = isRealPreviewRecipient
    ? parseRecipientEntry(recipients[previewRecipientIndex])
    : { email: sampleVars.EMAIL, name: sampleVars.NAME };

  const previewVars = isRealPreviewRecipient ? {
    ...sampleVars,
    EMAIL: previewEntry.email,
    NAME: previewEntry.name ?? previewEntry.email.split("@")[0],
  } : sampleVars;

  function applyTags(text: string, vars: Record<string, string>): string {
    let out = text;
    for (const [k, v] of Object.entries(vars)) out = out.split(`#${k}#`).join(v);
    return out;
  }

  const pdfPreviewHtml = applyTags(compose.pdfHtml, previewVars);

  // ─────────────────────────────────────────────────────────────────────────
  return (
    <div className="min-h-screen bg-background flex flex-col">
      {/* Header */}
      <header className="border-b border-border bg-card/80 backdrop-blur-sm sticky top-0 z-20">
        <div className="max-w-screen-xl mx-auto px-4 h-14 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center">
              <Mail className="w-4 h-4 text-primary" />
            </div>
            <span className="font-semibold text-sm tracking-tight">Gmail Sender</span>
          </div>

          <div className="flex items-center gap-3">
            {/* Gmail auth badge */}
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-border bg-card text-xs">
              {isAuth ? (
                <>
                  <ShieldCheck className="w-3.5 h-3.5 text-green-500" />
                  <span className="text-foreground/80 font-mono truncate max-w-[160px]">{authEmail ?? "Authenticated"}</span>
                </>
              ) : (
                <>
                  <PowerOff className="w-3.5 h-3.5 text-muted-foreground" />
                  <span className="text-muted-foreground">Not connected</span>
                </>
              )}
            </div>

            {isAuth && (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 text-xs text-muted-foreground"
                onClick={() => logoutMutation.mutate({ data: { workspaceId: WORKSPACE_ID } })}
              >
                <PowerOff className="w-3.5 h-3.5 mr-1" /> Disconnect
              </Button>
            )}

            <div className="h-4 w-px bg-border" />
            <span className="text-xs text-muted-foreground">{user?.username}</span>
            <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={appLogout}>
              <LogOut className="w-3.5 h-3.5" />
            </Button>
          </div>
        </div>
      </header>

      {/* Main layout */}
      <div className="flex-1 max-w-screen-xl mx-auto w-full px-4 py-6 grid grid-cols-1 lg:grid-cols-[1fr_420px] gap-6">
        {/* Left column */}
        <div className="space-y-4 min-w-0">

          {/* ── Setup section ── */}
          <Collapsible defaultOpen={!hasCreds}>
            <div className="rounded-xl border border-border bg-card overflow-hidden">
              <CollapsibleTrigger className="w-full flex items-center justify-between px-4 py-3 hover:bg-accent/30 transition-colors">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <KeyRound className="w-4 h-4 text-primary" />
                  Gmail Setup
                  {hasCreds && isAuth && (
                    <Badge variant="outline" className="text-[10px] text-green-500 border-green-500/30 ml-1">Connected</Badge>
                  )}
                  {hasCreds && !isAuth && (
                    <Badge variant="outline" className="text-[10px] text-yellow-500 border-yellow-500/30 ml-1">Needs auth</Badge>
                  )}
                  {!hasCreds && (
                    <Badge variant="outline" className="text-[10px] text-muted-foreground ml-1">Setup required</Badge>
                  )}
                </div>
                <ChevronDown className="w-4 h-4 text-muted-foreground" />
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className="px-4 pb-4 space-y-3 border-t border-border pt-3">
                  {/* Credentials upload */}
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">Upload your Google OAuth credentials JSON file</p>
                    <div
                      className={`relative border-2 border-dashed rounded-lg p-4 text-center transition-colors cursor-pointer ${
                        isDragOver ? "border-primary bg-primary/5" : "border-border hover:border-border/80"
                      }`}
                      onDragOver={(e) => { e.preventDefault(); setIsDragOver(true); }}
                      onDragLeave={() => setIsDragOver(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setIsDragOver(false);
                        const file = e.dataTransfer.files[0];
                        if (file) handleCredentialsFile(file);
                      }}
                      onClick={() => credentialsFileInputRef.current?.click()}
                    >
                      <UploadCloud className="w-5 h-5 mx-auto mb-1 text-muted-foreground" />
                      <p className="text-xs text-muted-foreground">
                        Drop credentials.json here or <span className="text-primary">browse</span>
                      </p>
                      <input
                        ref={credentialsFileInputRef}
                        type="file"
                        accept=".json,application/json"
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) handleCredentialsFile(f);
                          e.target.value = "";
                        }}
                      />
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      className="w-full h-8 text-xs"
                      onClick={handleCredentialsPaste}
                      disabled={uploadCreds.isPending}
                    >
                      <ClipboardPaste className="w-3.5 h-3.5 mr-1.5" /> Paste JSON from clipboard
                    </Button>
                  </div>

                  {/* OAuth buttons */}
                  {hasCreds && (
                    <div className="flex gap-2 flex-wrap">
                      <Button
                        size="sm"
                        className="flex-1 h-8 text-xs"
                        disabled={isStartingAuth}
                        onClick={async () => {
                          const res = await startAuth();
                          if (res.data?.url) {
                            // Store the redirect URI so the /callback page can
                            // pass it back to the exchange endpoint — Google
                            // requires it to match the value used in generateAuthUrl.
                            if (res.data.redirectUri) {
                              localStorage.setItem("oauth_redirect_uri", res.data.redirectUri);
                            }
                            window.open(res.data.url, "_blank", "width=600,height=700");
                            setIsPolling(true);
                          }
                        }}
                      >
                        <Zap className="w-3.5 h-3.5 mr-1.5" />
                        {isAuth ? "Re-authenticate" : "Connect Google Account"}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        disabled={!isAuth || testConn.isPending}
                        onClick={() => testConn.mutate({ data: { workspaceId: WORKSPACE_ID } })}
                      >
                        <ShieldCheck className="w-3.5 h-3.5 mr-1.5" /> Test
                      </Button>
                    </div>
                  )}

                  {isPolling && (
                    <p className="text-xs text-muted-foreground animate-pulse text-center">
                      Waiting for Google sign-in…
                    </p>
                  )}
                </div>
              </CollapsibleContent>
            </div>
          </Collapsible>

          {/* ── Compose form ── */}
          <div className="rounded-xl border border-border bg-card overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-3 border-b border-border">
              <Mail className="w-4 h-4 text-primary" />
              <span className="text-sm font-medium">Compose</span>
            </div>

            <div className="p-4 space-y-3">
              {/* Sender Display Name */}
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground">
                  Sender Display Name <span className="text-muted-foreground/60 font-normal">(optional — tags like #NAME# work here)</span>
                </label>
                <Input
                  ref={senderNameInputRef}
                  value={compose.senderDisplayName}
                  onFocus={() => (lastFocusRef.current = "senderDisplayName")}
                  onChange={(e) => updateCompose("senderDisplayName", e.target.value)}
                  placeholder="e.g. Acme Support"
                />
              </div>

              {/* To */}
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground">To (recipients)</label>
                <Textarea
                  value={compose.to}
                  onChange={(e) => updateCompose("to", e.target.value)}
                  placeholder={"email1@example.com\nemail2@example.com\nJohn Doe <john@example.com>"}
                  className="h-20 text-sm font-mono resize-none"
                />
                <p className="text-[11px] text-muted-foreground">
                  Newline, comma, or semicolon separated. Supports{" "}
                  <code className="font-mono">Name &lt;email&gt;</code> format.
                </p>
              </div>

              {/* Template tags */}
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide flex items-center gap-1">
                  <Tag className="w-3 h-3" /> Tags:
                </span>
                {TEMPLATE_TAGS.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => insertTagAtCursor(tag)}
                    className="text-[11px] font-mono px-1.5 py-0.5 rounded border border-border bg-muted/50 text-foreground/80 hover:bg-muted transition-colors"
                  >
                    #{tag}#
                  </button>
                ))}
              </div>

              {/* Subject */}
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground">Subject</label>
                <Input
                  ref={subjectInputRef}
                  value={compose.subject}
                  onFocus={() => (lastFocusRef.current = "subject")}
                  onChange={(e) => updateCompose("subject", e.target.value)}
                  placeholder="Test Subject #DATE#"
                />
              </div>

              {/* Body */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-muted-foreground">Body</label>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => bodyFileInputRef.current?.click()}
                    className="h-7 text-xs"
                  >
                    <FileText className="w-3.5 h-3.5 mr-1.5" /> Import TXT
                  </Button>
                  <input
                    ref={bodyFileInputRef}
                    type="file"
                    accept=".txt,text/plain"
                    className="hidden"
                    onChange={handleImportTxt}
                  />
                </div>
                <Textarea
                  ref={bodyTextareaRef}
                  value={compose.body}
                  onFocus={() => (lastFocusRef.current = "body")}
                  onChange={(e) => updateCompose("body", e.target.value)}
                  placeholder="Hello #NAME#, ..."
                  className="h-32 text-sm resize-none"
                />
                {bodyLines && (
                  <div className="flex items-center justify-between">
                    <Badge variant="secondary" className="text-[11px]">
                      {bodyLines.length} body lines loaded — cycling per recipient
                    </Badge>
                    <button
                      type="button"
                      onClick={() => setBodyLines(null)}
                      className="text-[11px] text-muted-foreground underline hover:text-foreground"
                    >
                      Clear
                    </button>
                  </div>
                )}
                <p className="text-[11px] text-muted-foreground">
                  Or{" "}
                  <button
                    type="button"
                    onClick={() => perRecipientFileInputRef.current?.click()}
                    className="underline hover:text-foreground"
                  >
                    import per-recipient .txt files
                  </button>{" "}
                  (name each file after the recipient email).
                </p>
                <input
                  ref={perRecipientFileInputRef}
                  type="file"
                  accept=".txt,text/plain"
                  multiple
                  className="hidden"
                  onChange={handleImportPerRecipientTxt}
                />
                {Object.keys(perRecipientBody).length > 0 && (
                  <div className="flex items-center justify-between">
                    <Badge variant="secondary" className="text-[11px]">
                      {Object.keys(perRecipientBody).length} per-recipient body overrides loaded
                    </Badge>
                    <button
                      type="button"
                      onClick={() => setPerRecipientBody({})}
                      className="text-[11px] text-muted-foreground underline hover:text-foreground"
                    >
                      Clear
                    </button>
                  </div>
                )}
              </div>

              {/* Attachment */}
              <Collapsible>
                <CollapsibleTrigger className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors">
                  <Paperclip className="w-3.5 h-3.5" />
                  Attachment (optional)
                  <ChevronDown className="w-3 h-3" />
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <div className="mt-2 space-y-3 pl-2 border-l-2 border-border">
                    {/* Format picker */}
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[11px] text-muted-foreground">Format:</span>
                      {(["pdf", "docx", "xlsx", "pptx"] as AttachmentFormat[]).map((fmt) => (
                        <button
                          key={fmt}
                          type="button"
                          onClick={() => updateCompose("attachmentFormat", fmt)}
                          className={`text-[11px] px-2 py-0.5 rounded border font-mono transition-colors ${
                            compose.attachmentFormat === fmt
                              ? "border-primary bg-primary/10 text-primary"
                              : "border-border text-muted-foreground hover:border-border/80"
                          }`}
                        >
                          {FORMAT_LABELS[fmt]}
                        </button>
                      ))}
                    </div>

                    {/* HTML body */}
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-muted-foreground">
                        HTML content for attachment
                      </label>
                      <Textarea
                        ref={pdfHtmlTextareaRef}
                        value={compose.pdfHtml}
                        onFocus={() => (lastFocusRef.current = "pdfHtml")}
                        onChange={(e) => updateCompose("pdfHtml", e.target.value)}
                        placeholder="<h1>Hello #NAME#</h1><p>Invoice: #INVOICE#</p>"
                        className="h-24 text-xs font-mono resize-none"
                      />
                      {compose.pdfHtml.trim() && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs"
                          onClick={() => setPdfPreviewOpen(true)}
                        >
                          <Eye className="w-3.5 h-3.5 mr-1.5" /> Preview
                        </Button>
                      )}
                    </div>

                    {/* Filename template */}
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-muted-foreground">
                        Filename template{" "}
                        <span className="font-normal text-muted-foreground/60">(optional, tags supported)</span>
                      </label>
                      <div className="flex gap-2">
                        <Input
                          ref={filenameInputRef}
                          value={compose.attachmentFilenameTemplate}
                          onFocus={() => (lastFocusRef.current = "attachmentFilenameTemplate")}
                          onChange={(e) => updateCompose("attachmentFilenameTemplate", e.target.value)}
                          placeholder="invoice_#INVOICE#"
                          className="text-xs font-mono"
                        />
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-9 text-xs shrink-0"
                          onClick={() => filenameFileInputRef.current?.click()}
                        >
                          <FileText className="w-3.5 h-3.5" />
                        </Button>
                        <input
                          ref={filenameFileInputRef}
                          type="file"
                          accept=".txt"
                          className="hidden"
                          onChange={handleImportFilenameLines}
                        />
                      </div>
                      {filenameLines && (
                        <div className="flex items-center justify-between">
                          <Badge variant="secondary" className="text-[11px]">
                            {filenameLines.length} filename lines loaded
                          </Badge>
                          <button
                            type="button"
                            onClick={() => setFilenameLines(null)}
                            className="text-[11px] text-muted-foreground underline hover:text-foreground"
                          >
                            Clear
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </CollapsibleContent>
              </Collapsible>
            </div>
          </div>

          {/* ── Campaign settings ── */}
          <div className="rounded-xl border border-border bg-card overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-3 border-b border-border">
              <Settings2 className="w-4 h-4 text-primary" />
              <span className="text-sm font-medium">Campaign Settings</span>
            </div>
            <div className="p-4 space-y-4">
              <div className="grid grid-cols-2 gap-4">
                {/* Workers */}
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground flex items-center gap-1">
                    <Users className="w-3.5 h-3.5" /> Concurrent workers
                    <span className="text-muted-foreground/60 font-normal">(1–5)</span>
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={5}
                    value={campaignWorkers}
                    onChange={(e) => setCampaignWorkers(Math.max(1, Math.min(5, Number(e.target.value))))}
                    className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm font-mono focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    disabled={isRunning}
                  />
                  <p className="text-[11px] text-muted-foreground">
                    1 = safest (sequential), up to 5 for speed
                  </p>
                </div>

                {/* Delay */}
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground flex items-center gap-1">
                    <Timer className="w-3.5 h-3.5" /> Delay between sends (ms)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={30000}
                    step={100}
                    value={campaignDelayMs}
                    onChange={(e) => setCampaignDelayMs(Math.max(0, Math.min(30000, Number(e.target.value))))}
                    className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm font-mono focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    disabled={isRunning}
                  />
                  <p className="text-[11px] text-muted-foreground">
                    Recommended: 300–500ms to avoid quota errors
                  </p>
                </div>
              </div>

              {/* Start button */}
              <Button
                className="w-full"
                size="lg"
                disabled={!isAuth || recipients.length === 0 || isRunning}
                onClick={handleStartCampaign}
              >
                <Send className="w-4 h-4 mr-2" />
                {isRunning
                  ? "Campaign Running…"
                  : `Send to ${recipients.length || "0"} recipient${recipients.length !== 1 ? "s" : ""}`}
              </Button>
              {!isAuth && (
                <p className="text-xs text-center text-muted-foreground">
                  Connect your Google account first
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Right column */}
        <div className="space-y-4 flex flex-col min-h-0">
          {/* ── Queue stats panel ── */}
          {(isRunning || campaignStatus === "done" || campaignStatus === "stopped") && queueStats && (
            <div className="rounded-xl border border-border bg-card overflow-hidden">
              <div className="px-4 py-3 border-b border-border flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Activity className="w-4 h-4 text-primary" />
                  <span className="text-sm font-medium">Queue Status</span>
                </div>
                {/* Status badge */}
                <Badge
                  variant="outline"
                  className={
                    campaignStatus === "running"
                      ? "text-green-400 border-green-400/30"
                      : campaignStatus === "paused"
                        ? "text-yellow-400 border-yellow-400/30"
                        : campaignStatus === "done"
                          ? "text-blue-400 border-blue-400/30"
                          : "text-muted-foreground"
                  }
                >
                  {campaignStatus === "running" && <span className="w-1.5 h-1.5 rounded-full bg-green-400 mr-1.5 animate-pulse inline-block" />}
                  {campaignStatus.charAt(0).toUpperCase() + campaignStatus.slice(1)}
                </Badge>
              </div>

              <div className="p-4 space-y-4">
                {/* Progress bar */}
                <div className="space-y-1.5">
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <span>{progressPct}% complete</span>
                    <span>{queueStats.sent + queueStats.failed} / {queueStats.total}</span>
                  </div>
                  <div className="h-2 rounded-full bg-muted overflow-hidden">
                    <div
                      className="h-full rounded-full bg-primary transition-all duration-500"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                </div>

                {/* Stats grid */}
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { label: "Total", value: queueStats.total, icon: <TerminalSquare className="w-3 h-3" />, color: "text-foreground" },
                    { label: "Sent", value: queueStats.sent, icon: <CheckCircle2 className="w-3 h-3" />, color: "text-green-400" },
                    { label: "Failed", value: queueStats.failed, icon: <XCircle className="w-3 h-3" />, color: "text-red-400" },
                    { label: "Pending", value: queueStats.pending, icon: <Clock className="w-3 h-3" />, color: "text-muted-foreground" },
                    { label: "Speed", value: `${queueStats.speed}/min`, icon: <Gauge className="w-3 h-3" />, color: "text-blue-400" },
                    { label: "ETA", value: formatEta(queueStats.eta), icon: <Timer className="w-3 h-3" />, color: "text-yellow-400" },
                  ].map(({ label, value, icon, color }) => (
                    <div key={label} className="rounded-lg border border-border bg-muted/30 p-2.5 text-center">
                      <div className={`flex items-center justify-center gap-1 text-[10px] text-muted-foreground mb-1 ${color}`}>
                        {icon}
                        <span>{label}</span>
                      </div>
                      <div className={`text-lg font-bold font-mono tabular-nums ${color}`}>{value}</div>
                    </div>
                  ))}
                </div>

                {/* Retrying indicator */}
                {queueStats.retrying > 0 && (
                  <div className="flex items-center gap-2 text-xs text-yellow-400 bg-yellow-400/10 border border-yellow-400/20 rounded-lg px-3 py-2">
                    <Activity className="w-3.5 h-3.5 animate-pulse" />
                    {queueStats.retrying} email{queueStats.retrying !== 1 ? "s" : ""} retrying after rate limit…
                  </div>
                )}

                {/* Controls */}
                {isRunning && (
                  <div className="flex gap-2">
                    {campaignStatus === "running" && (
                      <Button size="sm" variant="outline" className="flex-1 h-8 text-xs" onClick={handlePause}>
                        <Pause className="w-3.5 h-3.5 mr-1.5" /> Pause
                      </Button>
                    )}
                    {campaignStatus === "paused" && (
                      <Button size="sm" variant="outline" className="flex-1 h-8 text-xs text-green-400 border-green-400/30 hover:bg-green-400/10" onClick={handleResume}>
                        <Play className="w-3.5 h-3.5 mr-1.5" /> Resume
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-8 text-xs text-destructive border-destructive/30 hover:bg-destructive/10"
                      onClick={handleStop}
                    >
                      <StopCircle className="w-3.5 h-3.5 mr-1.5" /> Stop
                    </Button>
                  </div>
                )}

                {(campaignStatus === "done" || campaignStatus === "stopped") && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-full h-8 text-xs"
                    onClick={() => { setCampaignStatus("idle"); setQueueStats(null); setCampaignId(null); }}
                  >
                    <X className="w-3.5 h-3.5 mr-1.5" /> Clear
                  </Button>
                )}
              </div>
            </div>
          )}

          {/* ── Single test send (only when idle) ── */}
          {!isRunning && campaignStatus === "idle" && isAuth && (
            <div className="rounded-xl border border-border bg-card p-4">
              <div className="flex items-center gap-2 mb-3">
                <Zap className="w-4 h-4 text-primary" />
                <span className="text-sm font-medium">Quick Test</span>
              </div>
              <p className="text-xs text-muted-foreground mb-3">
                Send to the first recipient only to verify everything looks right before starting a full campaign.
              </p>
              <Button
                size="sm"
                variant="outline"
                className="w-full h-8 text-xs"
                disabled={!isAuth || recipients.length === 0}
                onClick={async () => {
                  if (!authEmail || recipients.length === 0) return;
                  const { email, name } = parseRecipientEntry(recipients[0]);
                  const appToken = localStorage.getItem("app_token");
                  try {
                    const res = await fetch("/api/gmail/send", {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                        ...(appToken ? { Authorization: `Bearer ${appToken}` } : {}),
                      },
                      body: JSON.stringify({
                        workspaceId: WORKSPACE_ID,
                        from: authEmail,
                        displayName: compose.senderDisplayName || undefined,
                        to: email,
                        subject: compose.subject,
                        body: compose.body,
                      }),
                    });
                    const data = (await res.json()) as { success?: boolean; logs?: LogEntry[]; error?: string };
                    if (data.logs) appendLogs(data.logs);
                    if (data.success) {
                      toast({ title: `Test sent to ${name ?? email}` });
                    } else {
                      toast({ title: data.error ?? "Send failed", variant: "destructive" });
                    }
                  } catch (err) {
                    toast({ title: (err as Error).message, variant: "destructive" });
                  }
                }}
              >
                <Send className="w-3.5 h-3.5 mr-1.5" />
                Send test to {recipients[0] ?? "first recipient"}
              </Button>
            </div>
          )}

          {/* ── Log panel ── */}
          <div className="rounded-xl border border-border bg-card overflow-hidden flex-1 min-h-[320px] flex flex-col">
            <LogPanel logs={logs} onClear={clearLogs} />
          </div>

          {/* ── Copy recipients ── */}
          {campaignRecipients.length > 0 && (
            <div className="rounded-xl border border-border bg-card p-3">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs text-muted-foreground">{campaignRecipients.length} recipients in last campaign</span>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard.writeText(campaignRecipients.join("\n"));
                    toast({ title: "Copied to clipboard" });
                  }}
                  className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                >
                  <Copy className="w-3 h-3" /> Copy
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* PDF preview dialog */}
      <Dialog open={pdfPreviewOpen} onOpenChange={setPdfPreviewOpen}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>Attachment Preview</DialogTitle>
          </DialogHeader>
          {recipients.length > 0 ? (
            <div className="flex items-center gap-2 -mt-2">
              <label className="text-xs text-muted-foreground shrink-0">Preview for:</label>
              <select
                value={previewRecipientIndex}
                onChange={(e) => setPreviewRecipientIndex(Number(e.target.value))}
                className="flex-1 h-8 text-xs rounded-md border border-border bg-background px-2"
              >
                {recipients.map((r, i) => (
                  <option key={`${r}-${i}`} value={i}>{r}</option>
                ))}
              </select>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground -mt-2">No recipients entered — showing sample values.</p>
          )}
          <div className="rounded-md border border-border overflow-hidden bg-white">
            {compose.pdfHtml.trim() ? (
              <iframe
                title="Attachment preview"
                srcDoc={pdfPreviewHtml}
                sandbox=""
                className="w-full h-[60vh] bg-white"
              />
            ) : (
              <div className="h-40 flex items-center justify-center text-sm text-muted-foreground">
                No HTML content to preview yet.
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
