/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { ProactiveOptionEditor } from "@/client/pages/agents/ProactiveOptionEditor";
import {
  formFromDefinition,
  type ProactiveOptionView,
  proactiveFormBody,
} from "@/client/pages/agents/proactiveMessagesForm";

// The failure's team and labels belong to the escape, not to the retry: a single call that fails
// escalates too. So with the retry switched off they are still on screen, still hold what was saved,
// and still go in the body of the next save. Every assertion reduces to a string before expect.

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

function stub(): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    const json = url.pathname.includes("agents-teams")
      ? {
          agents: [],
          teams: [
            { id: 11, name: "Recepção" },
            { id: 22, name: "Pendências" },
          ],
          accounts: [1],
          inboxesWithoutMembers: [],
          unreadable: [],
          responderAccountCount: 1,
          pinGaps: {},
        }
      : url.pathname.includes("labels")
        ? { labels: [{ title: "pendente", color: "#a22" }], accountCount: 1 }
        : url.pathname.includes("code-tools")
          ? { tools: [] }
          : { tools: [], toolDefinitions: [] };
    return new Response(JSON.stringify(json), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

const SAVED = {
  index: 1,
  text: "Remarcar",
  behavior: {
    type: "action" as const,
    tool: { kind: "http" as const, id: "21" },
    args: {},
    handoffTeamId: null,
    labels: [],
    resolve: false,
    retry: { enabled: false, attempts: 3, windowSeconds: 60 },
    onFailure: { labels: ["pendente"], handoffTeamId: 22 },
    reply: { success: "Remarcado.", failure: "Não deu.", field: null },
  },
};

let last: ProactiveOptionView | null = null;
function Harness({ initial }: { initial: ProactiveOptionView }) {
  const [option, setOption] = useState(initial);
  last = option;
  return (
    <ul>
      <ProactiveOptionEditor
        agentId="54"
        inboxId="258"
        option={option}
        choices={{
          tools: [],
          toolsFailed: false,
          labels: [],
          multiAccount: false,
        }}
        onChange={setOption}
      />
    </ul>
  );
}

describe("a fixed action's failure escape with the retry off", () => {
  test("reopened from a save, it shows the failure's team and labels, and sends them again", async () => {
    stub();
    const form = formFromDefinition({
      key: "lembrete",
      name: "Lembrete",
      inboxId: "258",
      description: "",
      template: null,
      text: null,
      options: [SAVED],
      answerWindowHours: 168,
    });
    const reopened = form.options[0] as ProactiveOptionView;
    render(<Harness initial={reopened} />);
    const team = screen.getByLabelText(
      "Hand over to a team when it fails",
    ) as HTMLSelectElement;
    await waitFor(() => expect(team.value).toBe("22"));
    expect(String(screen.queryAllByText("pendente").length > 0)).toBe("true");
    expect(
      String(
        (
          screen.getByRole("switch", {
            name: "Try again before giving up",
          }) as HTMLElement
        ).getAttribute("aria-checked"),
      ),
    ).toBe("false");
    const body = proactiveFormBody({
      ...form,
      options: [last as ProactiveOptionView],
    });
    const behavior = (body.options[0] as { behavior: Record<string, unknown> })
      .behavior;
    expect(JSON.stringify(behavior.onFailure)).toBe(
      JSON.stringify({ labels: ["pendente"], handoffTeamId: 22 }),
    );
    expect(JSON.stringify(behavior.retry)).toBe(
      JSON.stringify({ enabled: false, attempts: 3, windowSeconds: 60 }),
    );
  });
});
