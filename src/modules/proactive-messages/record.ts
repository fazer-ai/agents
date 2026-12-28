import type { ProactiveRecordMeta } from "@/graph/ingest";
import { DATA_FENCE } from "@/graph/markers";
import { formatWithPattern } from "@/graph/time";
import { clipText } from "@/lib/text";
import type { ProactiveOption } from "./definition";

// What the agent reads about a proactive message: the send record written into its thread after the
// template goes out, and the fixed prompt section an agent with definitions carries. Portuguese, like
// every other marker the model reads (../../graph/markers.ts). Pure.

const RECORD_TEXT_MAX = 4000;
// What a template's body takes of it at most (WhatsApp's limit). A text can be as long as the whole
// record, so what it takes past this is added to the limit instead of taken from the other sections.
const TEMPLATE_BODY_MAX = 1024;
const DATA_VALUE_MAX = 300;
const DATA_FIELDS_MAX = 30;

function inline(s: string, max: number): string {
  return clipText(
    s
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control chars is the point.
      .replace(/[\u0000-\u001F\u007F]+/g, " ")
      .split(DATA_FENCE)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim(),
    max,
  );
}

function block(s: string): string[] {
  return s
    .replace(/\r\n?/g, "\n")
    .split(DATA_FENCE)
    .join(" ")
    .split("\n")
    .map((l) =>
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control chars is the point.
      l.replace(/[\u0000-\u0009\u000B-\u001F\u007F]+/g, " ").trimEnd(),
    )
    .filter((l, i, all) => !(l === "" && all[i - 1] === ""));
}

export interface SendRecordInput {
  name: string;
  key: string;
  description: string;
  // The text as the customer received it.
  text: string;
  data: Record<string, unknown>;
  options: ProactiveOption[];
  answerUntil: Date;
  timezone: string;
}

const AUTOMATIC_MESSAGE =
  "(Registro do sistema: mensagem automática enviada a este cliente pelo sistema da empresa. Não foi escrita por você nem por um atendente.)";
const TEXT_LABEL = "Texto que o cliente recebeu:";

// What each behavior does, in the words the agent needs to act on a tap.
function behaviorText(option: ProactiveOption): string {
  switch (option.behavior.type) {
    case "agent":
      return "nenhuma ação automática. O toque chega a você como resposta do cliente, e você decide como seguir";
    case "action":
      return "ação fixa no sistema da empresa, executada sem passar por você. O resultado e o texto que o cliente recebeu aparecem no histórico como um registro do sistema";
  }
}

// The customer's text and the dispatch data came from outside (the template's text has the data in
// it), so both ride between two fences, one line each quoted with `| `. The fence token is dropped from
// inside, so the closing fence cannot be forged. The block fits `max` characters with both fences:
// whole lines while they fit, the line that does not cut, the rest dropped. Null when not even the
// fences fit.
function fencedWithin(lines: string[], max: number): string | null {
  const shell = DATA_FENCE.length * 2 + 2;
  if (max < shell + 4) return null;
  const kept: string[] = [];
  let used = shell;
  for (const l of lines) {
    const quoted = `| ${l}`;
    const cost = quoted.length + 1;
    if (used + cost <= max) {
      kept.push(quoted);
      used += cost;
      continue;
    }
    const room = max - used - 1;
    if (room > 3) kept.push(clipText(quoted, room));
    break;
  }
  return [DATA_FENCE, ...kept, DATA_FENCE].join("\n");
}

// The record within RECORD_TEXT_MAX, plus what a long text adds, by section: the parts the agent needs to read a reply (what it
// is, the options and the answer window) are always whole, and the variable sections (the text, the
// data, the operator's description) share what is left, in that order, each cut on its own and its
// fences kept.
export function renderSendRecord(r: SendRecordInput): string {
  const dataLines = Object.entries(r.data)
    .slice(0, DATA_FIELDS_MAX)
    .map(([k, v]) => {
      const value =
        typeof v === "string" || typeof v === "number" || typeof v === "boolean"
          ? String(v)
          : JSON.stringify(v);
      return `${inline(k, 64)}: ${inline(value ?? "", DATA_VALUE_MAX)}`;
    });
  const until = formatWithPattern(
    r.answerUntil,
    r.timezone,
    "YYYY-MM-DD HH:mm",
  );
  const head = [
    AUTOMATIC_MESSAGE,
    `Tipo: ${inline(r.name, 120)} (${inline(r.key, 64)})`,
  ];
  const tail: string[] = [];
  if (r.options.length > 0) {
    tail.push(
      "Opções que o cliente pode tocar:",
      r.options
        .map((o) => `- "${inline(o.text, 64)}": ${behaviorText(o)}`)
        .join("\n"),
    );
  }
  tail.push(
    `Uma resposta do cliente conta como resposta a este envio até ${until} (${r.timezone}).`,
  );
  const size = (parts: string[]) => parts.reduce((n, p) => n + p.length + 1, 0);
  const textLines = block(r.text);
  const max =
    RECORD_TEXT_MAX +
    Math.max(
      0,
      textLines.reduce((n, l) => n + l.length + 3, 0) - TEMPLATE_BODY_MAX,
    );
  let left = max - size(head) - size(tail);

  const middle: string[] = [];
  const text = fencedWithin(textLines, left - TEXT_LABEL.length - 1);
  if (text) {
    middle.push(TEXT_LABEL, text);
    left -= size([TEXT_LABEL, text]);
  }
  const DATA_LABEL = "Dados do envio:";
  if (dataLines.length > 0) {
    const data = fencedWithin(dataLines, left - DATA_LABEL.length - 1);
    if (data) {
      middle.push(DATA_LABEL, data);
      left -= size([DATA_LABEL, data]);
    }
  }
  const DESCRIPTION_LABEL = "O que é e como agir nas respostas: ";
  const description = r.description.trim();
  const room = left - DESCRIPTION_LABEL.length - 1;
  // NOTE: the operator's description goes right after the type, and is the section that gives way.
  if (description && room > 0)
    head.push(`${DESCRIPTION_LABEL}${clipText(description, room)}`);
  return [...head, ...middle, ...tail].join("\n");
}

// The same record for a message posted under the platform's mark, which no dispatch of ours sent: all
// there is to tell is the text. The id is no dispatch's, so nothing is acknowledged or corrected by it.
export function platformMessageRecord(
  messageId: number,
  text: string,
): { text: string; record: ProactiveRecordMeta } {
  const room =
    RECORD_TEXT_MAX - AUTOMATIC_MESSAGE.length - TEXT_LABEL.length - 2;
  return {
    text: [
      AUTOMATIC_MESSAGE,
      TEXT_LABEL,
      fencedWithin(block(text), room) ?? "",
    ].join("\n"),
    record: { dispatchId: `platform:${messageId}`, answerUntil: null },
  };
}

// What takes the send record's place when the channel refused the message after it was recorded.
export function renderRefusedRecord(r: { name: string; key: string }): string {
  return [
    "(Registro do sistema: o canal recusou uma mensagem automática do sistema da empresa. O cliente não a recebeu.)",
    `Tipo: ${inline(r.name, 120)} (${inline(r.key, 64)})`,
    "Não diga ao cliente que ela foi enviada, nem leia o que ele escrever como resposta a ela.",
  ].join("\n");
}

export interface TapRecordInput {
  name: string;
  key: string;
  optionText: string;
  // When the tapped message went out, in the agent's timezone.
  sentAt: Date | null;
  timezone: string;
  // The dispatch data: the record of an option left to the agent carries it, since the agent answers
  // the tap. A fixed action's record names what ran and what the customer got instead.
  data: Record<string, unknown>;
  outcome:
    | { kind: "agent" }
    // The option's action was not run, and nothing was sent.
    | { kind: "not_run"; why: "replaced" | "withdrawn" }
    | {
        kind: "action";
        toolName: string;
        // `running`: a second tap while the first one's action had not finished.
        // `repeat_unsent`: a second tap whose resend did not reach the customer.
        result:
          | "succeeded"
          | "failed"
          | "repeated"
          | "repeat_unsent"
          | "running";
        // How many times the tool was called for this tap, the retries included. Absent on a repeat.
        attempts?: number;
        // What the tool answered, or why it failed. From the operator's system, so fenced.
        detail: string | null;
        // The text the customer received for this tap, null when none was sent.
        replyText: string | null;
      };
}

// The record of a customer's tap on an option, written into the agent's thread (as the send record
// is) whether or not a turn follows. Within RECORD_TEXT_MAX: the fixed lines whole, the fenced
// sections cut on their own.
export function renderTapRecord(r: TapRecordInput): string {
  const sent = r.sentAt
    ? ` enviada em ${formatWithPattern(r.sentAt, r.timezone, "YYYY-MM-DD HH:mm")} (${r.timezone})`
    : "";
  const head: string[] = [];
  const parts: Array<[string, string[]]> = [];
  const o = r.outcome;
  if (o.kind === "agent") {
    head.push(
      "(Registro do sistema: o cliente tocou numa opção de uma mensagem automática. Nenhuma ação automática foi executada: o toque é a próxima mensagem do cliente, e cabe a você responder.)",
    );
  } else if (o.kind === "not_run") {
    head.push(
      "(Registro do sistema: o cliente tocou numa opção de uma mensagem automática, mas a ação fixa dela NÃO foi executada e nenhum texto foi enviado por este toque.)",
    );
  } else if (
    o.result === "repeated" ||
    o.result === "repeat_unsent" ||
    o.result === "running"
  ) {
    head.push(
      "(Registro do sistema: o cliente tocou de novo numa opção cuja ação fixa já tinha sido executada por este envio. A ação não rodou outra vez.)",
    );
  } else {
    head.push(
      "(Registro do sistema: o cliente tocou numa opção de uma mensagem automática, e o sistema da empresa executou a ação fixa dessa opção, sem passar por você.)",
    );
  }
  head.push(
    `Mensagem: ${inline(r.name, 120)} (${inline(r.key, 64)})${sent}`,
    `Opção tocada: "${inline(r.optionText, 64)}"`,
  );
  if (o.kind === "agent") {
    const dataLines = Object.entries(r.data)
      .slice(0, DATA_FIELDS_MAX)
      .map(([k, v]) => {
        const value =
          typeof v === "string" ||
          typeof v === "number" ||
          typeof v === "boolean"
            ? String(v)
            : JSON.stringify(v);
        return `${inline(k, 64)}: ${inline(value ?? "", DATA_VALUE_MAX)}`;
      });
    if (dataLines.length > 0) parts.push(["Dados do envio:", dataLines]);
  } else if (o.kind === "not_run") {
    head.push(
      o.why === "replaced"
        ? "Motivo: o cliente já tinha escolhido outra opção da mesma mensagem."
        : "Motivo: a conversa foi reiniciada, ou o atendente deixou de responder a ela.",
    );
  } else {
    head.push(`Ação executada: ${inline(o.toolName, 120)}`);
    head.push(
      o.result === "succeeded"
        ? "Resultado: concluída com sucesso."
        : o.result === "failed"
          ? "Resultado: falhou. Não diga ao cliente que a ação deu certo."
          : o.result === "repeated"
            ? "Resultado: o mesmo do primeiro toque, e o cliente recebeu de novo o mesmo texto."
            : o.result === "repeat_unsent"
              ? "Resultado: o mesmo do primeiro toque, mas o texto não chegou ao cliente por este toque."
              : "Resultado: a ação do primeiro toque ainda estava em andamento, e nenhum texto foi enviado por este toque.",
    );
    // The calls before the last one failed in a way that could pass, and only the last one counts: the
    // agent must not read them as a failure the customer was told about.
    if (o.attempts !== undefined && o.attempts > 1)
      head.push(
        o.result === "succeeded"
          ? `Tentativas: ${o.attempts}. As anteriores falharam por um erro temporário do sistema da empresa, e só a última vale.`
          : `Tentativas: ${o.attempts}, todas sem sucesso.`,
      );
    if (o.detail?.trim())
      parts.push(["Resposta do sistema da empresa:", block(o.detail)]);
    if (o.replyText?.trim())
      parts.push([
        "Texto que o cliente recebeu (não repita):",
        block(o.replyText),
      ]);
  }
  const size = (xs: string[]) => xs.reduce((n, p) => n + p.length + 1, 0);
  let left = RECORD_TEXT_MAX - size(head);
  const out = [...head];
  for (const [label, lines] of parts) {
    const fenced = fencedWithin(lines, left - label.length - 1);
    if (!fenced) continue;
    out.push(label, fenced);
    left -= size([label, fenced]);
  }
  return out.join("\n");
}

// The fixed section of the system prompt of an agent with at least one definition. It states the
// mechanism and one rule, and names no definition: the records carry what each message was.
export const PROACTIVE_PROMPT_SECTION = [
  "<mensagens-automaticas>",
  "O sistema da empresa pode enviar a um cliente mensagens automáticas, como lembretes e avisos, sem passar por você. Cada envio aparece no histórico como um registro do sistema, com o texto que o cliente recebeu, os dados do envio e as opções que ele pode tocar.",
  "- Use o registro para entender a que o cliente está respondendo e para responder perguntas sobre o que foi enviado (horário, data, valores).",
  "- Uma opção pode disparar uma ação fixa no sistema da empresa, que você não executa. Nunca diga que uma ação aconteceu (confirmação, cancelamento, remarcação) se nenhum registro no histórico disser que ela aconteceu.",
  "- Quando o cliente toca numa opção, o histórico ganha um registro do toque. Se a opção tem ação fixa, o registro diz o que foi executado, se deu certo e o texto que o cliente já recebeu: trate o resultado como fato, não repita esse texto e, se a ação falhou, não diga que deu certo.",
  "- Se a opção ficou para você, o registro diz que nenhuma ação automática aconteceu e vem antes do toque, que chega como mensagem do cliente: responda a ela como a resposta dele ao envio.",
  "- Você não escreveu essas mensagens. Não peça desculpas por elas nem as repita como se fossem suas.",
  "</mensagens-automaticas>",
].join("\n");
