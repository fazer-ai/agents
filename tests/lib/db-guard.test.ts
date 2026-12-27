import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import * as dbGuard from "@/lib/db-guard";
import {
  assertRuntimeRoleIsNotSuperuser,
  checkRuntimeRoleAtBoot,
  FLEET_INHERITED_REASON,
  FleetPolicyMismatchError,
  FleetRoleUnreachableError,
  RuntimeIsolationError,
  SuperuserRuntimeError,
} from "@/lib/db-guard";
import { FLEET_ROLE_FN } from "@/lib/tenancy/fleet-role";
import { dbProbeFailed } from "@/tests/db-gate";
import {
  ROLE_CATALOG_HOOK_MS,
  withRoleCatalogLock as withCatalogLock,
} from "@/tests/utils/role-catalog-lock";

// MIGRATION_DATABASE_URL connects as the Postgres superuser (the migration/owner role).
const suUrl = process.env.MIGRATION_DATABASE_URL;
let dbUp = false;
let su: PrismaClient | undefined;
if (suUrl) {
  try {
    su = new PrismaClient({
      adapter: new PrismaPg({ connectionString: suUrl }),
    });
    await su.$queryRaw`SELECT 1`;
    dbUp = true;
  } catch (err) {
    dbUp = dbProbeFailed(err);
  }
}
const suDb = su as PrismaClient;

const SAFE_ROLE = `fazerai_guard_safe_${process.pid}`;
let tmp: PrismaClient | undefined;

// Role DDL takes its turn on the cluster-wide catalogs (tests/utils/role-catalog-lock.ts).
async function withRoleCatalogLock(
  statements: (db: PrismaClient) => Promise<void>,
): Promise<void> {
  await withCatalogLock(suUrl as string, () =>
    suDb.$transaction(async (tx) => {
      await statements(tx as unknown as PrismaClient);
    }),
  );
}

// Needs no database: it is about the SHAPE of the refusals and what the boot step does with them. A
// refusal that does not extend the base is caught at boot as "DB unavailable?" and the process keeps
// serving.
describe("every refusal this guard makes is fatal at boot", () => {
  const errorClasses = Object.entries(dbGuard).filter(
    ([, v]) =>
      typeof v === "function" &&
      v !== RuntimeIsolationError &&
      Object.prototype.isPrototypeOf.call(Error, v),
  );

  test("all of them extend the class the boot step rethrows on", () => {
    // NOTE: positive control: a scan that matched nothing would pass whatever the answer is.
    expect(errorClasses.map(([k]) => k).sort()).toEqual([
      "FleetPolicyMismatchError",
      "FleetRoleUnreachableError",
      "SuperuserRuntimeError",
    ]);
    for (const [, cls] of errorClasses) {
      expect(
        Object.prototype.isPrototypeOf.call(RuntimeIsolationError, cls),
      ).toBe(true);
    }
  });

  test("and the boot step rethrows each of them, without warning", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      for (const [name, cls] of errorClasses) {
        const refusal = Object.create(
          (cls as { prototype: object }).prototype,
        ) as Error;
        const thrown = await checkRuntimeRoleAtBoot(async () => {
          throw refusal;
        }).then(
          () => null,
          (e: unknown) => e,
        );
        expect({ name, thrown }).toEqual({ name, thrown: refusal });
      }
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("an error that is not a refusal only warns, and boot continues", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const outage = new Error("connect ECONNREFUSED 127.0.0.1:5432");
      await expect(
        checkRuntimeRoleAtBoot(async () => {
          throw outage;
        }),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toEqual({ error: outage });
    } finally {
      warn.mockRestore();
    }
  });

  test("a check that passes neither throws nor warns", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      await expect(
        checkRuntimeRoleAtBoot(async () => {}),
      ).resolves.toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe.skipIf(!dbUp)("assertRuntimeRoleIsNotSuperuser", () => {
  beforeAll(async () => {
    // NOTE: a throwaway NON-superuser, NON-bypassrls role to prove the safe path. Built from the su URL
    // with the credentials swapped.
    await withRoleCatalogLock(async (db) => {
      await db.$executeRawUnsafe(`DROP ROLE IF EXISTS ${SAFE_ROLE}`);
      await db.$executeRawUnsafe(
        `CREATE ROLE ${SAFE_ROLE} LOGIN PASSWORD 'guardpw' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`,
      );
      await db.$executeRawUnsafe(
        `GRANT CONNECT ON DATABASE "${dbName(suUrl as string)}" TO ${SAFE_ROLE}`,
      );
      // A runtime role that cannot SET ROLE into the fleet role is REFUSED, so a fixture
      // standing for "a healthy runtime role" has to hold the grant `db-bootstrap` provisions.
      const fleet = (
        (await db.$queryRawUnsafe(`SELECT ${FLEET_ROLE_FN} AS role`)) as Array<{
          role: string;
        }>
      )[0]?.role as string;
      await db.$executeRawUnsafe(
        `GRANT "${fleet}" TO ${SAFE_ROLE} WITH INHERIT FALSE, SET TRUE`,
      );
    });
    const tmpUrl = (suUrl as string).replace(
      /\/\/[^@]+@/,
      `//${SAFE_ROLE}:guardpw@`,
    );
    tmp = new PrismaClient({
      adapter: new PrismaPg({ connectionString: tmpUrl }),
    });
    await tmp.$queryRaw`SELECT 1`;
  }, ROLE_CATALOG_HOOK_MS);

  afterAll(async () => {
    if (tmp) await tmp.$disconnect();
    await withRoleCatalogLock(async (db) => {
      await db.$executeRawUnsafe(
        `REVOKE ALL ON DATABASE "${dbName(suUrl as string)}" FROM ${SAFE_ROLE}`,
      );
      // NOTE: every privilege it accumulated in THIS database (the fleet-role membership and the
      // EXECUTE grant the tests above hand it), or the DROP below answers `2BP01`, "cannot be
      // dropped because some objects depend on it".
      await db.$executeRawUnsafe(`DROP OWNED BY ${SAFE_ROLE} CASCADE`);
      await db.$executeRawUnsafe(`DROP ROLE IF EXISTS ${SAFE_ROLE}`);
    });
    await suDb.$disconnect();
  }, ROLE_CATALOG_HOOK_MS);

  test("throws for a superuser runtime role (RLS would be a no-op)", async () => {
    await expect(assertRuntimeRoleIsNotSuperuser(suDb)).rejects.toBeInstanceOf(
      SuperuserRuntimeError,
    );
  });

  test("ALLOW_SUPERUSER_RUNTIME opt-in downgrades to a warning, no throw", async () => {
    await expect(
      assertRuntimeRoleIsNotSuperuser(suDb, { allow: true }),
    ).resolves.toBeUndefined();
  });

  // The membership that makes the cross-tenant path possible is the same one that can delete the
  // isolation, and the difference between the two is one word in the GRANT. Neither attribute
  // changes, so the check above sees nothing: the role stays NOSUPERUSER and NOBYPASSRLS through
  // both arms below, and only `pg_has_role(..., 'USAGE')` moves.
  describe("membership in the fleet role", () => {
    // NOTE: the same refusal reached the other way. Without EXECUTE on the resolver every
    // cross-tenant statement dies on the function call, and a raw driver error would be read by the
    // boot path as "DB unavailable?" and warned past. Asked of the catalog, so the guard never makes
    // the call it is checking.
    test("no EXECUTE on the resolver is refused, not read as an outage", async () => {
      await suDb.$executeRawUnsafe(
        `REVOKE EXECUTE ON FUNCTION ${FLEET_ROLE_FN} FROM PUBLIC`,
      );
      try {
        const err = await assertRuntimeRoleIsNotSuperuser(tmp as PrismaClient, {
          allow: true,
        }).then(
          () => null,
          (e: unknown) => e as Error,
        );
        expect(err).toBeInstanceOf(FleetRoleUnreachableError);
        expect(err?.message).toContain("GRANT EXECUTE ON FUNCTION");
        // NOTE: the repair, run, and the guard passes again.
        await suDb.$executeRawUnsafe(
          `GRANT EXECUTE ON FUNCTION ${FLEET_ROLE_FN} TO ${SAFE_ROLE}`,
        );
        await expect(
          assertRuntimeRoleIsNotSuperuser(tmp as PrismaClient, { allow: true }),
        ).resolves.toBeUndefined();
      } finally {
        await suDb.$executeRawUnsafe(
          `GRANT EXECUTE ON FUNCTION ${FLEET_ROLE_FN} TO PUBLIC`,
        );
      }
    });

    // NOTE: refused BEFORE the ALLOW_SUPERUSER_RUNTIME branch, and `allow: true` is passed to prove
    // it. That flag accepts that RLS may be a no-op, a statement about isolation. Not being able to
    // enter the fleet role is different: every authenticated request would fail, because that is how
    // an API key is verified.
    test(
      "a runtime that cannot enter the fleet role is refused, flag or no flag",
      async () => {
        const fleetRole = (
          (await suDb.$queryRawUnsafe(
            `SELECT ${FLEET_ROLE_FN} AS role`,
          )) as Array<{ role: string }>
        )[0]?.role as string;
        await withRoleCatalogLock(async (db) => {
          await db.$executeRawUnsafe(`REVOKE "${fleetRole}" FROM ${SAFE_ROLE}`);
        });
        const err = await assertRuntimeRoleIsNotSuperuser(tmp as PrismaClient, {
          allow: true,
        }).then(
          () => null,
          (e: unknown) => e as Error,
        );
        expect(err).toBeInstanceOf(FleetRoleUnreachableError);
        expect(err?.message).toContain("API key");
        expect(err?.message).toContain("WITH INHERIT FALSE, SET TRUE;");
        await withRoleCatalogLock(async (db) => {
          await db.$executeRawUnsafe(
            `GRANT "${fleetRole}" TO ${SAFE_ROLE} WITH INHERIT FALSE, SET TRUE`,
          );
        });
      },
      ROLE_CATALOG_HOOK_MS,
    );

    test(
      "SET ROLE is fine; INHERITING it is refused, and the message says which GRANT repairs it",
      async () => {
        // Resolved from the database: the name carries the database (see `@/lib/tenancy/fleet-role`),
        // so writing it here would be a second spelling of the thing under test.
        const fleetRole = (
          (await suDb.$queryRawUnsafe(
            `SELECT ${FLEET_ROLE_FN} AS role`,
          )) as Array<{ role: string }>
        )[0]?.role as string;
        await withRoleCatalogLock(async (db) => {
          await db.$executeRawUnsafe(
            `GRANT "${fleetRole}" TO ${SAFE_ROLE} WITH INHERIT FALSE, SET TRUE`,
          );
        });
        await expect(
          assertRuntimeRoleIsNotSuperuser(tmp as PrismaClient),
        ).resolves.toBeUndefined();

        await withRoleCatalogLock(async (db) => {
          await db.$executeRawUnsafe(
            `GRANT "${fleetRole}" TO ${SAFE_ROLE} WITH INHERIT TRUE`,
          );
        });
        const err = await assertRuntimeRoleIsNotSuperuser(
          tmp as PrismaClient,
        ).then(
          () => null,
          (e: unknown) => e as Error,
        );
        expect(err).toBeInstanceOf(SuperuserRuntimeError);
        expect(err?.message).toContain(FLEET_INHERITED_REASON);
        expect(err?.message).toContain("WITH INHERIT FALSE, SET TRUE");

        // The role never became privileged in the pg_roles sense, which is why this is asked
        // separately.
        const attrs = (await (tmp as PrismaClient).$queryRawUnsafe(
          `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
        )) as Array<{ rolsuper: boolean; rolbypassrls: boolean }>;
        expect(attrs[0]).toEqual({ rolsuper: false, rolbypassrls: false });

        await withRoleCatalogLock(async (db) => {
          await db.$executeRawUnsafe(`REVOKE "${fleetRole}" FROM ${SAFE_ROLE}`);
        });
      },
      ROLE_CATALOG_HOOK_MS,
    );
  });
});

// The fleet role's name carries the database, so a database RESTORED under another name resolves a
// name its dumped policies do not mention, and nothing errors: SET ROLE succeeds and every fleet read
// matches no policy and answers zero rows. It gets a database of its own, because a misnamed policy
// in the suite's database would trip the catalog fence in rls-policy-shape.test.ts. It creates no
// ROLE: role DDL is serialized through an advisory lock db-bootstrap.test.ts holds for its whole
// suite, so the policy names a built-in role that is not the resolved one instead.
describe.skipIf(!dbUp)(
  "a database whose fleet policies name another role",
  () => {
    const PROBE_DB = `fazerai_guard_restore_${process.pid}`;
    let probe: PrismaClient | undefined;
    let probeUrl = "";

    async function onProbeRaw(sql: string) {
      const raw = new Client({ connectionString: probeUrl });
      await raw.connect();
      try {
        await raw.query(sql);
      } finally {
        await raw.end();
      }
    }

    beforeAll(async () => {
      await suDb.$executeRawUnsafe(
        `DROP DATABASE IF EXISTS ${PROBE_DB} WITH (FORCE)`,
      );
      await suDb.$executeRawUnsafe(`CREATE DATABASE ${PROBE_DB}`);
      const url = new URL(suUrl as string);
      url.pathname = `/${PROBE_DB}`;
      probeUrl = url.toString();
      probe = new PrismaClient({
        adapter: new PrismaPg({ connectionString: probeUrl }),
      });
      // NOTE: the shape a restore leaves behind: the function resolves `pg_monitor` (built-in, so no
      // role DDL) while the policies carry another name. TWO tables, because the repair has to reach
      // all of them: fixing only the one the message lists first leaves the same silent zero-row read.
      await onProbeRaw(`
        CREATE OR REPLACE FUNCTION public.fazerai_fleet_role()
          RETURNS name LANGUAGE sql STABLE AS $fn$ SELECT 'pg_monitor'::name $fn$;
        CREATE TABLE t (id bigserial PRIMARY KEY, tenant_id bigint NOT NULL);
        CREATE TABLE u (id bigserial PRIMARY KEY, tenant_id bigint NOT NULL);
        ALTER TABLE t ENABLE ROW LEVEL SECURITY;
        ALTER TABLE u ENABLE ROW LEVEL SECURITY;
        CREATE POLICY tenant_isolation ON t
          USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::bigint);
        CREATE POLICY fleet_super_admin ON t TO CURRENT_USER USING (true);
        CREATE POLICY fleet_super_admin ON u TO CURRENT_USER USING (true);`);
    });

    afterAll(async () => {
      await probe?.$disconnect();
      await suDb.$executeRawUnsafe(
        `DROP DATABASE IF EXISTS ${PROBE_DB} WITH (FORCE)`,
      );
    });

    test("refuses, and lists every table whose policy is misnamed", async () => {
      // `allow: true` on purpose: this refusal is NOT what ALLOW_SUPERUSER_RUNTIME covers. That
      // flag accepts that RLS may be a no-op; this is the cross-tenant path reading nothing at all.
      const err = await assertRuntimeRoleIsNotSuperuser(probe as PrismaClient, {
        allow: true,
      }).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err).toBeInstanceOf(FleetPolicyMismatchError);
      expect(err?.message).toContain('do not name "pg_monitor"');
      // NOTE: every offender, not just the first: a repair that fixes one table and leaves the next
      // is the same silent zero-row read on the table it missed.
      expect(err?.message).toContain("fleet_super_admin on t");
      expect(err?.message).toContain("fleet_super_admin on u");
    });

    // NOTE: EXACTNESS, not containment: a policy is a role LIST, and `USING (true)` applies to every
    // name on it (tests/lib/rls-policy-shape.test.ts shows the cost), so an `= ANY` check misses an
    // extra role. Built-in roles on both sides, so no role DDL (see the beforeAll).
    test("an EXTRA role on an otherwise correct policy is refused too", async () => {
      await onProbeRaw(`
        DROP POLICY fleet_super_admin ON t;
        DROP POLICY fleet_super_admin ON u;
        CREATE POLICY fleet_super_admin ON t TO pg_monitor USING (true);
        CREATE POLICY fleet_super_admin ON u TO pg_monitor, pg_read_all_stats USING (true);`);
      const err = await assertRuntimeRoleIsNotSuperuser(probe as PrismaClient, {
        allow: true,
      }).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err).toBeInstanceOf(FleetPolicyMismatchError);
      // NOTE: only the one carrying the extra name: a check that flagged both would pass this
      // assertion by flagging everything.
      expect(err?.message).toContain("fleet_super_admin on u");
      expect(err?.message).not.toContain("fleet_super_admin on t");
    });

    // NOTE: PostgreSQL collapses `TO PUBLIC, <fleet>` to the single OID 0, which is no role's, so
    // this is caught by a different mechanism than the extra-role arm. Kept as its own arm so a
    // future simplification cannot lose one of them.
    test("PUBLIC alongside the fleet role is refused, however it is spelled", async () => {
      await onProbeRaw(`
        DROP POLICY fleet_super_admin ON t;
        DROP POLICY fleet_super_admin ON u;
        CREATE POLICY fleet_super_admin ON t TO pg_monitor USING (true);
        CREATE POLICY fleet_super_admin ON u TO PUBLIC, pg_monitor USING (true);`);
      const err = await assertRuntimeRoleIsNotSuperuser(probe as PrismaClient, {
        allow: true,
      }).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err).toBeInstanceOf(FleetPolicyMismatchError);
      expect(err?.message).toContain("fleet_super_admin on u");
    });

    // NOTE: the repair is run VERBATIM out of the message the guard produced, the only way to know it
    // is runnable. A rename cannot be the repair: bootstrap runs before the guard and has already
    // created the resolved role, so `ALTER ROLE … RENAME TO` fails on a name that is taken.
    test("and the repair the message prints actually repairs it", async () => {
      const err = (await assertRuntimeRoleIsNotSuperuser(
        probe as PrismaClient,
        {
          allow: true,
        },
      ).then(
        () => null,
        (e: unknown) => e as Error,
      )) as Error;
      const repair = err.message.slice(err.message.indexOf("DO $$"));
      expect(repair).toStartWith("DO $$");
      await onProbeRaw(repair);
      await expect(
        assertRuntimeRoleIsNotSuperuser(probe as PrismaClient, { allow: true }),
      ).resolves.toBeUndefined();

      // And it landed on BOTH tables, not on the one the message happened to list first.
      const named = new Client({ connectionString: probeUrl });
      await named.connect();
      try {
        const rows = (
          await named.query<{ relname: string; roles: string }>(`
            SELECT c.relname,
                   (SELECT string_agg(r.rolname, ',') FROM pg_roles r
                     WHERE r.oid = ANY (p.polroles)) AS roles
              FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
             WHERE p.polname = 'fleet_super_admin' ORDER BY 1`)
        ).rows;
        expect(rows.map((r) => `${r.relname}:${r.roles}`)).toEqual([
          "t:pg_monitor",
          "u:pg_monitor",
        ]);
      } finally {
        await named.end();
      }
    });
  },
);

function dbName(url: string): string {
  return new URL(url).pathname.replace(/^\//, "");
}
