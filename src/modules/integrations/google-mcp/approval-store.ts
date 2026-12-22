import type { ScopedDb } from "@/lib/tenancy";

// What this deployment knows about a person's "always allow" on Google's MCP tools
// (`google_tool_approvals`). Google keeps the permission and answers no question about it, so the
// state is read from the click and from what Google answered since, and it only informs: no call is
// held back because of it. The flow that asks for the approval is approval.ts.

// Google's stated life of a saved permission. Counted from the click, so it is an estimate: whether
// using it extends it is not documented.
export const APPROVAL_DAYS = 90;
// How early the credential and config health start warning.
export const APPROVAL_WARN_DAYS = 14;
// A saved permission took between 1 and 12 seconds to reach the endpoint the agent uses, so a
// refusal this soon after the click does not say it was lost.
export const APPROVAL_SETTLE_MS = 60_000;

const DAY_MS = 86_400_000;

// The tools a person can approve from the credential's screen.
export const APPROVABLE_TOOLS = ["create_event", "update_event"] as const;
export type ApprovableTool = (typeof APPROVABLE_TOOLS)[number];

export interface GoogleAccountRef {
  sub: string | null;
  // Lowercased.
  email: string | null;
}

// Same Google account: the stable id decides whenever both sides have one, and only then the email.
export function sameGoogleAccount(
  a: GoogleAccountRef,
  b: GoogleAccountRef,
): boolean {
  if (a.sub && b.sub) return a.sub === b.sub;
  return a.email !== null && a.email === b.email;
}

// Whose permission it is at Google: saved per account and OAuth client.
export interface GoogleGrantee extends GoogleAccountRef {
  clientId: string;
}

export function granteeOf(cred: {
  sub?: string | null;
  email?: string | null;
  clientId?: string;
}): GoogleGrantee {
  return {
    sub: cred.sub?.trim() || null,
    email: cred.email?.trim().toLowerCase() || null,
    clientId: cred.clientId?.trim() ?? "",
  };
}

export function accountKey(a: GoogleAccountRef): string {
  return a.sub ? `sub:${a.sub}` : `email:${a.email ?? ""}`;
}

export function accountOf(row: {
  googleSubject: string | null;
  googleAccount: string | null;
}): GoogleAccountRef {
  return { sub: row.googleSubject, email: row.googleAccount };
}

export type ApprovalState =
  // Never approved here for this account.
  | "none"
  // Never approved either, and the last thing Google said was to hold the call.
  | "held"
  // Approved, and Google has not contradicted it.
  | "approved"
  // Refused within the first minute after the click, when the permission may not have applied yet, and
  // not called since. Only Google's next answer settles it.
  | "unconfirmed"
  | "expiring"
  // Past the estimated date with no refusal since.
  | "expired"
  // Past the estimated date, and Google accepted a call after it.
  | "outlasted"
  // Google held a call after the approval: removed there, or no longer valid.
  | "refused";

export interface ApprovalTimes {
  approvedAt: Date | null;
  lastRefusedAt: Date | null;
  lastOkAt: Date | null;
}

export function approvalExpiry(approvedAt: Date): Date {
  return new Date(approvedAt.getTime() + APPROVAL_DAYS * DAY_MS);
}

// A real answer from Google beats the stored date: a refusal newer than both the click and the last
// accepted call wins over any date.
export function approvalState(
  row: ApprovalTimes | null | undefined,
  now: Date,
): ApprovalState {
  if (!row) return "none";
  const { approvedAt, lastRefusedAt: refused, lastOkAt: ok } = row;
  if (!approvedAt) return refused && (!ok || refused > ok) ? "held" : "none";
  const standing = refused && refused >= approvedAt && (!ok || refused > ok);
  const early =
    standing && refused.getTime() - approvedAt.getTime() < APPROVAL_SETTLE_MS;
  if (standing && !early) return "refused";
  const expiry = approvalExpiry(approvedAt);
  if (ok && ok >= expiry) return "outlasted";
  const left = expiry.getTime() - now.getTime();
  if (left <= 0) return "expired";
  if (early) return "unconfirmed";
  return left <= APPROVAL_WARN_DAYS * DAY_MS ? "expiring" : "approved";
}

export interface ToolApproval extends ApprovalTimes {
  id: bigint;
  vaultEntryId: bigint;
  tool: string;
  googleSubject: string | null;
  googleAccount: string | null;
  oauthClientId: string;
}

const SELECT = {
  id: true,
  vaultEntryId: true,
  tool: true,
  googleSubject: true,
  googleAccount: true,
  oauthClientId: true,
  approvedAt: true,
  lastRefusedAt: true,
  lastOkAt: true,
} as const;

type Db = Pick<ScopedDb, "googleToolApproval">;

// The row that stands for `who`, preferring the one that names the same id over one matched by
// email alone.
function pick(rows: ToolApproval[], who: GoogleGrantee): ToolApproval | null {
  const mine = rows.filter(
    (r) =>
      r.oauthClientId === who.clientId && sameGoogleAccount(accountOf(r), who),
  );
  return (
    mine.find((r) => who.sub !== null && r.googleSubject === who.sub) ??
    mine[0] ??
    null
  );
}

export async function readApprovals(
  db: Db,
  vaultEntryId: bigint,
  who: GoogleGrantee,
): Promise<Map<string, ToolApproval>> {
  const rows = await db.googleToolApproval.findMany({
    where: { vaultEntryId },
    select: SELECT,
    orderBy: { id: "asc" },
  });
  const out = new Map<string, ToolApproval>();
  for (const tool of new Set(rows.map((r) => r.tool))) {
    const row = pick(
      rows.filter((r) => r.tool === tool),
      who,
    );
    if (row) out.set(tool, row);
  }
  return out;
}

// Records the click. What Google answered before it belongs to the permission it replaces.
export async function saveApproval(
  db: Db,
  tenantId: bigint,
  vaultEntryId: bigint,
  tool: string,
  who: GoogleGrantee,
  approvedAt: Date,
  approvedBy: bigint | null,
): Promise<void> {
  const current = (await readApprovals(db, vaultEntryId, who)).get(tool);
  const data = {
    accountKey: accountKey(who),
    googleSubject: who.sub,
    googleAccount: who.email,
    oauthClientId: who.clientId,
    approvedAt,
    approvedBy,
    lastRefusedAt: null,
    lastOkAt: null,
  };
  if (current) {
    await db.googleToolApproval.update({ where: { id: current.id }, data });
    return;
  }
  await db.googleToolApproval.upsert({
    where: {
      tenantId_vaultEntryId_tool_oauthClientId_accountKey: {
        tenantId,
        vaultEntryId,
        tool,
        oauthClientId: who.clientId,
        accountKey: data.accountKey,
      },
    },
    create: { tenantId, vaultEntryId, tool, ...data },
    update: data,
  });
}

// What an answer leaves out about the permission.
export interface AnswerLimits {
  // A change that carried a guest was "asked" with it. Refused, it is repeated without the guest,
  // who was then "dropped".
  guest?: "asked" | "dropped";
  // An update that changed nothing, which Google runs without looking at any permission.
  unchanged?: boolean;
}

// What Google answered an unattended call of `tool`. An approval on record is told every refusal, and
// every answer that took it to pass. With none, a refusal is kept on a row of its own for the screen,
// unless it was only about the guest: the booking itself is then made without them.
export async function noteToolAnswer(
  db: Db,
  tenantId: bigint,
  vaultEntryId: bigint,
  tool: string,
  who: GoogleGrantee,
  answer: "ok" | "refused",
  now: Date,
  limits: AnswerLimits = {},
): Promise<void> {
  if (answer === "ok" && limits.unchanged) return;
  const data = answer === "ok" ? { lastOkAt: now } : { lastRefusedAt: now };
  const row = (await readApprovals(db, vaultEntryId, who)).get(tool);
  if (row?.approvedAt) {
    if (answer === "refused" || limits.guest !== "dropped")
      await db.googleToolApproval.update({ where: { id: row.id }, data });
    return;
  }
  if (answer === "refused" && limits.guest === "asked") return;
  if (row) {
    await db.googleToolApproval.update({ where: { id: row.id }, data });
    return;
  }
  if (answer === "ok" || !APPROVABLE_TOOLS.some((t) => t === tool)) return;
  const key = {
    tenantId,
    vaultEntryId,
    tool,
    oauthClientId: who.clientId,
    accountKey: accountKey(who),
  };
  // Two refusals can arrive together, and a unique violation would take the call count with it.
  await db.googleToolApproval.createMany({
    data: [{ ...key, googleSubject: who.sub, googleAccount: who.email }],
    skipDuplicates: true,
  });
  await db.googleToolApproval.updateMany({ where: key, data });
}
