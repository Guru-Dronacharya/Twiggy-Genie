"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  formatOrderStatusChatMessage,
  makeOrderStatusKey,
  type OrderStatusEventPayload,
} from "@/lib/orderStatusMessages";
import { isNearBottom } from "@/lib/chatScroll";
import { cleanTextForSpeech, MAX_VOICE_SECONDS } from "@/agent/transcribe";

interface ProfileDTO {
  email: string;
  display_name: string | null;
  city: string;
  diet: string;
  allergens: string[];
  default_budget_inr: number | null;
  address_text: string;
}

interface ToolTrace {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  duration_ms: number;
  error_code?: string;
}

interface PendingConfirmation {
  confirmation_id: string;
  restaurant_name: string;
  total_inr: number;
  eta_minutes: number;
  requires_high_value_confirm: boolean;
  requires_budget_confirm: boolean;
  default_budget_inr: number | null;
  delivery_address_text: string;
  items: Array<{
    dish_id: string;
    name: string;
    quantity: number;
    line_total_inr: number;
  }>;
  warnings: string[];
}

interface ChatSession {
  id: string;
  turn_index: number;
  spoken_constraints: {
    diet?: string;
    allergens?: string[];
    max_total?: number;
    max_eta?: number;
  };
  pending_confirmation: PendingConfirmation | null;
}

interface CartDTO {
  cart_id: string | null;
  restaurant: { id: string; name: string; city: string; is_open: boolean } | null;
  items: Array<{
    dish_id: string;
    name: string;
    quantity: number;
    unit_price_inr: number;
    line_total_inr: number;
  }>;
  total_inr: number;
  eta_minutes: number | null;
  persisted_constraints: {
    diet: string | null;
    allergens: string[];
    max_total_inr: number | null;
    max_eta_minutes: number | null;
  };
}

interface OrderDTO {
  id: string;
  restaurant_name: string;
  status: string;
  total_inr: number;
  eta_minutes: number;
  placed_at: string;
  items: Array<{ dish_id: string; name: string; quantity: number; line_total_inr: number }>;
  timeline: Array<{ status: string; reached: boolean }>;
}

interface SuggestionDTO {
  dish_id: string;
  dish_name: string;
  restaurant_id: string;
  restaurant_name: string;
  cuisine: string;
  price_inr: number;
  eta_minutes: number;
  reason: string;
}

interface SuggestionsResponseDTO {
  time_slot: string;
  weather: { temperature_c: number; condition: "hot" | "rainy" | "mild" } | null;
  suggestions: SuggestionDTO[];
}

const TIME_SLOT_LABELS: Record<string, string> = {
  breakfast: "Breakfast",
  lunch: "Lunch",
  snack: "Evening Snack",
  dinner: "Dinner",
  late_night: "Late Night",
};

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolTrace?: ToolTrace[];
}

const TERMINAL_ORDER_STATUSES = new Set(["DELIVERED", "CANCELLED"]);

export default function GeniePage() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [profile, setProfile] = useState<ProfileDTO | null>(null);
  const [session, setSession] = useState<ChatSession | null>(null);
  const [cart, setCart] = useState<CartDTO | null>(null);
  const [orders, setOrders] = useState<OrderDTO[]>([]);
  const [suggestionsData, setSuggestionsData] = useState<SuggestionsResponseDTO | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [transcribing, setTranscribing] = useState(false);
  const [speechEnabled, setSpeechEnabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);
  const shouldAutoScrollRef = useRef(true);
  const seenOrderStatusRef = useRef<Set<string>>(new Set());
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const recordAutoStopRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const spokenMsgIdsRef = useRef<Set<string>>(new Set());

  const refreshCart = useCallback(async () => {
    const res = await fetch("/api/cart");
    if (res.ok) setCart(await res.json());
  }, []);

  const refreshOrders = useCallback(async () => {
    const res = await fetch("/api/orders");
    if (res.ok) {
      const data = await res.json();
      setOrders(data.orders ?? []);
    }
  }, []);

  const refreshSession = useCallback(async (sessionId?: string) => {
    const q = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : "";
    const res = await fetch(`/api/chat/session${q}`);
    if (res.ok) {
      const data = await res.json();
      setSession(data.session);
    }
  }, []);

  const refreshSuggestions = useCallback(async () => {
    const res = await fetch("/api/suggestions");
    if (res.ok) {
      setSuggestionsData(await res.json());
    }
  }, []);

  useEffect(() => {
    let active = true;
    async function init() {
      const profRes = await fetch("/api/profile");
      if (profRes.status === 401) {
        router.replace("/login");
        return;
      }
      if (!active) return;
      if (profRes.ok) {
        const profData = await profRes.json();
        setProfile(profData.profile);
      }
      await Promise.all([refreshSession(), refreshCart(), refreshOrders(), refreshSuggestions()]);
      if (active) setLoading(false);
    }
    init();
    return () => {
      active = false;
    };
  }, [router, refreshSession, refreshCart, refreshOrders, refreshSuggestions]);

  useEffect(() => {
    if (shouldAutoScrollRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages, session?.pending_confirmation]);

  // Speak completed assistant replies when speech-out is toggled on.
  useEffect(() => {
    if (!speechEnabled || sending || typeof window === "undefined" || !("speechSynthesis" in window)) {
      return;
    }
    const last = messages[messages.length - 1];
    if (!last || last.role !== "assistant" || !last.content.trim()) return;
    if (spokenMsgIdsRef.current.has(last.id)) return;
    spokenMsgIdsRef.current.add(last.id);

    const cleaned = cleanTextForSpeech(last.content);
    if (!cleaned) return;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(cleaned);
    utter.lang = "en-IN";
    window.speechSynthesis.speak(utter);
  }, [messages, sending, speechEnabled]);

  useEffect(() => {
    return () => {
      if (recordTimerRef.current) clearInterval(recordTimerRef.current);
      if (recordAutoStopRef.current) clearTimeout(recordAutoStopRef.current);
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  const activeOrdersKey = orders
    .filter((o) => !TERMINAL_ORDER_STATUSES.has(o.status))
    .map((o) => `${o.id}:${o.status}`)
    .sort()
    .join(",");

  // Live SSE order status updates (no polling, auto-reconnects before Vercel timeout, stops on terminal).
  useEffect(() => {
    if (!activeOrdersKey || !profile) return;

    const storageKey = `twiggy_seen_order_statuses:${profile.email}`;
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? "[]") as string[];
      for (const k of saved) seenOrderStatusRef.current.add(k);
    } catch {
      // ignore storage errors
    }

    let es: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;

    const connect = () => {
      if (closed) return;
      const knownPairs = orders
        .filter((o) => !TERMINAL_ORDER_STATUSES.has(o.status))
        .map((o) => `${o.id}:${o.status}`)
        .join(",");
      const qs = knownPairs ? `?known=${encodeURIComponent(knownPairs)}` : "";
      es = new EventSource(`/api/orders/stream${qs}`);

      es.addEventListener("status", (event) => {
        try {
          const payload = JSON.parse((event as MessageEvent<string>).data) as OrderStatusEventPayload;
          const key = makeOrderStatusKey(payload.order_id, payload.status);
          if (!seenOrderStatusRef.current.has(key)) {
            seenOrderStatusRef.current.add(key);
            try {
              localStorage.setItem(
                storageKey,
                JSON.stringify([...seenOrderStatusRef.current].slice(-200)),
              );
            } catch {
              // ignore storage errors
            }
            setMessages((prev) => [
              ...prev,
              {
                id: `order-${key}`,
                role: "assistant",
                content: formatOrderStatusChatMessage(payload),
              },
            ]);
          }
          refreshOrders().catch(() => {});
        } catch {
          // ignore malformed SSE frame
        }
      });

      es.addEventListener("reconnect", (event) => {
        es?.close();
        es = null;
        if (closed) return;
        let retryMs = 1000;
        try {
          const data = JSON.parse((event as MessageEvent<string>).data) as { retry_ms?: number };
          if (typeof data.retry_ms === "number" && data.retry_ms > 0) retryMs = data.retry_ms;
        } catch {
          // use default
        }
        reconnectTimer = setTimeout(connect, retryMs);
      });

      es.addEventListener("done", () => {
        es?.close();
        es = null;
        refreshOrders().catch(() => {});
      });

      es.onerror = () => {
        es?.close();
        es = null;
        if (!closed) {
          reconnectTimer = setTimeout(connect, 3000);
        }
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      es?.close();
    };
    // Reconnect only when the set of active order IDs/statuses or profile changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeOrdersKey, profile?.email, refreshOrders]);

  function onMessagesScroll() {
    const el = messagesContainerRef.current;
    if (!el) return;
    shouldAutoScrollRef.current = isNearBottom(el);
  }

  async function sendTurn(text: string, confirmAction?: { confirmation_id: string }) {
    if (sending) return;
    shouldAutoScrollRef.current = true;
    setError(null);
    setSending(true);

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: "user",
      content: text,
    };
    const assistantId = `a-${Date.now() + 1}`;
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: "assistant",
      content: "",
      toolTrace: [],
    };

    const historyForApi = [...messages, userMsg].map((m) => ({
      role: m.role,
      content: m.content,
    }));

    setMessages((prev) => [...prev, userMsg, assistantMsg]);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: session?.id,
          messages: historyForApi,
          ...(confirmAction ? { confirm_action: confirmAction } : {}),
        }),
      });

      if (res.status === 401) {
        router.replace("/login");
        return;
      }

      if (!res.ok || !res.body) {
        const errBody = await res.json().catch(() => null);
        setError(errBody?.error?.message ?? "Failed to reach Genie.");
        setMessages((prev) => prev.filter((m) => m.id !== assistantId));
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";

        for (const frame of frames) {
          const lines = frame.split("\n");
          let eventType = "message";
          let dataLine = "";
          for (const line of lines) {
            if (line.startsWith("event:")) eventType = line.slice(6).trim();
            if (line.startsWith("data:")) dataLine += line.slice(5).trim();
          }
          if (!dataLine) continue;

          const payload = JSON.parse(dataLine);
          if (eventType === "text" && typeof payload.delta === "string") {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, content: m.content + payload.delta } : m,
              ),
            );
          } else if (eventType === "tool_trace" && Array.isArray(payload.tools)) {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, toolTrace: payload.tools } : m,
              ),
            );
          } else if (eventType === "session" && payload.session) {
            setSession(payload.session);
          } else if (eventType === "error") {
            setError(payload.message ?? "Genie encountered an error.");
          }
        }
      }

      await Promise.all([refreshCart(), refreshOrders()]);
    } catch {
      setError("Connection lost while streaming reply.");
    } finally {
      setSending(false);
    }
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed) return;
    setInput("");
    await sendTurn(trimmed);
  }

  async function onConfirmOrder() {
    const pending = session?.pending_confirmation;
    if (!pending) return;
    await sendTurn("Confirm order", { confirmation_id: pending.confirmation_id });
  }

  async function onNewChat() {
    setError(null);
    const res = await fetch("/api/chat/session", { method: "POST" });
    if (res.ok) {
      const data = await res.json();
      setSession(data.session);
      setMessages([]);
    }
  }

  async function onUpdateCartQty(dishId: string, nextQty: number) {
    setError(null);
    const res =
      nextQty <= 0
        ? await fetch(`/api/cart/items/${encodeURIComponent(dishId)}`, { method: "DELETE" })
        : await fetch(`/api/cart/items/${encodeURIComponent(dishId)}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ quantity: nextQty }),
          });
    const data = await res.json();
    if (!res.ok) {
      setError(data?.error?.message ?? "Could not update cart.");
    } else {
      setCart(data);
    }
    // Cart panel edits cancel any pending confirmation on the server.
    await refreshSession(session?.id);
  }

  async function onClearCart() {
    setError(null);
    const res = await fetch("/api/cart", { method: "DELETE" });
    if (res.ok) setCart(await res.json());
    await refreshSession(session?.id);
  }

  async function onCancelOrder(orderId: string) {
    setError(null);
    const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/cancel`, {
      method: "POST",
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data?.error?.message ?? "Could not cancel order.");
    }
    await refreshOrders();
  }

  async function onLogout() {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  }

  function onToggleSpeech() {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      setError("Speech output is not supported in this browser.");
      return;
    }
    setError(null);
    setSpeechEnabled((prev) => {
      const next = !prev;
      if (!next) {
        window.speechSynthesis.cancel();
      }
      return next;
    });
  }

  function stopRecordingCleanup() {
    if (recordTimerRef.current) {
      clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    if (recordAutoStopRef.current) {
      clearTimeout(recordAutoStopRef.current);
      recordAutoStopRef.current = null;
    }
    mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
    mediaStreamRef.current = null;
    mediaRecorderRef.current = null;
    setRecording(false);
    setRecordingSeconds(0);
  }

  async function onMicClick() {
    setError(null);

    if (recording) {
      mediaRecorderRef.current?.stop();
      return;
    }

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      setError("Voice recording is not supported in this browser. You can still type your message.");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;

      const preferredTypes = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"];
      const supportedMime = preferredTypes.find((t) => MediaRecorder.isTypeSupported(t));
      const recorder = supportedMime
        ? new MediaRecorder(stream, { mimeType: supportedMime })
        : new MediaRecorder(stream);

      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunks.push(ev.data);
        }
      };

      recorder.onstop = async () => {
        const mime = recorder.mimeType || supportedMime || "audio/webm";
        stopRecordingCleanup();
        const blob = new Blob(chunks, { type: mime });
        if (blob.size === 0) {
          setError("No audio was recorded. Please speak into the mic and try again.");
          return;
        }

        setTranscribing(true);
        try {
          const form = new FormData();
          form.append("audio", blob, "voice.webm");
          const res = await fetch("/api/voice/transcribe", { method: "POST", body: form });
          if (res.status === 401) {
            router.replace("/login");
            return;
          }
          const data = (await res.json().catch(() => null)) as {
            transcript?: string;
            error?: { message?: string };
          } | null;
          if (!res.ok || !data?.transcript) {
            setError(
              data?.error?.message ?? "Could not transcribe audio. Please try again or type your message.",
            );
            return;
          }
          // Put transcript into the input box so the user checks it before sending.
          setInput((prev) => (prev.trim() ? `${prev.trim()} ${data.transcript}` : data.transcript!));
        } catch {
          setError("Network error during voice transcription. Please try again or type your message.");
        } finally {
          setTranscribing(false);
        }
      };

      mediaRecorderRef.current = recorder;
      setRecording(true);
      setRecordingSeconds(0);
      recorder.start();

      recordTimerRef.current = setInterval(() => {
        setRecordingSeconds((s) => s + 1);
      }, 1000);
      recordAutoStopRef.current = setTimeout(() => {
        if (mediaRecorderRef.current && mediaRecorderRef.current.state === "recording") {
          mediaRecorderRef.current.stop();
        }
      }, MAX_VOICE_SECONDS * 1000);
    } catch (err) {
      stopRecordingCleanup();
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        setError("Microphone permission was denied. Please allow mic access or type your message.");
      } else {
        setError("Could not access microphone. Please check your device or type your message.");
      }
    }
  }

  if (loading) {
    return (
      <main className="auth-wrap">
        <div className="card auth-card">Loading Twiggy Genie...</div>
      </main>
    );
  }

  const pending = session?.pending_confirmation ?? null;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="row-wrap">
          <span className="brand">Twiggy Genie</span>
          {profile && (
            <>
              <span className="badge">{profile.city}</span>
              <span className="badge badge-ok">{profile.diet}</span>
              {profile.allergens.map((a) => (
                <span key={a} className="badge badge-warn">
                  no {a}
                </span>
              ))}
              {profile.default_budget_inr != null && (
                <span className="badge">budget ₹{profile.default_budget_inr}</span>
              )}
            </>
          )}
        </div>
        <div className="row">
          <button
            type="button"
            className={`btn btn-sm ${speechEnabled ? "btn-primary" : ""}`}
            onClick={onToggleSpeech}
            aria-pressed={speechEnabled}
          >
            {speechEnabled ? "Speak: On" : "Speak: Off"}
          </button>
          <button type="button" className="btn btn-sm" onClick={onNewChat} disabled={sending}>
            New chat
          </button>
          <Link href="/profile" className="btn btn-sm">
            Profile
          </Link>
          <button type="button" className="btn btn-sm" onClick={onLogout}>
            Sign out
          </button>
        </div>
      </header>

      <main className="workspace">
        <section className="chat-panel">
          {suggestionsData && suggestionsData.suggestions.length > 0 && (
            <div className="suggestions-bar">
              <div className="suggestions-head">
                <span className="muted" style={{ fontSize: 12, fontWeight: 600 }}>
                  Suggested for {TIME_SLOT_LABELS[suggestionsData.time_slot] ?? "Now"}
                </span>
                {suggestionsData.weather && (
                  <span className="badge">
                    {suggestionsData.weather.temperature_c}°C · {suggestionsData.weather.condition}
                  </span>
                )}
              </div>
              <div className="suggestions-grid">
                {suggestionsData.suggestions.map((s) => (
                  <button
                    key={s.dish_id}
                    type="button"
                    className="suggestion-card"
                    disabled={sending}
                    onClick={() =>
                      sendTurn(
                        `Add ${s.dish_name} (${s.dish_id}) from ${s.restaurant_name} to my cart`,
                      )
                    }
                  >
                    <div className="suggestion-title">{s.dish_name}</div>
                    <div className="muted" style={{ fontSize: 11 }}>
                      {s.restaurant_name} · ₹{s.price_inr} · {s.eta_minutes}m
                    </div>
                    <div className="suggestion-reason">{s.reason}</div>
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="messages" ref={messagesContainerRef} onScroll={onMessagesScroll}>
            {messages.length === 0 && (
              <div className="muted" style={{ padding: 12 }}>
                Ask Genie what you&apos;d like to eat — e.g.{" "}
                <em>&ldquo;something spicy under 300 in 30 minutes, no peanuts&rdquo;</em>.
              </div>
            )}

            {messages.map((m) => (
              <div key={m.id} style={{ display: "flex", flexDirection: "column" }}>
                <div className={`msg ${m.role === "user" ? "msg-user" : "msg-assistant"}`}>
                  {m.content || (sending && m.role === "assistant" ? "Thinking..." : "")}
                </div>
                {m.toolTrace && m.toolTrace.length > 0 && (
                  <div className="tool-trace" style={{ maxWidth: "82%" }}>
                    {m.toolTrace.map((t, idx) => (
                      <details key={`${m.id}-t-${idx}`} className="tool-chip">
                        <summary>
                          <span className={`badge ${t.ok ? "badge-ok" : "badge-err"}`}>
                            {t.ok ? "ok" : t.error_code ?? "err"}
                          </span>
                          <strong>{t.name}</strong>
                          <span className="muted">{t.duration_ms}ms</span>
                        </summary>
                        <pre>{JSON.stringify(t.args, null, 2)}</pre>
                      </details>
                    ))}
                  </div>
                )}
              </div>
            ))}
            <div ref={messagesEndRef} />
          </div>

          {error && (
            <div className="banner banner-err" style={{ margin: "0 16px 10px" }}>
              {error}
            </div>
          )}

          {pending && (
            <div className="preview-card">
              <h3>Order Preview — {pending.restaurant_name}</h3>
              <ul style={{ margin: "6px 0", paddingLeft: 18 }}>
                {pending.items.map((item) => (
                  <li key={item.dish_id}>
                    {item.quantity}× {item.name} — ₹{item.line_total_inr}
                  </li>
                ))}
              </ul>
              <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
                Total: <strong>₹{pending.total_inr}</strong> · ETA: <strong>{pending.eta_minutes} min</strong> · Deliver to: {pending.delivery_address_text}
              </div>
              {pending.requires_high_value_confirm && (
                <div className="banner banner-warn" style={{ marginBottom: 6 }}>
                  High-value order: total ₹{pending.total_inr} is above ₹2,000. Clicking Confirm or replying &ldquo;yes&rdquo; approves this amount.
                </div>
              )}
              {pending.requires_budget_confirm && (
                <div className="banner banner-warn" style={{ marginBottom: 6 }}>
                  Over default budget: total ₹{pending.total_inr} exceeds your ₹{pending.default_budget_inr} budget. Clicking Confirm or replying &ldquo;yes&rdquo; approves exceeding it.
                </div>
              )}
              <div className="row" style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={onConfirmOrder}
                  disabled={sending}
                >
                  Confirm &amp; Place Order
                </button>
                <span className="muted" style={{ fontSize: 12 }}>
                  Or reply &ldquo;yes&rdquo; as your next message.
                </span>
              </div>
            </div>
          )}

          <form className="composer" onSubmit={onSubmit}>
            <button
              type="button"
              className={`btn ${recording ? "btn-danger" : ""}`}
              onClick={onMicClick}
              disabled={sending || transcribing}
              aria-label={recording ? "Stop recording" : "Record Hinglish voice message"}
            >
              {recording ? `Stop (${recordingSeconds}s/${MAX_VOICE_SECONDS}s)` : transcribing ? "Transcribing..." : "Mic"}
            </button>
            <input
              type="text"
              placeholder={
                recording
                  ? "Listening (max 30s)..."
                  : "Message Genie (English or Hinglish)..."
              }
              value={input}
              onChange={(e) => setInput(e.target.value)}
              disabled={sending}
            />
            <button type="submit" className="btn btn-primary" disabled={sending || !input.trim()}>
              Send
            </button>
          </form>
        </section>

        <aside className="sidebar">
          <div className="card">
            <div className="panel-header">
              <h2>Cart</h2>
              {cart && cart.items.length > 0 && (
                <button type="button" className="btn btn-sm btn-danger" onClick={onClearCart}>
                  Clear
                </button>
              )}
            </div>

            {cart?.restaurant && (
              <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>
                From <strong>{cart.restaurant.name}</strong> ({cart.restaurant.city})
              </div>
            )}

            {!cart || cart.items.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                Your cart is empty.
              </p>
            ) : (
              <>
                {cart.items.map((item) => (
                  <div key={item.dish_id} className="cart-item">
                    <div>
                      <div style={{ fontWeight: 500 }}>{item.name}</div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        ₹{item.unit_price_inr} each · ₹{item.line_total_inr}
                      </div>
                    </div>
                    <div className="row" style={{ gap: 4 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => onUpdateCartQty(item.dish_id, item.quantity - 1)}
                      >
                        −
                      </button>
                      <span style={{ minWidth: 18, textAlign: "center" }}>{item.quantity}</span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => onUpdateCartQty(item.dish_id, item.quantity + 1)}
                      >
                        +
                      </button>
                    </div>
                  </div>
                ))}
                <div style={{ marginTop: 10, display: "flex", justifyContent: "space-between", fontWeight: 600 }}>
                  <span>Total</span>
                  <span>₹{cart.total_inr}</span>
                </div>
                {cart.eta_minutes != null && (
                  <div className="muted" style={{ fontSize: 12 }}>
                    ETA: {cart.eta_minutes} min
                  </div>
                )}
              </>
            )}

            {cart?.persisted_constraints &&
              (cart.persisted_constraints.diet ||
                cart.persisted_constraints.allergens.length > 0 ||
                cart.persisted_constraints.max_total_inr != null ||
                cart.persisted_constraints.max_eta_minutes != null) && (
                <div className="row-wrap" style={{ marginTop: 10 }}>
                  <span className="muted" style={{ fontSize: 11 }}>
                    Active limits:
                  </span>
                  {cart.persisted_constraints.diet && (
                    <span className="badge badge-accent">{cart.persisted_constraints.diet}</span>
                  )}
                  {cart.persisted_constraints.allergens.map((a) => (
                    <span key={a} className="badge badge-warn">
                      no {a}
                    </span>
                  ))}
                  {cart.persisted_constraints.max_total_inr != null && (
                    <span className="badge">≤ ₹{cart.persisted_constraints.max_total_inr}</span>
                  )}
                  {cart.persisted_constraints.max_eta_minutes != null && (
                    <span className="badge">≤ {cart.persisted_constraints.max_eta_minutes}m</span>
                  )}
                </div>
              )}
          </div>

          <div className="card">
            <div className="panel-header">
              <h2>Orders</h2>
              <button type="button" className="btn btn-sm" onClick={refreshOrders}>
                Refresh
              </button>
            </div>

            {orders.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                No orders yet.
              </p>
            ) : (
              orders.slice(0, 5).map((order) => (
                <div key={order.id} className="order-card">
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <strong>{order.restaurant_name}</strong>
                    <span
                      className={`badge ${
                        order.status === "CANCELLED"
                          ? "badge-err"
                          : order.status === "DELIVERED"
                            ? "badge-ok"
                            : "badge-accent"
                      }`}
                    >
                      {order.status}
                    </span>
                  </div>
                  <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                    ₹{order.total_inr} · ETA {order.eta_minutes} min
                  </div>
                  <div className="timeline">
                    {order.timeline.map((step) => (
                      <span
                        key={step.status}
                        className={`badge ${step.reached ? "badge-ok" : ""}`}
                        style={{ fontSize: 10 }}
                      >
                        {step.status}
                      </span>
                    ))}
                  </div>
                  {(order.status === "PLACED" || order.status === "ACCEPTED") && (
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      style={{ marginTop: 8 }}
                      onClick={() => onCancelOrder(order.id)}
                    >
                      Cancel order
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </aside>
      </main>
    </div>
  );
}
