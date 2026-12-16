/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { BehaviorTab } from "@/client/pages/agents/BehaviorTab";
import type { FollowUpModelState } from "@/client/pages/agents/followUpModelFormState";
import { newSnoozedStep } from "@/client/pages/agents/snoozedFollowUpFormState";
import { behaviorTabProps } from "./behaviorTabProps";

// The follow-up turns' own model: one value for both ladders, drawn in each ladder's section while
// that ladder is on, so an operator who runs only the snoozed ladder can still reach it.
//
// Every assertion reduces to a number or a boolean BEFORE expect (see BehaviorTabSnoozedFollowUp).

const realFetch = globalThis.fetch;
const stubFetch = (async () =>
  new Response(JSON.stringify({ labels: [], accountCount: 1 }), {
    headers: { "content-type": "application/json" },
  })) as unknown as typeof globalThis.fetch;

const UNSET: FollowUpModelState = {
  provider: "",
  model: "",
  credentialRef: "",
  baseURL: "",
};

function renderWith(args: {
  followUp: boolean;
  snoozed: boolean;
  mode?: "production" | "monitoring";
  followUpModel?: FollowUpModelState;
}): void {
  render(
    <BehaviorTab
      {...behaviorTabProps({
        mode: args.mode ?? "production",
        dirty: true,
        followUp: {
          enabled: args.followUp,
          steps: [],
          pauseWhileAppointment: false,
        },
        snoozedFollowUp: {
          enabled: args.snoozed,
          signature: false,
          cadences: [{ label: null, steps: [newSnoozedStep()] }],
        },
        followUpModel: args.followUpModel ?? UNSET,
      })}
    />,
  );
}

const FIELD = /^(Follow-up model|Modelo do follow-up)$/;
const SHARED =
  /same model as the follow-up above|mesmo modelo do follow-up acima/i;
const fields = () => screen.queryAllByText(FIELD).length;
const saveDisabled = () =>
  (screen.getByRole("button", { name: /^(Save|Salvar)$/ }) as HTMLButtonElement)
    .disabled;

describe("the follow-up model field", () => {
  beforeAll(() => {
    globalThis.fetch = stubFetch;
  });
  afterEach(() => cleanup());
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  test("is drawn in each section whose ladder is on, the second saying it is shared", () => {
    const seen: number[][] = [];
    for (const [followUp, snoozed] of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      renderWith({ followUp, snoozed });
      seen.push([fields(), screen.queryAllByText(SHARED).length]);
      cleanup();
    }
    expect(seen).toEqual([
      [2, 1],
      [1, 0],
      [1, 1],
      [0, 0],
    ]);
  });

  // Each section draws it under the switch that turns that section on, never above it.
  test("comes after the switch of the section that draws it", () => {
    renderWith({ followUp: true, snoozed: true });
    const after = (anchor: RegExp, field: Element) =>
      Boolean(
        screen.getByText(anchor).compareDocumentPosition(field) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      );
    const [first, second] = screen.getAllByText(FIELD);
    if (!first || !second)
      throw new Error("expected the field in both sections");
    expect([
      after(/^(Send a follow-up when|Enviar follow-up quando)/, first),
      after(/^(Remind the customer when|Lembrar o cliente quando)/, second),
    ]).toEqual([true, true]);
  });

  // Drawn like the memory's summary model: the title carries a "?" whose help says what the model does,
  // and that sentence is not spelled out under the fields.
  test("is titled like the summary model, its explanation behind a help button", () => {
    renderWith({ followUp: true, snoozed: true });
    const helps = screen.queryAllByRole("button", {
      name: /^(Show help|Mostrar ajuda): (Follow-up model|Modelo do follow-up)$/,
    }).length;
    const spelled = screen.queryAllByText(
      /model that writes the follow-ups|modelo que escreve os follow-ups|writes the reminders|escreve os lembretes/i,
    ).length;
    const titleTags = screen.getAllByText(FIELD).map((el) => el.tagName);
    expect([helps, spelled, titleTags]).toEqual([2, 0, ["P", "P"]]);
  });

  // The endpoint checks hold Save while the field is on screen, and only then.
  test("an endpoint that is not a URL holds Save while a ladder draws the field", () => {
    const bad: FollowUpModelState = {
      provider: "openai-compatible",
      model: "local",
      credentialRef: "",
      baseURL: "not a url",
    };
    renderWith({ followUp: false, snoozed: true, followUpModel: bad });
    const on = saveDisabled();
    cleanup();
    renderWith({ followUp: false, snoozed: false, followUpModel: bad });
    const off = saveDisabled();
    cleanup();
    // A monitoring agent hides both sections: a Save held by a field nobody can see is a dead button.
    renderWith({
      followUp: true,
      snoozed: true,
      mode: "monitoring",
      followUpModel: bad,
    });
    expect([on, off, saveDisabled()]).toEqual([true, false, false]);
  });
});
