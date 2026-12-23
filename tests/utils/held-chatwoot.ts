import {
  ChatwootApiError,
  type ChatwootClient,
  ChatwootStatusConflictError,
} from "@/modules/chatwoot/client";

// A Chatwoot that keeps the state of its conversations, for the tests about who holds one. It answers
// a conditional toggle the way the fork does (409 when the status moved) and an assignment the way
// the fork does today (unconditional: it takes whoever was there out). `writes` is what was asked, in
// order, with the token it was asked with.
export interface HeldConversationState {
  status: string;
  assigneeType: "User" | "AgentBot" | null;
  assigneeId: number | null;
  inboxId: number;
  updatedAt: number;
}

//
// `conditionalTransfer` false is a Chatwoot without the conditional hand-over to a bot.
export function heldChatwoot(opts = { conditionalTransfer: true }) {
  const conversations = new Map<number, HeldConversationState>();
  const attached = new Map<number, number | null>();
  const writes: Array<Record<string, unknown>> = [];
  // The private notes, apart from the writes that move a conversation.
  const notes: Array<{ id: number; content: string }> = [];
  const failing = new Set<number>();
  // Deleted in Chatwoot, while the mirror still has them.
  const gone = new Set<number>();
  // Set, the question "which bot is on this inbox" fails with it.
  let inboxRead: Error | null = null;
  // Runs right after a bot is put on an inbox.
  let onAttach: (() => Promise<void>) | null = null;
  const messages = new Map<number, Array<Record<string, unknown>>>();
  // Runs right before a conversation's status or holder is written: the window between the last read
  // and the write.
  let beforeWrite: ((id: number) => void) | null = null;
  // Runs as a conversation is read: something changing while Chatwoot is being asked.
  let onRead: ((id: number) => Promise<void>) | null = null;
  // Runs right after a conditional hand-over to a bot.
  let onTransfer: (() => Promise<void>) | null = null;
  // Runs as a message is being sent.
  let onSend: (() => Promise<void>) | null = null;
  let clock = Math.floor(Date.now() / 1000);
  const of = (id: number): HeldConversationState => {
    const c = conversations.get(id);
    if (!c) throw new Error(`no conversation ${id} in the fake Chatwoot`);
    return c;
  };
  const move = (id: number, next: Partial<HeldConversationState>) => {
    clock += 1;
    Object.assign(of(id), next, { updatedAt: clock });
  };
  const client = (token: string) =>
    ({
      getConversation: async (id: number) => {
        if (failing.has(id)) throw new Error("chatwoot is down");
        if (gone.has(id)) throw new ChatwootApiError(404, "not found");
        await onRead?.(id);
        const c = of(id);
        return {
          id,
          status: c.status,
          inbox_id: c.inboxId,
          meta: {
            assignee_type: c.assigneeType,
            assignee:
              c.assigneeId === null
                ? null
                : { id: c.assigneeId, name: `holder ${c.assigneeId}` },
          },
          messages: [],
          last_activity_at: Math.floor(c.updatedAt),
          updated_at: c.updatedAt,
        };
      },
      getMessages: async (id: number) => ({ payload: messages.get(id) ?? [] }),
      sendMessage: async (id: number, content: string) => {
        await onSend?.();
        writes.push({ call: "send", id, content, as: token });
        return { id: 990_000 + writes.length };
      },
      getAccountName: async () => "Fake",
      inboxAgentBotId: async (inboxId: number) => {
        if (inboxRead) throw inboxRead;
        return attached.get(inboxId) ?? null;
      },
      setInboxAgentBot: async (inboxId: number, botId: number | null) => {
        writes.push({ call: "attach", inboxId, botId, token });
        attached.set(inboxId, botId);
        await onAttach?.();
        return {};
      },
      listAgentBots: async () =>
        [...new Set(attached.values())]
          .filter((id) => id !== null)
          .map((id) => ({ id, name: `bot ${id}` })),
      updateAgentBot: async () => ({}),
      toggleStatus: async (
        id: number,
        status: string,
        opts: { asAdmin?: boolean; expectedStatus?: string } = {},
      ) => {
        beforeWrite?.(id);
        const c = of(id);
        if (opts.expectedStatus && c.status !== opts.expectedStatus)
          throw new ChatwootStatusConflictError(id);
        writes.push({
          call: "toggle",
          id,
          status,
          as: opts.asAdmin ? "admin" : token || "nobody",
        });
        move(id, {
          status,
          ...(status === "open" && c.assigneeType === "AgentBot"
            ? { assigneeType: null, assigneeId: null }
            : {}),
        });
        return {};
      },
      transferToAgentBot: async (
        id: number,
        botId: number,
        expected: {
          status: string;
          assigneeType: string | null;
          assigneeId: number | null;
        },
      ) => {
        beforeWrite?.(id);
        if (!opts.conditionalTransfer) return false;
        const c = of(id);
        if (
          c.status !== expected.status ||
          c.assigneeType !== expected.assigneeType ||
          c.assigneeId !== expected.assigneeId
        )
          throw new ChatwootStatusConflictError(id);
        writes.push({ call: "transfer", id, botId });
        move(id, {
          status: "pending",
          assigneeType: "AgentBot",
          assigneeId: botId,
        });
        await onTransfer?.();
        return true;
      },
      assignAgentBot: async (id: number, botId: number) => {
        beforeWrite?.(id);
        writes.push({ call: "assign", id, botId });
        move(id, {
          status: "pending",
          assigneeType: "AgentBot",
          assigneeId: botId,
        });
        return "bot" as const;
      },
      unassignConversation: async (id: number) => {
        writes.push({ call: "unassign", id });
        move(id, { assigneeType: null, assigneeId: null });
        return {};
      },
      toggleTyping: async () => ({}),
      sendPrivateNote: async (id: number, content: string) => {
        notes.push({ id, content });
        return { id: 1 };
      },
    }) as unknown as ChatwootClient;
  return {
    writes,
    notes,
    failing,
    gone,
    failInboxRead: (err: Error | null) => {
      inboxRead = err;
    },
    onTransfer: (fn: (() => Promise<void>) | null) => {
      onTransfer = fn;
    },
    onSend: (fn: (() => Promise<void>) | null) => {
      onSend = fn;
    },
    onAttach: (fn: (() => Promise<void>) | null) => {
      onAttach = fn;
    },
    attached,
    messages,
    makeClient: async (cfg: { botToken?: string }) =>
      client(cfg.botToken ?? ""),
    put: (id: number, c: Omit<HeldConversationState, "updatedAt">) => {
      clock += 1;
      conversations.set(id, { ...c, updatedAt: clock });
    },
    move,
    at: of,
    onRead: (fn: ((id: number) => Promise<void>) | null) => {
      onRead = fn;
    },
    onBeforeWrite: (fn: ((id: number) => void) | null) => {
      beforeWrite = fn;
    },
  };
}
