import {
  Bot,
  ChevronDown,
  ChevronRight,
  Download,
  Network,
} from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Card, Modal, useModalController } from "@/client/components";
import { useTheme } from "@/client/contexts/ThemeContext";
import { nativeToolMeta } from "@/client/lib/nativeTools";
import { importWithReload } from "@/client/lib/staleBuild";
import { toolpackToolMeta } from "@/client/lib/toolpackTools";
import { cn, slugify } from "@/client/lib/utils";
import {
  type CallFloor,
  CallFloorContext,
  findTool,
  fmt,
  groupTokens,
  TokensLabel,
  type ToolRef,
} from "./CallFloor";
import type { GrantState, ToolCatalog } from "./types";

// A capability is one tool the agent can call, grouped by where it comes from. The graph draws the REAL
// LangGraph topology — START → agent ⇄ tools (ToolNode) → END — and then hangs every granted capability
// off the single `tools` node, grouped by source via subgraphs, so the operator sees both "how the agent
// runs" (the LangGraph spine) and "what it can actually do" (one edge per tool / knowledge base). Built
// entirely from the editor's catalog + grants (no backend); the graph renders client-side via mermaid.

// `ref` and `source` say which tools of the call floor an item is, for its number; an item without
// either (a knowledge base) has none of its own, and the group's `refs` carry what it costs.
export interface MapItem {
  label: string;
  ref?: ToolRef;
  source?: { mcp: string } | { integration: string };
}

export interface MapGroup {
  key: string;
  label: string;
  items: MapItem[];
  refs?: ToolRef[];
}

export function buildGroups(
  catalog: ToolCatalog,
  grants: GrantState[],
  t: ReturnType<typeof useTranslation>["t"],
): MapGroup[] {
  const groups: MapGroup[] = [];

  // Native: an explicit NATIVE grant lists the enabled tools; its absence means ALL native tools (the
  // permissive default mirrored from ToolGrantsEditor).
  const nativeGrant = grants.find((g) => g.source === "NATIVE");
  const nativeNames = nativeGrant
    ? (nativeGrant.enabledTools ?? [])
    : catalog.native.map((n) => n.name);
  if (nativeNames.length > 0) {
    groups.push({
      key: "native",
      label: t("editor.capabilities.native", "Built-in"),
      items: nativeNames.map((n) => ({
        label: nativeToolMeta(n, t).label,
        ref: { name: n, kind: "native" },
      })),
    });
  }

  // Knowledge bases (RAG grants).
  const kbIds = new Set(grants.flatMap((g) => g.knowledgeBaseIds ?? []));
  const kbNames = catalog.knowledgeBases
    .filter((k) => kbIds.has(k.id))
    .map((k) => ({ label: k.name }));
  if (kbNames.length > 0) {
    groups.push({
      key: "knowledge",
      label: t("editor.capabilities.knowledge", "Knowledge"),
      items: kbNames,
      refs: [{ system: "search_knowledge" }, { system: "suggest_kb_entry" }],
    });
  }

  // Custom HTTP tools shown by their display name (label).
  const httpNames = grants
    .filter((g) => g.source === "HTTP")
    .map((g) => {
      const td = catalog.toolDefinitions.find(
        (x) => x.id === g.toolDefinitionId,
      );
      return td
        ? { label: td.label, ref: { name: td.name, kind: "http" as const } }
        : undefined;
    })
    .filter((n) => !!n);
  if (httpNames.length > 0) {
    groups.push({
      key: "http",
      label: t("editor.capabilities.http", "Custom HTTP"),
      items: httpNames,
    });
  }

  // Operator-authored code tools, by their display name (label). A grant whose code tool was deleted
  // resolves to nothing, the way a stale HTTP or MCP grant does: the map shows what the agent can
  // call.
  const codeNames = grants
    .filter((g) => g.source === "CODE")
    .map((g) => {
      const ct = catalog.codeTools.find((x) => x.id === g.codeToolDefinitionId);
      // Disabled is the same as absent here: the assembly skips a disabled definition, so the model
      // is never offered it, and a map that draws it claims a capability the agent does not have.
      return ct?.enabled
        ? { label: ct.label, ref: { name: ct.name, kind: "code" as const } }
        : undefined;
    })
    .filter((n) => !!n);
  if (codeNames.length > 0) {
    groups.push({
      key: "code",
      label: t("editor.capabilities.code", "Code tools"),
      items: codeNames,
    });
  }

  // MCP servers: one group per granted server, listing its selected tools (or the server itself when
  // none are individually selected).
  for (const g of grants.filter((x) => x.source === "MCP")) {
    const conn = catalog.mcpConnections.find(
      (m) => m.id === g.mcpServerConnectionId,
    );
    if (!conn) continue;
    const tools = g.enabledTools ?? [];
    groups.push({
      key: `mcp:${conn.id}`,
      label: t("editor.capabilities.mcp", "MCP · {{name}}", {
        name: conn.name,
      }),
      items:
        tools.length > 0
          ? tools.map((tool) => ({
              label: tool,
              ref: { mcp: { connectionId: String(conn.id), tool } },
            }))
          : [
              {
                label: t("editor.capabilities.allTools", "(all tools)"),
                source: { mcp: String(conn.id) },
              },
            ],
    });
  }

  // Integrations (toolpacks): one group per granted instance.
  for (const g of grants.filter((x) => x.source === "INTEGRATION")) {
    const inst = catalog.integrationInstances.find(
      (i) => i.id === g.integrationInstanceId,
    );
    if (!inst) continue;
    const tools = g.enabledTools ?? inst.tools.map((tt) => tt.name);
    groups.push({
      key: `integration:${inst.id}`,
      label: t("editor.capabilities.integration", "Integration · {{name}}", {
        name: inst.name,
      }),
      // Show the friendly label per tool (like NATIVE via nativeToolMeta), not the raw internal name.
      items:
        tools.length > 0
          ? tools.map((n) => ({
              label: toolpackToolMeta(n, t).label,
              ref: { integration: { instanceId: String(inst.id), tool: n } },
            }))
          : [
              {
                label: t("editor.capabilities.allTools", "(all tools)"),
                source: { integration: String(inst.id) },
              },
            ],
    });
  }

  // Document templates: one item per granted template, named by the TOOL the agent will call. A
  // grant whose template was deleted, or which is disabled, still resolves to nothing here for the
  // same reason a stale MCP or integration grant does — the map shows what the agent can call.
  const documentNames = grants
    .filter((g) => g.source === "DOCUMENT")
    .map((g) => {
      const tpl = catalog.documentTemplates.find(
        // AVAILABLE, not merely enabled: assembly also skips a template whose content this build
        // cannot parse. The map is the operator's answer to "what can this agent call", and
        // drawing a tool that is not in the graph is worse than drawing nothing, since the
        // picture reads as complete. One question, asked of the catalog that answers it.
        (d) => d.id === g.documentTemplateId && d.available,
      );
      return tpl
        ? { label: tpl.toolName, ref: { templateId: String(tpl.id) } }
        : undefined;
    })
    .filter((n) => !!n);
  if (documentNames.length > 0) {
    groups.push({
      key: "document",
      label: t("editor.capabilities.documents", "Documents"),
      items: documentNames,
    });
  }

  // Tables: only what the assembly offers, so one that is off, or whose every column is hidden, is
  // not drawn.
  const tables = grants
    .filter((g) => g.source === "DATA_TABLE")
    .map((g) =>
      catalog.dataTables.find((d) => d.id === g.dataTableId && d.available),
    )
    .filter((d) => !!d);
  if (tables.length > 0) {
    groups.push({
      key: "table",
      label: t("editor.capabilities.tables", "Tables"),
      items: tables.map((d) => ({
        label: d.name,
        ref: { name: d.toolName, kind: "table" as const },
      })),
    });
  }

  return groups;
}

// What one item adds to every call: its tool, or every tool of the source it stands for ("all tools").
// Null when the floor has no number for it, which the map shows as no number rather than zero.
export function itemTokens(
  floor: CallFloor | null,
  item: MapItem,
): number | null {
  if (item.ref) return findTool(floor, item.ref)?.estimatedTokens ?? null;
  const source = item.source;
  if (!source || floor?.engine !== "llm") return null;
  const tools = floor.tools.filter((tl) =>
    "mcp" in source
      ? tl.mcp?.connectionId === source.mcp
      : tl.integrationInstanceId === source.integration,
  );
  return tools.length > 0
    ? tools.reduce((sum, tl) => sum + tl.estimatedTokens, 0)
    : null;
}

export function groupTotal(
  floor: CallFloor | null,
  group: MapGroup,
): number | null {
  if (group.refs) return groupTokens(floor, group.refs);
  const known = group.items
    .map((item) => itemTokens(floor, item))
    .filter((n): n is number => n !== null);
  return known.length > 0 ? known.reduce((a, b) => a + b, 0) : null;
}

// Sanitize a label for a Mermaid node literal (it sits inside ["…"]).
function mmLabel(s: string): string {
  return s
    .replace(/"/g, "'")
    .replace(/[\n\r]+/g, " ")
    .trim();
}

// Caps the tools shown PER GROUP in the graph; beyond this a single "+N…" node stands in for the
// rest (the full per-tool list lives in the capability cards above the graph). Keeps a tool-heavy
// agent's graph readable instead of an unbounded fan-out.
const MAX_GRAPH_ITEMS_PER_GROUP = 12;

// Emits the agent's real LangGraph topology as a vertical (top-to-bottom) Mermaid flowchart:
// START → agent, the agent ⇄ tools (ToolNode) loop driven by the tools-condition, and agent → END.
// Capabilities are grouped by source into subgraphs. To stay readable with many tools, the ToolNode
// links to each GROUP once (not to every tool), and the tools within a group are chained with
// invisible links so they STACK vertically inside the subgraph — so the graph's width tracks the
// number of groups (~5), not the number of tools. Node ids avoid Mermaid's reserved `end` keyword.
export function toMermaid(groups: MapGroup[]): string {
  const lines = [
    "flowchart TB",
    "  nStart([START])",
    '  agent["🤖 agent"]',
    '  nTools["🛠️ tools (ToolNode)"]',
    "  nEnd([END])",
    "  nStart --> agent",
    "  agent -->|tool call| nTools",
    "  nTools -->|result| agent",
    "  agent -->|done| nEnd",
  ];
  groups.forEach((group, gi) => {
    const shown = group.items.slice(0, MAX_GRAPH_ITEMS_PER_GROUP);
    const overflow = group.items.length - shown.length;
    lines.push(`  subgraph g${gi}["${mmLabel(group.label)}"]`);
    lines.push("    direction TB");
    shown.forEach((item, ii) => {
      lines.push(`    n${gi}_${ii}["${mmLabel(item.label)}"]`);
    });
    if (overflow > 0) {
      lines.push(`    n${gi}_more["+${overflow}…"]`);
    }
    lines.push("  end");
    // Single edge from the ToolNode into the group (its first node), not one per tool.
    if (shown.length > 0) {
      lines.push(`  nTools --> n${gi}_0`);
    }
    // Invisible links chain the tools so the subgraph lays them out vertically (narrow column).
    for (let ii = 1; ii < shown.length; ii++) {
      lines.push(`  n${gi}_${ii - 1} ~~~ n${gi}_${ii}`);
    }
    if (overflow > 0 && shown.length > 0) {
      lines.push(`  n${gi}_${shown.length - 1} ~~~ n${gi}_more`);
    }
  });
  return lines.join("\n");
}

// Kicks off a browser download of `blob` under `fileName`.
function triggerDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// Triggers a client-side download of `svg` (the rendered Mermaid markup) as an .svg file.
function downloadSvg(svg: string, fileName: string) {
  triggerDownload(
    new Blob([svg], { type: "image/svg+xml;charset=utf-8" }),
    fileName,
  );
}

// UTF-8-safe base64 (btoa is latin1-only; mermaid labels carry accents). Looped byte-by-byte — a
// graph SVG is a few KB, so this never approaches the argument-count limit of String.fromCharCode(...).
function utf8ToBase64(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// Rasterizes the rendered SVG into a PNG (2x, on a filled background so it isn't transparent/black) and
// downloads it. Uses a base64 data: URL (same-origin, so the canvas is never tainted) and relies on the
// graph being rendered with htmlLabels:false — no foreignObject, which would otherwise taint the canvas.
async function downloadPng(svgEl: SVGSVGElement, fileName: string, bg: string) {
  const vb = svgEl.viewBox?.baseVal;
  const rect = svgEl.getBoundingClientRect();
  const width = vb?.width || rect.width || 800;
  const height = vb?.height || rect.height || 600;
  // Clone with explicit pixel dimensions so the rasterizer knows the intrinsic size.
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));
  const xml = new XMLSerializer().serializeToString(clone);
  const dataUrl = `data:image/svg+xml;base64,${utf8ToBase64(xml)}`;
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("svg image failed to load"));
    img.src = dataUrl;
  });
  const scale = 2;
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const c = canvas.getContext("2d");
  if (!c) return;
  c.fillStyle = bg;
  c.fillRect(0, 0, canvas.width, canvas.height);
  c.drawImage(img, 0, 0, canvas.width, canvas.height);
  await new Promise<void>((resolve) => {
    canvas.toBlob((blob) => {
      if (blob) triggerDownload(blob, fileName);
      resolve();
    }, "image/png");
  });
}

// Renders the agent graph as an SVG inside the modal and lets the operator save it. mermaid is
// lazy-imported so its module body is only EVALUATED when the operator opens the graph, and rendered
// via mermaid.render (its dompurify sanitizes the SVG). It is not kept out of the bundle: `Bun.build`
// in build.ts sets no `splitting`, so it emits a single chunk and every `await import()` is inlined
// into it. Measured on the current tree: mermaid is in dist/index-*.js, and wrapping another heavy
// component in `React.lazy` grew that file instead of shrinking it. On any failure it shows a
// fallback message. `fileName` is the slugified download name for the saved image.
function GraphModalBody({
  code,
  fileNameBase,
}: {
  code: string;
  // Base download name (no extension); the SVG/PNG buttons append ".svg" / ".png".
  fileNameBase: string;
}) {
  const { t } = useTranslation();
  const { resolvedTheme } = useTheme();
  const ref = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [svg, setSvg] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    setSvg(null);
    void (async () => {
      try {
        const mermaid = (await importWithReload(() => import("mermaid")))
          .default;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: resolvedTheme === "light" ? "default" : "dark",
          // Render labels as <text>, not foreignObject HTML — foreignObject taints the canvas and
          // would block the PNG export.
          flowchart: { htmlLabels: false },
        });
        const { svg: rendered } = await mermaid.render(
          `capmap-${crypto.randomUUID()}`,
          code,
        );
        if (cancelled) return;
        if (ref.current) ref.current.innerHTML = rendered;
        setSvg(rendered);
        setState("ready");
      } catch {
        if (!cancelled) setState("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [code, resolvedTheme]);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-text-muted text-xs">
          {t(
            "editor.capabilities.graphLegend",
            "The agent's LangGraph runtime: START → agent ⇄ tools (ToolNode) → END, with each granted tool and knowledge base hanging off the ToolNode.",
          )}
        </span>
        {state === "ready" && svg && (
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => downloadSvg(svg, `${fileNameBase}.svg`)}
              className="border-border text-text-secondary hover:bg-bg-hover hover:text-text-primary inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              {t("editor.capabilities.saveSvg", "Save SVG")}
            </button>
            <button
              type="button"
              onClick={() => {
                const svgEl = ref.current?.querySelector("svg");
                if (!svgEl) return;
                const bg =
                  getComputedStyle(document.body).backgroundColor ||
                  (resolvedTheme === "light" ? "#ffffff" : "#0a0a0a");
                void downloadPng(svgEl, `${fileNameBase}.png`, bg).catch(
                  () => {},
                );
              }}
              className="border-border text-text-secondary hover:bg-bg-hover hover:text-text-primary inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              {t("editor.capabilities.savePng", "Save PNG")}
            </button>
          </div>
        )}
      </div>
      {state === "error" ? (
        <p className="text-text-muted text-sm">
          {t(
            "editor.capabilities.graphError",
            "Couldn't render the graph here. Try reopening it.",
          )}
        </p>
      ) : (
        <div
          ref={ref}
          // Natural SVG width (max-w-none) + overflow-auto → horizontal scroll for wide graphs;
          // max-h-[72vh] gives a taller viewport. No justify-center so the start isn't clipped on scroll.
          className="max-h-[72vh] overflow-auto [&_svg]:h-auto [&_svg]:max-w-none"
          // role status while loading so the (async) render is announced; the SVG is injected above.
          aria-busy={state === "loading"}
        />
      )}
    </div>
  );
}

function GroupTokens({ n }: { n: number | null }) {
  return n === null ? null : <TokensLabel n={n} />;
}

export function CapabilityMap({
  catalog,
  grants,
  agentName,
}: {
  catalog: ToolCatalog;
  grants: GrantState[];
  // Used to name the downloaded graph image (slugified, NFD-stripped).
  agentName?: string;
}) {
  const { t, i18n } = useTranslation();
  const floor = useContext(CallFloorContext);
  const [open, setOpen] = useState(false);
  const graphModal = useModalController();
  const groups = buildGroups(catalog, grants, t);
  const total = groups.reduce((sum, g) => sum + g.items.length, 0);
  const mermaidCode = toMermaid(groups);
  const imageFileNameBase = `agents-${slugify(agentName ?? "") || "agent"}-grafo`;

  return (
    <Card id="general-capabilities" className="flex scroll-mt-4 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex items-center gap-2 text-left"
        >
          {open ? (
            <ChevronDown
              className="text-text-muted h-4 w-4 shrink-0"
              aria-hidden="true"
            />
          ) : (
            <ChevronRight
              className="text-text-muted h-4 w-4 shrink-0"
              aria-hidden="true"
            />
          )}
          <Network className="text-accent h-4 w-4" aria-hidden="true" />
          <span className="text-text-primary text-sm font-medium">
            {t("editor.capabilities.title", "Capability map")}
          </span>
          <span className="text-text-muted text-xs">
            {t("editor.capabilities.count", "{{count}} tools", {
              count: total,
            })}
          </span>
        </button>
        {total > 0 && (
          <button
            type="button"
            onClick={() => graphModal.open()}
            className="border-border text-text-secondary hover:bg-bg-hover hover:text-text-primary inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-xs"
          >
            <Network className="h-3.5 w-3.5" aria-hidden="true" />
            {t("editor.capabilities.viewGraph", "View graph")}
          </button>
        )}
      </div>
      {open &&
        (total === 0 ? (
          <p className="text-text-muted text-sm">
            {t(
              "editor.capabilities.empty",
              "No tools granted yet — the agent can only chat.",
            )}
          </p>
        ) : (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-4">
            <div className="border-accent/40 bg-accent-soft text-text-primary flex shrink-0 items-center gap-2 self-center rounded-xl border px-3 py-2 text-sm font-medium">
              <Bot className="text-accent h-4 w-4" aria-hidden="true" />
              {t("editor.capabilities.agent", "Agent")}
            </div>
            <div className="flex flex-1 flex-col gap-2">
              {groups.map((group) => (
                <div
                  key={group.key}
                  className="border-border bg-bg-secondary rounded-lg border p-2"
                >
                  <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-2">
                    <p className="text-text-muted text-[10px] font-medium tracking-wider uppercase">
                      {group.label}
                    </p>
                    <GroupTokens n={groupTotal(floor, group)} />
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {group.items.map((item) => {
                      const n = itemTokens(floor, item);
                      return (
                        <span
                          key={`${item.label}:${JSON.stringify(item.ref ?? item.source ?? null)}`}
                          className={cn(
                            "border-border bg-bg-tertiary text-text-secondary inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs",
                          )}
                        >
                          {item.label}
                          {n !== null && (
                            <span className="text-text-muted font-mono">
                              {fmt(n, i18n.language)}
                            </span>
                          )}
                        </span>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      <Modal
        modal={graphModal}
        title={t("editor.capabilities.graphTitle", "Agent graph (LangGraph)")}
        size="xl"
      >
        <GraphModalBody code={mermaidCode} fileNameBase={imageFileNameBase} />
      </Modal>
    </Card>
  );
}
