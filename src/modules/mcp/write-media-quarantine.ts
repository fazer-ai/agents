import basePrisma from "@/api/lib/prisma";
import { AppError } from "@/lib/errors";
import {
  listMediaQuarantines,
  previewMediaQuarantineRelease,
  releaseMediaQuarantine,
} from "@/modules/media-quarantine/service";
import type { VerifiedToken } from "./oauth/tokens";
import {
  err,
  gate,
  ok,
  parseMcpId,
  readGate,
  type WriteDeps,
  type WriteResult,
} from "./write";

// MCP twins of the media quarantine routes (docs/media-quarantine.md). The list is a read; the release
// is a write (mcp:write, which only an administrator's token carries), previewed unless
// `dry_run` is false. The service audits the release.

function failOf(e: unknown): WriteResult {
  if (e instanceof AppError) return err(e.message);
  throw e;
}

export async function mediaQuarantineList(
  principal: VerifiedToken,
  args: { include_released?: boolean; before?: string },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  const before =
    args.before === undefined ? undefined : parseMcpId(args.before, "before");
  if (before !== undefined && typeof before !== "bigint") return before;
  try {
    const page = await listMediaQuarantines(
      ctx,
      { includeReleased: args.include_released === true, before },
      base,
    );
    return ok({ ...page });
  } catch (e) {
    return failOf(e);
  }
}

export async function mediaQuarantineRelease(
  principal: VerifiedToken,
  args: { quarantine_id: string; dry_run?: boolean },
  deps: WriteDeps = {},
): Promise<WriteResult> {
  const base = deps.base ?? basePrisma;
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  const id = parseMcpId(args.quarantine_id, "quarantine_id");
  if (typeof id !== "bigint") return id;
  try {
    if (args.dry_run !== false) {
      const preview = await previewMediaQuarantineRelease(ctx, id, base);
      return ok({
        dryRun: true,
        target: `media_quarantine:${id}`,
        wouldChange: preview.wouldChange,
        quarantine: preview.quarantine,
      });
    }
    return ok({
      dryRun: false,
      applied: true,
      target: `media_quarantine:${id}`,
      quarantine: await releaseMediaQuarantine(ctx, id, base),
    });
  } catch (e) {
    return failOf(e);
  }
}
