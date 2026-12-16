import { DATA_FENCE } from "@/graph/markers";
import { formatWithPattern } from "@/graph/time";
import { clipText } from "@/lib/text";
import type { ProactiveOption } from "./definition";

// What the agent reads about a proactive message: the send record written into its thread after the
// template goes out, and the fixed prompt section an agent with definitions carries. Portuguese, like
// every other marker the model reads (../../graph/markers.ts). Pure.

const RECORD_TEXT_MAX = 4000;
const DATA_VALUE_MAX = 300;
const DATA_FIELDS_MAX = 30;

// The customer's text and the dispatch data came from outside (the template's text has the data in
// it), so both ride between two fences, one line each quoted with `| `. The fence token is dropped from
// inside, so the closing fence cannot be forged.
function fenced(lines: string[]): string {
  return [DATA_FENCE, ...lines.map((l) => `| ${l}`), DATA_FENCE].join("\n");
}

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

// What each behavior does, in the words the agent needs to act on a tap.
function behaviorText(option: ProactiveOption): string {
  switch (option.behavior.type) {
    case "agent":
      return "nenhuma ação automática. O toque chega a você como resposta do cliente, e você decide como seguir";
  }
}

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
  const parts = [
    "(Registro do sistema: mensagem automática enviada a este cliente pelo sistema da empresa. Não foi escrita por você nem por um atendente.)",
    `Tipo: ${inline(r.name, 120)} (${inline(r.key, 64)})`,
  ];
  const description = r.description.trim();
  if (description)
    parts.push(`O que é e como agir nas respostas: ${description}`);
  parts.push("Texto que o cliente recebeu:", fenced(block(r.text)));
  if (dataLines.length > 0) parts.push("Dados do envio:", fenced(dataLines));
  if (r.options.length > 0) {
    parts.push(
      "Opções que o cliente pode tocar:",
      r.options
        .map((o) => `- "${inline(o.text, 64)}": ${behaviorText(o)}`)
        .join("\n"),
    );
  }
  parts.push(
    `Uma resposta do cliente conta como resposta a este envio até ${until} (${r.timezone}).`,
  );
  return clipText(parts.join("\n"), RECORD_TEXT_MAX);
}

// The fixed section of the system prompt of an agent with at least one definition. It states the
// mechanism and one rule, and names no definition: the records carry what each message was.
export const PROACTIVE_PROMPT_SECTION = [
  "<mensagens-automaticas>",
  "O sistema da empresa pode enviar a um cliente mensagens automáticas, como lembretes e avisos, sem passar por você. Cada envio aparece no histórico como um registro do sistema, com o texto que o cliente recebeu, os dados do envio e as opções que ele pode tocar.",
  "- Use o registro para entender a que o cliente está respondendo e para responder perguntas sobre o que foi enviado (horário, data, valores).",
  "- Uma opção pode disparar uma ação fixa no sistema da empresa, que você não executa. Nunca diga que uma ação aconteceu (confirmação, cancelamento, remarcação) se nenhum registro no histórico disser que ela aconteceu.",
  "- Você não escreveu essas mensagens. Não peça desculpas por elas nem as repita como se fossem suas.",
  "</mensagens-automaticas>",
].join("\n");
