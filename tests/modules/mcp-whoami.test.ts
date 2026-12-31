import { expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import prisma from "@/api/lib/prisma";
import type { VerifiedToken } from "@/modules/mcp/oauth/tokens";
import { buildMcpServer } from "@/modules/mcp/server";

// Two people of one tenant and role differ in nothing else, so without the account a person cannot
// tell that their agent signed in as somebody else. The arguments are checked because the select is
// what keeps the password hash out of the answer.
test("whoami names the account the token acts as", async () => {
  const account = { email: "ana@example.test", name: "Ana" };
  const find = spyOn(prisma.user, "findUnique").mockResolvedValue(
    account as never,
  );
  try {
    const server = buildMcpServer({
      userId: 7n,
      tenantId: 1n,
      role: "AGENT",
      scopes: ["mcp:read"],
      clientId: "c",
      jti: "j",
    } as VerifiedToken);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "whoami-check", version: "0" });
    await client.connect(clientSide);
    const { content } = await client.callTool({ name: "whoami" });
    await client.close();
    const [first] = content as { text: string }[];
    expect(JSON.parse(first?.text ?? "")).toEqual({
      account,
      tenantId: "1",
      role: "AGENT",
      scopes: ["mcp:read"],
    });
    expect(find.mock.calls).toEqual([
      [{ where: { id: 7n }, select: { email: true, name: true } }],
    ]);
  } finally {
    find.mockRestore();
  }
});
