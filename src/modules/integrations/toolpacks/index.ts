// Importing this module registers every built-in toolpack (side-effect) and re-exports the
// registry API. Consumers MUST import from here (not ./types directly) so the registry is
// populated before buildToolpackTools runs.
import { asaasToolpack } from "./asaas";
import { googleCalendarLegacyToolpack } from "./google-calendar-legacy";
import { googleCalendarMcpToolpack } from "./google-calendar-mcp";
import { googleDriveToolpack } from "./google-drive";
import { googleSheetsToolpack } from "./google-sheets";
import { resendToolpack } from "./resend";
import type { Toolpack } from "./types";

// The packs the product ships, apart from anything else a process registers (a test's fixture).
export const BUILTIN_TOOLPACKS: readonly Toolpack[] = [
  asaasToolpack,
  googleCalendarMcpToolpack,
  googleCalendarLegacyToolpack,
  googleDriveToolpack,
  googleSheetsToolpack,
  resendToolpack,
];

export {
  argsFromZod,
  buildToolpackTools,
  getToolpack,
  getToolpackToolNames,
  getToolpackToolViews,
  type IntegrationSelection,
  registerToolpack,
  type SideEffectErrorReporter,
  type ToolArgSpec,
  type Toolpack,
  type ToolpackCtx,
  type ToolSpec,
  type ToolView,
} from "./types";
