import { describe, expect, setSystemTime, test } from "bun:test";
import {
  ChatwootApiError,
  type ChatwootClient,
  ChatwootMissingTokenError,
} from "@/modules/chatwoot/client";
import { replyKeyOf } from "@/modules/chatwoot/constants";
import { recordSends } from "@/modules/chatwoot/record-sends";
import {
  deliverReply,
  PACING_SLEEP_FOR_TEST,
  readSplitConfig,
  SPLIT_DEFAULTS,
  splitReply,
  splitReplyParts,
  typingDelayMs,
} from "@/modules/split/service";

const cfg = SPLIT_DEFAULTS;

describe("readSplitConfig", () => {
  test("defaults to enabled", () => {
    expect(readSplitConfig(undefined).enabled).toBe(true);
    expect(readSplitConfig({ split: {} })).toEqual(SPLIT_DEFAULTS);
  });
  test("clamps numeric knobs", () => {
    const c = readSplitConfig({
      split: { enabled: true, maxChars: 5, typingWpm: 99999 },
    });
    expect(c.enabled).toBe(true);
    expect(c.maxChars).toBe(80);
    expect(c.typingWpm).toBe(1000);
  });
});

describe("splitReply", () => {
  test("splits on blank lines into balloons", () => {
    expect(splitReply("Olá!\n\nComo posso ajudar?", cfg)).toEqual([
      "Olá!",
      "Como posso ajudar?",
    ]);
  });
  test("a single paragraph stays one balloon", () => {
    expect(splitReply("uma resposta curta", cfg)).toEqual([
      "uma resposta curta",
    ]);
  });
  test("an over-long paragraph splits on sentences", () => {
    const small = { ...cfg, maxChars: 20 };
    const out = splitReply(
      "Primeira frase. Segunda frase aqui. Terceira.",
      small,
    );
    // NOTE: whole sentences, each a balloon: none fits beside the next under 20 characters.
    expect(out).toEqual([
      "Primeira frase.",
      "Segunda frase aqui.",
      "Terceira.",
    ]);
  });
  test("caps the balloon count, merging the overflow", () => {
    const many = "a\n\nb\n\nc\n\nd\n\ne\n\nf\n\ng";
    const out = splitReply(many, { ...cfg, maxChunks: 3 });
    expect(out.length).toBe(3);
    expect(out[2]).toContain("g");
  });
});

// THE TEXT DELIVERED IS THE TEXT THE MODEL WROTE. Splitting discards the separators, and two places
// put the text back together — the overflow merge here, and the consolidated retry in `deliverReply`.
// Rejoining with a fixed "\n\n" turns a paragraph the model wrote as ONE into two, which is a silent
// edit of the agent's own words in the direction the customer reads.
describe("splitReplyParts: rejoining does not invent paragraph breaks", () => {
  // 50, not 80: at 80 the paragraph yields two chunks and the SECOND comes from the trailing
  // push, so the mid-loop push never produces a chunk whose separator is asserted, and a mutation
  // there would survive. Three chunks in one paragraph exercises both pushes.
  const sentenceSplit = { ...SPLIT_DEFAULTS, maxChars: 50 };
  const oneParagraph =
    "Primeira frase bem longa aqui para forçar o corte. Segunda frase do mesmo parágrafo. Terceira frase ainda no mesmo parágrafo.\n\nOutro parágrafo.";

  test("a sentence boundary rejoins with a space, a paragraph break with a break", () => {
    const { chunks, seps } = splitReplyParts(oneParagraph, sentenceSplit);
    expect(chunks.length).toBe(4);
    // Nothing precedes the first; two sentence boundaries inside paragraph 1; then paragraph 2.
    expect(seps).toEqual(["", " ", " ", "\n\n"]);
  });

  test("the parts rejoin into exactly what the model wrote", () => {
    const { chunks, seps } = splitReplyParts(oneParagraph, sentenceSplit);
    const rejoined = chunks.reduce(
      (a, c, k) => (k === 0 ? c : a + seps[k] + c),
      "",
    );
    expect(rejoined).toBe(oneParagraph);
  });

  // The pre-existing half of the same defect, reachable with no failure at all: the overflow merge
  // runs on every reply with more balloons than maxChunks.
  test("the overflow merge does not break a paragraph the model wrote whole", () => {
    const out = splitReply(
      "Frase um bem comprida para forçar o corte. Frase dois igualmente comprida aqui. Frase tres tambem comprida.",
      { ...SPLIT_DEFAULTS, maxChars: 60, maxChunks: 2 },
    );
    expect(out).toEqual([
      "Frase um bem comprida para forçar o corte.",
      "Frase dois igualmente comprida aqui. Frase tres tambem comprida.",
    ]);
  });

  // Whitespace that is neither "one space" nor "exactly two newlines". A
  // category-based restore flattens a Markdown list into a sentence and silently rewrites the
  // agent's formatting, which the customer reads.
  test.each([
    [
      "a list item after a sentence",
      "Intro do assunto aqui para ficar longo. \n- item um\n- item dois",
      50,
    ],
    [
      "two spaces between sentences",
      "Primeira frase aqui bem longa mesmo.  Segunda frase depois.",
      40,
    ],
    [
      "three newlines between paragraphs",
      "Primeiro parágrafo.\n\n\nSegundo parágrafo.",
      600,
    ],
  ])("rejoins %s exactly as written", (_name, text, maxChars) => {
    const { chunks, seps } = splitReplyParts(text, {
      ...SPLIT_DEFAULTS,
      maxChars,
    });
    const rejoined = chunks.reduce(
      (a, c, k) => (k === 0 ? c : a + seps[k] + c),
      "",
    );
    expect(rejoined).toBe(text.trim());
  });

  test("real paragraphs still merge as paragraphs", () => {
    const out = splitReply("a\n\nb\n\nc\n\nd", {
      ...SPLIT_DEFAULTS,
      maxChunks: 2,
    });
    expect(out).toEqual(["a", "b\n\nc\n\nd"]);
  });
});

describe("typingDelayMs", () => {
  test("scales with word count and clamps", () => {
    expect(typingDelayMs("uma", cfg)).toBe(cfg.minDelayMs); // tiny → floor
    const long = `${"palavra ".repeat(500)}`;
    expect(typingDelayMs(long, cfg)).toBe(cfg.maxDelayMs); // huge → ceiling
  });
});

describe("deliverReply", () => {
  function stub(rec: { sent: string[]; typing: boolean[] }) {
    return {
      sendMessage: async (_c: number, content: string) => {
        rec.sent.push(content);
        return {};
      },
      toggleTyping: async (_c: number, on: boolean) => {
        rec.typing.push(on);
        return {};
      },
    } as unknown as ChatwootClient;
  }
  const noSleep = async () => {};

  test("disabled → a single send, no typing", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const n = await deliverReply(
      stub(rec),
      1,
      "oi\n\ntudo bem?",
      { ...SPLIT_DEFAULTS, enabled: false },
      noSleep,
    );
    expect(n.delivered).toBe(1);
    expect(rec.sent).toEqual(["oi\n\ntudo bem?"]);
    expect(rec.typing).toEqual([]);
  });

  // A refused balloon is not superseded by the balloon after it (channel-failure.ts reads the key).
  test("every balloon of one reply carries the reply's key, and a caller's key is kept", async () => {
    const ids: (string | undefined)[] = [];
    const client = {
      sendMessage: async (_c: number, _t: string, o?: { sendId?: string }) => {
        ids.push(o?.sendId);
        return {};
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    await deliverReply(
      client,
      1,
      "Olá!\n\nComo vai?",
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    const keys = ids.map((id) => replyKeyOf(id));
    expect(keys[0]).not.toBeNull();
    expect(keys).toEqual([keys[0] ?? null, keys[0] ?? null]);
    expect(new Set(ids).size).toBe(2);
    ids.length = 0;
    await deliverReply(
      client,
      1,
      "oi",
      { ...SPLIT_DEFAULTS, enabled: false },
      noSleep,
      undefined,
      undefined,
      null,
      null,
      true,
      "voz-1",
    );
    expect(ids.map((id) => replyKeyOf(id))).toEqual(["voz-1"]);
  });

  test("enabled → one send per balloon, with typing toggles", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const n = await deliverReply(
      stub(rec),
      1,
      "Olá!\n\nComo vai?",
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    expect(n.delivered).toBe(2);
    expect(rec.sent).toEqual(["Olá!", "Como vai?"]);
    // typing on before each balloon + a final off
    expect(rec.typing).toEqual([true, true, false]);
  });

  test("a caller that injects no sleep is paced through the test override, one typing delay per balloon", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const slot = globalThis as Record<symbol, unknown>;
    const installed = slot[PACING_SLEEP_FOR_TEST];
    const waited: number[] = [];
    slot[PACING_SLEEP_FOR_TEST] = async (ms: number) => {
      waited.push(ms);
    };
    try {
      await deliverReply(stub(rec), 1, "Olá!\n\nComo vai você hoje?", {
        ...SPLIT_DEFAULTS,
        enabled: true,
        minDelayMs: 0,
        typingWpm: 60,
      });
    } finally {
      slot[PACING_SLEEP_FOR_TEST] = installed;
    }
    expect(waited).toEqual([1_000, 4_000]);
  });

  test("without the test override the default pause is a real timer of the typing delay", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const slot = globalThis as Record<symbol, unknown>;
    const installed = slot[PACING_SLEEP_FOR_TEST];
    const realSetTimeout = globalThis.setTimeout;
    const timers: number[] = [];
    delete slot[PACING_SLEEP_FOR_TEST];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      timers.push(ms ?? 0);
      return realSetTimeout(fn, 0);
    }) as typeof setTimeout;
    try {
      await deliverReply(stub(rec), 1, "Olá!\n\nComo vai você hoje?", {
        ...SPLIT_DEFAULTS,
        enabled: true,
        minDelayMs: 0,
        typingWpm: 60,
      });
    } finally {
      globalThis.setTimeout = realSetTimeout;
      slot[PACING_SLEEP_FOR_TEST] = installed;
    }
    expect(timers).toContain(1_000);
    expect(timers).toContain(4_000);
  });

  // A split reply is several sends with a typing pause between them, so /reset landing after the
  // first balloon finds a run that already answered its only fence. Asked per balloon, the rest of
  // the message stays unsent — and the count reports what actually landed, not what was planned,
  // because the caller keys "the customer was answered" off that number.
  test("a run called off mid-split stops at the balloon it was on", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    let wanted = true;
    const n = await deliverReply(
      stub(rec),
      1,
      "Olá!\n\nComo vai?\n\nPosso ajudar?",
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
      undefined,
      async () => {
        // Called off from the SECOND balloon on: the first is already out.
        const off = !wanted;
        wanted = false;
        return off;
      },
    );
    expect(n.delivered).toBe(1);
    expect(rec.sent).toEqual(["Olá!"]);
  });
});

// The caller's gate for the first send goes after the first balloon's typing pause, the seconds the
// customer can still write in, and is asked once: later balloons follow a reply already under way.
describe("deliverReply: the first send's gate (issue #1876)", () => {
  function recorder() {
    const events: string[] = [];
    const client = {
      sendMessage: async (_c: number, content: string) => {
        events.push(`send:${content}`);
        return {};
      },
      toggleTyping: async (_c: number, on: boolean) => {
        events.push(on ? "typing:on" : "typing:off");
        return {};
      },
    } as unknown as ChatwootClient;
    const sleep = async () => {
      events.push("pause");
    };
    return { events, client, sleep };
  }
  const deliver = (
    r: ReturnType<typeof recorder>,
    enabled: boolean,
    gate: () => Promise<boolean>,
  ) =>
    deliverReply(
      r.client,
      1,
      "Olá!\n\nComo vai?",
      { ...SPLIT_DEFAULTS, enabled },
      r.sleep,
      undefined,
      undefined,
      null,
      null,
      true,
      "k1",
      async () => {
        r.events.push("gate");
        return gate();
      },
    );

  test("is asked once, after the first balloon's pause and before its send", async () => {
    const r = recorder();
    const out = await deliver(r, true, async () => true);
    expect(out).toEqual({ delivered: 2, failed: false, unproven: false });
    expect(r.events).toEqual([
      "typing:on",
      "pause",
      "gate",
      "send:Olá!",
      "typing:on",
      "pause",
      "send:Como vai?",
      "typing:off",
    ]);
  });

  // The gate can wait on the claim's row lock, and an operator can switch the agent off meanwhile.
  test.each([
    [true, ["typing:on", "pause", "gate", "typing:off"]],
    [false, ["gate"]],
  ])(
    "a run called off while the gate waited sends nothing (split %p)",
    async (enabled, events) => {
      const r = recorder();
      let gateAsked = false;
      const out = await deliverReply(
        r.client,
        1,
        "Olá!\n\nComo vai?",
        { ...SPLIT_DEFAULTS, enabled },
        r.sleep,
        undefined,
        async () => gateAsked,
        null,
        null,
        true,
        "k1",
        async () => {
          r.events.push("gate");
          gateAsked = true;
          return true;
        },
      );
      expect(out).toEqual({ delivered: 0, failed: false, unproven: false });
      expect(r.events).toEqual(events);
    },
  );

  test("a no sends nothing, clears the indicator and comes back held back", async () => {
    const r = recorder();
    const out = await deliver(r, true, async () => false);
    expect(out).toEqual({
      delivered: 0,
      failed: false,
      unproven: false,
      heldBack: true,
    });
    expect(r.events).toEqual(["typing:on", "pause", "gate", "typing:off"]);
  });

  test("with split off it is asked right before the single send", async () => {
    const sent = recorder();
    expect(await deliver(sent, false, async () => true)).toEqual({
      delivered: 1,
      failed: false,
      unproven: false,
    });
    expect(sent.events).toEqual(["gate", "send:Olá!\n\nComo vai?"]);

    const held = recorder();
    expect((await deliver(held, false, async () => false)).heldBack).toBe(true);
    expect(held.events).toEqual(["gate"]);
  });
});

// ── Partial delivery ────────────────────────────────────────────────────────────
// A split reply is N sends with a typing pause between them, so a transient Chatwoot failure can
// land INSIDE the reply and leave the customer holding half an answer. The unit of delivery is the
// REPLY: nothing landed is `failed` with `delivered: 0`; something landed is reported, never thrown.
// The remainder is retried ONCE, consolidated into one send, so no balloon that arrived is sent
// again; per-chunk durable state would buy nothing, the chunks are still in memory. Full model in
// docs/split.md, "The unit of delivery is the REPLY, not the balloon".
describe("deliverReply: a balloon that fails mid-reply", () => {
  // Personifies a Chatwoot that STORES what it accepted, ASSIGNS ids, and can be read back: the
  // three properties the failure path depends on. A stub returning `{}` from `sendMessage` leaves
  // the boundary unable to advance, and one without `getMessages` sends every test here through the
  // reconciliation's catch: both are green for the wrong reason.
  function failingStub(
    rec: { sent: string[]; typing: boolean[] },
    failOn: (content: string, n: number) => boolean,
    opts: {
      // The far side accepted it and the response never came back: stored, but reported as a
      // failure to us. The case the type of the error cannot distinguish.
      storeOnFailure?: (n: number) => boolean;
      // The read-back itself fails.
      readFails?: boolean;
      // What the conversation ALREADY holds, from before this reply. Ids below the boundary.
      // Defaults to the customer message the agent is replying to: a conversation a turn answers is
      // never empty, and an empty one reads as "no boundary" (unknown), which would send these tests
      // down the cannot-prove-delivery path instead of the one they mean to exercise.
      history?: string[];
      calls?: { getMessages: number };
      // How many messages one `getMessages` answers with. Chatwoot pages the newest ~20; the default
      // here is "everything", so a test that does not set it never pages.
      pageSize?: number;
      // Messages that arrive right after a send is stored — the conversation moving on while the
      // client is still deciding what happened to its own request.
      noiseOnFailure?: number;
    } = {},
  ) {
    let n = 0;
    let nextId = 100;
    // What Chatwoot HOLDS, which is not the same as what the client believes it sent. The name the
    // send gave itself travels with the row, the way the fork stores `content_attributes`.
    const stored: Array<{
      id: number;
      content: string;
      sendId: string | null;
    }> = (opts.history ?? ["oi"]).map((content) => ({
      id: nextId++,
      content,
      sendId: null,
    }));
    return {
      sendMessage: async (
        _c: number,
        content: string,
        o?: { sendId?: string },
      ) => {
        n += 1;
        const id = nextId++;
        const sendId = o?.sendId ?? null;
        if (failOn(content, n)) {
          if (opts.storeOnFailure?.(n)) stored.push({ id, content, sendId });
          for (let k = 0; k < (opts.noiseOnFailure ?? 0); k += 1) {
            stored.push({ id: nextId++, content: `ruído ${k}`, sendId: null });
          }
          throw new Error("chatwoot 502");
        }
        rec.sent.push(content);
        stored.push({ id, content, sendId });
        // Chatwoot answers a create with the row it made; the boundary reads the id off it.
        return { id };
      },
      getMessages: async (_c: number, o?: { before?: number }) => {
        if (opts.calls) opts.calls.getMessages += 1;
        if (opts.readFails) throw new Error("chatwoot 500");
        // Anchored and paged the way the REST endpoint is: `before` excludes the anchor and the
        // answer is the newest `pageSize` of what remains.
        const upTo =
          o?.before === undefined
            ? stored
            : stored.filter((m) => m.id < (o.before as number));
        const rows = upTo.slice(-(opts.pageSize ?? upTo.length));
        return {
          payload: rows.map((m) => ({
            id: m.id,
            content: m.content,
            message_type: 1,
            private: false,
            content_attributes:
              m.sendId === null ? {} : { fazer_ai_send_id: m.sendId },
          })),
        };
      },
      toggleTyping: async (_c: number, on: boolean) => {
        rec.typing.push(on);
        return {};
      },
    } as unknown as ChatwootClient;
  }
  const noSleep = async () => {};
  const three = "Olá!\n\nComo vai?\n\nPosso ajudar?";

  test("does not throw when a balloon already landed, and reports what did", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n === 2),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // The whole answer reached the customer: balloon 1, then the remainder consolidated.
    expect(out.delivered).toBe(2);
    expect(out.failed).toBe(false);
    expect(rec.sent).toEqual(["Olá!", "Como vai?\n\nPosso ajudar?"]);
  });

  // THE READ-BACK HAS TO REACH THE BOUNDARY, or its silence is not an answer. Chatwoot answers
  // `GET /messages` with the newest ~20, so a balloon committed before the conversation moved more
  // than a page is off that page, and reading "absent from the newest twenty" as "never landed"
  // duplicates it through the retry. Here 25 messages arrive between the commit and the read, against
  // a page of 20, so the landed "Como vai?" is only reachable by paging backward past the boundary.
  test("the read-back pages back to the boundary before calling a send missing", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const calls = { getMessages: 0 };
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n === 2, {
        storeOnFailure: (n) => n === 2,
        noiseOnFailure: 25,
        pageSize: 20,
        calls,
      }),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // The customer holds balloon 1, the balloon whose response was lost, and the remainder — each
    // exactly once. Re-sending "Como vai?" here is the defect: it is already in the conversation.
    expect(rec.sent).toEqual(["Olá!", "Posso ajudar?"]);
    expect(out.failed).toBe(false);
    expect(out.delivered).toBe(3);
    // NOTE: exactly two pages: the newest twenty (all noise) and the one holding the landed balloon;
    // the sends that succeeded read nothing. Counted because stopping at a completed send is a COST
    // rule with no other witness: the id match already keeps an older message from answering, so a
    // loop that kept paging would return the same verdict and only spend reads.
    expect(calls.getMessages).toBe(2);
  });

  // A balloon whose create response was lost but which the read-back found is still one of the
  // turn's messages, and the turn's closing line names it with the others, in order.
  test("a balloon the read-back found is noted among the turn's messages", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const recorded = recordSends(
      failingStub(rec, (_c, n) => n === 2, {
        storeOnFailure: (n) => n === 2,
      }),
    );
    const out = await deliverReply(
      recorded.client,
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    expect(out.delivered).toBe(3);
    // 100 is the customer's "oi"; the three balloons are 101, 102 (response lost) and 103.
    expect(recorded.sentIds()).toEqual([101, 102, 103]);
  });

  // The other side of that rule, so the pagination cannot be "always page until something matches":
  // a send that genuinely did NOT land still has to be re-sent, and the page it is missing from has
  // to be one that reaches the boundary. Same 25 messages, same page size, nothing stored.
  test("a send that truly failed is still re-sent after paging back", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n === 2, {
        noiseOnFailure: 25,
        pageSize: 20,
      }),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    expect(rec.sent).toEqual(["Olá!", "Como vai?\n\nPosso ajudar?"]);
    expect(out.failed).toBe(false);
  });

  // The delivery-side half: the remainder rejoins with the separators the text actually had, so a
  // failure inside a single long paragraph does not hand the customer two paragraphs.
  test("the consolidated retry does not invent a paragraph break", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const oneParagraph =
      "Primeira frase bem longa aqui para forçar o corte. Segunda frase do mesmo parágrafo. Terceira frase ainda no mesmo parágrafo.";
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n === 2),
      1,
      oneParagraph,
      // NOTE: 50 puts three chunks in the paragraph, so the retry JOINS two of them. At 80 the
      // remainder is a single chunk and the join has nothing to join, so a mutation of it survives.
      { ...SPLIT_DEFAULTS, enabled: true, maxChars: 50 },
      noSleep,
    );
    expect(out.failed).toBe(false);
    expect(rec.sent).toHaveLength(2);
    // Two sends, and putting them back together gives the paragraph the model wrote.
    expect(rec.sent.join(" ")).toBe(oneParagraph);
    for (const s of rec.sent) expect(s).not.toContain("\n\n");
  });

  test("never re-sends a balloon the customer already has", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n === 3),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    expect(out.delivered).toBe(3);
    expect(rec.sent).toEqual(["Olá!", "Como vai?", "Posso ajudar?"]);
    // The first two are in the conversation exactly once each.
    expect(rec.sent.filter((s) => s === "Olá!")).toHaveLength(1);
    expect(rec.sent.filter((s) => s === "Como vai?")).toHaveLength(1);
  });

  // THE SUCCESSFUL PATH READS NOTHING. A send that names itself needs no boundary, so there is no
  // pre-send read: a reply that succeeds pays zero reads, and there is no short read budget for an
  // overloaded Chatwoot to miss. See docs/split.md, "A rejected send is not an undelivered one".
  test("a reply that does not fail reads the conversation zero times", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const calls = { getMessages: 0 };
    const out = await deliverReply(
      failingStub(rec, () => false, { calls }),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true, minDelayMs: 1234 },
      noSleep,
    );
    expect(calls.getMessages).toBe(0);
    expect(out).toEqual({ delivered: 3, failed: false, unproven: false });
  });

  // A REJECTED SEND IS NOT AN UNDELIVERED ONE. The request has a 15s deadline, so a timeout, or a
  // response body that could not be read, rejects here with the message already written on the far
  // side. Retrying blindly duplicates it, and an overloaded Chatwoot is exactly when both the timeout
  // and the retry happen. The error's type cannot settle it (a 502 is a proxy that may or may not
  // have forwarded), so the conversation is read back.
  test("a send that failed but LANDED is not sent again", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const calls = { getMessages: 0 };
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n === 2, {
        // Balloon 2 reaches Chatwoot and the response is lost.
        storeOnFailure: (n) => n === 2,
        calls,
      }),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // ONE read, the reconciliation after the failure. The successful path reads nothing.
    expect(calls.getMessages).toBe(1);
    // Balloon 2 is NOT in the retry — the customer has it already. Only balloon 3 is owed.
    expect(rec.sent).toEqual(["Olá!", "Posso ajudar?"]);
    // And it still counts: two landed by send, one by the far side accepting it.
    expect(out).toEqual({ delivered: 3, failed: false, unproven: false });
  });

  test("a send that failed and did NOT land is included in the retry", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const calls = { getMessages: 0 };
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n === 2, { calls }),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // The read after the rejection, and the one after the pause that confirms it is still absent.
    expect(calls.getMessages).toBe(2);
    expect(rec.sent).toEqual(["Olá!", "Como vai?\n\nPosso ajudar?"]);
    expect(out).toEqual({ delivered: 2, failed: false, unproven: false });
  });

  // THE CONSOLIDATED RETRY IS ONE MESSAGE, so it carries one signature. What is owed is built from
  // chunks that already carried one each, so with `all` a naive retry repeats the badge inside its
  // body: the same configuration rendering two ways depending on whether a send happened to fail.
  test("the consolidated retry carries ONE signature with frequency all", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n === 2),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
      undefined,
      undefined,
      null,
      { text: "Alex", position: "top", separator: "blank", frequency: "all" },
    );
    expect(out.failed).toBe(false);
    expect(rec.sent).toEqual([
      "Alex\n\nOlá!",
      "Alex\n\nComo vai?\n\nPosso ajudar?",
    ]);
    expect(rec.sent[1]?.split("Alex")).toHaveLength(2);
  });

  // And `once` holds in both directions: a `top` signature whose first balloon already landed must
  // not come back on the retry, and a `bottom` one must still close it.
  test("the consolidated retry does not re-sign a top signature already delivered", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    await deliverReply(
      failingStub(rec, (_c, n) => n === 2),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
      undefined,
      undefined,
      null,
      { text: "Alex", position: "top", separator: "blank", frequency: "once" },
    );
    expect(rec.sent).toEqual(["Alex\n\nOlá!", "Como vai?\n\nPosso ajudar?"]);
  });

  test("the consolidated retry still closes with a bottom signature", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    await deliverReply(
      failingStub(rec, (_c, n) => n === 2),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
      undefined,
      undefined,
      null,
      {
        text: "Alex",
        position: "bottom",
        separator: "blank",
        frequency: "once",
      },
    );
    expect(rec.sent).toEqual(["Olá!", "Como vai?\n\nPosso ajudar?\n\nAlex"]);
  });

  // THE RETRY IS ITS OWN MESSAGE, and with `all` the question "did the model already sign this?"
  // has to be asked of the retry, not of the whole reply it was cut from. Asked of the original, the
  // opening copy would answer for a remainder that merely starts with the same word, and the retry
  // would go out bare.
  test("the consolidated retry is not silenced by a copy it does not contain", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const SIG2 = "Alex\nSupport";
    await deliverReply(
      failingStub(rec, (_c, n) => n === 3),
      1,
      `${SIG2}\n\nO agente responsável é:\n\nAlex`,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
      undefined,
      undefined,
      null,
      { text: SIG2, position: "bottom", separator: "blank", frequency: "all" },
    );
    // The model's own copy opens the reply and is left whole; every other message carries one,
    // including the retry.
    expect(rec.sent[0]).toBe(SIG2);
    expect(rec.sent.at(-1)).toBe(`Alex\n\n${SIG2}`);
  });

  // And with `once` the question is the other one: did the model already sign this TURN. Only the
  // original reply can answer that, so a copy the customer already received in an earlier balloon
  // still keeps the retry bare.
  test("the consolidated retry stays bare when the model signed the turn already", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    await deliverReply(
      failingStub(rec, (_c, n) => n === 3),
      1,
      "Alex\n\nUm.\n\nDois.",
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
      undefined,
      undefined,
      null,
      {
        text: "Alex",
        position: "bottom",
        separator: "blank",
        frequency: "once",
      },
    );
    expect(rec.sent.at(-1)).toBe("Dois.");
    expect(rec.sent.join("|")).not.toContain("Dois.\n\nAlex");
  });

  // THE RETRY CARRIES A SIGNATURE IF AND ONLY IF THE BALLOONS IT REPLACES DID. A frequency-and-
  // position conditional could disagree with the balloon pass: with the copy merged at the ceiling,
  // the balloon is recognised and skipped, and the retry's lossy reconstruction does not match
  // the signature exactly, so it would prepend a second one.
  test("the consolidated retry repeats the decision its balloons already got", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const SIG3 = "Alex\n\n  Minha Empresa";
    await deliverReply(
      failingStub(rec, (_c, n) => n === 2),
      1,
      `Bom dia.\n\nResposta.\n\n${SIG3}`,
      { ...SPLIT_DEFAULTS, enabled: true, maxChunks: 2 },
      noSleep,
      undefined,
      undefined,
      null,
      { text: SIG3, position: "top", separator: "blank", frequency: "all" },
    );
    // The balloon holding the model's own copy was skipped, so its retry is skipped too.
    expect(rec.sent.at(-1)).toBe("Resposta.\n\nAlex\n\nMinha Empresa");
  });

  // ONE MESSAGE, ONE SIGNATURE, and a retry that spans several balloons can already contain the
  // model's own copy inside one of them. "Some balloon was signed" says the retry SHOULD carry one;
  // whether it already does is `attachSignature`'s own question, asked of the retry's own text
  // through the same normalisation the merge performs. "Some balloon was left alone" would not do:
  // that balloon may hold only a FRAGMENT of the copy.
  test("the consolidated retry does not add a second copy to one it already carries", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const SIG3 = "Alex\n\n  Minha Empresa";
    await deliverReply(
      failingStub(rec, (_c, n) => n === 2),
      1,
      `Bom dia.\n\nMais informação.\n\nResposta.\n\n${SIG3}`,
      { ...SPLIT_DEFAULTS, enabled: true, maxChunks: 3 },
      noSleep,
      undefined,
      undefined,
      null,
      { text: SIG3, position: "top", separator: "blank", frequency: "all" },
    );
    const last = rec.sent.at(-1) ?? "";
    expect(last.split("Minha Empresa")).toHaveLength(2);
  });

  // A FRAGMENT IS NOT A COPY. The walk leaves every balloon of a multi-balloon copy alone, so an
  // untouched balloon proves nothing about what the retry carries: here the first half of the
  // closing already landed and the retry holds only the second, which is a message with the
  // company on it and not the agent.
  test("a retry holding only a FRAGMENT of the copy still gets its signature", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const SIG4 = "Alex\n\nSupport";
    await deliverReply(
      failingStub(rec, (_c, n) => n === 2),
      1,
      `${SIG4}\n\nSegue o retorno.`,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
      undefined,
      undefined,
      null,
      { text: SIG4, position: "bottom", separator: "blank", frequency: "all" },
    );
    expect(rec.sent.at(-1)).toContain("Alex");
  });

  // CONTENT IS NOT AN IDENTITY, and a conversation legitimately holds the same words twice. Matching
  // any occurrence reports a chunk that genuinely did not land as delivered, drops it from what is
  // owed, and silently truncates the reply while the turn reports `posted`. The boundary is what
  // makes the match mean "this send".
  test("an identical OLDER message does not answer for a send that failed", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n === 1, {
        // The customer was greeted with the same words in an earlier reply.
        history: ["Olá!"],
      }),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // The whole reply is still owed: the old "Olá!" predates the boundary and proves nothing.
    expect(rec.sent).toEqual(["Olá!\n\nComo vai?\n\nPosso ajudar?"]);
    expect(out).toEqual({ delivered: 1, failed: false, unproven: false });
  });

  // The same hazard from inside one reply: two balloons with identical text. The boundary advances
  // past each message we create, so the first cannot answer for the second.
  test("an identical EARLIER balloon of this same reply does not answer for a later one", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n === 2),
      1,
      "Certo!\n\nCerto!\n\nJá te retorno.",
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // Balloon 1 landed; balloon 2 is identical to it and did NOT land, so it is still owed.
    expect(rec.sent).toEqual(["Certo!", "Certo!\n\nJá te retorno."]);
    expect(out).toEqual({ delivered: 2, failed: false, unproven: false });
  });

  // THE LAST STRETCH OF I/O, which the recheck before it does not cover: the consolidated retry and
  // its own read-back. With nothing delivered, `failed` is what makes the caller throw, and a throw
  // after a /reset puts `lastError` back on the conversation the operator had just cleared.
  test("a run called off during the consolidated retry is not a failure", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    let asks = 0;
    const out = await deliverReply(
      // Everything fails and nothing lands, so the retry's reconciliation finds nothing either.
      failingStub(rec, () => true),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
      undefined,
      async () => {
        asks += 1;
        // Live through the first balloon and through the post-failure recheck; the command commits
        // while the consolidated retry is in flight.
        return asks > 2;
      },
    );
    expect(rec.sent).toEqual([]);
    // Nothing delivered, and standing down is NOT a failure — so the caller does not throw.
    expect(out).toEqual({ delivered: 0, failed: false, unproven: false });
  });

  // A CONFIRMATION IS ALSO A BOUNDARY, and this is the case that proves it: `A / B / B`, where the
  // middle B lands under a rejection and the final B then genuinely does not land. With the boundary
  // left at A, the second read-back sees the middle B sitting past it and reports the final chunk as
  // delivered: a silently truncated reply, through the mechanism that exists to prevent one.
  test("a chunk confirmed by read-back moves the boundary past itself", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n >= 2, {
        // Send 2 (the middle B) is accepted despite being reported as failed; send 3 (the
        // consolidated retry, which is the final B) is rejected and never lands.
        storeOnFailure: (n) => n === 2,
      }),
      1,
      "Certo!\n\nJá te retorno.\n\nJá te retorno.",
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // Two landed: "Certo!" by send, the middle "Já te retorno." by read-back. The third never did,
    // and must be reported as missing rather than matched against its own twin.
    expect(out).toEqual({ delivered: 2, failed: true, unproven: false });
  });

  // TWO messages past the boundary carrying the same text, which the boundary alone cannot rule out:
  // it advances past what WE write, and a human writing from the console mid-reply is not us. Taking
  // the oldest match then leaves the newer one — the human's — available to answer for a later
  // balloon that never landed, reporting a truncated reply as complete.
  test("a person's identical message cannot answer for our send", async () => {
    const sent: string[] = [];
    let n = 0;
    let nextId = 100;
    const stored: Array<{
      id: number;
      content: string;
      sendId: string | null;
    }> = [{ id: nextId++, content: "antigo", sendId: null }];
    const client = {
      sendMessage: async (
        _c: number,
        content: string,
        o?: { sendId?: string },
      ) => {
        n += 1;
        const id = nextId++;
        if (n === 2) {
          // Our balloon lands and the response is lost...
          stored.push({ id, content, sendId: o?.sendId ?? null });
          // ...and an operator types the very same words from the console right after it. A person
          // typing in Chatwoot writes no `content_attributes`, so their copy carries no name.
          stored.push({ id: nextId++, content, sendId: null });
          throw new Error("chatwoot 502");
        }
        if (n === 3) throw new Error("chatwoot 502");
        sent.push(content);
        stored.push({ id, content, sendId: o?.sendId ?? null });
        return { id };
      },
      getMessages: async () => ({
        payload: stored.map((m) => ({
          id: m.id,
          content: m.content,
          message_type: 1,
          private: false,
          content_attributes:
            m.sendId === null ? {} : { fazer_ai_send_id: m.sendId },
        })),
      }),
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;

    const out = await deliverReply(
      client,
      1,
      "Olá!\n\nComo vai?\n\nComo vai?",
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // Balloon 1 sent, balloon 2 confirmed by read-back, balloon 3 genuinely lost — and the human's
    // copy must not be mistaken for it.
    expect(out).toEqual({ delivered: 2, failed: true, unproven: false });
  });

  // The consolidated retry is a send like any other: it carries the same 15s deadline, so a
  // rejection is just as ambiguous. Reporting `failed` with nothing else delivered is what makes
  // the caller throw, which runs the whole turn again and posts a second copy of a reply the
  // customer already has.
  test("the consolidated retry reconciles too, instead of declaring failure", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      // Every send is reported as failed, and the SECOND one (the consolidated retry) is
      // nonetheless accepted by Chatwoot.
      failingStub(rec, () => true, { storeOnFailure: (n) => n === 2 }),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // The reply is with the customer, so this is not a failed turn — and the caller must not throw.
    expect(out.failed).toBe(false);
    expect(out.delivered).toBe(1);
  });

  // AN UNREADABLE CONVERSATION IS `unknown`, AND UNKNOWN IS NOT ABSENT. The balloon was written on
  // the far side and the read that would prove it fails, which is one event and not two: the
  // overloaded Chatwoot that loses the POST's response is the one that cannot answer the read either.
  // Resending would duplicate; leaving it out is a gap, and a gap is reported (`failed` is the
  // partial badge on the conversation).
  test("an unreadable conversation leaves the chunk out instead of risking a duplicate", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n === 2, {
        storeOnFailure: () => true,
        readFails: true,
      }),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // Balloon 2 is not in the retry: it may already be there. Balloon 3 was never attempted, so it
    // is owed for certain and still goes.
    expect(rec.sent).toEqual(["Olá!", "Posso ajudar?"]);
    expect(out).toEqual({
      delivered: 2,
      failed: true,
      unproven: true,
      wholeWith: [expect.any(String)],
    });
  });

  // A READ THAT SUCCEEDS AND SAYS NOTHING is unknown, and the three shapes of "nothing" that a
  // successful HTTP call can carry all reduce to the same empty list. Reading that as absence would
  // resend a balloon that may be sitting in the conversation.
  test.each([
    ["an empty page", { payload: [] }],
    ["a response with no payload", {}],
    ["a null body", null],
  ])(
    "a read-back answering %s leaves the chunk out rather than resending it",
    async (_label, body) => {
      const rec = { sent: [] as string[], typing: [] as boolean[] };
      let n = 0;
      const client = {
        sendMessage: async (_c: number, content: string) => {
          n += 1;
          if (n === 1) throw new Error("chatwoot 502");
          rec.sent.push(content);
          return { id: 900 + n };
        },
        getMessages: async () => body,
        toggleTyping: async () => ({}),
      } as unknown as ChatwootClient;

      const out = await deliverReply(
        client,
        1,
        three,
        { ...SPLIT_DEFAULTS, enabled: true },
        noSleep,
      );
      // Balloon 1 is unaccounted for and stays out. The two that were never attempted still go, as
      // one consolidated send.
      expect(rec.sent).toEqual(["Como vai?\n\nPosso ajudar?"]);
      expect(out).toEqual({
        delivered: 1,
        failed: true,
        unproven: true,
        wholeWith: [expect.any(String)],
      });
    },
  );

  // THE FIRST BALLOON FAILING: nothing has been sent yet, so there is no completed send to page back
  // to. Here the read fails too, so the verdict is honestly unknown and the chunk stays out, instead
  // of the WHOLE reply going back on the wire.
  test("the first balloon, unprovable, is not put back on the wire", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n === 1, {
        // The first send lands on the far side and is reported as failed to us...
        storeOnFailure: (n) => n === 1,
        // ...and the conversation cannot be read either.
        readFails: true,
      }),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // Never `["Olá!\n\nComo vai?\n\nPosso ajudar?"]`, which is the whole reply a second time.
    expect(rec.sent).toEqual(["Como vai?\n\nPosso ajudar?"]);
    expect(out).toEqual({
      delivered: 1,
      failed: true,
      unproven: true,
      wholeWith: [expect.any(String)],
    });
  });

  // The failed request burned up to 15s and the read-back is more I/O, so the fence answered before
  // the first send is about a moment long gone. A /reset landing in that stretch is the operator
  // clearing the conversation: what follows is a stand-down, NOT a failure — reported as one it
  // would put `lastError` back on what they had just cleared.
  test("a run called off during the failed send does not post the remainder", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    let asks = 0;
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n === 2),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
      undefined,
      async () => {
        asks += 1;
        // Live for balloons 1 and 2; the command commits while the failed send is in flight.
        return asks > 2;
      },
    );
    // The remainder never went out, and standing down is not a failure.
    expect(rec.sent).toEqual(["Olá!"]);
    expect(out).toEqual({ delivered: 1, failed: false, unproven: false });
  });

  test("the remainder is retried ONCE: a second failure stops, it does not walk the rest", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      failingStub(rec, (_c, n) => n >= 2),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    expect(out.delivered).toBe(1);
    expect(out.failed).toBe(true);
    expect(rec.sent).toEqual(["Olá!"]);
  });

  test("nothing landed → failed with delivered 0, for the caller to throw on", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      failingStub(rec, () => true),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    expect(out.delivered).toBe(0);
    expect(out.failed).toBe(true);
    expect(rec.sent).toEqual([]);
  });

  test("the typing indicator is cleared even when every send fails", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    await deliverReply(
      failingStub(rec, () => true),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // Left on, the customer watches an agent "type" a reply that is never coming.
    expect(rec.typing.at(-1)).toBe(false);
  });

  // SPLITTING OFF ASKS THE SAME QUESTION. There is no remainder to salvage here, so nothing is ever
  // resent, but whether the TURN may run again does not depend on how many balloons the reply had.
  // Reporting every rejection as unaccounted for would settle the burst and retire the delivery on a
  // reply that may never have been written.
  test("split disabled: a rejected send is checked, and a proven absence is not unproven", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      failingStub(rec, () => true),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: false },
      noSleep,
    );
    // The conversation was read and does not hold it, so the turn may run again.
    expect(out).toEqual({ delivered: 0, failed: true, unproven: false });
  });

  test("split disabled: a send the far side accepted is not reported as lost", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      failingStub(rec, () => true, { storeOnFailure: () => true }),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: false },
      noSleep,
    );
    // Rejected to us, written on the far side, and the read-back finds it by name.
    expect(out).toEqual({ delivered: 1, failed: false, unproven: false });
  });

  test("split disabled: a rejection nobody could check is unproven", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    const out = await deliverReply(
      failingStub(rec, () => true, { readFails: true }),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: false },
      noSleep,
    );
    expect(out).toEqual({
      delivered: 0,
      failed: true,
      unproven: true,
      wholeWith: [expect.any(String)],
    });
  });

  // AN ERROR THAT NEVER LEFT THE PROCESS IS A PROVEN ABSENCE. `ChatwootMissingTokenError` is raised
  // before any request is built, so there is no far side to ask and nothing to be uncertain about.
  // Read as unknown it would cost the customer their answer: the turn reports `posted-partial`, the
  // burst is settled and the delivery retired, with nothing sent and nothing ever retrying.
  test.each([
    ["split enabled", true],
    ["split disabled", false],
  ])(
    "%s: a send that never reached the wire is a proven absence, not an unknown",
    async (_label, enabled) => {
      let reads = 0;
      const client = {
        sendMessage: async () => {
          throw new ChatwootMissingTokenError("POST /messages");
        },
        getMessages: async () => {
          reads += 1;
          return { payload: [] };
        },
        toggleTyping: async () => ({}),
      } as unknown as ChatwootClient;
      const out = await deliverReply(
        client,
        1,
        three,
        { ...SPLIT_DEFAULTS, enabled },
        noSleep,
      );
      expect(out.unproven).toBe(false);
      expect(out.delivered).toBe(0);
      // And it does not even ask: there is nothing on the far side to ask about.
      expect(reads).toBe(0);
    },
  );

  // `calledOff` is the operator clearing the conversation, not a failure — the same distinction
  // `deliverPendingAttachments` draws between a revocation and a failed send. Reported as a failure,
  // a /reset landing mid-split would put `lastError` back on the conversation it had just cleared.
  test("a called-off run is not a failure", async () => {
    const rec = { sent: [] as string[], typing: [] as boolean[] };
    let wanted = true;
    const out = await deliverReply(
      failingStub(rec, () => false),
      1,
      three,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
      undefined,
      async () => {
        const off = !wanted;
        wanted = false;
        return off;
      },
    );
    expect(out).toEqual({ delivered: 1, failed: false, unproven: false });
  });

  // TEXT THE MODEL WROTE REACHES THE CUSTOMER AS WRITTEN. Chatwoot renders every
  // outgoing message as Liquid, so `{{contact.email}}` in a reply arrives filled with the
  // contact's email. Each balloon goes out escaped; the operator's signature, which is theirs to
  // template, is attached as it is. Wire shapes are pinned in chatwoot-liquid.test.ts.
  describe("Liquid in the model's text", () => {
    const EMAIL = "{{ '{{' }}contact.email}}";
    test("split off: the one message is escaped", async () => {
      const rec = { sent: [] as string[], typing: [] as boolean[] };
      await deliverReply(
        failingStub(rec, () => false),
        1,
        "Seu cadastro: {{contact.email}} fim",
        { ...SPLIT_DEFAULTS, enabled: false },
        noSleep,
      );
      expect(rec.sent).toEqual([`Seu cadastro: ${EMAIL} fim`]);
    });

    test("split on: every balloon is escaped, and one without Liquid is untouched", async () => {
      const rec = { sent: [] as string[], typing: [] as boolean[] };
      await deliverReply(
        failingStub(rec, () => false),
        1,
        "Oi {{contact.email}}\n\nComo vai?\n\nRef {{foo}}",
        { ...SPLIT_DEFAULTS, enabled: true },
        noSleep,
      );
      expect(rec.sent).toEqual([
        `Oi ${EMAIL}`,
        "Como vai?",
        "Ref {{ '{{' }}foo}}",
      ]);
    });

    test("the operator's signature keeps its own Liquid, the model's text does not", async () => {
      const rec = { sent: [] as string[], typing: [] as boolean[] };
      await deliverReply(
        failingStub(rec, () => false),
        1,
        "Resposta com {{foo}}",
        { ...SPLIT_DEFAULTS, enabled: false },
        noSleep,
        undefined,
        undefined,
        null,
        {
          text: "Att {{contact.name}}",
          position: "bottom",
          separator: "blank",
          frequency: "once",
        },
      );
      expect(rec.sent).toEqual([
        "Resposta com {{ '{{' }}foo}}\n\nAtt {{contact.name}}",
      ]);
    });

    test("the consolidated retry is escaped and signed once, like the balloons it replaces", async () => {
      const rec = { sent: [] as string[], typing: [] as boolean[] };
      const out = await deliverReply(
        failingStub(rec, (_c, n) => n === 2),
        1,
        "Olá {{a}}\n\nComo {{b}}\n\nFim {{c}}",
        { ...SPLIT_DEFAULTS, enabled: true },
        noSleep,
        undefined,
        undefined,
        null,
        {
          text: "Att {{contact.name}}",
          position: "bottom",
          separator: "blank",
          frequency: "once",
        },
      );
      expect(out.failed).toBe(false);
      expect(rec.sent).toEqual([
        "Olá {{ '{{' }}a}}",
        "Como {{ '{{' }}b}}\n\nFim {{ '{{' }}c}}\n\nAtt {{contact.name}}",
      ]);
    });

    // Whether the retry is signed is read off the balloons it replaces, which differ from the raw
    // text by the escape alone: that difference is not a signature.
    test("a retry after a top signature already delivered is escaped and not signed again", async () => {
      const rec = { sent: [] as string[], typing: [] as boolean[] };
      await deliverReply(
        failingStub(rec, (_c, n) => n === 2),
        1,
        "Olá {{a}}\n\nComo {{b}}\n\nFim",
        { ...SPLIT_DEFAULTS, enabled: true },
        noSleep,
        undefined,
        undefined,
        null,
        {
          text: "Alex",
          position: "top",
          separator: "blank",
          frequency: "once",
        },
      );
      expect(rec.sent).toEqual([
        "Alex\n\nOlá {{ '{{' }}a}}",
        "Como {{ '{{' }}b}}\n\nFim",
      ]);
    });

    // The operator's text standing in for the reply (a guardrail template) keeps its Liquid.
    test("operator text is sent as written, signature included", async () => {
      const rec = { sent: [] as string[], typing: [] as boolean[] };
      await deliverReply(
        failingStub(rec, () => false),
        1,
        "Olá {{contact.name}}",
        { ...SPLIT_DEFAULTS, enabled: true },
        noSleep,
        undefined,
        undefined,
        null,
        {
          text: "Alex",
          position: "bottom",
          separator: "blank",
          frequency: "once",
        },
        false,
      );
      expect(rec.sent).toEqual(["Olá {{contact.name}}\n\nAlex"]);
    });

    // The escape's syntax is not words the customer reads, so it does not stretch the typing pause.
    test("the typing pause is measured on the text the customer reads", async () => {
      const waits: number[] = [];
      const rec = { sent: [] as string[], typing: [] as boolean[] };
      await deliverReply(
        failingStub(rec, () => false),
        1,
        "Use `{{foo}}`.",
        { ...SPLIT_DEFAULTS, enabled: true },
        async (ms: number) => {
          waits.push(ms);
        },
      );
      expect(waits).toEqual([typingDelayMs("Use `{{foo}}`.", SPLIT_DEFAULTS)]);
    });

    test("an unsigned retry is escaped too", async () => {
      const rec = { sent: [] as string[], typing: [] as boolean[] };
      await deliverReply(
        failingStub(rec, (_c, n) => n === 2),
        1,
        "Olá {{a}}\n\nComo {{b}}\n\nFim",
        { ...SPLIT_DEFAULTS, enabled: true },
        noSleep,
      );
      expect(rec.sent).toEqual([
        "Olá {{ '{{' }}a}}",
        "Como {{ '{{' }}b}}\n\nFim",
      ]);
    });
  });
});

// A DELIVERY PROVES ITSELF BY NAME, NOT BY TEXT. The POST can hit its 15s deadline with the
// message already written on the far side, and on a one-balloon reply a blind retry is not a
// remainder, it is the answer a second time. Text is not an identity, so each send carries an id of
// its own in `content_attributes` and the read-back asks for THAT message. See docs/split.md,
// "A rejected send is not an undelivered one".
describe("deliverReply: a send that proves itself by name (issue #499)", () => {
  // Personifies the fork (chatwoot-pro, `Messages::MessageBuilder`): `content_attributes` given to
  // the create is persisted verbatim and comes back on the read.
  function identityStub(o: {
    // The far side accepted and STORED it, and only the response was lost — the shape the error
    // type cannot distinguish from a write that never happened.
    failOn: (n: number) => boolean;
    // Every read fails, which is the same overloaded Chatwoot that made the POST time out.
    readFails?: boolean;
    // Only a PRE-SEND read fails (one made before the first send), the read that breaks first under
    // the load that causes the timeout. The delivery path makes none, so a first balloon that fails is
    // settled by its id alone.
    boundaryReadFails?: boolean;
    history?: string[];
  }) {
    let n = 0;
    let nextId = 100;
    const stored: Array<{
      id: number;
      content: string;
      sendId: string | null;
    }> = (o.history ?? ["oi"]).map((content) => ({
      id: nextId++,
      content,
      sendId: null,
    }));
    const client = {
      sendMessage: async (
        _c: number,
        content: string,
        opts?: { sendId?: string },
      ) => {
        n += 1;
        const id = nextId++;
        stored.push({ id, content, sendId: opts?.sendId ?? null });
        if (o.failOn(n)) throw new Error("chatwoot timeout");
        return { id };
      },
      getMessages: async (_c: number, q?: { before?: number }) => {
        if (o.readFails) throw new Error("chatwoot 500");
        // NOTE: a pre-send read, told apart by the only thing that distinguishes it: nothing has been
        // sent yet. The delivery path makes no such read; this branch makes one fail if it ever exists.
        if (n === 0 && o.boundaryReadFails) {
          throw new Error("chatwoot 500 (boundary read)");
        }
        const upTo =
          q?.before === undefined
            ? stored
            : stored.filter((m) => m.id < (q.before as number));
        return {
          payload: upTo.map((m) => ({
            id: m.id,
            content: m.content,
            message_type: 1,
            private: false,
            content_attributes:
              m.sendId === null ? {} : { fazer_ai_send_id: m.sendId },
          })),
        };
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    // What the customer reads, counted over what the far side HOLDS and not over what the
    // client believes it sent: the gap between those two is what this block guards.
    const timesRead = (text: string): number =>
      stored.filter((m) => m.content.includes(text.trim())).length;
    return { client, stored, timesRead };
  }
  const noSleep = async () => {};
  const ONE = "Qual faixa de investimento você tá pensando?";

  // The core case. Every read fails, so the identity cannot be checked either, and the answer to
  // "I cannot prove it" must not be to send the whole reply a second time.
  test("a one-balloon reply is never sent twice, even when nothing can be proved", async () => {
    const s = identityStub({ failOn: (n) => n === 1, readFails: true });
    const out = await deliverReply(
      s.client,
      1,
      ONE,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    expect(s.timesRead(ONE)).toBe(1);
    // NOTE: nothing could be proved, so the turn is told so: `runLoadedTurn` throws on this pair,
    // which is what writes `lastError` and the private note, instead of reporting success while the
    // customer reads it twice.
    expect(out).toEqual({
      delivered: 0,
      failed: true,
      unproven: true,
      wholeWith: [expect.any(String)],
    });
  });

  // With no boundary at all (the FIRST send is the one that failed), the id is still readable, so
  // the read-back proves the delivery and sends nothing. `boundaryReadFails` fails any pre-send read,
  // so this also proves the proof does not depend on one.
  test("the first send proves itself when the boundary read is the thing that failed", async () => {
    const s = identityStub({ failOn: (n) => n === 1, boundaryReadFails: true });
    const out = await deliverReply(
      s.client,
      1,
      ONE,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    expect(s.timesRead(ONE)).toBe(1);
    expect(out).toEqual({ delivered: 1, failed: false, unproven: false });
  });

  // WHY AN ID AND NOT THE TEXT, on the one balloon where the text can never decide: the first.
  // Nothing has been sent yet, so there is no boundary, and a reply that says the same thing twice
  // cannot be told apart by its text. By id, the lost first balloon is proved and only the second
  // goes out.
  test("two balloons of the same text cannot answer for each other", async () => {
    const s = identityStub({ failOn: (n) => n === 1, boundaryReadFails: true });
    const out = await deliverReply(
      s.client,
      1,
      "Certo!\n\nCerto!",
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // Exactly two: the one whose response was lost, proved by its id, and the second sent normally.
    expect(s.timesRead("Certo!")).toBe(2);
    expect(out).toEqual({ delivered: 2, failed: false, unproven: false });
  });

  // OUT OF PAGES IS UNKNOWN, NOT ABSENT. The walk has a ceiling, and reaching it means the message
  // was never found NOR ruled out: a conversation that moved faster than the read could page back.
  // Treating that as absence is the duplication the read-back exists to prevent, one exit deeper.
  test("running out of pages is unknown, not proof that nothing landed", async () => {
    const nextId = 100;
    const attempted: string[] = [];
    // Always a full page of strangers, so the walk never runs out of history and never matches.
    const client = {
      sendMessage: async (_c: number, content: string) => {
        attempted.push(content);
        throw new Error("chatwoot timeout");
      },
      getMessages: async (_c: number, q?: { before?: number }) => {
        const top = q?.before ?? nextId + 1000;
        return {
          payload: Array.from({ length: 20 }, (_v, k) => ({
            id: top - 1 - k,
            content: "conversa que andou",
            message_type: 1,
            private: false,
            content_attributes: {},
          })),
        };
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    const out = await deliverReply(
      client,
      1,
      ONE,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // ONE attempt. Read as absence, the ceiling would put the reply back on the wire — which is
    // the duplicate, reached through the exit rather than through the read.
    expect(attempted).toEqual([ONE]);
    expect(out).toEqual({
      delivered: 0,
      failed: true,
      unproven: true,
      wholeWith: [expect.any(String)],
    });
  });

  // THE CONSOLIDATED RETRY IS A SEND LIKE ANY OTHER, so it can also end unknown — and an unknown
  // retry is not a delivered one. Counting it would tell the caller the customer has an answer
  // nobody can show, which is `posted` on a conversation that may hold nothing.
  test("a retry that cannot be proved is not counted as delivered", async () => {
    const s = identityStub({ failOn: () => true, readFails: true });
    const out = await deliverReply(
      s.client,
      1,
      "Olá!\n\nComo vai?",
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // Balloon 1 unprovable and left out; the remainder sent and also unprovable.
    expect(out).toEqual({
      delivered: 0,
      failed: true,
      unproven: true,
      // The balloon that broke, and the one message that took the rest.
      wholeWith: [expect.any(String), expect.any(String)],
    });
    expect(s.timesRead("Como vai?")).toBe(1);
  });

  // A DEGRADED LATER PAGE IS UNKNOWN, NOT THE TOP OF THE HISTORY. Reaching the end of the history is
  // what lets a read prove absence with no boundary to stop at, and the signature for it — an empty
  // list — is also what a body that is not a list at all, and a page whose rows are all unreadable,
  // both reduce to once parsed. Reading either as the end resends a chunk that may be sitting on
  // that very page: the same collapse this function exists to undo, one page deeper.
  //
  // The first read is already unknown on any empty answer, so the walk has to get PAST it: the
  // newest page carries strangers, and the degraded response is the one behind them.
  test.each([
    ["a body that is not a list", {}],
    ["a null body", null],
    ["a page whose rows are all unreadable", { payload: [{ nope: 1 }, {}] }],
    // NOTE: a page that MOSTLY parsed is why the three shapes are one rule: the entry that did not
    // could be the message being looked for, and a cursor taken from the rows that did parse would
    // walk straight past it.
    [
      "a page where only some rows are readable",
      {
        payload: [
          { id: 8999, content: "legível", message_type: 1, private: false },
          { nope: 1 },
        ],
      },
    ],
  ])(
    "a later page answering %s is unknown, not the end of the history",
    async (_label, second) => {
      const attempted: string[] = [];
      let page = 0;
      const client = {
        sendMessage: async (_c: number, content: string) => {
          attempted.push(content);
          throw new Error("chatwoot timeout");
        },
        getMessages: async (_c: number, q?: { before?: number }) => {
          page += 1;
          if (page > 1) return second;
          const top = q?.before ?? 9000;
          return {
            payload: Array.from({ length: 20 }, (_v, k) => ({
              id: top - 1 - k,
              content: "conversa que andou",
              message_type: 1,
              private: false,
              content_attributes: {},
            })),
          };
        },
        toggleTyping: async () => ({}),
      } as unknown as ChatwootClient;
      const out = await deliverReply(
        client,
        1,
        ONE,
        { ...SPLIT_DEFAULTS, enabled: true },
        noSleep,
      );
      // One attempt. Read as the end of the history, this would put the reply back on the wire.
      expect(attempted).toEqual([ONE]);
      expect(out).toEqual({
        delivered: 0,
        failed: true,
        unproven: true,
        wholeWith: [expect.any(String)],
      });
    },
  );

  // THE CASE THE RULE EXISTS FOR, spelled out on its own because the table above cannot reach it: it
  // needs a boundary, and a boundary only exists once a send has succeeded. Balloon 1 lands and
  // gives one; balloon 2 times out with the message written; the read-back comes back with a page
  // whose readable rows reach BACK PAST that boundary, and one row it could not read, which is our
  // message. Proving absence off that page drops the chunk into the retry and duplicates it.
  test("an unreadable row on a page that reaches the boundary still blocks the proof", async () => {
    const sent: string[] = [];
    let n = 0;
    let nextId = 500;
    let firstSendId: number | null = null;
    const client = {
      sendMessage: async (_c: number, content: string) => {
        n += 1;
        const id = nextId++;
        if (n === 2) throw new Error("chatwoot timeout"); // escrita feita, resposta perdida
        sent.push(content);
        if (n === 1) firstSendId = id;
        return { id };
      },
      // Everything readable is OLDER than balloon 1, so the page reaches the boundary; the message
      // we are asking about is the entry that could not be read.
      getMessages: async () => ({
        payload: [
          { nope: "a mensagem que estamos procurando, ilegível" },
          {
            id: (firstSendId as number) - 1,
            content: "oi",
            message_type: 0,
            private: false,
          },
        ],
      }),
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    const out = await deliverReply(
      client,
      1,
      "Olá!\n\nComo vai?\n\nPosso ajudar?",
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // Balloon 2 must NOT be in the retry: it may be the row nothing could read.
    expect(sent).toEqual(["Olá!", "Posso ajudar?"]);
    expect(out).toEqual({
      delivered: 2,
      failed: true,
      unproven: true,
      wholeWith: [expect.any(String)],
    });
  });

  // The other side of that rule, so "degraded" cannot become "every empty page": a WELL-FORMED empty
  // list on a later page IS the top of the history. Without this the walk could never prove absence
  // with no boundary, and a send that genuinely failed on the first balloon would never be resent.
  test("a well-formed empty later page is the end of the history, and the chunk is resent", async () => {
    const attempted: string[] = [];
    let page = 0;
    const client = {
      sendMessage: async (_c: number, content: string) => {
        attempted.push(content);
        if (attempted.length === 1) throw new Error("chatwoot timeout");
        return { id: 1 };
      },
      getMessages: async (_c: number, q?: { before?: number }) => {
        // Each read-back walks from the newest page again.
        if (q?.before === undefined) page = 0;
        page += 1;
        if (page > 1) return { payload: [] };
        const top = q?.before ?? 9000;
        return {
          payload: Array.from({ length: 20 }, (_v, k) => ({
            id: top - 1 - k,
            content: "conversa que andou",
            message_type: 1,
            private: false,
            content_attributes: {},
          })),
        };
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    const out = await deliverReply(
      client,
      1,
      ONE,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    // Proved absent, so the reply is owed and goes again — nothing can be duplicated by sending a
    // message that is not there.
    expect(attempted).toEqual([ONE, ONE]);
    expect(out).toEqual({ delivered: 1, failed: false, unproven: false });
  });

  // THE ANCHOR IS WHAT STOPS THE WALK WHEN THE FIRST SEND IS THE ONE THAT FAILS. Nothing has been
  // sent, so no completed send can supply a stopping point, and a conversation with real history
  // fills every page the ceiling allows with rows that were there before the attempt. Without the
  // anchor the walk runs out of pages and answers `unknown`: the chunk is dropped and the reply never
  // arrives at all.
  test("a long history does not exhaust the walk when the caller names an anchor", async () => {
    const attempted: string[] = [];
    let stored = 0;
    const HISTORY_TOP = 4000;
    const client = {
      sendMessage: async (_c: number, content: string) => {
        attempted.push(content);
        stored += 1;
        throw new Error("chatwoot timeout");
      },
      // A hundred and forty messages of history, all older than the anchor: five full pages plus
      // more behind them, so the ceiling is reached before the top of the history ever is.
      getMessages: async (_c: number, q?: { before?: number }) => {
        const top = q?.before ?? HISTORY_TOP + 1;
        return {
          payload: Array.from({ length: 20 }, (_v, k) => ({
            id: top - 1 - k,
            content: "conversa antiga",
            message_type: 1,
            private: false,
            content_attributes: {},
          })),
        };
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    const out = await deliverReply(
      client,
      1,
      ONE,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
      undefined,
      undefined,
      // Everything the read can see is at or below this, so the first page already reaches it.
      HISTORY_TOP,
    );
    // TWICE, and that is the anchor working rather than a duplicate: the read PROVED the balloon is
    // not in the conversation, so the reply is genuinely owed and the consolidated retry sends it.
    // The retry is rejected too and proved absent in turn, which is why nothing is reported as
    // delivered. Without the anchor the first verdict is `unknown`, there is no retry at all, and
    // the customer gets nothing while the turn settles the burst.
    expect(attempted).toEqual([ONE, ONE]);
    expect(stored).toBe(2);
    expect(out).toEqual({ delivered: 0, failed: true, unproven: false });
  });

  // AND THE SAME ON THE PATH WITH NO SPLITTING, which has even less to fall back on: it never has a
  // completed send to stop at, so the caller's anchor is the only stopping point it will ever get.
  test("split disabled: a long history does not exhaust the walk either", async () => {
    const attempted: string[] = [];
    const HISTORY_TOP = 4000;
    const client = {
      sendMessage: async (_c: number, content: string) => {
        attempted.push(content);
        throw new Error("chatwoot timeout");
      },
      getMessages: async (_c: number, q?: { before?: number }) => {
        const top = q?.before ?? HISTORY_TOP + 1;
        return {
          payload: Array.from({ length: 20 }, (_v, k) => ({
            id: top - 1 - k,
            content: "conversa antiga",
            message_type: 1,
            private: false,
            content_attributes: {},
          })),
        };
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    const out = await deliverReply(
      client,
      1,
      ONE,
      { ...SPLIT_DEFAULTS, enabled: false },
      noSleep,
      undefined,
      undefined,
      HISTORY_TOP,
    );
    // The walk reached the anchor, so the absence is proven and the turn may run again. A timeout on
    // our side does not say the request ended, so nothing is resent on this path.
    expect(attempted).toEqual([ONE]);
    expect(out).toEqual({ delivered: 0, failed: true, unproven: false });
  });

  // The same conversation with NO anchor is the case the anchor exists for: honestly unknown.
  test("the same long history with no anchor is unknown, not absent", async () => {
    const client = {
      sendMessage: async () => {
        throw new Error("chatwoot timeout");
      },
      getMessages: async (_c: number, q?: { before?: number }) => {
        const top = q?.before ?? 4001;
        return {
          payload: Array.from({ length: 20 }, (_v, k) => ({
            id: top - 1 - k,
            content: "conversa antiga",
            message_type: 1,
            private: false,
            content_attributes: {},
          })),
        };
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    const out = await deliverReply(
      client,
      1,
      ONE,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    expect(out).toEqual({
      delivered: 0,
      failed: true,
      unproven: true,
      wholeWith: [expect.any(String)],
    });
  });

  // A STATUS CHATWOOT ANSWERS WITHOUT WRITING A MESSAGE is a proven absence, like the missing token.
  // Read as unknown, an expired credential would stop answering customers in silence: every turn
  // would settle its burst and retire its delivery with nothing sent.
  test.each([
    ["401", 401],
    ["403", 403],
    ["404", 404],
    ["422", 422],
  ])(
    "a %s is a proven absence, so the reply is still owed",
    async (_label, status) => {
      let reads = 0;
      const client = {
        sendMessage: async () => {
          throw new ChatwootApiError(status, "POST /messages");
        },
        getMessages: async () => {
          reads += 1;
          return { payload: [] };
        },
        toggleTyping: async () => ({}),
      } as unknown as ChatwootClient;
      const out = await deliverReply(
        client,
        1,
        ONE,
        { ...SPLIT_DEFAULTS, enabled: true },
        noSleep,
      );
      expect(out).toEqual({ delivered: 0, failed: true, unproven: false });
      expect(reads).toBe(0);
    },
  );

  // And the ones that CAN have been served before the response was lost stay ambiguous, which is the
  // whole reason the read-back exists. A list that swallowed these would be back to guessing.
  test.each([
    ["500", 500],
    ["502", 502],
    ["429", 429],
  ])("a %s is still ambiguous and is read back", async (_label, status) => {
    let reads = 0;
    const client = {
      sendMessage: async () => {
        throw new ChatwootApiError(status, "POST /messages");
      },
      getMessages: async () => {
        reads += 1;
        throw new Error("chatwoot 500");
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    const out = await deliverReply(
      client,
      1,
      ONE,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    expect(reads).toBeGreaterThan(0);
    expect(out).toEqual({
      delivered: 0,
      failed: true,
      unproven: true,
      wholeWith: [expect.any(String)],
    });
  });

  // A SPENT BUDGET IS UNKNOWN TOO, and this is the exit an overloaded Chatwoot actually takes: the
  // read does answer, just too slowly to walk far enough. Read as absence it resends, which is the
  // duplicate reached through the clock instead of through an error. The budget reads `Date.now()`,
  // so the first page moves the system clock past it instead of waiting it out.
  test("a budget spent mid-walk is unknown, not proof that nothing landed", async () => {
    const attempted: string[] = [];
    let page = 0;
    const client = {
      sendMessage: async (_c: number, content: string) => {
        attempted.push(content);
        throw new Error("chatwoot timeout");
      },
      getMessages: async (_c: number, q?: { before?: number }) => {
        page += 1;
        // The FIRST page eats the whole budget, so the second is entered with nothing left.
        if (page === 1) setSystemTime(new Date(Date.now() + 10_050));
        const top = q?.before ?? 9000;
        return {
          payload: Array.from({ length: 20 }, (_v, k) => ({
            id: top - 1 - k,
            content: "conversa que andou",
            message_type: 1,
            private: false,
            content_attributes: {},
          })),
        };
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    let out: Awaited<ReturnType<typeof deliverReply>>;
    try {
      out = await deliverReply(
        client,
        1,
        ONE,
        { ...SPLIT_DEFAULTS, enabled: true },
        noSleep,
      );
    } finally {
      setSystemTime();
    }
    expect(page).toBe(1);
    expect(attempted).toEqual([ONE]);
    expect(out).toEqual({
      delivered: 0,
      failed: true,
      unproven: true,
      wholeWith: [expect.any(String)],
    });
  });

  // THE READ-BACK'S BUDGET IS SHARED ACROSS ITS PAGES, so a conversation that needs three of them
  // is not three times the wait: each page is handed what is LEFT of one deadline, never a fresh
  // one. Asserted on the timeouts the client receives, because that is where the sharing shows.
  test("every page of a read-back spends the same one budget", async () => {
    const timeouts: number[] = [];
    const nextId = 500;
    const client = {
      sendMessage: async () => {
        throw new Error("chatwoot timeout");
      },
      getMessages: async (_c: number, q?: { before?: number }, ms?: number) => {
        if (ms !== undefined) timeouts.push(ms);
        // Real wall clock, and the reason the assertion below can be strict: pages that return in
        // the same millisecond spend nothing, and a shared budget is indistinguishable from a fresh
        // one until time actually passes.
        await new Promise((r) => setTimeout(r, 2));
        const top = q?.before ?? nextId + 1000;
        return {
          payload: Array.from({ length: 20 }, (_v, k) => ({
            id: top - 1 - k,
            content: "conversa que andou",
            message_type: 1,
            private: false,
            content_attributes: {},
          })),
        };
      },
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    await deliverReply(
      client,
      1,
      ONE,
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    expect(timeouts.length).toBeGreaterThan(1);
    // Strictly decreasing: a fresh deadline per page would hand out the same number every time.
    for (let k = 1; k < timeouts.length; k += 1) {
      expect(timeouts[k] as number).toBeLessThan(timeouts[k - 1] as number);
    }
    expect(timeouts[0] as number).toBeLessThanOrEqual(10_000);
  });

  // THE CHUNK THAT COULD NOT BE PROVED IS NEVER RESENT. It is the one message that may already be
  // on the far side, so including it is the duplication; everything after it is owed for certain.
  test("an unprovable chunk is left out of the retry, and the rest still goes", async () => {
    const s = identityStub({ failOn: (n) => n === 2, readFails: true });
    const out = await deliverReply(
      s.client,
      1,
      "Olá!\n\nComo vai?\n\nPosso ajudar?",
      { ...SPLIT_DEFAULTS, enabled: true },
      noSleep,
    );
    expect(s.timesRead("Como vai?")).toBe(1);
    expect(s.timesRead("Posso ajudar?")).toBe(1);
    // Balloon 1 and the consolidated remainder. `failed` because balloon 2 is unaccounted for, and
    // that is what puts the partial badge on the conversation.
    expect(out).toEqual({
      delivered: 2,
      failed: true,
      unproven: true,
      wholeWith: [expect.any(String)],
    });
  });
});

// A REFUSAL FOR A PASSING CAUSE IS OWED A SECOND SEND. A statement timeout on the far side rolls the
// INSERT back and answers 503; the read-back proves the message is not there, so sending it again
// cannot duplicate it. Without that second send the reply is simply gone: the turn's throw does not
// retry, because the watermark already moved (docs/split.md, "It does not throw").
describe("deliverReply: a send refused for a passing cause is sent again (issue #1538)", () => {
  function stub(failFor: (post: number) => Error | null) {
    const posts: Array<{ content: string; sendId: string | null }> = [];
    let nextId = 101;
    // What Chatwoot holds: the customer message this reply answers, then whatever it accepted.
    const stored: Array<{
      id: number;
      content: string;
      sendId: string | null;
    }> = [{ id: 100, content: "Onde compro?", sendId: null }];
    const client = {
      sendMessage: async (
        _c: number,
        content: string,
        o?: { sendId?: string },
      ) => {
        const sendId = o?.sendId ?? null;
        posts.push({ content, sendId });
        const err = failFor(posts.length);
        if (err) throw err;
        const id = nextId++;
        stored.push({ id, content, sendId });
        return { id };
      },
      getMessages: async () => ({
        payload: stored.map((m) => ({
          id: m.id,
          content: m.content,
          message_type: 1,
          private: false,
          content_attributes:
            m.sendId === null ? {} : { fazer_ai_send_id: m.sendId },
        })),
      }),
      toggleTyping: async () => ({}),
    } as unknown as ChatwootClient;
    return { client, posts, stored };
  }
  // The fork's answer to a statement timeout: 503 with `Retry-After`, after the rollback.
  const busy = () =>
    new ChatwootApiError(503, "POST /conversations/1/messages", undefined, {
      retryAfter: true,
    });
  const one = "Você pode comprar pelo site.";
  const modes = [
    ["split disabled", false],
    ["split enabled", true],
  ] as const;

  test.each(modes)(
    "%s: a 503 read back as absent is sent once more, under the same id, after a pause",
    async (_label, enabled) => {
      const { client, posts, stored } = stub((n) => (n === 1 ? busy() : null));
      // Which sends had gone out when each pause began: the backoff is the one taken after the
      // first send and before the second.
      const pauses: Array<{ ms: number; afterPosts: number }> = [];
      const out = await deliverReply(
        client,
        1,
        one,
        { ...SPLIT_DEFAULTS, enabled },
        async (ms) => {
          pauses.push({ ms, afterPosts: posts.length });
        },
        undefined,
        async () => false,
        100,
      );
      expect(out).toEqual({ delivered: 1, failed: false, unproven: false });
      expect(posts).toHaveLength(2);
      expect(posts[1]?.sendId).toBe(posts[0]?.sendId ?? "");
      expect(stored.filter((m) => m.content === one)).toHaveLength(1);
      const backoff = pauses.filter((p) => p.afterPosts === 1);
      expect(backoff).toHaveLength(1);
      expect(backoff[0]?.ms).toBeGreaterThanOrEqual(2000);
      expect(backoff[0]?.ms).toBeLessThanOrEqual(3000);
    },
  );

  test.each(modes)(
    "%s: a refusal Chatwoot answers before writing (422, 401) is not sent again",
    async (_label, enabled) => {
      for (const status of [422, 401]) {
        const { client, posts } = stub(
          () => new ChatwootApiError(status, "POST /conversations/1/messages"),
        );
        const out = await deliverReply(
          client,
          1,
          one,
          { ...SPLIT_DEFAULTS, enabled },
          async () => {},
          undefined,
          async () => false,
          100,
        );
        expect(out).toEqual({ delivered: 0, failed: true, unproven: false });
        expect(posts).toHaveLength(1);
      }
    },
  );

  test.each(modes)(
    "%s: a second 503 ends it, with nothing landed and that proven",
    async (_label, enabled) => {
      const { client, posts } = stub(() => busy());
      const out = await deliverReply(
        client,
        1,
        one,
        { ...SPLIT_DEFAULTS, enabled },
        async () => {},
        undefined,
        async () => false,
        100,
      );
      expect(out).toEqual({ delivered: 0, failed: true, unproven: false });
      expect(posts).toHaveLength(2);
    },
  );

  test.each(modes)(
    "%s: a retry rejected after Chatwoot wrote it counts as delivered, not failed",
    async (_label, enabled) => {
      const { client, posts, stored } = stub((n) => {
        if (n === 1) return busy();
        return null;
      });
      // The second send lands and its response is lost: stored, but reported as a failure.
      const send = client.sendMessage.bind(client);
      (client as unknown as { sendMessage: typeof send }).sendMessage = async (
        ...args: Parameters<typeof send>
      ) => {
        const res = await send(...args);
        if (posts.length === 2) throw busy();
        return res;
      };
      const out = await deliverReply(
        client,
        1,
        one,
        { ...SPLIT_DEFAULTS, enabled },
        async () => {},
        undefined,
        async () => false,
        100,
      );
      expect(out).toEqual({ delivered: 1, failed: false, unproven: false });
      expect(posts).toHaveLength(2);
      expect(stored.filter((m) => m.content === one)).toHaveLength(1);
    },
  );

  test("split enabled: a balloon that commits late cannot answer for the consolidated retry", async () => {
    const two = "Primeiro.\n\nSegundo.";
    // The first POST's INSERT commits only once the consolidated retry is on the wire: after the
    // re-read that cleared the retry, and before the retry's own read-back.
    const late: { commit?: () => void } = {};
    const { client, posts, stored } = stub((n) => {
      if (n === 2) late.commit?.();
      return busy();
    });
    late.commit = () => {
      const first = posts[0];
      if (first)
        stored.push({ id: 900, content: first.content, sendId: first.sendId });
    };
    const out = await deliverReply(
      client,
      1,
      two,
      { ...SPLIT_DEFAULTS, enabled: true },
      async () => {},
      undefined,
      async () => false,
      100,
    );
    // "Segundo." never landed: the late first balloon must not stand in for the whole retry.
    expect(posts).toHaveLength(2);
    expect(posts[1]?.sendId).not.toBe(posts[0]?.sendId);
    expect(out.failed).toBe(true);
  });

  test.each(modes)(
    "%s: a refusal that comes back after a /reset is a stand-down, not a failure",
    async (_label, enabled) => {
      const { client, posts } = stub(
        () => new ChatwootApiError(422, "POST /conversations/1/messages"),
      );
      const out = await deliverReply(
        client,
        1,
        one,
        { ...SPLIT_DEFAULTS, enabled },
        async () => {},
        undefined,
        // Cleared while the POST was in flight.
        async () => posts.length > 0,
        100,
      );
      expect(out).toEqual({ delivered: 0, failed: false, unproven: false });
      expect(posts).toHaveLength(1);
    },
  );

  test.each(modes)(
    "%s: a first send that commits during the pause is not sent a second time",
    async (_label, enabled) => {
      const { client, posts, stored } = stub(() => busy());
      const out = await deliverReply(
        client,
        1,
        one,
        { ...SPLIT_DEFAULTS, enabled },
        async () => {
          // Rejected to us, read back as absent, and then its INSERT commits while the agent waits.
          const first = posts[0];
          if (posts.length === 1 && first) {
            stored.push({
              id: 900,
              content: first.content,
              sendId: first.sendId,
            });
          }
        },
        undefined,
        async () => false,
        100,
      );
      expect(posts).toHaveLength(1);
      expect(stored.filter((m) => m.content === one)).toHaveLength(1);
      expect(out).toEqual({ delivered: 1, failed: false, unproven: false });
    },
  );

  // The original can still be running when nobody on Chatwoot's side answered, and it can commit
  // after any read-back: resending there is how a reply is written twice.
  test.each([
    ["a timeout on our side", () => new Error("The operation timed out.")],
    [
      "a proxy's 502",
      () => new ChatwootApiError(502, "POST /conversations/1/messages"),
    ],
    [
      "a proxy's 504",
      () => new ChatwootApiError(504, "POST /conversations/1/messages"),
    ],
    [
      "a 503 without Retry-After",
      () => new ChatwootApiError(503, "POST /conversations/1/messages"),
    ],
    [
      "a 500",
      () => new ChatwootApiError(500, "POST /conversations/1/messages"),
    ],
  ])(
    "split disabled: %s does not say the request ended, and is not sent again",
    async (_label, error) => {
      const { client, posts } = stub(() => error());
      const out = await deliverReply(
        client,
        1,
        one,
        { ...SPLIT_DEFAULTS, enabled: false },
        async () => {},
        undefined,
        async () => false,
        100,
      );
      expect(posts).toHaveLength(1);
      expect(out).toEqual({ delivered: 0, failed: true, unproven: false });
    },
  );

  test.each(modes)(
    "%s: a run called off during the pause sends nothing more and is not a failure",
    async (_label, enabled) => {
      const { client, posts } = stub(() => busy());
      let pausedAfterFailure = false;
      const out = await deliverReply(
        client,
        1,
        one,
        { ...SPLIT_DEFAULTS, enabled },
        async () => {
          if (posts.length === 1) pausedAfterFailure = true;
        },
        undefined,
        // The /reset lands while the agent waits to send again.
        async () => pausedAfterFailure,
        100,
      );
      expect(out).toEqual({ delivered: 0, failed: false, unproven: false });
      expect(posts).toHaveLength(1);
    },
  );
});
