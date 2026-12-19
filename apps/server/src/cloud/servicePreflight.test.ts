// oxlint-disable effecttsgo/node-builtin-import -- The fixture creates a signed runtime archive and verifies it on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import {
  BUILD_MIGRATION_HEAD,
  migrationManifest,
  runMigrations,
} from "../persistence/Migrations.ts";

import { runServicePreflight, snapshotDatabase } from "./servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

vi.mock("node:sqlite", async (importOriginal) => {
  const original = await importOriginal<typeof NodeSqlite>();
  return { ...original, backup: vi.fn(original.backup) };
});

const fileSha256 = (path: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");

// A database left behind by an older build: migrated part of the way, so the
// preflight has migrations left to run on its copy.
const seedOlderDatabase = (
  databasePath: string,
  prepare: Effect.Effect<void, SqlError, SqlClient.SqlClient>,
  toMigrationInclusive = 53,
) =>
  Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive });
    yield* prepare;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));

const latestMigration = (databasePath: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly id: number;
    }>`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`;
    return rows[0]?.id;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath, readonly: true })));

// The running server's connection: WAL mode with checkpoints off, so what it
// commits stays in -wal until it closes with the scope.
const openLiveWriter = (databasePath: string, statements: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const database = new NodeSqlite.DatabaseSync(databasePath);
      database.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      database.exec(statements);
      return database;
    }),
    (database) => Effect.sync(() => database.close()),
  );

it.layer(NodeServices.layer)("runServicePreflight", (it) => {
  it.effect.each([1, 2])("blocks legacy launcher protocol %i", (launcherProtocol) =>
    Effect.gen(function* () {
      const result = yield* runServicePreflight({
        databasePath: "/missing/state.sqlite",
        launcherProtocol,
        version: "1.2.3",
      });
      assert.equal(result.status, "blocked");
      assert.equal(result.version, "1.2.3");
      const reason = result.status === "blocked" ? result.reason : "";
      assert.include(reason, `protocol ${launcherProtocol}`);
      assert.include(reason, `protocol ${SERVICE_LAUNCHER_PROTOCOL}`);
      assert.include(reason, "curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION=1.2.3 sh");
      assert.include(reason, "~/.local/bin/t3 service install");
      assert.include(reason, "t3 --version");
      assert.include(reason, "which -a t3");
    }),
  );

  it.effect("is ready on a fresh install with no database yet", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* runServicePreflight({
          databasePath: "/missing/state.sqlite",
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
          version: "1.2.3",
        }),
        { status: "ready", version: "1.2.3", launcherProtocol: SERVICE_LAUNCHER_PROTOCOL },
      );
    }),
  );

  it.effect("migrates a copy of an older database and leaves the live one untouched", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-ok-" });
      const databasePath = path.join(directory, "statev2.sqlite");
      yield* seedOlderDatabase(databasePath, Effect.void);
      const before = fileSha256(databasePath);

      const result = yield* runServicePreflight({
        databasePath,
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        version: "1.2.3",
      });

      assert.deepEqual(result, {
        status: "ready",
        version: "1.2.3",
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      });
      assert.equal(fileSha256(databasePath), before);
      assert.equal(yield* latestMigration(databasePath), 53);
      assert.deepEqual(yield* fs.readDirectory(directory), ["statev2.sqlite"]);
    }).pipe(Effect.scoped),
  );

  it.effect("blocks when a migration fails on the copy, leaving the live database as it was", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-fail-" });
      const databasePath = path.join(directory, "statev2.sqlite");
      // Migration 54 alters projection_threads; without it the copy cannot migrate.
      yield* seedOlderDatabase(
        databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DROP TABLE projection_threads`;
        }),
      );
      const before = fileSha256(databasePath);

      const result = yield* runServicePreflight({
        databasePath,
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        version: "1.2.3",
      });

      assert.equal(result.status, "blocked");
      assert.include(
        result.status === "blocked" ? result.reason : "",
        "migration of a copy of the existing database failed",
      );
      assert.equal(fileSha256(databasePath), before);
      assert.deepEqual(yield* fs.readDirectory(directory), ["statev2.sqlite"]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    [
      "migrates a snapshot that includes",
      "CREATE TABLE wal_marker (value TEXT); INSERT INTO wal_marker VALUES ('wal only');",
      "ready",
    ],
    // Dropping a table migration 54 needs, in -wal only: a copy that missed
    // the -wal would migrate cleanly, so blocking proves the snapshot read it.
    ["sees, and blocks on,", "DROP TABLE projection_threads", "blocked"],
  ] as const)(
    "%s commits a running server holds only in its -wal, without writing the live files",
    ([, statement, status]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-wal-" });
        const databasePath = path.join(directory, "statev2.sqlite");
        yield* seedOlderDatabase(databasePath, Effect.void);
        const writer = yield* openLiveWriter(databasePath, statement);
        const walPath = `${databasePath}-wal`;
        assert.isAbove(NodeFS.statSync(walPath).size, 0);
        const mainBefore = fileSha256(databasePath);
        const walBefore = fileSha256(walPath);

        const result = yield* runServicePreflight({
          databasePath,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
          version: "1.2.3",
        });

        assert.equal(result.status, status, result.status === "blocked" ? result.reason : "");
        assert.equal(fileSha256(databasePath), mainBefore);
        assert.equal(fileSha256(walPath), walBefore);
        if (result.status === "blocked") {
          assert.include(result.reason, `Migration "54_`);
        }
        // The writer still sees its own commits: nothing was rolled back or lost.
        if (status === "ready") {
          assert.deepEqual(
            { ...writer.prepare("SELECT value FROM wal_marker").get() },
            { value: "wal only" },
          );
        }
      }).pipe(Effect.scoped),
  );

  it.effect("imports and migrates a copy of a legacy-only home, writing no live files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-legacy-" });
      const legacyPath = path.join(directory, "state.sqlite");
      // A V1 database: the server imports it into statev2.sqlite at startup.
      yield* seedOlderDatabase(legacyPath, Effect.void, 52);
      const before = fileSha256(legacyPath);

      const result = yield* runServicePreflight({
        databasePath: path.join(directory, "statev2.sqlite"),
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        version: "1.2.3",
      });

      assert.deepEqual(result, {
        status: "ready",
        version: "1.2.3",
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      });
      assert.equal(fileSha256(legacyPath), before);
      assert.equal(yield* latestMigration(legacyPath), 52);
      assert.deepEqual(yield* fs.readDirectory(directory), ["state.sqlite"]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    [
      "a migration fails on its import",
      "migration of a copy of the existing database failed",
      (legacyPath: string) =>
        // Migration 54 alters projection_threads; without it the import cannot migrate.
        seedOlderDatabase(
          legacyPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DROP TABLE projection_threads`;
          }),
          52,
        ),
    ],
    [
      "it cannot be imported",
      "Could not read this database",
      (legacyPath: string) =>
        Effect.sync(() => NodeFS.writeFileSync(legacyPath, "not a sqlite database ".repeat(256))),
    ],
  ] as const)("blocks on a legacy-only home when %s, leaving it as it was", ([, reason, seed]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-preflight-legacy-fail-",
      });
      const legacyPath = path.join(directory, "state.sqlite");
      yield* seed(legacyPath);
      const before = fileSha256(legacyPath);

      const result = yield* runServicePreflight({
        databasePath: path.join(directory, "statev2.sqlite"),
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        version: "1.2.3",
      });

      assert.equal(result.status, "blocked");
      assert.include(result.status === "blocked" ? result.reason : "", reason);
      assert.equal(fileSha256(legacyPath), before);
      assert.deepEqual(yield* fs.readDirectory(directory), ["state.sqlite"]);
    }).pipe(Effect.scoped),
  );

  it.effect("blocks on a database file it cannot open", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-corrupt-" });
      const databasePath = path.join(directory, "statev2.sqlite");
      yield* fs.writeFileString(databasePath, "not a sqlite database ".repeat(256));
      const before = fileSha256(databasePath);

      const result = yield* runServicePreflight({
        databasePath,
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        version: "1.2.3",
      });

      assert.equal(result.status, "blocked");
      assert.equal(fileSha256(databasePath), before);
    }).pipe(Effect.scoped),
  );
});

it.layer(NodeServices.layer)("service preflight database", (it) => {
  // regression: #34502 every installed launcher was protocol 3, so protocol 4 blocked every remote update
  it.effect.each([3, SERVICE_LAUNCHER_PROTOCOL])(
    "is ready under launcher protocol %i and reports it back",
    (launcherProtocol) =>
      Effect.gen(function* () {
        const result = yield* runServicePreflight({
          databasePath: "/missing/state.sqlite",
          launcherProtocol,
          version: "9.8.7",
        });
        expect(result).toEqual({ status: "ready", version: "9.8.7", launcherProtocol });
      }),
  );

  it.effect("keeps a fixed snapshot while another connection writes between backup pages", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-writes-" });
      const source = path.join(directory, "source.sqlite");
      const destination = path.join(directory, "copy.sqlite");
      const writer = yield* openLiveWriter(
        source,
        "CREATE TABLE marker (value INTEGER); INSERT INTO marker VALUES (0); " +
          "CREATE TABLE payload (body BLOB); INSERT INTO payload VALUES (zeroblob(1048576));",
      );
      const remaining: number[] = [];
      let writes = 0;
      const { backup } = yield* Effect.promise(() =>
        vi.importActual<typeof NodeSqlite>("node:sqlite"),
      );
      using _backup = vi
        .spyOn(NodeSqlite, "backup")
        .mockImplementation((database, target, options) =>
          backup(database, target, {
            ...options,
            rate: 10,
            progress: (progress) => {
              remaining.push(progress.remainingPages);
              if (writes < 5) {
                writer.exec("UPDATE marker SET value = value + 1");
                writes++;
              }
            },
          }),
        );
      yield* snapshotDatabase(source, destination);
      assert.equal(writes, 5);
      assert.isAbove(remaining.length, 5);
      assert.isTrue(
        remaining.every((pages, index) => index === 0 || pages < remaining[index - 1]!),
      );
      const copy = new NodeSqlite.DatabaseSync(destination, { readOnly: true });
      try {
        assert.equal(copy.prepare("SELECT value FROM marker").get()?.value, 0);
        assert.equal(writer.prepare("SELECT value FROM marker").get()?.value, 5);
        writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        assert.equal(NodeFS.statSync(`${source}-wal`).size, 0);
      } finally {
        copy.close();
      }
      _backup.mockRejectedValueOnce(new Error("backup failed"));
      writer.exec("UPDATE marker SET value = value + 1");
      const failure = yield* Effect.flip(snapshotDatabase(source, destination));
      assert.equal(failure._tag, "PinnedRuntimeInstallError");
      writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      assert.equal(NodeFS.statSync(`${source}-wal`).size, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("blocks a database that a newer build migrated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databasePath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }),
        "state.sqlite",
      );
      const db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
      const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest) insert.run(id, name);
      const preflight = (target = databasePath) =>
        runServicePreflight({ databasePath: target, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL });

      expect(databaseMigrationHead(databasePath)).toBe(BUILD_MIGRATION_HEAD);

      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        "ForkMigration",
        BUILD_MIGRATION_HEAD,
      );
      const conflict = yield* preflight();
      expect(conflict.status).toBe("blocked");
      expect(conflict.status === "blocked" ? conflict.reason : "").toContain("ForkMigration");
      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        migrationManifest.at(-1)![1],
        BUILD_MIGRATION_HEAD,
      );

      // Startup reconciles this V2 preview history, so it must not block an update.
      const preview = path.join(path.dirname(databasePath), "preview.sqlite");
      yield* seedOlderDatabase(preview, Effect.void, 56);
      const previewDb = new NodeSqlite.DatabaseSync(preview);
      previewDb.exec(`
        DELETE FROM effect_sql_migrations WHERE migration_id = 54;
        UPDATE effect_sql_migrations SET migration_id = 54 WHERE migration_id = 55;
        UPDATE effect_sql_migrations SET migration_id = 55 WHERE migration_id = 56;
      `);
      previewDb.close();
      expect(
        (yield* runServicePreflight({
          databasePath: preview,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        })).status,
      ).toBe("ready");

      const newerId = BUILD_MIGRATION_HEAD + 1;
      insert.run(newerId, "FromNightly");
      db.close();
      const result = yield* preflight();
      expect(result.status).toBe("blocked");
      expect(result.status === "blocked" ? result.reason : "").toContain(`${newerId}_FromNightly`);
      // The first V2 start would import the incompatible state.sqlite above.
      expect(yield* preflight(path.join(path.dirname(databasePath), "statev2.sqlite"))).toEqual(
        result,
      );
      // Servers report this head, so clients see a database a newer build migrated.
      expect(databaseMigrationHead(databasePath)).toBe(newerId);

      // A database that exists but cannot be read has an unknown history, so it blocks.
      const unreadable = path.join(path.dirname(databasePath), "unreadable.sqlite");
      yield* fs.writeFileString(unreadable, "not a database");
      expect(databaseMigrationHead(unreadable)).toBeUndefined();
      expect(
        (yield* runServicePreflight({
          databasePath: unreadable,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        })).status,
      ).toBe("blocked");
      // A missing database is a fresh install.
      expect(databaseMigrationHead(path.join(path.dirname(databasePath), "missing.sqlite"))).toBe(
        BUILD_MIGRATION_HEAD,
      );
    }),
  );
});
