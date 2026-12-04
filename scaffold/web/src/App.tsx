import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';

interface WorkspaceMembership {
  id: string;
  role: 'admin' | 'agent';
}

interface MeResponse {
  sub: string;
  name: string;
  email: string;
  workspaces: WorkspaceMembership[];
}

interface ConversationSummary {
  workspace: string;
  contact: string;
  status: 'open' | 'closed';
  assignee: string | null;
  lastMessageAt: string;
}

type OutboundStatus = 'queued' | 'sent' | 'delivered' | 'failed';

interface ThreadMessage {
  id?: string;
  direction: 'inbound' | 'outbound';
  messageId: string | null;
  clientRef: string | null;
  text: string;
  status: 'received' | OutboundStatus;
  occurredAt: string;
}

interface WsFrame {
  seq: number;
  type: 'message.inbound' | 'message.status' | 'conversation.assigned';
  contact: string;
  message_id?: string;
  client_ref?: string;
  status?: OutboundStatus;
  assignee?: string | null;
  text?: string;
  occurred_at?: string;
}

const STATUS_RANK: Record<string, number> = {
  queued: 0,
  sent: 1,
  delivered: 2,
  failed: 2,
};

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function sortMessages(list: ThreadMessage[]): ThreadMessage[] {
  return list.slice().sort((a, b) => {
    const ta = Date.parse(a.occurredAt);
    const tb = Date.parse(b.occurredAt);
    if (ta !== tb) return ta - tb;
    const ka = a.messageId ?? a.clientRef ?? '';
    const kb = b.messageId ?? b.clientRef ?? '';
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

function sortConversations(list: ConversationSummary[]): ConversationSummary[] {
  return list.slice().sort((a, b) => {
    const dt = Date.parse(b.lastMessageAt) - Date.parse(a.lastMessageAt);
    if (dt !== 0) return dt;
    return a.contact < b.contact ? -1 : a.contact > b.contact ? 1 : 0;
  });
}

export function App() {
  const [me, setMe] = useState<MeResponse | null | undefined>(undefined);
  const [workspace, setWorkspace] = useState<string>('');
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [selectedContact, setSelectedContact] = useState<string | null>(null);
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [wsState, setWsState] = useState<'live' | 'reconnecting'>('reconnecting');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const selectedContactRef = useRef<string | null>(null);
  const lastSeqRef = useRef<number | null>(null);
  const pendingClientRef = useRef<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  selectedContactRef.current = selectedContact;

  useEffect(() => {
    fetch('/api/me', { credentials: 'include' })
      .then(async (res) => {
        if (res.status === 401) {
          setMe(null);
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as MeResponse;
        setMe(data);
        if (data.workspaces.length > 0) {
          setWorkspace(data.workspaces[0].id);
        }
      })
      .catch(() => {
        setMe(null);
      });
  }, []);

  const loadConversations = useCallback(
    async (ws: string, cursor?: string | null) => {
      if (!ws) return;
      const params = new URLSearchParams({ workspace: ws, limit: '25' });
      if (cursor) params.set('cursor', cursor);
      const res = await fetch(`/api/conversations?${params.toString()}`, {
        credentials: 'include',
      });
      if (!res.ok) throw new Error(`Failed to load inbox (${res.status})`);
      const data = (await res.json()) as {
        conversations: ConversationSummary[];
        nextCursor: string | null;
      };
      setConversations((prev) =>
        cursor ? sortConversations([...prev, ...data.conversations]) : data.conversations
      );
      setNextCursor(data.nextCursor);
    },
    []
  );

  const loadThread = useCallback(async (ws: string, contact: string) => {
    const res = await fetch(
      `/api/conversations/${encodeURIComponent(contact)}/messages?workspace=${encodeURIComponent(ws)}`,
      { credentials: 'include' }
    );
    if (!res.ok) throw new Error(`Failed to load messages (${res.status})`);
    const data = (await res.json()) as {
      conversation: ConversationSummary | null;
      messages: ThreadMessage[];
    };
    if (selectedContactRef.current === contact) {
      setMessages(data.messages);
    }
    const conv = data.conversation;
    if (conv) {
      setConversations((prev) =>
        sortConversations(
          prev.some((c) => c.contact === contact)
            ? prev.map((c) => (c.contact === contact ? conv : c))
            : [conv, ...prev]
        )
      );
    }
  }, []);

  useEffect(() => {
    if (!workspace) return;
    setErrorBanner(null);
    setConversations([]);
    setNextCursor(null);
    setSelectedContact(null);
    setMessages([]);
    lastSeqRef.current = null;

    loadConversations(workspace).catch((err) => {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to load inbox');
    });
  }, [workspace, loadConversations]);

  useEffect(() => {
    if (!workspace || !selectedContact) return;
    setErrorBanner(null);
    loadThread(workspace, selectedContact).catch((err) => {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to load conversation');
    });
  }, [workspace, selectedContact, loadThread]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, selectedContact]);

  useEffect(() => {
    if (!workspace) return;
    let closedByEffect = false;
    let socket: WebSocket | undefined;
    let reconnectTimer: number | undefined;
    let attempt = 0;

    const connect = () => {
      if (closedByEffect) return;
      setWsState('reconnecting');
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const afterPart =
        lastSeqRef.current !== null ? `&after=${encodeURIComponent(String(lastSeqRef.current))}` : '';
      const url = `${proto}//${window.location.host}/ws?workspace=${encodeURIComponent(workspace)}${afterPart}`;
      socket = new WebSocket(url);

      socket.addEventListener('open', () => {
        attempt = 0;
        setWsState('live');
      });

      socket.addEventListener('message', (evt) => {
        let frame: WsFrame;
        try {
          frame = JSON.parse(String(evt.data)) as WsFrame;
        } catch {
          return;
        }
        if (typeof frame.seq !== 'number') return;
        if (lastSeqRef.current !== null && frame.seq <= lastSeqRef.current) return;
        lastSeqRef.current = frame.seq;

        if (frame.type === 'message.inbound' && frame.message_id) {
          const msgTime = frame.occurred_at ?? new Date().toISOString();
          setConversations((prev) => {
            const existing = prev.find((c) => c.contact === frame.contact);
            const updated: ConversationSummary = existing
              ? { ...existing, lastMessageAt: msgTime }
              : {
                  workspace,
                  contact: frame.contact,
                  status: 'open',
                  assignee: null,
                  lastMessageAt: msgTime,
                };
            return sortConversations([updated, ...prev.filter((c) => c.contact !== frame.contact)]);
          });

          if (selectedContactRef.current === frame.contact) {
            setMessages((prev) => {
              if (prev.some((m) => m.messageId === frame.message_id)) return prev;
              return sortMessages([
                ...prev,
                {
                  direction: 'inbound',
                  messageId: frame.message_id!,
                  clientRef: null,
                  text: frame.text ?? '',
                  status: 'received',
                  occurredAt: msgTime,
                },
              ]);
            });
          }
        } else if (frame.type === 'message.status' && frame.client_ref && frame.status) {
          if (selectedContactRef.current === frame.contact) {
            let found = false;
            setMessages((prev) =>
              prev.map((m) => {
                if (m.clientRef !== frame.client_ref) return m;
                found = true;
                const curRank = STATUS_RANK[m.status] ?? -1;
                const nextRank = STATUS_RANK[frame.status!] ?? -1;
                return nextRank > curRank ? { ...m, status: frame.status! } : m;
              })
            );
            if (!found) {
              void loadThread(workspace, frame.contact);
            }
          }
        } else if (frame.type === 'conversation.assigned') {
          setConversations((prev) =>
            prev.map((c) =>
              c.contact === frame.contact ? { ...c, assignee: frame.assignee ?? null } : c
            )
          );
        }
      });

      socket.addEventListener('close', () => {
        setWsState('reconnecting');
        if (closedByEffect) return;
        const delay = Math.min(5000, 1000 * 2 ** Math.min(attempt, 3));
        attempt++;
        reconnectTimer = window.setTimeout(connect, delay);
      });
    };

    connect();

    return () => {
      closedByEffect = true;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [workspace, loadThread]);

  const activeConversation =
    conversations.find((c) => c.contact === selectedContact) ?? null;
  const activeRole = me?.workspaces.find((w) => w.id === workspace)?.role ?? 'agent';

  const handleLogout = async () => {
    await fetch('/auth/logout', { method: 'POST', credentials: 'include' });
    setMe(null);
  };

  const handleClaim = async () => {
    if (!workspace || !selectedContact) return;
    setErrorBanner(null);
    const res = await fetch(
      `/api/conversations/${encodeURIComponent(selectedContact)}/claim?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', credentials: 'include' }
    );
    if (res.status === 409) {
      const body = (await res.json()) as { assignee?: string | null };
      setErrorBanner(`Conversation is already held by ${body.assignee ?? 'another agent'}.`);
      await loadThread(workspace, selectedContact);
      return;
    }
    if (!res.ok) {
      setErrorBanner(`Claim failed (${res.status})`);
      return;
    }
    const data = (await res.json()) as { assignee: string | null };
    setConversations((prev) =>
      prev.map((c) => (c.contact === selectedContact ? { ...c, assignee: data.assignee } : c))
    );
  };

  const handleToggleOpenClosed = async () => {
    if (!workspace || !selectedContact || !activeConversation) return;
    const action = activeConversation.status === 'open' ? 'close' : 'reopen';
    setErrorBanner(null);
    const res = await fetch(
      `/api/conversations/${encodeURIComponent(selectedContact)}/${action}?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', credentials: 'include' }
    );
    if (!res.ok) {
      setErrorBanner(`Failed to ${action} conversation (${res.status})`);
      return;
    }
    const data = (await res.json()) as { status: 'open' | 'closed' };
    setConversations((prev) =>
      prev.map((c) => (c.contact === selectedContact ? { ...c, status: data.status } : c))
    );
  };

  const submitReply = async () => {
    const trimmed = replyText.trim();
    if (!workspace || !selectedContact || !trimmed || sending) return;
    setSending(true);
    setErrorBanner(null);

    const clientRef = pendingClientRef.current ?? crypto.randomUUID();
    pendingClientRef.current = clientRef;

    try {
      const res = await fetch(
        `/api/conversations/${encodeURIComponent(selectedContact)}/reply?workspace=${encodeURIComponent(workspace)}`,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspace, text: trimmed, client_ref: clientRef }),
        }
      );
      if (!res.ok) {
        setErrorBanner(`Send failed (${res.status}). Retry will reuse the same idempotency ref.`);
        return;
      }

      const nowIso = new Date().toISOString();
      setMessages((prev) => {
        if (prev.some((m) => m.clientRef === clientRef)) return prev;
        return sortMessages([
          ...prev,
          {
            direction: 'outbound',
            messageId: null,
            clientRef,
            text: trimmed,
            status: 'queued',
            occurredAt: nowIso,
          },
        ]);
      });
      setConversations((prev) =>
        sortConversations(
          prev.map((c) => (c.contact === selectedContact ? { ...c, lastMessageAt: nowIso } : c))
        )
      );

      pendingClientRef.current = null;
      setReplyText('');
    } catch {
      setErrorBanner('Network error sending reply. Retry will reuse the same idempotency ref.');
    } finally {
      setSending(false);
    }
  };

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitReply();
  };

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitReply();
    }
  };

  if (me === undefined) {
    return (
      <main className="auth-screen">
        <div className="auth-card">
          <h1>Switchboard</h1>
          <p>Checking session…</p>
        </div>
      </main>
    );
  }

  if (me === null) {
    return (
      <main className="auth-screen">
        <div className="auth-card">
          <h1>Switchboard</h1>
          <p>Shared team inbox for customer support agents.</p>
          <a href="/auth/login" className="btn-primary">
            Sign in with SSO
          </a>
        </div>
      </main>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <span className="brand">Switchboard</span>
          <select
            aria-label="Active workspace"
            className="ws-select"
            value={workspace}
            onChange={(e) => setWorkspace(e.target.value)}
          >
            {me.workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.id}
              </option>
            ))}
          </select>
          <span className="badge badge-role">{activeRole}</span>
          <span
            className={`badge ${wsState === 'live' ? 'badge-live' : 'badge-reconnecting'}`}
          >
            {wsState === 'live' ? 'Live' : 'Reconnecting'}
          </span>
        </div>

        <div className="topbar-right">
          <span className="user-meta">
            {me.name} ({me.sub})
          </span>
          <button type="button" className="btn-secondary" onClick={() => void handleLogout()}>
            Sign out
          </button>
        </div>
      </header>

      <div className="workspace-layout">
        <aside className="inbox-pane" aria-label="Inbox">
          <div className="pane-header">
            <span>Conversations</span>
            <span className="badge badge-neutral">{conversations.length}</span>
          </div>

          {conversations.length === 0 ? (
            <div className="empty-state">No conversations in {workspace} yet.</div>
          ) : (
            <ul className="conv-list">
              {conversations.map((conv) => (
                <li key={conv.contact}>
                  <button
                    type="button"
                    className={`conv-item ${selectedContact === conv.contact ? 'active' : ''}`}
                    onClick={() => setSelectedContact(conv.contact)}
                  >
                    <div className="conv-row">
                      <span className="conv-contact">{conv.contact}</span>
                      <span className="conv-time">{formatTime(conv.lastMessageAt)}</span>
                    </div>
                    <div className="conv-sub">
                      <span className={`badge badge-${conv.status}`}>{conv.status}</span>
                      <span>{conv.assignee ? `Held by ${conv.assignee}` : 'Unassigned'}</span>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}

          {nextCursor && (
            <div className="load-more-wrap">
              <button
                type="button"
                className="btn-secondary"
                style={{ width: '100%' }}
                onClick={() => void loadConversations(workspace, nextCursor)}
              >
                Load more
              </button>
            </div>
          )}
        </aside>

        <main className="thread-pane">
          {!selectedContact ? (
            <div className="empty-state">Select a conversation to read and reply.</div>
          ) : (
            <>
              <div className="thread-header">
                <div className="thread-title">
                  <h2>{selectedContact}</h2>
                  {activeConversation && (
                    <>
                      <span className={`badge badge-${activeConversation.status}`}>
                        {activeConversation.status}
                      </span>
                      <span className="badge badge-neutral">
                        {activeConversation.assignee
                          ? `Assignee: ${activeConversation.assignee}`
                          : 'Unassigned'}
                      </span>
                    </>
                  )}
                </div>
                <div className="thread-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={
                      activeConversation?.assignee !== null &&
                      activeConversation?.assignee !== undefined &&
                      activeConversation.assignee !== me.sub
                    }
                    onClick={() => void handleClaim()}
                  >
                    {activeConversation?.assignee === me.sub ? 'Claimed by you' : 'Claim'}
                  </button>
                  {activeConversation && (
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void handleToggleOpenClosed()}
                    >
                      {activeConversation.status === 'open' ? 'Close' : 'Reopen'}
                    </button>
                  )}
                </div>
              </div>

              {errorBanner && <div className="banner-error">{errorBanner}</div>}

              <div className="messages-scroll">
                {messages.length === 0 ? (
                  <div className="empty-state">No messages yet.</div>
                ) : (
                  messages.map((m) => (
                    <div
                      key={m.messageId ?? m.clientRef ?? m.id}
                      className={`msg-row ${m.direction}`}
                    >
                      <div className="msg-bubble">{m.text}</div>
                      <div className="msg-meta">
                        <span>{formatTime(m.occurredAt)}</span>
                        {m.direction === 'outbound' && (
                          <span className={`badge badge-${m.status}`}>{m.status}</span>
                        )}
                      </div>
                    </div>
                  ))
                )}
                <div ref={messagesEndRef} />
              </div>

              <form className="composer" onSubmit={handleFormSubmit}>
                <textarea
                  aria-label="Reply text"
                  placeholder="Write a reply… (Enter to send, Shift+Enter for newline)"
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  onKeyDown={handleTextareaKeyDown}
                />
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={sending || !replyText.trim()}
                >
                  {sending ? 'Sending…' : 'Send'}
                </button>
              </form>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
