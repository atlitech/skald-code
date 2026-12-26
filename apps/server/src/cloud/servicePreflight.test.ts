// oxlint-disable effecttsgo/node-builtin-import -- The fixture creates a signed runtime archive and verifies it on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { updatingTroubleshootingUrl } from "@t3tools/contracts/server";
import { vi } from "vite-plus/test";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { hostShellWord } from "../cli/invocation.ts";
import { servicePreflightCommand, trialUnderLauncher } from "../cli/servicePreflight.ts";
import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import {
  BUILD_MIGRATION_HEAD,
  LATEST_DEADLINE_BREAKING_MIGRATION_ID,
  migrationManifest,
  runMigrations,
} from "../persistence/Migrations.ts";

import * as ProcessRunner from "../processRunner.ts";
import {
  runServicePreflight,
  runStagedServicePreflight,
  snapshotDatabase,
} from "./servicePreflight.ts";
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
  prepare: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>,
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

const GiB = 1024 ** 3;
const noMemory = { cacheBytes: 0, updateCommand: "t3 update --yes" };
const timedOut = {
  id: "update-1",
  fromVersion: "0.1.16",
  targetVersion: "0.1.17",
  status: "rolled-back",
  reason: "prepared-timeout",
} as const;

// regression: #38526 a launcher that allows 2 minutes rolled back every update that had to migrate
// regression: #59919 a trial on a large database outlasted the launcher's 30 minutes, every retry
it.effect.each([
  [
    "a launcher from before 0.0.46-nightly.20261014.3105",
    "blocked",
    3,
    { launcherVersion: "0.0.46-nightly.20261014.3093" },
  ],
  [
    "the first launcher that allows 30 minutes",
    "ready",
    3,
    { launcherVersion: "0.0.46-nightly.20261014.3105" },
  ],
  ["a rollback after prepared-timeout", "blocked", 4, { lastUpdate: timedOut }],
  [
    "a large database that does not fit in memory",
    "blocked",
    4,
    { liveBytes: 40 * GiB, cacheBytes: 30 * GiB },
  ],
  [
    "a large database that fits in memory",
    "ready",
    4,
    { liveBytes: 40 * GiB, cacheBytes: 48 * GiB },
  ],
] as const)("a trial that migrates after %s is %s", ([, status, launcherProtocol, trial]) =>
  Effect.gen(function* () {
    const result = yield* runServicePreflight({
      databasePath: "/missing/state.sqlite",
      launcherProtocol,
      trial: { ...noMemory, ...trial },
      version: "9.8.7",
    });

    expect(result.status).toBe(status);
    if (result.status === "blocked") expect(result.reason).toContain("`t3 update --yes`");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  [
    "an old launcher whose installed service already starts a safe one",
    {
      runningLauncherVersion: "0.1.17-nightly.20261217.6347",
      nextLauncherVersion: "0.1.18-nightly.20261223.6656",
      restartCommand: "t3 service restart --base-dir /home/me/.t3",
    },
    "Run `t3 service restart --base-dir /home/me/.t3`",
    true,
  ],
  [
    "an old launcher whose service would start an old launcher again",
    {
      runningLauncherVersion: "0.1.17-nightly.20261217.6347",
      nextLauncherVersion: "0.1.17-nightly.20261217.6347",
      restartCommand: "t3 service restart --base-dir /home/me/.t3",
    },
    "The running t3@0.1.17-nightly.20261217.6347 service launcher cannot update safely.",
    true,
  ],
  [
    "an unverified running launcher whose installed service starts a safe one",
    {
      runningLauncherVersion: null,
      nextLauncherVersion: "0.1.18-nightly.20261223.6656",
      restartCommand: "t3 service restart",
    },
    "Run `t3 service restart`",
    false,
  ],
  [
    "an unverified running launcher",
    { runningLauncherVersion: null },
    "Could not verify that the running service launcher can update safely.",
    false,
  ],
] as const)("blocks %s with short copy and a More info link", ([, trial, prefix, untilRestart]) =>
  Effect.gen(function* () {
    const result = yield* runServicePreflight({
      databasePath: "/missing/statev2.sqlite",
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      trial: { ...noMemory, ...trial },
      version: "9.8.7",
    });

    expect(result.status).toBe("blocked");
    if (result.status !== "blocked") return;
    const moreInfo = `More info: ${updatingTroubleshootingUrl("update-refused-old-service-launcher")}`;
    expect(result.untilRestart).toBe(untilRestart);
    expect(result.reason.startsWith(prefix)).toBe(true);
    expect(result.reason).toContain("nothing was changed");
    expect(result.reason.endsWith(moreInfo)).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const makeDatabase = Effect.fn("makeDatabase")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const databasePath = path.join(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }),
    "statev2.sqlite",
  );
  yield* seedOlderDatabase(databasePath, Effect.void);
  return databasePath;
});

/** What the real command prints for a caller with this launcher context and environment. */
const askPreflight = (
  databasePath: string,
  context: string | undefined,
  env: Record<string, string>,
) =>
  Effect.gen(function* () {
    yield* Command.runWith(servicePreflightCommand, { version: "9.8.7" })([
      "--database-path",
      databasePath,
      "--launcher-protocol",
      String(SERVICE_LAUNCHER_PROTOCOL),
    ]);
    return JSON.parse((yield* TestConsole.logLines).join(""));
  }).pipe(
    Effect.provideService(HostProcess.Environment, {
      ...env,
      ...(context === undefined ? {} : { T3_SERVICE_LAUNCHER_CONTEXT: context }),
    }),
    Effect.provide(Layer.fresh(TestConsole.layer)),
  );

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

  const launcher = { protocol: SERVICE_LAUNCHER_PROTOCOL, childVersion: "0.1.16" };
  // A running launcher outlives updates and keeps its protocol, so only its context tells them apart.
  it.effect.each([
    ["the server, under an older launcher", "ready", launcher, {}],
    [
      "the server, after an older launcher timed out",
      "blocked",
      { ...launcher, update: timedOut },
      {},
    ],
    [
      "the server, after a timeout under a launcher that waits for migrations",
      "ready",
      { ...launcher, update: timedOut, waitsForMigrations: true },
      {},
    ],
    [
      "`t3 update` in a T3 terminal, after an older launcher timed out",
      "ready",
      { ...launcher, update: timedOut },
      { T3CODE_THREAD_ID: "thread-1" },
    ],
    ["`t3 update` in a plain shell", "ready", undefined, {}],
  ] as const)("an update of a small database asked for by %s is %s", ([, status, context, env]) =>
    Effect.gen(function* () {
      const databasePath = yield* makeDatabase();
      expect(
        yield* askPreflight(databasePath, context && JSON.stringify(context), env),
      ).toMatchObject({ status });
    }),
  );

  it.effect.each([
    ["an older launcher's context", true, JSON.stringify(launcher)],
    ["a blank context", false, ""],
    ["a malformed context", false, '{"protocol":4'],
  ] as const)("a caller with %s asks for a trial: %s", ([, expected, context]) =>
    Effect.gen(function* () {
      const trial = yield* trialUnderLauncher("/missing/statev2.sqlite", SERVICE_LAUNCHER_PROTOCOL);
      expect(trial !== undefined).toBe(expected);
    }).pipe(
      Effect.provideService(HostProcess.Environment, { T3_SERVICE_LAUNCHER_CONTEXT: context }),
    ),
  );

  // The steps must back up and update the home the service serves, not the shell's default.
  it.effect.each([
    ["a V1 server in the default home", ".t3", "state.sqlite"],
    ["a V2 server in another home", "t3-work", "statev2.sqlite"],
  ] as const)("the steps for %s name its database and home", ([, directory, file]) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = path.resolve("/home/me");
      const baseDir = path.join(home, directory);
      const databasePath = path.join(baseDir, "userdata", file);
      const { reason, version } = yield* askPreflight(
        databasePath,
        JSON.stringify({ ...launcher, update: timedOut }),
        {},
      ).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
      const word = hostShellWord(yield* HostProcess.Platform, baseDir);
      expect(reason).toContain(`copy ${databasePath} and any -wal and -shm files`);
      expect(reason).toContain(`\`t3 update ${version} --yes --base-dir ${word}\``);
    }),
  );

  it.effect.each([
    ["a local update", undefined, { T3_SERVICE_LAUNCHER_CONTEXT: "" }],
    ["the server's request", SERVICE_LAUNCHER_PROTOCOL, undefined],
  ] as const)("the staged preflight of %s gets the right context", ([, protocol, expected]) =>
    Effect.gen(function* () {
      const environments: Array<NodeJS.ProcessEnv | undefined> = [];
      yield* runStagedServicePreflight({
        runner: ProcessRunner.ProcessRunner.of({
          run: ({ env }) =>
            Effect.sync(() => {
              environments.push(env);
              return {
                stdout: JSON.stringify({
                  status: "ready",
                  version: "9.8.7",
                  launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                }),
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
        runtime: { versionDir: "/t3", entryPath: "/t3/t3", sentinelPath: "/t3/.install-complete" },
        targetVersion: "9.8.7",
        databasePath: "/missing/statev2.sqlite",
        ...(protocol === undefined ? {} : { launcherProtocol: protocol }),
      });
      expect(environments).toEqual([expected]);
    }),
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
      const largeTrial = Effect.fn("largeTrial")(function* (
        latest: number,
        launcher: { readonly launcherProtocol: number; readonly launcherVersion?: string },
      ) {
        const large = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-large-" }),
          "statev2.sqlite",
        );
        yield* seedOlderDatabase(large, Effect.void, latest);
        const { launcherProtocol, launcherVersion } = launcher;
        return (yield* runServicePreflight({
          databasePath: large,
          launcherProtocol,
          trial: { ...noMemory, launcherVersion, liveBytes: 64 * GiB },
        })).status;
      });
      // Nothing to migrate, so the launcher's deadline is no risk.
      expect(
        yield* largeTrial(BUILD_MIGRATION_HEAD, { launcherProtocol: 3, launcherVersion: "0.0.45" }),
      ).toBe("ready");

      // Only migration 139 is too slow on a large database; the ones after it fit the deadline.
      const current = { launcherProtocol: SERVICE_LAUNCHER_PROTOCOL };
      expect(yield* largeTrial(LATEST_DEADLINE_BREAKING_MIGRATION_ID, current)).toBe("ready");
      expect(yield* largeTrial(LATEST_DEADLINE_BREAKING_MIGRATION_ID - 1, current)).toBe("blocked");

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
