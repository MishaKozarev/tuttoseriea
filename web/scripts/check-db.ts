import { config } from "dotenv";
import { sql } from "drizzle-orm";

import { closeDbConnection, getDb } from "../src/db";

config({ path: ".env.local", quiet: true });
config({ path: ".env", quiet: true });

type SelectOneRow = {
  value: number;
};

type IdentityRow = {
  database: string;
  username: string;
};

type VersionRow = {
  versionNumber: string;
};

type PgVectorRow = {
  name: string;
  defaultVersion: string;
  installedVersion: string | null;
};

type RoleAttributesRow = {
  username: string;
  canLogin: boolean;
  isSuperuser: boolean;
  canCreateDatabase: boolean;
  canCreateRole: boolean;
  canReplicate: boolean;
  canBypassRls: boolean;
};

type SchemaPrivilegesRow = {
  canUseSchema: boolean;
  canCreateInSchema: boolean;
};

type CountRow = {
  count: number;
};

type TablePrivilegeRow = {
  allowed: boolean;
};

function firstRow<T>(rows: T[], label: string): T {
  const row = rows[0];

  if (!row) {
    throw new Error(`${label} returned no rows`);
  }

  return row;
}

function logError(error: unknown): void {
  if (error instanceof Error) {
    console.error(error.stack ?? error.message);

    const cause = (error as Error & { cause?: unknown }).cause;

    if (cause) {
      console.error("Cause:", cause);
    }

    return;
  }

  console.error(error);
}

function postgresErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }

  const code = (error as { code?: unknown }).code;

  if (typeof code === "string") {
    return code;
  }

  return postgresErrorCode((error as { cause?: unknown }).cause);
}

async function assertSchemaAccess(
  db: ReturnType<typeof getDb>,
  schema: string,
): Promise<void> {
  const schemaPrivileges = firstRow(
    (
      await db.execute(
        sql<SchemaPrivilegesRow>`
          select
            has_schema_privilege(current_user, ${schema}, 'USAGE') as "canUseSchema",
            has_schema_privilege(current_user, ${schema}, 'CREATE') as "canCreateInSchema"
        `,
      )
    ).rows,
    `${schema} schema privileges check`,
  );

  if (schemaPrivileges.canUseSchema !== true) {
    throw new Error(`DATABASE_URL role cannot use ${schema} schema`);
  }

  if (schemaPrivileges.canCreateInSchema !== false) {
    throw new Error(`DATABASE_URL role can create objects in ${schema} schema`);
  }
}

async function assertNoTableDmlPrivileges(
  db: ReturnType<typeof getDb>,
  schema: string,
): Promise<void> {
  const tablePrivileges = firstRow(
    (
      await db.execute(
        sql<CountRow>`
          select count(*)::int as "count"
          from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = ${schema}
            and c.relkind in ('r', 'p', 'v', 'm', 'f')
            and (
              has_table_privilege(current_user, c.oid, 'SELECT')
              or has_table_privilege(current_user, c.oid, 'INSERT')
              or has_table_privilege(current_user, c.oid, 'UPDATE')
              or has_table_privilege(current_user, c.oid, 'DELETE')
            )
        `,
      )
    ).rows,
    `${schema} table privilege check`,
  );

  if (tablePrivileges.count !== 0) {
    throw new Error(`DATABASE_URL role has table DML privileges in ${schema} schema`);
  }
}

async function assertNoSequencePrivileges(
  db: ReturnType<typeof getDb>,
  schema: string,
): Promise<void> {
  const sequencePrivileges = firstRow(
    (
      await db.execute(
        sql<CountRow>`
          select count(*)::int as "count"
          from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = ${schema}
            and c.relkind = 'S'
            and (
              has_sequence_privilege(current_user, c.oid, 'USAGE')
              or has_sequence_privilege(current_user, c.oid, 'SELECT')
              or has_sequence_privilege(current_user, c.oid, 'UPDATE')
            )
        `,
      )
    ).rows,
    `${schema} sequence privilege check`,
  );

  if (sequencePrivileges.count !== 0) {
    throw new Error(`DATABASE_URL role has sequence privileges in ${schema} schema`);
  }
}

async function assertNoDefaultPrivileges(
  db: ReturnType<typeof getDb>,
  schema: string,
): Promise<void> {
  const defaultPrivileges = firstRow(
    (
      await db.execute(
        sql<CountRow>`
          select count(*)::int as "count"
          from pg_default_acl da
          join pg_namespace n on n.oid = da.defaclnamespace
          join lateral aclexplode(da.defaclacl) acl on true
          join pg_roles grantee on grantee.oid = acl.grantee
          where n.nspname = ${schema}
            and grantee.rolname = current_user
        `,
      )
    ).rows,
    `${schema} default privilege check`,
  );

  if (defaultPrivileges.count !== 0) {
    throw new Error(`DATABASE_URL role has default privileges in ${schema} schema`);
  }
}

async function assertExactTablePrivileges(
  db: ReturnType<typeof getDb>,
  schema: string,
  tableName: string,
  expectedPrivileges: readonly string[],
): Promise<void> {
  const relation = `${schema}.${tableName}`;
  const expectedPrivilegeSet = new Set(expectedPrivileges);

  for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
    const row = firstRow(
      (
        await db.execute(
          sql<TablePrivilegeRow>`select has_table_privilege(current_user, to_regclass(${relation}), ${privilege}) as "allowed"`,
        )
      ).rows,
      `${schema}.${tableName} ${privilege} privilege check`,
    );

    const expected = expectedPrivilegeSet.has(privilege);

    if (row.allowed !== expected) {
      throw new Error(
        `DATABASE_URL privilege mismatch on ${schema}.${tableName}: ${privilege} expected ${expected}, got ${row.allowed}`,
      );
    }
  }
}

async function assertEditorialAiAccess(db: ReturnType<typeof getDb>): Promise<void> {
  const schema = "editorial_ai";
  await assertSchemaAccess(db, schema);
  await assertNoSequencePrivileges(db, schema);
  await assertNoDefaultPrivileges(db, schema);
  await assertExactTablePrivileges(db, schema, "ai_operations", ["SELECT", "INSERT"]);
  await assertExactTablePrivileges(db, schema, "ai_results", ["SELECT", "INSERT"]);

  const unexpected = await db.execute(sql`
    select 1 from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = ${schema} and c.relkind in ('r', 'p', 'v', 'm', 'f') and (
      has_table_privilege(current_user, c.oid, 'DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
      or has_any_column_privilege(current_user, c.oid, 'REFERENCES')
      or (c.relname not in ('ai_operations', 'ai_results')
        and has_any_column_privilege(current_user, c.oid, 'SELECT, INSERT, UPDATE'))
      or exists (
        select 1 from pg_attribute a
        where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
          and has_column_privilege(current_user, c.oid, a.attnum, 'UPDATE')
            <> (c.relname = 'ai_operations' and a.attname in
              ('dispatch_started_at', 'dispatch_claim_version', 'outcome', 'error_code', 'finished_at'))
      )
    )
  `);
  if (unexpected.rows.length) {
    throw new Error("DATABASE_URL has unexpected editorial AI privileges");
  }

  const guard = "editorial_ai.guard_operation_mutation()";
  const access = firstRow(
    (await db.execute(sql<TablePrivilegeRow>`
      select has_function_privilege(current_user, ${guard}, 'EXECUTE') as allowed
    `)).rows,
    "editorial AI mutation guard",
  );
  if (access.allowed !== false) {
    throw new Error("DATABASE_URL can execute the editorial AI mutation guard directly");
  }
}

async function assertIdentityReadOnlyAccess(db: ReturnType<typeof getDb>): Promise<void> {
  await assertSchemaAccess(db, "identity");
  await assertNoSequencePrivileges(db, "identity");
  await assertNoDefaultPrivileges(db, "identity");

  for (const tableName of ["accounts", "roles", "account_roles", "writer_profiles", "account_permission_assignments"]) {
    await assertExactTablePrivileges(db, "identity", tableName, ["SELECT"]);
  }
  await assertExactTablePrivileges(db, "identity", "writer_operation_receipts", []);
  const capability = await db.execute(sql`select p.proname,p.prosecdef,p.proconfig,
    pg_get_userbyid(p.proowner)=current_user as runtime_owner,
    exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where a.grantee=0 and a.privilege_type='EXECUTE') as public_execute
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='identity' and has_function_privilege(current_user,p.oid,'EXECUTE')`);
  const routine = capability.rows[0];
  if (capability.rows.length !== 1 || routine.proname !== "writer_command" || routine.prosecdef !== true || routine.runtime_owner !== false || routine.public_execute !== false ||
    !Array.isArray(routine.proconfig) || !routine.proconfig.includes("search_path=pg_catalog, pg_temp")) throw new Error("Unsafe Identity capability grants");
  await assertSchemaAccess(db, "media");
  await assertNoSequencePrivileges(db, "media");
  await assertNoDefaultPrivileges(db, "media");
  await assertExactTablePrivileges(db, "media", "assets", ["SELECT", "INSERT"]);
}

async function assertNoUnexpectedJobsTablePrivileges(
  db: ReturnType<typeof getDb>,
): Promise<void> {
  const tablePrivileges = firstRow(
    (
      await db.execute(
        sql<CountRow>`
          select count(*)::int as "count"
          from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'jobs'
            and c.relkind in ('r', 'p', 'v', 'm', 'f')
            and c.relname not in ('executions', 'admin_requests')
            and (
              has_table_privilege(current_user, c.oid, 'SELECT')
              or has_table_privilege(current_user, c.oid, 'INSERT')
              or has_table_privilege(current_user, c.oid, 'UPDATE')
              or has_table_privilege(current_user, c.oid, 'DELETE')
            )
        `,
      )
    ).rows,
    "jobs unmanaged table privilege check",
  );

  if (tablePrivileges.count !== 0) {
    throw new Error("DATABASE_URL role has privileges on unmanaged tables in jobs schema");
  }
}

async function assertJobsExecutionAccess(db: ReturnType<typeof getDb>): Promise<void> {
  await assertSchemaAccess(db, "jobs");
  await assertNoSequencePrivileges(db, "jobs");
  await assertNoDefaultPrivileges(db, "jobs");
  await assertExactTablePrivileges(db, "jobs", "executions", [
    "SELECT",
    "INSERT",
    "UPDATE",
  ]);
  await assertExactTablePrivileges(db, "jobs", "admin_requests", ["SELECT", "INSERT"]);
  await assertNoUnexpectedJobsTablePrivileges(db);
}

async function assertNoUnexpectedFootballTablePrivileges(
  db: ReturnType<typeof getDb>,
): Promise<void> {
  const tablePrivileges = firstRow(
    (
      await db.execute(
        sql<CountRow>`
          select count(*)::int as "count"
          from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'football'
            and c.relkind in ('r', 'p', 'v', 'm', 'f')
            and c.relname not in ('competitions', 'seasons', 'clubs', 'season_clubs', 'matches', 'match_events', 'match_lineups', 'match_lineup_entries', 'match_statistics', 'match_statistic_items', 'standings', 'players', 'player_statistics', 'squad_memberships', 'coaches')
            and (
              has_table_privilege(current_user, c.oid, 'SELECT')
              or has_table_privilege(current_user, c.oid, 'INSERT')
              or has_table_privilege(current_user, c.oid, 'UPDATE')
              or has_table_privilege(current_user, c.oid, 'DELETE')
            )
        `,
      )
    ).rows,
    "football unmanaged table privilege check",
  );

  if (tablePrivileges.count !== 0) {
    throw new Error("DATABASE_URL role has privileges on unmanaged tables in football schema");
  }
}

async function assertFootballAccess(db: ReturnType<typeof getDb>): Promise<void> {
  await assertExactTablePrivileges(db, "football", "coaches", ["SELECT", "INSERT", "UPDATE"]);
  await assertSchemaAccess(db, "football");
  await assertNoSequencePrivileges(db, "football");
  await assertNoDefaultPrivileges(db, "football");

  for (const tableName of [
    "competitions",
    "seasons",
    "clubs",
    "season_clubs",
    "matches",
    "standings",
    "players",
  ]) {
    await assertExactTablePrivileges(db, "football", tableName, [
      "SELECT",
      "INSERT",
      "UPDATE",
    ]);
  }

  await assertExactTablePrivileges(db, "football", "squad_memberships", [
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
  ]);

  await assertExactTablePrivileges(db, "football", "player_statistics", [
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
  ]);

  await assertExactTablePrivileges(db, "football", "match_events", [
    "SELECT",
    "INSERT",
    "DELETE",
  ]);

  await assertExactTablePrivileges(db, "football", "match_lineups", [
    "SELECT",
    "INSERT",
    "DELETE",
  ]);

  await assertExactTablePrivileges(db, "football", "match_lineup_entries", [
    "SELECT",
    "INSERT",
  ]);

  await assertExactTablePrivileges(db, "football", "match_statistics", [
    "SELECT",
    "INSERT",
    "DELETE",
  ]);

  await assertExactTablePrivileges(db, "football", "match_statistic_items", [
    "SELECT",
    "INSERT",
  ]);

  await assertNoUnexpectedFootballTablePrivileges(db);
}

async function assertRuntimeDdlDenied(db: ReturnType<typeof getDb>): Promise<void> {
  const probeTable = "__tuttoseriea_runtime_ddl_probe";
  let probeCreated = false;

  try {
    await db.execute(
      sql`create table ${sql.identifier("public")}.${sql.identifier(probeTable)} (id integer)`,
    );
    probeCreated = true;
  } catch (error: unknown) {
    if (postgresErrorCode(error) === "42501") {
      return;
    }

    throw error;
  } finally {
    if (probeCreated) {
      await db.execute(
        sql`drop table if exists ${sql.identifier("public")}.${sql.identifier(probeTable)}`,
      );
    }
  }

  throw new Error("Runtime database role can create tables in public schema");
}

async function main(): Promise<void> {
  const db = getDb();

  const selectOne = firstRow(
    (await db.execute(sql<SelectOneRow>`select 1::int as "value"`)).rows,
    "select 1",
  );

  if (selectOne.value !== 1) {
    throw new Error(`select 1 returned ${selectOne.value}`);
  }

  const identity = firstRow(
    (
      await db.execute(
        sql<IdentityRow>`select current_database() as "database", current_user as "username"`,
      )
    ).rows,
    "database identity check",
  );

  const version = firstRow(
    (
      await db.execute(
        sql<VersionRow>`select current_setting('server_version_num') as "versionNumber"`,
      )
    ).rows,
    "PostgreSQL version check",
  );
  const postgresMajor = Math.trunc(Number(version.versionNumber) / 10000);

  if (postgresMajor !== 18) {
    throw new Error(`Expected PostgreSQL major 18, got ${postgresMajor}`);
  }

  const pgvector = firstRow(
    (
      await db.execute(
        sql<PgVectorRow>`
          select
            name,
            default_version as "defaultVersion",
            installed_version as "installedVersion"
          from pg_available_extensions
          where name = 'vector'
        `,
      )
    ).rows,
    "pgvector availability check",
  );

  if (pgvector.defaultVersion !== "0.8.6") {
    throw new Error(`Expected pgvector 0.8.6, got ${pgvector.defaultVersion}`);
  }

  if (pgvector.installedVersion !== "0.8.6") {
    throw new Error(`Expected installed pgvector 0.8.6, got ${pgvector.installedVersion}`);
  }

  const roleAttributes = firstRow(
    (
      await db.execute(
        sql<RoleAttributesRow>`
          select
            rolname as "username",
            rolcanlogin as "canLogin",
            rolsuper as "isSuperuser",
            rolcreatedb as "canCreateDatabase",
            rolcreaterole as "canCreateRole",
            rolreplication as "canReplicate",
            rolbypassrls as "canBypassRls"
          from pg_roles
          where rolname = current_user
        `,
      )
    ).rows,
    "runtime role attributes check",
  );

  if (
    roleAttributes.canLogin !== true ||
    roleAttributes.isSuperuser !== false ||
    roleAttributes.canCreateDatabase !== false ||
    roleAttributes.canCreateRole !== false ||
    roleAttributes.canReplicate !== false ||
    roleAttributes.canBypassRls !== false
  ) {
    throw new Error("DATABASE_URL role is not a restricted runtime role");
  }

  await assertSchemaAccess(db, "public");
  await assertNoTableDmlPrivileges(db, "public");
  await assertNoSequencePrivileges(db, "public");
  await assertNoDefaultPrivileges(db, "public");
  await assertIdentityReadOnlyAccess(db);
  await assertJobsExecutionAccess(db);
  await assertFootballAccess(db);
  await assertEditorialAiAccess(db);

  await assertRuntimeDdlDenied(db);

  console.log("Drizzle LOCAL database check passed.");
  console.log(`select_1=${selectOne.value}`);
  console.log(`current_database=${identity.database}`);
  console.log(`current_user=${identity.username}`);
  console.log(`postgres_major=${postgresMajor}`);
  console.log(`pgvector_available=${pgvector.defaultVersion}`);
  console.log(`vector_extension_installed=${pgvector.installedVersion}`);
  console.log(`runtime_role=${roleAttributes.username}`);
  console.log("runtime_role_superuser=false");
  console.log("runtime_role_create_schema=false");
  console.log("runtime_role_table_dml_privileges=false");
  console.log("runtime_role_default_privileges=false");
  console.log("runtime_role_ddl_denied=true");
  console.log("identity_role_table_grants=select_only");
  console.log("jobs_role_table_grants=exact");
  console.log("jobs_admin_requests_update_delete_denied=true");
  console.log("football_role_table_grants=exact");
  console.log("editorial_ai_role_table_and_column_grants=exact");
}

main()
  .finally(async () => {
    await closeDbConnection();
  })
  .catch((error: unknown) => {
    logError(error);
    process.exitCode = 1;
  });
